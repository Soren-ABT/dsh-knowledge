// A closing apostrophe inside a word is not the end of a single-quoted passage.
export const quotation = /"[^"\n]+"|“[^”\n]+”|(?<![\p{L}\p{N}])'(?:[^'\n]|'(?=\p{L}))+'(?![\p{L}\p{N}])|‘(?:[^’\n]|’(?=\p{L}))+’(?![\p{L}\p{N}])/gu

function words(span?: string): string | undefined {
  return span && span.length >= 10 && span.length <= 602 ? span.slice(1, -1) : undefined
}

export function quoteAfterLabel(text: string): string | undefined {
  const tail = text.replace(/^\s*(?:\*\*|__)?\s*(?:[—–:：-]\s*)?(?:\*\*|__)?\s*/u, '')
  const first = tail.matchAll(quotation).next().value
  return first?.index === 0 ? words(first[0]) : undefined
}

export function quoteBeforeLabel(text: string, adjacent = false): string | undefined {
  const last = [...text.matchAll(quotation)].at(-1)
  if (!last || adjacent && !/^[\s.,;:()—–-]*$/u.test(text.slice(last.index! + last[0].length))) return
  return words(last[0])
}
