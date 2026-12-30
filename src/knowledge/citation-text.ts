import { completeCitationRange, foldCitationWhitespace as folded } from '../../shared/quantity-boundaries.mjs'
import { logicalSections, normalizeSeparator } from './chunk.js'
import { excerptRange } from './citations.js'
import { lineBreaks } from './line-breaks.mjs'
import { isSyntaxOnlyBlock, matchHeading, nextFence, type MarkdownFence } from './markdown-fence.js'
import type { DocumentSourceSpan, ParsedDocument } from './processing-types.js'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'

/** Absolute UTF-16 offsets in the stored source, never offsets into HTML. */
export interface TextRange { start: number; end: number }
export type CitationOriginal = { kind: 'html-file' } |
  { kind: 'web'; webUrl?: string; format?: 'html' | 'markdown'; text?: string }
export interface CitationTextWindow extends TextRange {
  publication?: string
  isWeb?: boolean
  webUrl?: string
  /** First mapped character on a requested page, without claiming a passage match. */
  pageOffset?: number
  /** Offsets are relative to a legacy passage view when the original is missing. */
  approximate?: true
  format?: 'text' | 'markdown'
  text: string
  line: number
  inFence?: boolean
  fence?: MarkdownFence
  partialFirst?: true
  partialLast?: true
  total: number
  revision: string
  title: string
  focus?: TextRange
}

