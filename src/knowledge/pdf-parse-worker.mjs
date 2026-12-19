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

import { hasPdfHeader } from './pdf-signature.mjs'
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
function rasterCoverage([x0, y0, x1, y1]) {
  // Sample the union of painted, transformed image footprints in page space.
  // Repainting one logo or drawing transparent images never inflates the area.
  const n = 32
  let mask, cells = 0, painted = false
  return {
    image(_image, [a, b, c, d, e, f], alpha = 1) {
      if (!(alpha > 0) || cells === n*n) return
      const det = a*d - b*c, dx = (x1-x0)/n, dy = (y1-y0)/n
      if (!det || !(dx > 0 && dy > 0)) return
      const left = Math.max(x0, Math.min(e,e+a,e+c,e+a+c)), right = Math.min(x1, Math.max(e,e+a,e+c,e+a+c))
      const top = Math.max(y0, Math.min(f,f+b,f+d,f+b+d)), bottom = Math.min(y1, Math.max(f,f+b,f+d,f+b+d))
      if (!(right > left && bottom > top)) return
      painted = true
      mask ??= new Uint8Array(n*n)
      for (let y = Math.floor((top-y0)/dy); y < Math.ceil((bottom-y0)/dy) && y < n; y++) {
        for (let x = Math.floor((left-x0)/dx); x < Math.ceil((right-x0)/dx) && x < n; x++) {
          if (mask[y*n+x]) continue
          const px = x0 + (x+.5)*dx - e, py = y0 + (y+.5)*dy - f
          const u = (d*px-c*py)/det, v = (a*py-b*px)/det
          if (u >= 0 && v >= 0 && u <= 1 && v <= 1) { mask[y*n+x] = 1; cells++ }
        }
      }
    },
    requiresOcr(text) {
      if (!painted || !text) return painted
      if (cells < 0.20*n*n) return false
      // A page-sized scan still needs OCR underneath a footer or watermark.
      // A smaller illustration beside several distinct lines of native prose
      // need not turn a readable page into a failed, empty OCR result.
      const lines = new Set(text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 20))
      return cells >= 0.55*n*n || lines.size < 4
    },
  }
}

function visibleInk(space, color, alpha) {
  if (!(alpha > 0)) return false
  if (space?.isGray() || space?.isRGB()) return !color.every(channel => channel >= 1)
  if (space?.isCMYK()) return !color.every(channel => channel <= 0)
  return true
}

function sparseNative(text) {
  return new Set(text.split(/\r?\n/).map(line => line.trim()).filter(line => line.length >= 20)).size < 4
}

// Outlined lettering appears as paths, frequently beside a selectable footer.
// Inspect visible paths even when several headers or footers are selectable.
// One small vector logo or one thin rule does not require page OCR.
// Count glyph-sized contours across a page. Long table rules, a solid
// stationery background and a compact logo should leave native prose alone.
function lettering(bounds) {
  const [x0,y0,x1,y1] = bounds
  const w = x1-x0, h = y1-y0
  let count = 0, left = x1, right = x0, top = y1, bottom = y0
  return {
    path(walk, [a,b,c,d,e,f]) {
      let l, t, r, end
      const point = (x,y) => {
        const px = a*x+c*y+e, py = b*x+d*y+f
        l = Math.min(l,px); t = Math.min(t,py); r = Math.max(r,px); end = Math.max(end,py)
      }
      const finish = () => {
        const width = r-l, height = end-t
        if (!(width >= .6 && height >= 1 && width <= .15*w && height <= .12*h
          && width <= 10*height && height <= 20*width && r > x0 && l < x1 && end > y0 && t < y1)) return
        count++; left = Math.min(left,l); right = Math.max(right,r); top = Math.min(top,t); bottom = Math.max(bottom,end)
      }
      walk({
        moveTo(x,y) { finish(); l = t = Infinity; r = end = -Infinity; point(x,y) },
        lineTo: point, curveTo(x,y,u,v,i,j) { point(x,y); point(u,v); point(i,j) },
      })
      finish()
    },
    present: () => count >= 8 && right-left >= .16*w && bottom-top >= .008*h,
  }
}

