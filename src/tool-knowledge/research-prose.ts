const structuralBreak = /\n\s*\n|\t|\f|\||\n\s*(?:[#>*-]|\d+[.)])\s/u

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
  if (structuralBreak.test(gap)) return
  const result = text.slice(previousEnd, end).trimStart()
  if (result.length <= 600) return result
}

const terms = (s: string) => new Set(s.toLowerCase().match(/\p{L}{5,}/gu))

/** A short quote may explain what happened without naming the subject.
 * Require the same name in the question, the proposed claim and the
 * immediately preceding prose. Never cross a paragraph or a hidden gap. */
export function namedContext(
  text: string, ranges: ReadonlyArray<{ start: number; end: number }>,
  current: string, question: string, claim: string,
): string | undefined {
  const start = text.indexOf(current)
  if (start <= 0 || start !== text.lastIndexOf(current) || current.includes('\n\n')) return
  const range = ranges.find(r => r.start <= start && r.end >= start + current.length)
  if (!range) return
  const words = terms(current)
  const subject = terms(question)
  const names = new Set((claim.match(/(?<!\p{L})\p{Lu}\p{L}{4,}/gu) ?? [])
    .map(name => name.toLowerCase()).filter(name => subject.has(name) && !words.has(name)))
  if (!names.size) return
  const end = start + current.length
  const from = Math.max(range.start, start - 360, end - 600)
  const before = text.slice(from, start)
  if (!/[.!?。！？]\s+$/u.test(before)) return
  // Use only complete sentences. Drop the first fragment if the window
  // starts within a sentence, even when that fragment mentions a name.
  const sentences = before.trimEnd().split(/(?<=[.!?。！？])\s+/u)
  let offset = start
  for (const sentence of sentences.slice(-2).reverse()) {
    offset = text.lastIndexOf(sentence, offset - 1)
    if (offset < from || (offset === from && (from > 0 || sentence.startsWith('…')))) return
    const prefix = text.slice(offset, start)
    if (structuralBreak.test(prefix)) return
    if ([...terms(sentence)].some(word => names.has(word))) return text.slice(offset, end)
  }
}

/** A short reply may make sense only with its question. For an ensuing
 * action, require the question to supply a missing detail of the claim
 * and the reply to name something in the action. */
export function precedingExchange(
  text: string, ranges: ReadonlyArray<{ start: number; end: number }>, current: string,
  claims: readonly string[], quotes: readonly string[],
): string | undefined {
  const start = text.indexOf(current)
  if (start <= 0 || start !== text.lastIndexOf(current)) return
  const range = ranges.find(r => r.start <= start && r.end >= start + current.length)
  if (!range) return
  const from = Math.max(range.start, start - 240)
  const before = text.slice(from, start)
  if (!/\?\s*[”"]/.test(before) || !/\n[ \t]*\n$/.test(before)) return
  const action = terms(current)
  const asserted = terms(claims.join(' '))
  const quoted = terms(quotes.join(' '))
  // Follow only complete, adjacent dialogue paragraphs, stopping at any
  // heading, narrative break, table or cut-off opening.
  const blocks = before.trimEnd().split(/\n[ \t]*\n/)
  let cursor = before.length
  let linkedReply = false
  for (const [index, block] of blocks.reverse().entries()) {
    const line = block.trim()
    cursor = before.lastIndexOf(line, cursor - 1)
    const offset = from + cursor
    if (cursor < 0 || !/^(?:“[^”]+”|"[^"]+")/.test(line) || /[\t\f|]/.test(line) ||
        (offset > 0 && text[offset - 1] !== '\n')) return
    const words = [...terms(line)]
    if (/\?\s*[”"]/.test(line)) {
      if (quotes.some(quote => quote.includes(line))) return
      const direct = !index && current.length <= 160 && /^(?:“[^”]+”|"[^"]+")/.test(current)
      if (!direct && (!linkedReply || !words.some(word => asserted.has(word) && !quoted.has(word)))) return
      const expanded = text.slice(offset, start + current.length)
      if (expanded.length <= 600) return expanded
      return
    }
    if (words.some(word => action.has(word))) linkedReply = true
  }
}