// Only parse markup for sources that supply it. Literal PDF, OCR and Office
// lines may start with comparisons, negative quantities or list markers.
export function citationFormat(title: string, provider = 'builtin', mimeType?: string): 'text' | 'markdown' {
  if (provider === 'mineru' || provider === 'mineru-local') return 'markdown'
  const mime = mimeType?.split(';')[0]?.trim().toLowerCase()
  if (mime === 'text/markdown' || mime === 'text/x-markdown' || mime === 'text/html') return 'markdown'
  if (mime === 'application/pdf' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'text'
  return /\.(?:md|markdown|mdx|html?|epub|ppt|xls)$/i.test(title) ? 'markdown' : 'text'
}

const WIDTH = 64 * 1024

// Worksheet cell text already escapes embedded line breaks. In a matching
// copy only, give row breaks the same hard boundary as a column separator.
// All UTF-16 positions remain offsets into the original worksheet.
export function citationCells(text: string, fileName?: string): string {
  if (/\.xlsx(?:, p\. \d+)?$/iu.test(fileName ?? '')) return text.replace(/[\r\n\u2028\u2029]/gu, '\t')
  // Prose tabs wrap like spaces. Preserve numeric row separation and
  // one code unit per character so annotations still use source offsets.
  return text.includes('\t') ? text.replace(/\t/g, '\n') : text
}

export function exactCitationOffset(source: string, quote: string, from = 0): number {
  if (!quote) return -1
  for (let start = source.indexOf(quote, from); start >= 0; start = source.indexOf(quote, start + 1)) {
    if (completeCitationRange(source, start, start + quote.length)) return start
  }
  return -1
}

// Bound a headed passage to its actual Markdown section. The same words
// can appear under another heading when omitted markup interrupts a quote.
function headingBounds(text: string, heading: string, needle: string, separator?: string): TextRange | undefined {
  const delimiter = separator && normalizeSeparator(separator)
  const path: string[] = []
  let body: number | undefined
  let found: TextRange | undefined
  const finish = (end: number) => {
    if (body === undefined) return true
    const raw = text.slice(body, end).trimStart()
    const section = folded(raw).trimEnd()
    if (!section.includes(needle)) return true
    if (found) return false // repeated section title and passage
    const start = folded(text.slice(0, end - raw.length)).length
    found = { start, end: start + section.length }
    return true
  }
  for (const section of logicalSections(text, delimiter)) {
    if (section.code) continue
    for (const line of section.text.matchAll(/^[^\r\n]*/gm)) {
      const offset = section.start + line.index!
      const entry = matchHeading(offset ? line[0] : line[0].replace(/^\uFEFF/, ''))
      if (!entry) continue
      if (!finish(offset)) return undefined
      path.length = entry.level
      path[entry.level - 1] = entry.title
      body = path.filter(Boolean).join(' > ') === heading ? offset + line[0].length : undefined
    }
  }
  return finish(text.length) ? found : undefined
}

// Smart chunks can join paragraphs on either side of a thematic break.
// Mask only omitted syntax in a working copy. Original UTF-16 offsets,
// fenced examples and literal quotes must remain intact.
function maskDividers(text: string): string {
  let fence: MarkdownFence | undefined
  let start = 0
  const parts: string[] = []
  for (const line of text.matchAll(/^[^\r\n]*/gm)) {
    const at = line.index!
    const open = fence
    fence = nextFence(text, at, fence)
    if (open || fence || !line[0].trim() || !isSyntaxOnlyBlock(line[0])) continue
    parts.push(text.slice(start, at), ' '.repeat(line[0].length))
    start = at + line[0].length
  }
  return start ? parts.join('') + text.slice(start) : text
}

/** Recover the cited occurrence for old and new documents, including repeated
 * paragraphs and overlapping chunks. Never materialize sibling embeddings. */
export function locateCitationText(
  text: string, chunk: string, preceding: () => Iterable<string>, quote?: string, heading?: string, separator?: string,
): TextRange | undefined {
  const projected = text !== chunk && chunk.includes('\n') ? maskDividers(text) : text
  const range = locatePassage(projected, chunk, preceding, quote, heading, separator)
  if (range && quote?.trim() && projected !== text && folded(text.slice(range.start, range.end)) !== folded(quote).trim()) return undefined
  return range ?? (projected !== text && isLiteralMarkup(chunk)
    ? locatePassage(text, chunk, preceding, quote, heading, separator) : undefined)
}

function isLiteralMarkup(chunk: string): boolean {
  return chunk.split(/\r\n?|\n/).some(line => line.trim() && isSyntaxOnlyBlock(line))
}

function locatePassage(
  text: string, chunk: string, preceding: () => Iterable<string>, quote?: string, heading?: string, separator?: string,
): TextRange | undefined {
  const needle = folded(chunk).trim()
  if (!needle) return undefined
  const source = folded(text)
  const bounds = heading ? headingBounds(text, heading, needle, separator) : { start: 0, end: source.length }
  if (!bounds) return undefined
  const find = (from: number) => {
    const at = source.indexOf(needle, Math.max(from, bounds.start))
    return at + needle.length <= bounds.end ? at : -1
  }
  let at = find(0)
  if (at < 0) return undefined
  if (find(at + 1) >= 0) {
    // Starts and ends must both advance. Chunks may share a suffix/prefix,
    // but an occurrence entirely inside an earlier chunk is never the next one.
    let previousStart = -1
    let previousEnd = 0
    const nextStart = (value: string): number =>
      source.indexOf(value, Math.max(previousStart + 1, previousEnd - value.length + 1))
    for (const previous of preceding()) {
      const part = folded(previous).trim()
      if (!part) continue
      previousStart = nextStart(part)
      if (previousStart < 0) return undefined
      previousEnd = previousStart + part.length
    }
    at = find(Math.max(previousStart + 1, previousEnd - needle.length + 1))
    // Greedily matching the preceding windows proves only an earliest
    // possible offset. Repeated overlapping runs may have another valid one.
    if (at < 0 || find(at + 1) >= 0) return undefined
  }
  const exact = folded(quote ?? '').trim()
  const sub = exactCitationOffset(needle, exact)
  if (exact && (sub < 0 || exactCitationOffset(needle, exact, sub + 1) !== -1)) return undefined
  const start = at + Math.max(0, sub)
  const end = start + (sub < 0 ? needle.length : exact.length)
  if (exact && !completeCitationRange(source, start, end)) return undefined
  if (text.length === source.length) return { start, end }
  // Convert only two offsets back to the original text. A character-by-
  // character index array is disproportionately expensive on large sources.
  let left = start
  let right = end
  for (const run of text.matchAll(/\s{2,}/g)) {
    if (run.index >= right) break
    const extra = run[0].length - 1
    if (run.index < left) left += extra
    right += extra
  }
  return { start: left, end: right }
}

/** Rendered chat text can lose Markdown punctuation and link destinations.
 * Only a unique literal excerpt can narrow a verified chunk. An explicit
 * quote remains a hard requirement even if the DOM supplied a better hint. */
export function citationQuote(chunk: string | undefined, exact?: string, hint?: string, excerpt?: string): string | undefined {
  if (exact !== undefined) return exact.trim() ? exact : undefined
  if (chunk && excerpt) {
    const range = excerptRange(excerpt)
    if (range && range.end <= chunk.length) {
      const quote = chunk.slice(range.start, range.end)
      const located = locateCitationText(chunk, chunk, () => [], quote)
      if (located?.start === range.start && located.end === range.end) return quote
    }
  }
  return chunk && hint?.trim() && locateCitationText(chunk, chunk, () => [], hint) ? hint : undefined
}

// Split tables can repeat headers and wrappers. Translate verified pieces
// directly from their immutable block coordinates into document offsets.
export function locateMappedText(source: string, chunk: string, quote: string | undefined, revision: string,
  spans: readonly DocumentSourceSpan[], parsed: ParsedDocument, fileName?: string): TextRange | undefined {
  if (parsed.text !== source) return undefined
  const cells = citationCells(chunk, fileName)
  const wanted = locateCitationText(cells, cells, () => [], quote)
  if (!wanted) return undefined
  const blocks = new Map(parsed.blocks.map(block => [block.id, block]))
  const runs: Array<TextRange & { from: number; to: number; table: boolean }> = []
  for (const span of spans) {
    const start = Math.max(wanted.start, span.chunkStart), end = Math.min(wanted.end, span.chunkEnd)
    if (start >= end) continue
    const block = blocks.get(span.blockId)
    if (!block || span.revision !== revision || span.blockStart < 0 || span.blockEnd > block.text.length
      || span.blockEnd - span.blockStart !== span.chunkEnd - span.chunkStart) return undefined
    const from = block.textStart + span.blockStart + start - span.chunkStart, to = from + end - start
    if (source.slice(from, to) !== chunk.slice(start, end)) return undefined
    const last = runs.at(-1)
    if (last && start >= last.end && from >= last.to
      && folded(source.slice(last.to, from)) === folded(chunk.slice(last.end, start))) {
      last.end = end; last.to = to
    } else runs.push({ start, end, from, to, table: block.type === 'table' })
  }
  if (quote?.trim()) {
    const run = runs[0]
    return runs.length === 1 && run.start === wanted.start && run.end === wanted.end
      && completeCitationRange(citationCells(source, fileName), run.from, run.to) ? { start: run.from, end: run.to } : undefined
  }
  // For an unquoted continuation, center the body between its repeated
  // header and optional HTML footer. A single contiguous chunk keeps its range.
  const run = runs.length > 1 && runs[0].table ? runs[1] : runs[0]
  return run && { start: run.from, end: run.to }
}

function isLineStart(source: string, at: number): boolean {
  return !at || source[at - 1] === '\n' || (source[at - 1] === '\r' && source[at] !== '\n')
}

// Prefer a paragraph break, then a complete line, near the requested edge.
function windowEdge(source: string, from: number, to: number, first: boolean): number | undefined {
  let line: number | undefined
  let paragraph: number | undefined
  for (const match of source.slice(from, to).matchAll(lineBreaks)) {
    const at = from + match.index!
    const end = at + match[0].length
    if (!isLineStart(source, end)) continue
    if (line === undefined || !first) line = end
    if (at > from && isLineStart(source, at)) {
      if (first) return end
      paragraph = end
    }
  }
  return paragraph ?? line
}

interface LineState { line: number; fence?: MarkdownFence }

/** Sparse prefix summaries keep both forward and backward scrolling linear.
 * Hold neither the source text nor a row per newline. */
export class CitationLineIndex {
  private readonly checkpoints: LineState[] = [{ line: 1 }]

  at(source: string, offset: number): LineState {
    const advance = (from: number, end: number, state: LineState): LineState => {
      let { line, fence } = state
      // Each checkpoint covers [from, end). A delimiter starting exactly
      // at end belongs to the next window and is consumed there only once.
      if (from < end && isLineStart(source, from)) fence = nextFence(source, from, fence)
      for (const match of source.slice(from, end).matchAll(lineBreaks)) {
        const next = from + match.index! + match[0].length
        if (!isLineStart(source, next)) continue // CRLF straddles the checkpoint
        line++
        if (next < end) fence = nextFence(source, next, fence)
      }
      return { line, fence }
    }
    const n = Math.floor(offset / WIDTH)
    while (this.checkpoints.length <= n) {
      const prev = this.checkpoints.length - 1
      this.checkpoints.push(advance(prev * WIDTH, (prev + 1) * WIDTH, this.checkpoints[prev]!))
    }
    return advance(n * WIDTH, offset, this.checkpoints[n]!)
  }
}

export function citationSliceEnd(source: string, offset: number): number {
  if (source[offset - 1] === '\r' && source[offset] === '\n') return offset - 1
  return snapSliceEnd(source, offset)
}

export function citationTextWindow(
  source: string, revision: string, title: string,
  anchor: { before?: number; after?: number; focus?: TextRange },
  index = new CitationLineIndex(),
): CitationTextWindow {
  const total = source.length
  let start = anchor.after ?? Math.max(0, (anchor.before ?? (anchor.focus?.start ?? 0) + WIDTH / 2) - WIDTH)
  let end = anchor.before ?? Math.min(total, start + WIDTH)
  // Prefer paragraph/line boundaries. A request for the adjacent window
  // must still meet the previous one exactly, including CRLF and surrogate pairs.
  if (start > 0 && anchor.after === undefined) {
    start = windowEdge(source, start, Math.min(end, start + WIDTH / 4), true) ?? snapSliceStart(source, start)
  }
  if (end < total && anchor.before === undefined) {
    end = windowEdge(source, Math.max(start, end - WIDTH / 4), end, false) ?? citationSliceEnd(source, end)
  }
  const { line, fence } = index.at(source, start)
  return { text: source.slice(start, end), revision, title, total, start, end, line, ...(fence ? { inFence: true, fence } : {}),
    ...(!isLineStart(source, start) ? { partialFirst: true } : {}),
    ...(end < total && !isLineStart(source, end) && !isLineStart(source, end + 1) ? { partialLast: true } : {}),
    ...(anchor.focus ? { focus: anchor.focus } : {}) }
}
