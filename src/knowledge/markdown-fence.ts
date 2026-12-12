export interface MarkdownFence { marker: '`' | '~'; width: number }

/** Advance at one physical line start. A closing fence must match the
 * opener, be at least as wide and have no language tag or other content. */
export function nextFence(text: string, start: number, open?: MarkdownFence): MarkdownFence | undefined {
  let at = start
  while (at - start < 3 && text[at] === ' ') at++
  const marker = text[at]
  if (marker !== '`' && marker !== '~') return open
  if (open && marker !== open.marker) return open
  let end = at + 1
  while (text[end] === marker) end++
  const width = end - at
  if (width < (open?.width ?? 3)) return open
  if (open) {
    while (text[end] === ' ' || text[end] === '\t') end++
    return end === text.length || text[end] === '\n' || text[end] === '\r' ? undefined : open
  }
  if (marker === '`') {
    for (; end < text.length && text[end] !== '\n' && text[end] !== '\r'; end++) {
      if (text[end] === marker) return undefined
    }
  }
  return { marker, width }
}
