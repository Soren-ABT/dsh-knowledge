// A closing apostrophe inside a word is not the end of a single-quoted passage.
export const quotation = /"[^"]+"|“[^”]+”|(?<![\p{L}\p{N}])'(?:[^']|'(?=\p{L}))+'(?![\p{L}\p{N}])|‘(?:[^’]|’(?=\p{L}))+’(?![\p{L}\p{N}])/gu

function words(span?: string): string | undefined {
  return span && span.length >= 10 && span.length <= 602 ? span.slice(1, -1) : undefined
}

function quoteAfterLabel(text: string): string | undefined {
  const tail = text.replace(/^\s*(?:\*\*|__)?\s*(?:[—–:：-]\s*)?(?:\*\*|__)?\s*/u, '')
  const first = tail.matchAll(quotation).next().value
  return first?.index === 0 ? words(first[0]) : undefined
}

function quoteBeforeLabel(text: string, adjacent = false): string | undefined {
  const last = [...text.matchAll(quotation)].at(-1)
  if (!last || adjacent && !/^[\s.,;:()—–-]*$/u.test(text.slice(last.index! + last[0].length))) return
  return words(last[0])
}

// With adjacent citations the next quote normally belongs to the next
// label. A colon or dash explicitly introduces evidence after this label.
export function quoteAtLabel(before: string, after: string, adjacentOnly = false): string | undefined {
  const following = quoteAfterLabel(after)
  if (following && /^\s*(?:\*\*|__)?\s*[—–:：-]/u.test(after)) return following
  return quoteBeforeLabel(before, true) ?? following ?? (adjacentOnly ? undefined : quoteBeforeLabel(before))
}

// Defer only the unfinished quoted line. A blank line or code fence starts
// a new Markdown block, and a malformed quote must not stall the stream.
export function quotationLineEnd(text: string, firstBreak: number, end: boolean): number {
  let take = firstBreak + 1
  while (take < 4096) {
    const open = text.slice(0, take).replace(/`[^`\n]*`/g, '').replace(quotation, '')
    if (!/["“‘]|(?<![\p{L}\p{N}])'(?=\S)/u.test(open)) break
    const next = text.indexOf('\n', take)
    if (next < 0 && !end) return text.length < 4096 ? 0 : take
    const stop = next < 0 ? text.length : next + 1
    if (stop > 4096 || /^\s*(?:$|`{3,}|~{3,})/u.test(text.slice(take, stop))) break
    take = stop
  }
  return take
}