function vectorInk(bounds, text) {
  const [x0, y0, x1, y1] = bounds
  const dense = !sparseNative(text), letters = lettering(bounds)
  let contours = 0, left = x1, right = x0, top = y1, bottom = y0, required = false
  const draw = (path, stroke, ctm, space, color, alpha) => {
    if (required || !visibleInk(space, color, alpha)) return
    const [a,b,c,d] = path.getBounds(stroke, ctm)
    const l = Math.max(a,x0), r = Math.min(c,x1), t = Math.max(b,y0), end = Math.min(d,y1)
    if (!(r > l && end > t)) return
    if (!text) { required = true; return }
    if (dense) {
      letters.path(walker => path.walk(walker), ctm)
      required = letters.present()
      return
    }
    left = Math.min(left,l); right = Math.max(right,r); top = Math.min(top,t); bottom = Math.max(bottom,end)
    if (contours < 8) path.walk({ moveTo() { contours++ } })
    const width = (right - left)/(x1 - x0), height = (bottom - top)/(y1 - y0)
    required = width * height >= .55 || (contours >= 8 && width >= .16 && height >= .008)
  }
  return { fields: {
    fillPath: (path, _evenOdd, ...args) => draw(path, null, ...args),
    strokePath: draw,
    fillShade: (shade, ctm, alpha) => {
      if (!(alpha > 0)) return
      if (!text) { required = true; return }
      const [l,t,r,b] = shade.getBounds()
      if (!dense && Number.isFinite(l+t+r+b) && Math.abs((r-l)*(b-t)*(ctm[0]*ctm[3]-ctm[1]*ctm[2])) >= .55*(x1-x0)*(y1-y0)) required = true
    },
  }, requiresOcr: () => required }
}

// Only certify a blank raster after inspecting its full samples. A small
// grayscale render cheaply rejects ordinary scans. A mark too fine for that
// thumbnail still prevents the full-size image from being certified blank.
function blankRasterPage(lib, page, denseNative = false, hasNative = false) {
  const [l,t,r,b] = page.getBounds()
  const scale = 192 / Math.max(r-l,b-t)
  if (!Number.isFinite(scale) || scale <= 0) return false
  let thumb, device
  try {
    if (!hasNative) {
      thumb = page.toPixmap(lib.Matrix.scale(scale, scale), lib.ColorSpace.DeviceGray, false)
      if (!thumb.getPixels().every(sample => sample === 255)) return false
    }
    let remaining = 64 * 1024 * 1024, proved = true, seen = false, colored = false
    device = new lib.Device({
      fillImage(image, _ctm, alpha) {
        if (!proved || !(alpha > 0)) return
        const mask = image.getMask()
        if (mask) { mask.destroy(); proved = false; return }
        if (image.getImageMask()) { proved = false; return }
        const samples = image.getWidth() * image.getHeight() * image.getNumberOfComponents()
        if (!(samples > 0 && samples <= remaining)) { proved = false; return }
        remaining -= samples
        const pixmap = image.toPixmap()
        try {
          const space = pixmap.getColorSpace()
          try {
            seen = true
            const bytes = pixmap.getPixels()
            const channels = pixmap.getNumberOfComponents()
            const tinted = bytes.subarray(0, channels).some(sample => sample !== 255)
            // Several separately positioned solids or a clipping mask can
            // paint a readable pattern even when every image is one color.
            if (denseNative && tinted && colored) { proved = false; return }
            colored ||= tinted
            if ((!space?.isGray() && !space?.isRGB()) || channels <= 0
              || !bytes.every((sample, i) => sample === (denseNative ? bytes[i % channels] : 255))) proved = false
          } finally { space?.destroy() }
        } finally { pixmap.destroy() }
      },
      fillImageMask() { proved = false },
      clipImageMask() { proved = false },
      beginMask() { proved = false },
      clipPath() { if (denseNative) proved = false },
      clipText() { if (denseNative) proved = false },
      clipStrokePath() { if (denseNative) proved = false },
      clipStrokeText() { if (denseNative) proved = false },
    })
    page.run(device, lib.Matrix.identity)
    device.close()
    return proved && seen
  } catch { return false }
  finally { device?.destroy(); thumb?.destroy() }
}

