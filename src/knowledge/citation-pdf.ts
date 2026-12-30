import { citationReasons } from './citations.js'
import { completeCitationRange, foldCitationWhitespace, joinCitationRows, normalizeCitationGlyphs } from '../../shared/quantity-boundaries.mjs'
import { hasPdfHeader } from './pdf-signature.mjs'
import { chooseOccurrence, occurrenceContextScore, inRegion, type CitationEvidence } from './citation-occurrence.js'
import { PdfViewWorkers } from './pdf-view-workers.js'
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
  /** Signed vertical drop over the width, as a fraction of h. OCR only. */
  readonly tilt?: number
}

export interface PdfTextLine {
  /** x0, y0, x1, y1 for each UTF-16 position, in page coordinates. */
  readonly glyphs?: Float32Array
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

const standalone = new PdfViewWorkers()

/** True when a zero-based page index names a page this document has. */
export function validPageIndex(pageIndex: number, pageCount: number): boolean {
  return Number.isInteger(pageIndex) && pageIndex >= 0 && pageIndex < pageCount
}

export function pdfPageCount(bytes: Uint8Array, signal?: AbortSignal, workers = standalone): Promise<number> {
  return workers.run('count', bytes, [], signal)
}
export function readPdfPageText(bytes: Uint8Array, page: number, signal?: AbortSignal, workers = standalone): Promise<PdfPageText & { pageCount: number }> {
  return workers.run('text', bytes, [page], signal)
}
export function readPdfPagesText(bytes: Uint8Array, pages: readonly number[], signal?: AbortSignal, workers = standalone): Promise<Array<(PdfPageText & { pageCount: number }) | undefined>> {
  return workers.run('texts', bytes, pages, signal)
}
export function renderPdfPage(bytes: Uint8Array, page: number, signal?: AbortSignal, workers = standalone): Promise<PdfPageImage> {
  return workers.run('render', bytes, [page], signal)
}

function lineRect(line: CitationRect, page: PdfPageText): CitationRect | undefined {
  const x = Math.max(0, line.x / page.width), y = Math.max(0, line.y / page.height)
  const w = Math.min(1, (line.x + line.w) / page.width) - x
  const h = Math.min(1, (line.y + line.h) / page.height) - y
  return w > 0 && h > 0 ? { x, y, w, h } : undefined
}

function normalizedLine(text: string): string {
  return foldCitationWhitespace(normalizeCitationGlyphs(text)).trim()
}

function isVerticalLine(line: PdfTextLine): boolean {
  return line.h > line.w * 1.5 && normalizedLine(line.text).length >= 2
}

// OCR text layers can have taller glyph boxes than the spacing between
// rows. Share the overlap with the neighboring row so its commas and descenders
// are not highlighted. Support both horizontal lines and 90°/270° vertical lines.
function separateRows(box: CitationRect, lines: PageLine[], index: number, page: PdfPageText): CitationRect {
  const vertical = isVerticalLine(lines[index]!.line)
  let inset = 0
  let insetLeft = 0
  let insetRight = 0
  // A printed row can be composed of several runs. Keep the work bounded
  // on pages containing thousands of cells or repeated search matches.
  for (let i = index - 1; i >= 0 && i >= index - 8; i--) {
    if (isVerticalLine(lines[i]!.line) !== vertical) continue
    const previous = lineRect(lines[i]!.line, page)
    if (!previous) continue
    if (vertical) {
      if (previous.y >= box.y + box.h || previous.y + previous.h <= box.y) continue
      if (previous.x < box.x) {
        const overlap = previous.x + previous.w - box.x
        if (overlap > 0 && overlap < Math.min(previous.w, box.w) / 2) insetLeft = Math.max(insetLeft, overlap / 2)
      } else {
        const overlap = box.x + box.w - previous.x
        if (overlap > 0 && overlap < Math.min(previous.w, box.w) / 2) insetRight = Math.max(insetRight, overlap / 2)
      }
      continue
    }
    if (previous.y >= box.y || previous.x >= box.x + box.w || previous.x + previous.w <= box.x) continue
    const overlap = previous.y + previous.h - box.y
    if (overlap > 0 && overlap < Math.min(previous.h, box.h) / 2) inset = Math.max(inset, overlap / 2)
  }
  if (vertical) {
    if (!insetLeft && !insetRight) return box
    return { ...box, x: box.x + insetLeft, w: Math.max(0, box.w - insetLeft - insetRight) }
  }
  if (!inset) return box
  return { ...box, y: box.y + inset, h: box.h - inset }
}

// A citation often ends halfway across a printed line. Compute its union
// from the real character quads, never by assuming a fixed font width.
function clippedRect(line: PdfTextLine, page: PdfPageText, start: number, end: number): CitationRect | undefined {
  const glyphs = line.glyphs
  if (!glyphs) return lineRect(line, page)
  let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
  let offset = 0
  for (const word of line.text.matchAll(/\S+/gu)) {
    // Compatibility characters such as spacing accents can introduce
    // extra spaces. Count the same folded gaps used to locate the quote.
    const raw = word[0], normalized = normalizedLine(raw)
    if (!normalized) continue
    const from = Math.max(0, start - offset), to = Math.min(normalized.length, end - offset)
    if (from < to) {
      // Ligatures and combining marks can change the normalized length.
      // In this case keep the complete intersecting word.
      const same = raw === normalized
      const first = word.index! + (same ? from : 0)
      const last = word.index! + (same ? to : raw.length)
      for (let i = first * 4; i < last * 4; i += 4) {
        left = Math.min(left, glyphs[i]!)
        top = Math.min(top, glyphs[i + 1]!)
        right = Math.max(right, glyphs[i + 2]!)
        bottom = Math.max(bottom, glyphs[i + 3]!)
      }
    }
    offset += normalized.length + 1
    if (offset >= end) break
  }
  return lineRect({ x: left, y: top, w: right - left, h: bottom - top }, page)
}

export interface CitationMatch {
  readonly kind: 'match' | 'no-match' | 'scan'
  readonly boxes: readonly CitationRect[]
  readonly reason?: string
  readonly ambiguous?: boolean
  readonly rank?: number
}

type PageLine = { start: number; end: number; line: PdfTextLine }

// Edited PDFs can paint a replacement label over an older copy elsewhere
// in the text stream. Even a unique multi-line quote then selects unrelated
// characters on the page. Ignore coincident overprints used for bold text.
function shiftedOverprint(lines: PageLine[], text: string, range: { start: number; end: number }) {
  const selected = new Map<string, PdfTextLine[]>()
  for (const { start, end, line } of lines) {
    if (end <= range.start || start >= range.end || end - start < 4) continue
    const key = text.slice(start, end)
    const group = selected.get(key) ?? []
    group.push(line)
    selected.set(key, group)
  }
  if (!selected.size) return false
  for (const { start, end, line: b } of lines) {
    if (end > range.start && start < range.end) continue
    const same = selected.get(text.slice(start, end))
    if (!same) continue
    for (const a of same) {
      const width = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)
      const height = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y)
      if (width <= 0 || height <= 0 || width * height < Math.min(a.w * a.h, b.w * b.h) / 2) continue
      if (Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y)) > Math.min(a.h, b.h) / 4) return true
    }
  }
  return false
}

