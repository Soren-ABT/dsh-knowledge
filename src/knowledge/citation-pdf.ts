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

function quotePattern(text: string): RegExp | undefined {
  const words = normalized(text).split(' ').filter(word => word.length > 0)
  if (words.length === 0) return undefined
  const escaped = words.slice(0, 240).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  return new RegExp(escaped.join('\\s+'), 'gi')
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
let activeRenders = 0
const renderWaiters: Array<() => void> = []
const MAX_RENDER_WAITERS = 8

async function acquireRenderSlot(): Promise<void> {
  // Cap concurrent page rasterization: each large page holds a substantial
  // RGB buffer, and several sidebar tabs can request images at once. A woken
  // waiter receives the slot from release() rather than incrementing again,
  // so the cap cannot leak to 3 during hand-off.
  if (activeRenders < 2) { activeRenders += 1; return }
  if (renderWaiters.length >= MAX_RENDER_WAITERS) {
    throw new Error(`too many page renders queued (${MAX_RENDER_WAITERS}); try again when a page finishes`)
  }
  await new Promise<void>(resolve => { renderWaiters.push(resolve) })
}

function releaseRenderSlot(): void {
  const next = renderWaiters.shift()
  if (next !== undefined) next()
  else activeRenders = Math.max(0, activeRenders - 1)
}

export async function renderPdfPage(bytes: Uint8Array, pageIndex: number): Promise<PdfPageImage> {
  await acquireRenderSlot()
  try {
    return await renderPdfPageUnlocked(bytes, pageIndex)
  } finally {
    releaseRenderSlot()
  }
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

function rectForLines(lines: readonly PdfTextLine[], bounds: { x: number; y: number; w: number; h: number }): CitationRect | undefined {
  if (lines.length === 0) return undefined
  const x0 = Math.min(...lines.map(line => line.x))
  const y0 = Math.min(...lines.map(line => line.y))
  const x1 = Math.max(...lines.map(line => line.x + line.w))
  const y1 = Math.max(...lines.map(line => line.y + line.h))
  if (bounds.w <= 0 || bounds.h <= 0) return undefined
  return {
    x: Math.max(0, (x0 - bounds.x) / bounds.w),
    y: Math.max(0, (y0 - bounds.y) / bounds.h),
    w: Math.max(0, Math.min(1, (x1 - x0) / bounds.w)),
    h: Math.max(0, Math.min(1, (y1 - y0) / bounds.h)),
  }
}

export interface CitationMatch {
  readonly kind: 'match' | 'no-match' | 'scan'
  readonly boxes: readonly CitationRect[]
  readonly reason?: string
}

/** Match a chunk's text against one page's lines. Pure and view-time only. */
export function matchCitation(page: PdfPageText, chunkText: string | undefined): CitationMatch {
  if (page.lines.length === 0) {
    return { kind: 'scan', boxes: [], reason: 'This page has no text layer, so only the page image can be shown. Use the Markdown view for the extracted text.' }
  }
  if (chunkText === undefined || chunkText.trim().length === 0) {
    return { kind: 'no-match', boxes: [], reason: 'No cited chunk was supplied; showing the requested page.' }
  }

  const bounds = { x: 0, y: 0, w: page.width, h: page.height }
  const pageText = page.lines.map(line => line.text).join('\n')
  const pattern = quotePattern(chunkText)
  const direct = pattern === undefined ? null : pattern.exec(pageText)
  if (direct !== null) {
    const start = direct.index
    const end = start + direct[0].length
    let offset = 0
    const matched: PdfTextLine[] = []
    for (const line of page.lines) {
      const lineEnd = offset + line.text.length
      if (lineEnd >= start && offset <= end) matched.push(line)
      offset = lineEnd + 1
    }
    const rect = rectForLines(matched, bounds)
    if (rect !== undefined) return { kind: 'match', boxes: [rect] }
  }

  // Fallback: the longest run of consecutive page lines that appears inside
  // the chunk. PDF line breaks and hyphenation differ from the stored chunk,
  // so exact whole-chunk matching is not reliable.
  const wanted = normalized(chunkText)
  let best: { lines: PdfTextLine[]; length: number } | undefined
  for (let start = 0; start < page.lines.length; start += 1) {
    let joined = ''
    for (let end = start; end < Math.min(page.lines.length, start + 24); end += 1) {
      joined = joined.length === 0 ? page.lines[end]!.text : `${joined} ${page.lines[end]!.text}`
      const normalizedRun = normalized(joined)
      if (normalizedRun.length < 12) continue
      if (wanted.includes(normalizedRun) && (best === undefined || normalizedRun.length > best.length)) {
        best = { lines: page.lines.slice(start, end + 1), length: normalizedRun.length }
      }
    }
  }
  if (best !== undefined) {
    const rect = rectForLines(best.lines, bounds)
    if (rect !== undefined) return { kind: 'match', boxes: [rect] }
  }
  return { kind: 'no-match', boxes: [], reason: 'The cited passage could not be located on this page; showing the page without a highlight. Use the Markdown view for exact lines.' }
}

/** True when the raw bytes are a PDF (the only format the page viewer renders). */
export function isPdfBytes(bytes: Uint8Array): boolean {
  return bytes.length >= 5
    && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46
}
