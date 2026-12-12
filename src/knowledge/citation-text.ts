import { lineBreaks } from './line-breaks.mjs'
import { nextFence, type MarkdownFence } from './markdown-fence.js'
import type { DocumentSourceSpan, ParsedDocument } from './processing-types.js'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'

/** Absolute UTF-16 offsets in the stored source, never offsets into HTML. */
export interface TextRange { start: number; end: number }
export interface CitationTextWindow extends TextRange {
  publication?: string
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
  if (mime === 'application/pdf' || mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return 'text'
  return /\.(?:md|markdown|mdx|html?|epub|ppt|xls)$/i.test(title) ? 'markdown' : 'text'
}

const WIDTH = 64 * 1024
const folded = (value: string): string => value.replace(/\s+/g, ' ')

// Preserve the whole-number boundary when NFKC expands 5½ to 51⁄2.
// Only use this in matching copies, never for original source offsets.
export function normalizeCitationGlyphs(text: string): string {
  // Superscripts and subscripts carry mathematical meaning. Compatibility
  // folding would turn 10² into 102 or the subscript in H₂O into a digit.
  const separated = text.replace(/(\p{N})(?=[¼½¾⅐-⅞↉])/gu, '$1 ')
  return separated.replace(/[^¹²³⁰-₟]+/gu, run => run.normalize('NFKC'))
}

// Boundary tests care whether a sign is present. The quote comparison
// still distinguishes the actual glyphs in the source.
function boundarySigns(value: string): string {
  return value.replace(/[\p{Pd}−]/gu, '-').replace(/∓/gu, '±')
}

function boundaryText(value: string): string {
  return boundarySigns(value.normalize('NFKC'))
}

// Look for a numeric operator first. A compound unit can occupy many OCR
// boxes, so a quote may stop well before the sign (5 mg/kg/day ± 1 mg/kg/day).
// Keep the scan bounded and preserve original offsets for the viewer.
function splitsQuantity(source: string, left: number, right: number): boolean {
  const tail = source.slice(right, right + 96)
  if (!/[±∓+/⁄∕−\p{Pd}~∼.to\p{Sc}]$/iu.test(source.slice(Math.max(0, left - 2), left).normalize('NFKC'))
    && !/[±∓+−\p{Pd}~∼.～…]|to/iu.test(tail)) return false
  // Preserve spaces between words and digits. Otherwise a page label on
  // the next line ("Revenue 42\nPage 1-2") looks like a unit on 42.
  const normalized = (s: string) => boundarySigns(normalizeCitationGlyphs(s)).replace(/\s+/gu, ' ')
  const prefix = normalized(source.slice(Math.max(0, left - 96), left))
  const value = prefix + (left < right ? ' ' : '') + normalized(tail)
  const operators = /(?:±|\+ ?[/⁄∕] ?-|- ?[/⁄∕] ?\+|[~∼-]|\.{2,3}|to) ?[+±-]? ?\p{Sc}? ?(?=[.,]? ?\p{N})/giu
  for (const sign of value.matchAll(operators)) {
    if (sign.index! + sign[0].length < prefix.length) continue
    // Fold only spacing around unit products, divisions and powers. Keep
    // the start offset in the unfolded prefix for the boundary test.
    const amount = value.slice(0, sign.index).trimEnd().match(/\p{N}(?: ?[\p{L}%‰‱٪°′″\p{Sc}][\p{L}\p{M}\p{Sc}°%‰‱٪′″⁻⁺⁰¹²³⁴⁵⁶⁷⁸⁹]*(?: ?(?:\*\*|[/⁄∕·⋅×*^]) ?[\p{L}\p{M}\p{N}°⁻⁺+(){}-]+)*)?$/u)
    if (amount && amount.index! < prefix.length) return true
  }
  return false
}

// A compound unit may span several OCR words. Match the whole expression
// around a proposed boundary, including powers in the numerator or denominator.
// Whitespace between ordinary words still separates units from nearby prose.
const unitFactor = /[°\p{L}][°\p{L}\p{M}]*(?:\d+|\s*(?:[⁺⁻]\s*)?[⁰¹²³⁴⁵⁶⁷⁸⁹]+|\s*(?:\^|\*\*)\s*[({]?\s*[+-]?\s*\d+(?:\s*[)}])?)?/u.source
const unitExpression = new RegExp('\\p{N}\\s*' + unitFactor + '(?:\\s*[/⁄∕·⋅×*]\\s*' + unitFactor + ')*', 'gu')

function splitsUnit(source: string, left: number, right: number, before: string, suffix: string): boolean {
  if (left === right && /\p{N}$/u.test(before) && /^[°\p{Script=Latin}\p{Script=Greek}]/u.test(suffix)) return true
  if (!/[\p{L}\p{M}\p{N}°/⁄∕·⋅×*^+±(){}-]$/u.test(before)) return false
  const next = boundarySigns(normalizeCitationGlyphs(suffix))
  if (!/^[\p{L}\p{M}\p{N}°/⁄∕·⋅×*^⁺⁻+(){}-]/u.test(next)) return false
  const prefix = boundarySigns(normalizeCitationGlyphs(source.slice(Math.max(0, left - 96), left)))
  // Keep indices in this bounded copy. Never move the actual source offsets.
  const end = prefix.length + Number(left !== right)
  const sample = prefix + (left === right ? '' : ' ') + next
  for (const match of sample.matchAll(unitExpression)) {
    // Require part of the unit before the break. A number followed by a
    // separate line of prose (e.g. "Revenue 42\nPage 1") is still complete.
    if (match.index! + 1 < prefix.length && match.index! + match[0].length > end) return true
  }
  return false
}

// A literal substring can reverse the meaning of a number. Check both
// edges against the original source, including signs split by PDF spacing.
export function splitsNumber(source: string, at: number): boolean {
  if (!at || at === source.length) return false
  let left = at, right = at
  while (left && /\s/u.test(source[left - 1]!)) left--
  while (right < source.length && /\s/u.test(source[right]!)) right++
  const before = boundaryText(source.slice(Math.max(0, left - 4), left))
  const suffix = source.slice(right, right + 24)
  // Inspect raised and lowered signs before NFKC makes them ordinary signs.
  if (/\p{N}$/u.test(before) && /^(?:[⁺⁻₊₋]\s*)?[⁰¹²³⁴⁵⁶⁷⁸⁹₀-₉]/u.test(suffix)) return true
  if (splitsUnit(source, left, right, before, suffix)) return true
  const after = boundaryText(suffix)
  // Parentheses can mark negative amounts. Comparisons and unit signs
  // change the meaning even when a PDF puts them in separate text runs.
  // Unicode has several families of comparison, equality and approximation
  // operators. NFKC leaves both single-bar and double-bar variants intact.
  if (/[!<>=~(∼-≿⩦-⪯]$/u.test(before) && /^(?:[+±-]|\p{Sc}|(?:[.,]\s*)?\p{N}|[=<>∼-≿⩦-⪯])/u.test(after)) return true
  if (/[\p{N}%‰‱٪\p{Sc}]$/u.test(before) && /^\)/u.test(after)) return true
  // A mixed fraction can span distinct words, lines or PDF runs.
  if (/\p{N}$/u.test(before) && /^\p{N}+\s*[/⁄∕]\s*\p{N}/u.test(after)) return true
  // PDF and OCR normalization can turn thin digit-group separators into
  // ordinary spaces. A three-digit group is ambiguous, so decline the box.
  if (/\p{N}$/u.test(before) && /^\p{N}{3}(?!\p{N})/u.test(after)) return true
  // Numeric separators may be isolated in a PDF run. Apostrophes and
  // Arabic separators and fraction slashes belong to the same amount.
  if (/\p{N}$/u.test(before) && /^['’ʼ٬٫/⁄∕]\s*\p{N}/u.test(after)) return true
  if (/^['’ʼ٬٫/⁄∕]$/u.test(before.slice(-1)) && /^\p{N}/u.test(after)
    && /\p{N}$/u.test(source.slice(0, left - 1).trimEnd())) return true
  // Some ledgers put the debit sign after the amount. A multiplication
  // by a power of ten is also part of the value, even in separate runs.
  if (/[\p{N}%‰‱٪\p{Sc}]$/u.test(before) && /^[+±-](?=$|[\s.,;:)\]])/u.test(after)) return true
  const scale = /^10\s*(?:(?:[⁺⁻]\s*)?[⁰¹²³⁴⁵⁶⁷⁸⁹]|(?:\^|\*\*)\s*[({]?\s*[+±-]?\s*\p{N})/u
  // Check both boundaries, including a quote that starts at the sign.
  if (splitsQuantity(source, left, right)) return true
  if (/\p{N}$/u.test(before) && /^[×·⋅•xX*]/u.test(suffix) && scale.test(boundarySigns(suffix.slice(1).trimStart()))) return true
  if (/[×·⋅•xX*]$/u.test(before) && scale.test(boundarySigns(suffix))
    && /\p{N}$/u.test(source.slice(0, left - 1).trimEnd())) return true
  // Keep a scientific or caret exponent attached even across PDF runs.
  if (/\p{N}$/u.test(before) && /^(?:[Ee^]|\*\*)\s*(?:[({]\s*)?(?:[+±-]\s*)?\p{N}/u.test(after)) return true
  if (/(?:[Ee^]|\*\*)$/u.test(before) && /^(?:[({]\s*)?(?:[+±-]\s*)?\p{N}/u.test(after)
    && /\p{N}$/u.test(source.slice(0, left - (before.endsWith('**') ? 2 : 1)).trimEnd())) return true
  // TeX can wrap the exponent in braces. A quote must include the
  // base and closing delimiter even when individual runs are spaced apart.
  if (before.endsWith('{') && /^(?:[+±-]\s*)?\p{N}/u.test(after)
    && /(?:\^|\*\*)$/u.test(source.slice(0, left - 1).trimEnd())) return true
  if (/\p{N}$/u.test(before) && after.startsWith('}')
    && /(?:\^|\*\*)\s*\{\s*(?:[+±-]\s*)?[\p{N}.,]+$/u.test(boundaryText(source.slice(Math.max(0, left - 64), left)))) return true
  // The separator and the following digits can occupy separate boxes.
  if (/[.,]$/u.test(before) && /^\p{N}/u.test(after)) {
    const prefix = boundaryText(source.slice(Math.max(0, left - 32), left - 1))
    if (left === right || !prefix || /\s$/u.test(prefix) || /[\p{N}+±\p{Sc}-]$/u.test(prefix.trimEnd())) return true
  }
  if (/^[.,]/u.test(after) && /[+±\p{Sc}-]$/u.test(before)
    && /^\p{N}/u.test(source.slice(right + 1, right + 32).trimStart().normalize('NFKC'))) return true
  if (/\p{N}$/u.test(before) && /^[.,]/.test(after)
    && /^\p{N}/u.test(source.slice(right + 1, right + 32).trimStart().normalize('NFKC'))) return true
  if (/^\p{N}/u.test(after)) {
    if (/[+±\p{Sc}-]$/u.test(before) || /\p{N}[.,]$/u.test(before)) return true
    if (left === right && /\p{N}$/u.test(before)) return true
  }
  if (/^[.,]\p{N}|^[%‰‱٪]/u.test(after) && /\p{N}$/u.test(before)) return true
  // A trailing currency belongs to this amount unless it prefixes the
  // next number. Match the OCR tokenizer's currency suffix rule.
  if (/\p{N}$/u.test(before) && /^\p{Sc}(?![ \t]*(?:[+±-][ \t]*)?(?:[.,][ \t]*)?\p{N})/u.test(after)) return true
  // The minus, currency, decimal separator and digits may each be their
  // own run. Never detach a leading sign from a currency symbol.
  return (/^\p{Sc}/u.test(after) && /[+±-]$/u.test(before))
    || (/^[+±-]/u.test(after) && /\p{Sc}$/u.test(before))
}

export function completeCitationRange(source: string, start: number, end: number): boolean {
  return !splitsNumber(source, start) && !splitsNumber(source, end)
}

export function exactCitationOffset(source: string, quote: string, from = 0): number {
  if (!quote) return -1
  for (let start = source.indexOf(quote, from); start >= 0; start = source.indexOf(quote, start + 1)) {
    if (completeCitationRange(source, start, start + quote.length)) return start
  }
  return -1
}

/** Recover the cited occurrence for old and new documents, including repeated
 * paragraphs and overlapping chunks. Never materialize sibling embeddings. */
export function locateCitationText(
  text: string, chunk: string, preceding: () => Iterable<string>, quote?: string, heading?: string,
): TextRange | undefined {
  const needle = folded(chunk).trim()
  if (!needle) return undefined
  const source = folded(text)
  let at = source.indexOf(needle)
  if (at < 0) return undefined
  if (source.indexOf(needle, at + 1) >= 0) {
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
    at = nextStart(needle)
    if (at < 0) return undefined
    // A smart chunk belongs to the body below its heading. Use the first
    // matching heading as a lower bound, never as proof of an occurrence.
    if (heading && source.indexOf(needle, at + 1) >= 0) {
      for (const line of text.matchAll(/^ {0,3}#{1,6}[ \t]+(\S.*)$/gm)) {
        const title = line[1]!.trim()
        if (heading !== title && !heading.endsWith(' > ' + title)) continue
        const afterHeading = folded(text.slice(0, line.index + line[0].length)).length
        at = source.indexOf(needle, Math.max(at, afterHeading))
        break
      }
    }
    // Greedily matching the preceding windows proves only an earliest
    // possible offset. Repeated overlapping runs may have another valid one.
    if (at < 0 || source.indexOf(needle, at + 1) >= 0) return undefined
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
export function citationQuote(chunk: string | undefined, exact?: string, hint?: string): string | undefined {
  if (exact !== undefined) return exact
  return chunk && hint?.trim() && locateCitationText(chunk, chunk, () => [], hint) ? hint : undefined
}

// Split tables can repeat headers and wrappers. Translate verified pieces
// directly from their immutable block coordinates into document offsets.
export function locateMappedText(source: string, chunk: string, quote: string | undefined, revision: string,
  spans: readonly DocumentSourceSpan[], parsed: ParsedDocument): TextRange | undefined {
  if (parsed.text !== source) return undefined
  const wanted = locateCitationText(chunk, chunk, () => [], quote)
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
      && completeCitationRange(source, run.from, run.to) ? { start: run.from, end: run.to } : undefined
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
