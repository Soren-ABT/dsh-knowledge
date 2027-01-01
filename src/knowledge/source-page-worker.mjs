// Single-use, abortable. No model, network, browser PDF plug-in or full-document rasterization.
import mupdf from 'mupdf'

const MAX_PAGES_TO_LOCATE = 24
const MAX_PAGE_CHARS = 128_000
const MAX_EDGE = 1440
const normalize = text => text.replace(/\s+/gu, ' ').trim()

function textBoxes(page, needle, wholeLine) {
  const text = page.toStructuredText()
  try {
    const raw = text.asText()
    if (raw.length > MAX_PAGE_CHARS) return null
    const haystack = normalize(raw)
    const start = haystack.indexOf(needle)
    if (start < 0) return []
    if (wholeLine && !raw.split(/\r?\n/u).some(line => normalize(line) === needle)) return null
    const end = start + needle.length
    // Keep punctuation, numbers, signs and case. A partial numeral is not a unique match.
    if (start !== haystack.lastIndexOf(needle)
      || (/^\d/.test(needle) && /(?:[+\-−<>≤≥]\s*|[\d.,])$/.test(haystack.slice(0, start)))
      || (/\d$/.test(needle) && /^(\d|\s*[%‰％]|[.,]\d)/.test(haystack.slice(end, end + 12)))
      || (/^[a-z]/i.test(needle) && /[a-z]/i.test(haystack[start - 1] ?? ''))
      || (/[a-z]$/i.test(needle) && /[a-z]/i.test(haystack[end] ?? ''))) return null
    const hits = text.search(needle, 128)
    if (hits.length !== 1 || !hits[0].length || hits[0].length > 64) return null
    const [x, y, x1, y1] = page.getBounds()
    const X = n => (n - x) / (x1 - x)
    const Y = n => (n - y) / (y1 - y)
    const boxes = hits[0].map(q => {
      const xs = [q[0], q[2], q[4], q[6]].map(X)
      const ys = [q[1], q[3], q[5], q[7]].map(Y)
      return [Math.max(0, Math.min(...xs)), Math.max(0, Math.min(...ys)),
        Math.min(1, Math.max(...xs)), Math.min(1, Math.max(...ys))]
    })
    return boxes.every(([l, t, r, b]) => l < r && t < b) ? boxes : null
  } finally {
    text.destroy()
  }
}

function locate(document, count, pages, passage, wholeLine = false) {
  const needle = normalize(passage)
  if (needle.length < 12 || needle.length > 2048 || needle.includes('\uFFFD')) return
  if (!pages.length && count > MAX_PAGES_TO_LOCATE) return
  const candidates = pages.length ? pages : Array.from({ length: count }, (_, i) => i)
  if (candidates.length > MAX_PAGES_TO_LOCATE) return
  let result
  for (const index of candidates) {
    const page = document.loadPage(index)
    try {
      const boxes = textBoxes(page, needle, wholeLine)
      if (!boxes || (boxes.length && result)) return
      if (boxes.length) result = { index, boxes }
    } finally {
      page.destroy()
    }
  }
  return result
}

// Only native PDF text on the displayed page. No OCR guesses or off-page text.
function pageLines(page, x, y, w, h) {
  const lines = []
  let count = 0, line, text
  try {
    text = page.toStructuredText()
    text.walk({
      beginLine(bbox, mode, direction) {
        line = undefined
        if (mode !== 0 || direction[0] < 0.995 || lines.length >= 2048) return
        const bounds = [(bbox[0]-x)/w, (bbox[1]-y)/h, (bbox[2]-x)/w, (bbox[3]-y)/h]
        if (bounds.every(n => n >= 0 && n <= 1) && bounds[2] > bounds[0] && bounds[3] > bounds[1]) {
          line = { bounds, text: '' }
        }
      },
      onChar(c) {
        if (!line) return
        count += c.length
        if (count > MAX_PAGE_CHARS || line.text.length > 4096) line = undefined
        else line.text += c
      },
      endLine() {
        if (line?.text.trim()) lines.push(line)
        line = undefined
      },
    })
    return lines
  } catch { return [] }
  finally { text?.destroy() }
}

function render(document, { page: requested, pages, passage, blocks, mayBeHeading }) {
  const count = document.countPages()
  if (document.needsPassword() || count < 1 || pages.some(p => p >= count) || requested >= count) return
  // With no stored page metadata, highlight only a unique full passage across the whole document.
  const exact = locate(document, count, pages, passage)
  // A literal heading marker wins. Otherwise only accept the complete line
  // in the original, once across all pages, including checks for partial matches.
  const found = exact ?? (mayBeHeading && !pages.length && passage.startsWith('## ')
    ? locate(document, count, pages, passage.slice(3), true) : undefined)
  const index = requested ?? found?.index ?? pages[0] ?? 0
  const match = found?.index === index ? (exact ? 'text' : 'heading')
    : pages.includes(index) ? (blocks.length ? 'block' : 'page') : 'none'
  const boxes = found?.index === index ? found.boxes : match === 'block' ? blocks : []
  const page = document.loadPage(index)
  try {
    const [x0, y0, x1, y1] = page.getBounds()
    const w = x1 - x0, h = y1 - y0
    if (![x0, y0, x1, y1].every(n => Number.isFinite(n) && Math.abs(n) <= 1_000_000)
      || w < 1 || h < 1) return
    const scale = Math.min(3, MAX_EDGE / Math.max(w, h))
    const pixmap = page.toPixmap(mupdf.Matrix.scale(scale, scale), mupdf.ColorSpace.DeviceRGB, false)
    try {
      const png = pixmap.asPNG()
      if (png.byteLength > 7 * 1024 * 1024) return
      return { count, page: index, match, boxes, png, lines: pageLines(page, x0, y0, w, h) }
    } finally {
      pixmap.destroy()
    }
  } finally {
    page.destroy()
  }
}

process.once('message', data => {
  let result
  try {
    const document = mupdf.Document.openDocument(data.bytes, 'application/pdf')
    try { result = render(document, data) }
    finally { document.destroy() }
  } catch {
    // Do not return diagnostics containing private source material.
  }
  if (process.connected) process.send(result ?? null, () => { if (process.connected) process.disconnect() })
})