export function matchCitation(page: PdfPageText, chunkText: string | undefined, evidence: CitationEvidence = {}): CitationMatch {
  if (!page.lines.length) return { kind: 'scan', boxes: [], reason: citationReasons.citationScan }
  // Explicit evidence is case-sensitive (e.g. mW and MW). Keep
  // case-insensitive lookup for ordinary chunk fallback.
  const normalized = (text: string) => {
    const value = normalizedLine(text)
    return evidence.explicit ? value : value.toLowerCase()
  }
  const wanted = normalized(chunkText ?? '')
  if (!wanted) return { kind: 'no-match', boxes: [], reason: citationReasons.citationChunk }
  const lines: PageLine[] = []
  let at = 0
  let previous: PdfTextLine | undefined
  const parts: string[] = []
  for (const l of page.lines) {
    const text = normalized(l.text)
    if (!text) continue
    if (previous) {
      // Native extractors may split a single printed row into several runs.
      // Handle 90°/270° rotated vertical runs (stacked along x) separately from
      // horizontal runs (stacked along y).
      const vertical = isVerticalLine(previous) && isVerticalLine(l)
      const overlap = vertical
        ? Math.min(previous.x + previous.w, l.x + l.w) - Math.max(previous.x, l.x)
        : Math.min(previous.y + previous.h, l.y + l.h) - Math.max(previous.y, l.y)
      const gap = vertical
        ? Math.max(l.y - previous.y - previous.h, previous.y - l.y - l.h)
        : Math.max(l.x - previous.x - previous.w, previous.x - l.x - l.w)
      const thicknessMin = vertical ? Math.min(previous.w, l.w) : Math.min(previous.h, l.h)
      const thicknessMax = vertical ? Math.max(previous.w, l.w) : Math.max(previous.h, l.h)
      const sameRow = overlap > thicknessMin / 2
      parts.push(sameRow && gap <= 1.5 * thicknessMax ? ' ' : '\n')
    }
    parts.push(text)
    previous = l
    lines.push({ start: at, end: at + text.length, line: l })
    at += text.length + 1
  }
  const pageText = joinCitationRows(parts.join(''))
  const matches: Array<{ start: number; end: number }> = []
  for (let pos = pageText.indexOf(wanted); pos >= 0 && matches.length <= 128; pos = pageText.indexOf(wanted, pos + 1)) {
    if (!evidence.explicit || completeCitationRange(pageText, pos, pos + wanted.length)) {
      matches.push({ start: pos, end: pos + wanted.length })
    }
  }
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
      for (let i = lo; i < lines.length && lines[i]!.start < range.end; i++) {
        const { line, start, end } = lines[i]!
        const rect = evidence.explicit && (range.start > start || range.end < end)
          ? clippedRect(line, page, range.start - start, range.end - start) : lineRect(line, page)
        if (rect) boxes.push(evidence.explicit && line.glyphs ? separateRows(rect, lines, i, page) : rect)
      }
      return boxes
    }
    // A native header or footer can repeat a quote in a scanned body.
    // Leave OCR eligible when no native occurrence is in the cited block.
    const eligible = evidence.regions?.length && matches.length <= 128
      ? matches.filter(m => boxesAt(m).some(box => inRegion(box, evidence.regions))) : matches
    if (!eligible.length) return { kind: 'no-match', boxes: [], reason: citationReasons.citationRegion }
    const pick = eligible.length > 128 ? undefined : chooseOccurrence(pageText, normalized(evidence.context ?? ''), eligible)
    if (pick === undefined || (evidence.explicit && shiftedOverprint(lines, pageText, eligible[pick]!))) {
      return { kind: 'no-match', boxes: [], ambiguous: true, reason: citationReasons.citationMultiple }
    }
    const boxes = boxesAt(eligible[pick]!)
    if (boxes.length) {
      const { start, end } = eligible[pick]!
      return { kind: 'match', boxes, ...(evidence.rankPages ? {
        rank: (end - start) * 512 + occurrenceContextScore(pageText, normalized(evidence.context ?? ''), start, end),
      } : {}) }
    }
  }
  return { kind: 'no-match', boxes: [], reason: citationReasons.citationCheck }
}

