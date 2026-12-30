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
 * Require the same name or role in the question, the proposed claim and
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
  if (/^(?:His|Her|Their|He|She|They)\b/i.test(current)) {
    const asserted = terms(claim)
    for (const match of question.toLowerCase().matchAll(/\bthe\s+(\p{L}{5,})\b/gu)) {
      const role = match[1]!
      if (asserted.has(role) && !words.has(role)) names.add(role)
    }
  }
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

/** Restore dialogue context only from the same revealed text range.
 * Never infer a speaker from a neighboring passage. Return the actual
 * contiguous text for a second round of citation and visibility checks. */
export function dialogueContext(
  text: string, ranges: ReadonlyArray<{ start: number; end: number }>,
  current: string, claim: string, related: readonly string[],
): string | undefined {
  const start = text.indexOf(current)
  if (start <= 0 || start !== text.lastIndexOf(current) || /[\t\f|]/.test(current)) return
  const end = start + current.length
  const visible = ranges.find(r => r.start <= start && end <= r.end)
  if (!visible) return
  const from = Math.max(visible.start, start - 320, end - 600)
  // The planner can include or omit the opening mark on the resumed speech.
  const split = start > from && /[“"]/.test(text[start - 1]!) ? start - 1 : start
  const before = text.slice(from, split)
  if (!/\s$/u.test(before) || /[\t\f|]\s*$/u.test(before)) return
  const separate = /\n[ \t]*\n\s*$/u.test(before)
  const previous = before.trimEnd().split(/\n[ \t]*\n/u).at(-1)!.trim()
  if (!previous || structuralBreak.test(previous)) return
  const offset = from + before.lastIndexOf(previous)
  if (offset > 0 && (offset === from || text[offset - 1] !== '\n')) return
  if (related.some(quote => previous.includes(quote) || quote.includes(previous))) return
  if (!separate) {
    // A selected sentence may be the second half of a speech with
    // attribution between the two quoted parts.
    const close = end < visible.end && /[”"]/.test(text[end]!) ? end + 1 : end
    const speech = text.slice(offset, close)
    if (speech.length > 600 || structuralBreak.test(speech)) return
    const turns = /^[“"][^“”"]+[”"]\s+([^“”"]+)([“"][^“”"]+[”"])$/u.exec(speech)
    if (!turns || split < close - turns[2]!.length) return
    if (/\b(?:said|asked|replied|answered|added|continued|explained)\b/iu.test(turns[1]!)) return speech
    return
  }
  const reply = /^[“"][^“”"]+[”"]/u.test(current)
  // Include the direct question even when it follows a narrative lead-in.
  const question = /[“"][^“”"]+\?[”"]$/u.exec(previous)
  if (reply && question) {
    const lead = previous.slice(0, question.index).match(/(?:^|[.!?]\s+)([^“”".!?]+[:,]\s*)$/u)?.[1]
    return text.slice(offset + question.index - (lead?.length ?? 0), end)
  }
  if (!/^[“"].+[.!?][”"]$/su.test(previous)) return
  if (/^(?:At|On|Upon)\s+(?:these|those|his|her|their)\s+(?:last\s+)?words\b/i.test(current)) {
    return text.slice(offset, end)
  }
  const supplied = terms(current)
  const missing = terms(claim)
  if (reply && [...terms(previous)].some(word => missing.has(word) && !supplied.has(word))) {
    return text.slice(offset, end)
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
  // Trim only the paragraph delimiter. A form feed at the end of a
  // paragraph still separates pages, even if the next line is dialogue.
  const blocks = before.replace(/\n[ \t]*\n$/, '').split(/\n[ \t]*\n/)
  let cursor = before.length
  let linkedReply = false
  for (const [index, block] of blocks.reverse().entries()) {
    const line = block.trim()
    cursor = before.lastIndexOf(line, cursor - 1)
    const offset = from + cursor
    if (cursor < 0 || !/^(?:“[^”]+”|"[^"]+")/.test(line) || /[\t\f|]/.test(block) ||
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
