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

// Count raster coverage in page space. A high-resolution logo may only
// occupy a corner, while a scan can have an arbitrarily long watermark.
function rasterCoverage(bounds) {
  const [x0, y0, x1, y1] = bounds
  let area = 0
  return {
    image(_image, [a, b, c, d, e, f]) {
      const left = Math.max(x0, Math.min(e, e + a, e + c, e + a + c))
      const right = Math.min(x1, Math.max(e, e + a, e + c, e + a + c))
      const top = Math.max(y0, Math.min(f, f + b, f + d, f + b + d))
      const bottom = Math.min(y1, Math.max(f, f + b, f + d, f + b + d))
      area += Math.min(Math.abs(a * d - b * c), Math.max(0, right - left) * Math.max(0, bottom - top))
    },
    requiresOcr(text) {
      return area > 0 && (!text || area >= Math.abs((x1 - x0) * (y1 - y0)) * 0.2)
    },
  }
}

async function inspectPages(data) {
  if (!Buffer.from(data.subarray(0, 1024)).includes('%PDF-')) throw new Error('Invalid PDF')
  const lib = await import('mupdf')
  const doc = lib.Document.openDocument(data, 'application/pdf')
  const pages = []
  const scanned = []
  try {
    if (doc.needsPassword()) throw new Error('Password required')
    const count = doc.countPages()
    if (!count) throw new Error('PDF contains no pages')
    for (let i = 0; i < count; i++) {
      const page = doc.loadPage(i)
      try {
        const structured = page.toStructuredText('preserve-whitespace,clip=no')
        let text
        try { text = structured.asText().trim() } finally { structured.destroy() }
        const coverage = rasterCoverage(page.getBounds())
        let drawings = false
        const drawn = () => { drawings = true }
        const device = new lib.Device({
          fillImage: coverage.image, fillImageMask: coverage.image,
          ...(!text ? { fillPath: drawn, strokePath: drawn, fillShade: drawn } : {}),
        })
        try { page.run(device, lib.Matrix.identity); device.close() } finally { device.destroy() }
        const scan = drawings || coverage.requiresOcr(text)
        if (scan) scanned.push(i)
        pages.push({ text, scan })
      } finally { page.destroy() }
    }
    // A scan-only PDF avoids spending GPU time on the surrounding native
    // pages and lets the OCR worker disable native reuse unconditionally.
    let scannedSubset
    if (scanned.length && scanned.length < count) {
      const subset = new lib.PDFDocument()
      try {
        for (const index of scanned) subset.graftPage(-1, doc.asPDF(), index)
        const serialized = subset.saveToBuffer()
        try { scannedSubset = Uint8Array.from(serialized.asUint8Array()) }
        finally { serialized.destroy() }
      } finally { subset.destroy() }
    }
    return { text: pages.map(page => page.text).join('\n\n'), pages, scannedSubset }
  } finally { doc.destroy() }
}

// Fallback for malformed PDFs that the primary page reader cannot open.
// PDF.js exposes the unit-square transform of each painted image.
async function legacyPages(data) {
  const mod = await import('pdf-parse')
  const pages = []
  const result = await mod.default(Buffer.from(data), {
    pagerender: async page => {
      const content = await page.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false })
      let y
      let value = ''
      for (const item of content.items) {
        if (y !== undefined && y !== item.transform[5]) value += '\n'
        value += item.str
        y = item.transform[5]
      }
      const text = value.trim()
      const { fnArray, argsArray } = await page.getOperatorList()
      const coverage = rasterCoverage(page.view)
      let ctm = [1, 0, 0, 1, 0, 0]
      const stack = []
      let scan = false
      for (let i = 0; i < fnArray.length; i++) {
        const op = fnArray[i]
        if (op === 10) stack.push(ctm)
        else if (op === 11) ctm = stack.pop() ?? ctm
        else if (op === 12) {
          const [a, b, c, d, e, f] = ctm
          const [g, h, j, k, l, m] = argsArray[i]
          ctm = [a*g+c*h, b*g+d*h, a*j+c*k, b*j+d*k, a*l+c*m+e, b*l+d*m+f]
        } else if (op >= 82 && op <= 90) coverage.image(null, ctm)
        else if (!text && op >= 20 && op <= 27) scan = true
      }
      pages[page.pageNumber - 1] = { text, scan: scan || coverage.requiresOcr(text) }
      return text
    },
  })
  return {
    text: result.text ?? '',
    pages: Array.from({ length: result.numpages }, (_, i) => pages[i] ?? { text: '', scan: true }),
  }
}

parentPort?.on('message', async message => {
  if (message?.type === 'shutdown') { process.exit(0); return }
  const { id, data } = message
  try {
    const result = await inspectPages(data).catch(() => legacyPages(data))
    parentPort.postMessage({ id, ok: true, ...result }, result.scannedSubset ? [result.scannedSubset.buffer] : [])
  } catch (error) {
    parentPort.postMessage({ id, ok: false, error: error instanceof Error ? error.message : String(error) })
  }
})