/** A legacy chunk without a recorded page needs a unique winner across the
 * document. Unreadable pages, equal candidates and incomplete scans cannot
 * establish its location. Never OCR hundreds of pages on a citation click. */
export async function legacyCitationPage(
  first: PdfPageText & { pageCount: number }, requested: number, wanted: string, context: string, explicit: boolean,
  load: (pages: readonly number[], scan: AbortSignal) => Promise<Array<PdfPageText | undefined>>, signal?: AbortSignal,
): Promise<{ page: number; text: PdfPageText; boxes: readonly CitationRect[] } | undefined> {
  if (first.pageCount > 200) return undefined
  const deadline = performance.now() + 4000
  const timeout = AbortSignal.timeout(4000)
  const scan = signal ? AbortSignal.any([signal, timeout]) : timeout
  let best: { page: number; text: PdfPageText; boxes: readonly CitationRect[] } | undefined
  let rank = -1, tied = false
  for (let start = 0; start < first.pageCount; start += 8) {
    signal?.throwIfAborted()
    if (performance.now() >= deadline) return undefined
    const indices = Array.from({ length: Math.min(8, first.pageCount - start) }, (_, i) => i + start)
    const other = indices.filter(i => i !== requested)
    let texts: Array<PdfPageText | undefined>
    try {
      texts = other.length ? await load(other, scan) : []
    } catch (error) {
      signal?.throwIfAborted()
      if (timeout.aborted) return undefined
      throw error
    }
    let next = 0
    for (const page of indices) {
      signal?.throwIfAborted()
      if (timeout.aborted || performance.now() >= deadline) return undefined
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
