// A label may be followed by the end of a Markdown emphasis span.
// Require both quotation marks. Never use the rest of a paragraph as a hint.
export function quoteAfterLabel(text: string): string | undefined {
  const match = /^\s*(?:\*\*|__)?\s*(?:[—–:：-]\s*)?(?:\*\*|__)?\s*(?:"([^"\n]{8,600})"|“([^”\n]{8,600})”)/u.exec(text)
  return match?.[1] ?? match?.[2]
}
