import { parentPort } from 'node:worker_threads'
import { citationRasterScale, MAX_PAGE_EDGE, MAX_PAGE_PIXELS } from './citation-raster.mjs'

const lib = await import('mupdf')
function bounds(page) {
  const b = page.getBounds()
  return Array.isArray(b) ? { x: b[0], y: b[1], w: b[2] - b[0], h: b[3] - b[1] } : b
}
function textOf(doc, index, pageCount) {
  const page = doc.loadPage(Math.max(0, Math.min(pageCount - 1, index)))
  try {
    const b = bounds(page), value = page.toStructuredText('preserve-whitespace')
    const lines = []
    try {
      const blocks = JSON.parse(value.asJSON()).blocks
      for (const block of blocks ?? []) for (const line of block.lines ?? []) {
        if (line.text && line.bbox) lines.push({ text: line.text, x: line.bbox.x - b.x,
          y: line.bbox.y - b.y, w: line.bbox.w, h: line.bbox.h })
      }
      // Retain exact glyph bounds for partial first/last lines. Keep the
      // JSON Unicode text authoritative if the native walker differs.
      const total = lines.reduce((sum, line) => sum + line.text.length, 0)
      if (total && total <= 65536) {
        let row = 0, text = '', boxes = []
        value.walk({
          beginLine() { text = ''; boxes = [] },
          onChar(char, _origin, font, _size, quad) {
            font.destroy()
            // Some MuPDF walkers use fromCharCode for a full Unicode scalar.
            // Recover only a matching truncated rune from the JSON line.
            const scalar = lines[row]?.text.codePointAt(text.length)
            if (scalar > 0xffff && char === String.fromCharCode(scalar)) char = String.fromCodePoint(scalar)
            text += char
            const [x0, y0, x1, y1, x2, y2, x3, y3] = quad
            // Quote offsets are UTF-16 indices. Both halves share a quad.
            for (let i = 0; i < char.length; i++) {
              boxes.push(Math.min(x0, x1, x2, x3) - b.x, Math.min(y0, y1, y2, y3) - b.y,
                Math.max(x0, x1, x2, x3) - b.x, Math.max(y0, y1, y2, y3) - b.y)
            }
          },
          endLine() {
            if (!text) return
            // Match the current JSON line, or resync forward if the walker
            // skipped a line. Never advance `row` on an extra bbox-less walker
            // line, which would otherwise desynchronize every remaining line.
            if (lines[row]?.text === text) {
              if (boxes.length === text.length * 4) lines[row].glyphs = Float32Array.from(boxes)
              row++
              return
            }
            const matched = lines.findIndex((candidate, i) => i >= row && !candidate.glyphs && candidate.text === text)
            if (matched >= 0) {
              if (boxes.length === text.length * 4) lines[matched].glyphs = Float32Array.from(boxes)
              row = matched + 1
            }
          },
        })
      }
    } finally { value.destroy?.() }
    return { width: b.w, height: b.h, lines, text: lines.map(line => line.text).join('\n'), pageCount }
  } finally { page.destroy?.() }
}
function render(doc, index, pageCount) {
  const page = doc.loadPage(Math.max(0, Math.min(pageCount - 1, index)))
  try {
    const b = bounds(page), scale = citationRasterScale(b.w, b.h)
    const pix = page.toPixmap(lib.Matrix.scale(scale, scale), lib.ColorSpace.DeviceRGB, false)
    try {
      const width = pix.getWidth(), height = pix.getHeight()
      if (width < 1 || height < 1 || Math.max(width, height) > MAX_PAGE_EDGE || width * height > MAX_PAGE_PIXELS) throw new Error('PDF raster dimensions exceed limits')
      return { width, height, png: Uint8Array.from(pix.asPNG()), pageCount }
    } finally { pix.destroy?.() }
  } finally { page.destroy?.() }
}
parentPort.on('message', ({ action, bytes, pages }) => {
  let doc
  try {
    try { doc = lib.Document.openDocument(bytes, 'application/pdf') } catch (error) {
      if (action !== 'texts') throw error
      parentPort.postMessage({ value: pages.map(() => undefined) }); return
    }
    const count = doc.countPages()
    const value = action === 'count' ? count : action === 'render' ? render(doc, pages[0], count)
      : action === 'text' ? textOf(doc, pages[0], count) : pages.map(index => {
        try { return textOf(doc, index, count) } catch { return undefined }
      })
    parentPort.postMessage({ value }, action === 'render' ? [value.png.buffer] : [])
  } catch (error) { parentPort.postMessage({ error: String(error?.message ?? 'PDF operation failed').slice(0, 320) }) }
  finally { doc?.destroy?.() }
})
