/**
 * pdf-parse worker — pdf-parse v1 bundles pdf.js v1.10, whose failure path
 * leaks a rejection: `getDocument` throws before the local `doc` is ever
 * assigned, so the library's unawaited `doc.destroy()` never runs and the
 * half-built fake worker leaves a promise rejecting with nobody attached.
 * Node 22 escalates that stray rejection to a process-level unhandled
 * rejection, so importing a scanned or corrupt PDF would surface it in the DSH
 * host process (and failed CI on Node 22.19).
 *
 * This thread owns that failure domain, exactly as ocr-worker owns
 * Tesseract.js's `process.nextTick` rethrow and embed-process owns onnxruntime
 * crashes: the stray rejection is recorded here and never reaches the host.
 * The parse result itself is unaffected — a document pdf-parse cannot read
 * still reports a clean failure to the caller, which then falls through to
 * pdfjs-dist layout extraction, OCR, and anydoc.
 *
 * Plain JavaScript rather than TypeScript on purpose: this file is started by
 * `new Worker(...)`, so Node's own loader reads it — not a transform step — and
 * the same relative URL must resolve in the source tree (vitest runs against
 * `src/`) and in the built `lib/` bundle alike.
 *
 * Protocol (JSON over parentPort):
 *   main → worker:  { id, data: Uint8Array }
 *                    { type: 'shutdown' }
 *   worker → main:  { id, ok: true, text } | { id, ok: false, error }
 * @module dsh-knowledge/knowledge/pdf-parse-worker
 */

import { parentPort } from 'node:worker_threads'

// Installing a listener keeps this thread alive through a library-internal
// stray rejection instead of letting Node's default policy terminate it. The
// message stays bounded and prefixed so the condition is diagnosable rather
// than silently swallowed.
process.on('unhandledRejection', reason => {
  const message = reason instanceof Error ? reason.message : String(reason)
  console.warn(`[dsh-knowledge] pdf-parse worker ignored a stray rejection: ${message.slice(0, 200)}`)
})

// Preserve the native layer by page. A footer can coexist with a scan.
async function renderPage(pageData) {
  const content = await pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
  let lastY
  let text = ''
  for (const item of content.items) {
    if (lastY === item.transform[5] || !lastY) text += item.str
    else text += '\n' + item.str
    lastY = item.transform[5]
  }
  return text
}

// Some valid PDFs defeat the legacy cross-reference reader. Recover page
// identities in the same disposable thread before any aggregate-text fallback.
async function recoverPages(data) {
  if (!Buffer.from(data.subarray(0, 1024)).includes('%PDF-')) throw new Error('Invalid PDF')
  const lib = await import('mupdf')
  const doc = lib.Document.openDocument(data, 'application/pdf')
  const pages = []
  try {
    const count = doc.countPages()
    if (!count) throw new Error('PDF contains no pages')
    for (let i = 0; i < count; i++) {
      const page = doc.loadPage(i)
      try {
        const structured = page.toStructuredText('preserve-whitespace,clip=no')
        let text
        try { text = structured.asText().trim() } finally { structured.destroy() }
        let scan = false
        if (text.length < 128) {
          const raster = () => { scan = true }
          const drawing = () => { if (!text) scan = true }
          const device = new lib.Device({ fillImage: raster, fillImageMask: raster, fillPath: drawing, strokePath: drawing, fillShade: drawing })
          try { page.run(device, lib.Matrix.identity); device.close() } finally { device.destroy() }
        }
        pages.push({ text, scan })
      } finally { page.destroy() }
    }
    return { text: pages.map(page => page.text).join('\n\n'), pages }
  } finally { doc.destroy() }
}

parentPort?.on('message', message => {
  if (message?.type === 'shutdown') {
    process.exit(0)
    return
  }
  const { id, data } = message
  void (async () => {
    try {
      // pdf-parse v1 is CommonJS; the default export is the parser function.
      const mod = await import('pdf-parse')
      const pages = []
      const result = await mod.default(Buffer.from(data.buffer, data.byteOffset, data.byteLength), {
        pagerender: async pageData => {
          const text = await renderPage(pageData)
          const trimmed = text.trim()
          let scan = false
          // PDF.js 1.10.100 OPS 82–90 paint raster images, 20–27 paint paths.
          // Do not decode images on a normal page of prose.
          if (trimmed.length < 128) {
            const { fnArray } = await pageData.getOperatorList()
            scan = fnArray.some(op => (op >= 82 && op <= 90) || (!trimmed && op >= 20 && op <= 27))
          }
          pages[pageData.pageNumber - 1] = { text: trimmed, scan }
          return text
        },
      })
      parentPort?.postMessage({
        id, ok: true,
        text: typeof result?.text === 'string' ? result.text : '',
        // pdf-parse swallows failures on individual pages.
        pages: Array.from({ length: result.numpages }, (_, i) => pages[i] ?? { text: '', scan: true }),
      })
    } catch (error) {
      try {
        parentPort?.postMessage({ id, ok: true, ...await recoverPages(data) })
      } catch {
        parentPort?.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) })
      }
    }
  })()
})