async function inspectPages(data) {
  if (!hasPdfHeader(data)) throw new Error('Invalid PDF')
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
        const drawings = vectorInk(page.getBounds(), text)
        const device = new lib.Device({
          fillImage: coverage.image, fillImageMask: (image, ctm, space, color, alpha) => { if (visibleInk(space, color, alpha)) coverage.image(image, ctm, alpha) },
          ...drawings.fields,
        })
        try { page.run(device, lib.Matrix.identity); device.close() } finally { device.destroy() }
        const scan = drawings.requiresOcr() || (coverage.requiresOcr(text) && !blankRasterPage(lib, page, !!text && !sparseNative(text), !!text))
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
      let fill = true, stroke = true
      let scan = false, contours = 0, currentContours = 0
      const sparse = sparseNative(text), letters = lettering(page.view)
      let shapes = []
      for (let i = 0; i < fnArray.length; i++) {
        const op = fnArray[i]
        if (op === 10) stack.push([ctm, fill, stroke])
        else if (op === 11) [ctm, fill, stroke] = stack.pop() ?? [ctm, fill, stroke]
        else if (op >= 50 && op <= 55) { if ([50,52,53].includes(op)) stroke = true; else fill = true }
        else if (op >= 56 && op <= 61) {
          const components = Array.from(argsArray[i] ?? [])
          // PDF.js output typically canonicalizes RGB to byte values.
          const white = components.length > 0 && components.every(v => op >= 60 ? v <= 0 : v >= (op >= 58 ? 255 : 1))
          if (op % 2) fill = !white; else stroke = !white
        }
        else if (op === 12) {
          const [a, b, c, d, e, f] = ctm
          const [g, h, j, k, l, m] = argsArray[i]
          ctm = [a*g+c*h, b*g+d*h, a*j+c*k, b*j+d*k, a*l+c*m+e, b*l+d*m+f]
        } else if (op >= 82 && op <= 90) coverage.image(null, ctm)
        else if (op === 91) {
          const [ops,coords] = argsArray[i] ?? []
          if (sparse) currentContours += Array.from(ops ?? []).filter(v => v === 13 || v === 19).length
          else if (!scan && ops && coords) shapes.push({ ops, coords, ctm })
        }
        else if (((op <= 21 && op >= 20 && stroke) || (op >= 22 && op <= 23 && fill) || (op >= 24 && op <= 27 && (stroke || fill)) || op === 62)) {
          contours += Math.max(1, currentContours)
          if (sparse) scan ||= !text || contours >= 8
          else if (!scan) {
            for (const shape of shapes) letters.path(walker => {
              let j = 0
              for (const kind of shape.ops) {
                const p = shape.coords
                if (kind === 13) { walker.moveTo(p[j],p[j+1]); j += 2 }
                else if (kind === 14) { walker.lineTo(p[j],p[j+1]); j += 2 }
                else if (kind === 15) { walker.curveTo(...p.slice(j,j+6)); j += 6 }
                else if (kind === 16 || kind === 17) { walker.lineTo(p[j],p[j+1]); walker.lineTo(p[j+2],p[j+3]); j += 4 }
                else if (kind === 19) { walker.moveTo(p[j],p[j+1]); walker.lineTo(p[j]+p[j+2],p[j+1]+p[j+3]); j += 4 }
              }
            }, shape.ctm)
            scan = letters.present()
          }
        }
        if (op >= 20 && op <= 28) { currentContours = 0; shapes = [] }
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
