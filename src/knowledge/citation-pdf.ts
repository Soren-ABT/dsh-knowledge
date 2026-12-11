import { hasPdfHeader } from './pdf-signature.mjs'
import { chooseOccurrence, occurrenceContextScore, inRegion, type CitationEvidence } from './citation-occurrence.js'
import { Capacity } from './shared-work.js'
/**
 * PDF page rendering and citation-box matching for the original-document
 * viewer. Runs at view time only: ingestion never calls this module, so the
 * import pipeline keeps its throughput.
 * @module dsh-knowledge/citation-pdf
 */

export interface CitationRect {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface PdfTextLine {
  readonly text: string
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface PdfPageText {
  readonly width: number
  readonly height: number
  readonly lines: readonly PdfTextLine[]
  readonly text: string
}

export interface PdfPageImage {
  readonly width: number
  readonly height: number
  readonly png: Uint8Array
  readonly pageCount: number
}

/* mupdf is ESM with top-level await, so it must be imported dynamically. The
 * package has no bundled TypeScript types here, hence the narrow local shapes. */
type MupdfModule = {
  Document: { openDocument(bytes: Uint8Array, magic: string): MupdfDocument }
  Matrix: { scale(x: number, y: number): unknown }
  ColorSpace: { DeviceRGB: unknown }
}
type MupdfDocument = {
  countPages(): number
  loadPage(index: number): MupdfPage
  destroy?(): void
}
type MupdfPage = {
  getBounds(): number[] | { x: number; y: number; w: number; h: number }
  toStructuredText(options: string): { asJSON(): string; destroy?(): void }
  toPixmap(matrix: unknown, colorspace: unknown, alpha: boolean): { getWidth(): number; getHeight(): number; asPNG(): Uint8Array; destroy?(): void }
  destroy?(): void
}

let modulePromise: Promise<MupdfModule> | undefined
function mupdf(): Promise<MupdfModule> {
  modulePromise ??= import('mupdf') as unknown as Promise<MupdfModule>
  return modulePromise
}

function normalized(text: string): string {
  return text.normalize('NFKC').replace(/\s+/g, ' ').trim().toLowerCase()
}

function boundsOf(page: MupdfPage): { x: number; y: number; w: number; h: number } {
  const raw = page.getBounds()
  if (Array.isArray(raw)) {
    const [x0, y0, x1, y1] = raw
    return { x: x0 ?? 0, y: y0 ?? 0, w: (x1 ?? 0) - (x0 ?? 0), h: (y1 ?? 0) - (y0 ?? 0) }
  }
  return { x: raw.x, y: raw.y, w: raw.w, h: raw.h }
}

function linesOf(page: MupdfPage): PdfTextLine[] {
  const structured = page.toStructuredText('preserve-whitespace')
  let json: string
  try { json = structured.asJSON() } finally { structured.destroy?.() }
  const parsed = JSON.parse(json) as {
    blocks?: Array<{ lines?: Array<{ text?: string; bbox?: { x: number; y: number; w: number; h: number } }> }>
  }
  const lines: PdfTextLine[] = []
  for (const block of parsed.blocks ?? []) {
    for (const line of block.lines ?? []) {
      const text = line.text ?? ''
      const bbox = line.bbox
      if (text.length === 0 || bbox === undefined) continue
      lines.push({ text, x: bbox.x, y: bbox.y, w: bbox.w, h: bbox.h })
    }
  }
  return lines
}

/** True when a zero-based page index names a page this document has. */
export function validPageIndex(pageIndex: number, pageCount: number): boolean {
  return Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < pageCount
}

/** Page count without rasterizing or extracting text. */
export async function pdfPageCount(bytes: Uint8Array): Promise<number> {
  const lib = await mupdf()
  const doc = lib.Document.openDocument(bytes, 'application/pdf')
  try {
    return doc.countPages()
  } finally {
    doc.destroy?.()
  }
}

/** Read one page's text layer without rasterizing it. */
export async function readPdfPageText(bytes: Uint8Array, pageIndex: number): Promise<PdfPageText & { pageCount: number }> {
  const lib = await mupdf()
  let doc: ReturnType<typeof lib.Document.openDocument> | undefined
  let page: ReturnType<NonNullable<typeof doc>['loadPage']> | undefined
  try {
    doc = lib.Document.openDocument(bytes, 'application/pdf')
    const pageCount = doc.countPages()
    const index = Math.max(0, Math.min(pageCount - 1, pageIndex))
    page = doc.loadPage(index)
    const bounds = boundsOf(page)
    // Structured-text boxes are in page space; translate to the page's own
    // origin so the renderer (which crops to that origin) and the overlay use
    // one coordinate system.
    const lines = linesOf(page).map(line => ({
      ...line,
      x: line.x - bounds.x,
      y: line.y - bounds.y,
    }))
    return { width: bounds.w, height: bounds.h, lines, text: lines.map(line => line.text).join('\n'), pageCount }
  } finally {
    page?.destroy?.()
    doc?.destroy?.()
  }
}

/** Read several pages from one parsed document (one open per request). */
export async function readPdfPagesText(bytes: Uint8Array, pages: readonly number[]): Promise<Array<(PdfPageText & { pageCount: number }) | undefined>> {
  const lib = await mupdf()
  let doc: ReturnType<typeof lib.Document.openDocument> | undefined
  const results: Array<(PdfPageText & { pageCount: number }) | undefined> = []
  try {
    try {
      doc = lib.Document.openDocument(bytes, 'application/pdf')
    } catch {
      return pages.map(() => undefined)
    }
    const pageCount = doc.countPages()
    for (const requested of pages) {
      const index = Math.max(0, Math.min(pageCount - 1, requested))
      let page: ReturnType<NonNullable<typeof doc>['loadPage']> | undefined
      try {
        page = doc.loadPage(index)
        const bounds = boundsOf(page)
        const lines = linesOf(page).map(line => ({ ...line, x: line.x - bounds.x, y: line.y - bounds.y }))
        results.push({ width: bounds.w, height: bounds.h, lines, text: lines.map(line => line.text).join('\n'), pageCount })
      } catch {
        // One corrupt page must not abandon the rest of the scan.
        results.push(undefined)
      } finally {
        page?.destroy?.()
      }
    }
    return results
  } finally {
    doc?.destroy?.()
  }
}

/** Render one page at 1.5x for the sidebar image. */
const renderSlots = new Capacity(2, 8, () => new Error('too many page renders queued (8); try again when a page finishes'))

export async function renderPdfPage(bytes: Uint8Array, pageIndex: number, signal?: AbortSignal): Promise<PdfPageImage> {
  const release = await renderSlots.acquire(1, signal)
  try {
    signal?.throwIfAborted()
    return await renderPdfPageUnlocked(bytes, pageIndex)
  } finally { release() }
}

const MAX_PAGE_PIXELS = 12_000_000
const MAX_PAGE_EDGE = 16_384

/** Allow for device-space rounding at both ends of a translated MediaBox. */
export function citationRasterScale(w: number, h: number): number {
  if (![w, h].every(n => n > 0 && Number.isFinite(n))) throw new Error('Invalid PDF page bounds')
  let scale = Math.min(1.5, (MAX_PAGE_EDGE - 2) / Math.max(w, h), Math.sqrt(MAX_PAGE_PIXELS / w / h))
  if (!(scale > 0)) throw new Error('PDF page bounds exceed raster limits')
  while ((Math.ceil(w * scale) + 1) * (Math.ceil(h * scale) + 1) > MAX_PAGE_PIXELS) scale *= 0.999
  return scale
}

async function renderPdfPageUnlocked(bytes: Uint8Array, pageIndex: number): Promise<PdfPageImage> {
  const lib = await mupdf()
  let doc: ReturnType<typeof lib.Document.openDocument> | undefined
  let page: ReturnType<NonNullable<typeof doc>['loadPage']> | undefined
  try {
    doc = lib.Document.openDocument(bytes, 'application/pdf')
    const pageCount = doc.countPages()
    const index = Math.max(0, Math.min(pageCount - 1, pageIndex))
    page = doc.loadPage(index)
    const bounds = boundsOf(page)
    const scale = citationRasterScale(bounds.w, bounds.h)
    const pixmap = page.toPixmap(lib.Matrix.scale(scale, scale), lib.ColorSpace.DeviceRGB, false)
    try {
      const width = pixmap.getWidth(), height = pixmap.getHeight()
      if (width < 1 || height < 1 || Math.max(width, height) > MAX_PAGE_EDGE || width * height > MAX_PAGE_PIXELS) {
        throw new Error('PDF raster dimensions exceed limits')
      }
      return { width, height, png: pixmap.asPNG(), pageCount }
    } finally {
      pixmap.destroy?.()
    }
  } finally {
    page?.destroy?.()
    doc?.destroy?.()
  }
}

function lineRect(line: PdfTextLine, page: PdfPageText): CitationRect | undefined {
  const x = Math.max(0, line.x / page.width), y = Math.max(0, line.y / page.height)
  const w = Math.min(1, (line.x + line.w) / page.width) - x
  const h = Math.min(1, (line.y + line.h) / page.height) - y
  return w > 0 && h > 0 ? { x, y, w, h } : undefined
}

export interface CitationMatch {
  readonly kind: 'match' | 'no-match' | 'scan'
  readonly boxes: readonly CitationRect[]
  readonly reason?: string
  readonly ambiguous?: boolean
  readonly rank?: number
}

export function matchCitation(page: PdfPageText, chunkText: string | undefined, evidence: CitationEvidence = {}): CitationMatch {
  if (!page.lines.length) return { kind: 'scan', boxes: [], reason: 'This page has no text layer. Use the extracted text for a transcript.' }
  const wanted = normalized(chunkText ?? '')
  if (!wanted) return { kind: 'no-match', boxes: [], reason: 'No cited chunk was supplied.' }
  const lines: Array<{ start: number; end: number; text: string; rect?: CitationRect }> = []
  let at = 0
  for (const l of page.lines) {
    const text = normalized(l.text)
    if (!text) continue
    lines.push({ start: at, end: at + text.length, text, rect: lineRect(l, page) })
    at += text.length + 1
  }
  const pageText = lines.map(l => l.text).join(' ')
  const matches: Array<{ start: number; end: number }> = []
  for (let pos = pageText.indexOf(wanted); pos >= 0 && matches.length <= 128; pos = pageText.indexOf(wanted, pos + 1))
    matches.push({ start: pos, end: pos + wanted.length })
  if (!matches.length && !evidence.explicit) {
    // Preserve line-level evidence when ingestion and PDF line wrapping differ.
    let length = 0
    for (let i = 0; i < lines.length; i++) {
      const start = lines[i]!.start
      for (let j = i; j < Math.min(lines.length, i + 24); j++) {
        const end = lines[j]!.end, size = end - start
        if (size > wanted.length) break
        const run = pageText.slice(start, end)
        if (!wanted.includes(run)) break
        if (size < 12 || size < length) continue
        if (size > length) { matches.length = 0; length = size }
        if (matches.length <= 128) matches.push({ start, end })
      }
    }
  }
  if (matches.length) {
    // Binary search the first intersecting line to avoid rescanning the page
    // for each repeated occurrence.
    const boxesAt = (range: { start: number; end: number }) => {
      let lo = 0, hi = lines.length
      while (lo < hi) { const mid = (lo + hi) >>> 1; if (lines[mid]!.end <= range.start) lo = mid + 1; else hi = mid }
      const boxes: CitationRect[] = []
      for (let i = lo; i < lines.length && lines[i]!.start < range.end; i++) if (lines[i]!.rect) boxes.push(lines[i]!.rect!)
      return boxes
    }
    const pick = matches.length > 128 ? undefined : chooseOccurrence(pageText, normalized(evidence.context ?? ''), matches.map(m => ({
      ...m, inside: !!evidence.regions?.length && boxesAt(m).some(box => inRegion(box, evidence.regions)),
    })))
    if (pick === undefined) return { kind: 'no-match', boxes: [], ambiguous: true, reason: 'The passage occurs more than once here. Its exact location could not be verified.' }
    const boxes = boxesAt(matches[pick]!)
    if (boxes.length) {
      const { start, end } = matches[pick]!
      return { kind: 'match', boxes, ...(evidence.rankPages ? {
        rank: (end - start) * 512 + occurrenceContextScore(pageText, normalized(evidence.context ?? ''), start, end),
      } : {}) }
    }
  }
  return { kind: 'no-match', boxes: [], reason: 'The cited passage could not be located on this page. Use the extracted text to inspect it.' }
}

/** A legacy chunk without a recorded page needs a unique winner across the
 * document. Unreadable pages, equal candidates and incomplete scans cannot
 * establish its location. Never OCR hundreds of pages on a citation click. */
export async function legacyCitationPage(
  first: PdfPageText & { pageCount: number }, requested: number, wanted: string, context: string, explicit: boolean,
  load: (pages: readonly number[]) => Promise<Array<PdfPageText | undefined>>, signal?: AbortSignal,
): Promise<{ page: number; text: PdfPageText; boxes: readonly CitationRect[] } | undefined> {
  if (first.pageCount > 200) return undefined
  const deadline = performance.now() + 4000
  let best: { page: number; text: PdfPageText; boxes: readonly CitationRect[] } | undefined
  let rank = -1, tied = false
  for (let start = 0; start < first.pageCount; start += 8) {
    signal?.throwIfAborted()
    if (performance.now() >= deadline) return undefined
    const indices = Array.from({ length: Math.min(8, first.pageCount - start) }, (_, i) => i + start)
    const other = indices.filter(i => i !== requested)
    const texts = other.length ? await load(other) : []
    let next = 0
    for (const page of indices) {
      const text = page === requested ? first : texts[next++]
      if (!text) return undefined
      const match = matchCitation(text, wanted, { explicit, context, rankPages: true })
      if (match.ambiguous || match.kind === 'scan') return undefined
      if (match.kind !== 'match' || match.rank === undefined) continue
      if (match.rank > rank) { rank = match.rank; best = { page, text, boxes: match.boxes }; tied = false }
      else if (match.rank === rank) tied = true
    }
    if (start + 8 < first.pageCount) await new Promise<void>(resolve => setImmediate(resolve))
  }
  signal?.throwIfAborted()
  return !tied && performance.now() < deadline ? best : undefined
}

/** True when the raw bytes are a PDF (the only format the page viewer renders). */
export function isPdfBytes(bytes: Uint8Array): boolean {
  return hasPdfHeader(bytes)
}
