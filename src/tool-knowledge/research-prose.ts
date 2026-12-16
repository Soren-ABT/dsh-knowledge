/** Restore a short passage between selected sentences of the same paragraph.
 * Only consider text already shown in one continuous range. The caller must
 * verify the result as a fresh citation, including the viewer coordinates. */
export function connectedQuote(
  text: string, ranges: ReadonlyArray<{ start: number; end: number }>,
  current: string, otherQuotes: readonly string[],
): string | undefined {
  const start = text.indexOf(current)
  if (start <= 0 || start !== text.lastIndexOf(current)) return
  let previousEnd = 0
  for (const quote of otherQuotes) {
    const at = text.indexOf(quote)
    if (at < 0 || at !== text.lastIndexOf(quote)) continue
    const end = at + quote.length
    if (end < start && end > previousEnd && /[.!?。！？][”’"']?$/u.test(quote)) previousEnd = end
  }
  if (!previousEnd || start - previousEnd > 240) return
  const end = start + current.length
  if (!ranges.some(range => range.start <= previousEnd && range.end >= end)) return
  const gap = text.slice(previousEnd, start)
  if (!/\p{L}/u.test(gap) || !/[.!?。！？][”’"']?\s*$/u.test(gap)) return
  // Don't join headings, lists, tabular records, or independent paragraphs.
  if (/\n\s*\n|\t|\f|\||\n\s*(?:[#>*-]|\d+[.)])\s/u.test(gap)) return
  const result = text.slice(previousEnd, end).trimStart()
  if (result.length <= 600) return result
}
