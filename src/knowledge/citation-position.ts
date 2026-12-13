import type { KnowledgeChunk } from './types.js'
import type { ParsedDocument } from './processing-types.js'
import { citationCells, citationQuote, exactCitationOffset, locateCitationText, locateMappedText, type TextRange } from './citation-text.js'

interface TextTarget {
  source: string
  fileName?: string
  options: { quote?: string; quoteHint?: string; excerpt?: string; quoteOnly?: boolean }
  chunk?: KnowledgeChunk
  allowUnanchored: boolean
  preceding: (index: number) => Iterable<string>
  separator: () => string | undefined
  projection?: { parsed?: ParsedDocument; revision: string }
}

/** A passage can identify the place to scroll without proving a quote.
 * Only callers with no passage ID may fall back to a unique document match. */
export function locateTextTarget(target: TextTarget): { focus?: TextRange; pageOffset?: number } {
  const { source, fileName, options, chunk, projection } = target
  const cells = (text: string) => citationCells(text, fileName)
  if (!chunk) {
    if (!target.allowUnanchored || !options.quote?.trim()) return {}
    const text = cells(source)
    const exact = cells(options.quote)
    const start = exactCitationOffset(text, exact)
    return start >= 0 && exactCitationOffset(text, exact, start + 1) === -1
      ? { focus: { start, end: start + exact.length } } : {}
  }

  const text = cells(chunk.text)
  const quote = citationQuote(text, options.quote && cells(options.quote), options.quoteHint && cells(options.quoteHint), options.excerpt)
  let focus: TextRange | undefined
  if (chunk.sourceSpans?.length) {
    if (!projection?.parsed) return {}
    focus = locateMappedText(source, chunk.text, quote, projection.revision, chunk.sourceSpans, projection.parsed, fileName)
  } else {
    const index = chunk.index
    const previous = function* () {
      for (const part of target.preceding(index)) yield cells(part)
    }
    focus = locateCitationText(cells(source), text, previous, quote, chunk.heading, chunk.headingSeparator ?? target.separator())
  }
  return (options.quoteOnly || options.quote !== undefined) && !quote?.trim() ? { pageOffset: focus?.start } : { focus }
}
