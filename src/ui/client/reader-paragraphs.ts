import type { SourceReference } from '../../knowledge/source-reference.js'

export type Paragraph = { n: number; start: number; end: number; label: string }

/** Blank lines split the already authorized text. Never use the surrounding context or a user search string. */
export function pageChoices(source: SourceReference, passage: string): Paragraph[] {
  if (source.focus || source.end - source.start !== passage.length || passage.length > 8192) return []
  const parts = passage.split(/(?:\r?\n[ \t]*){2,}/u)
  if (parts.length < 2 || parts.length > 12) return []
  const result: Paragraph[] = []
  let cursor = 0
  for (const [i, part] of parts.entries()) {
    const position = passage.indexOf(part, cursor)
    if (position < 0) return []
    cursor = position + part.length
    const text = part.trim()
    if (text.length < 12 || text.length > 2048 || text.includes('\uFFFD')
      || passage.indexOf(text) !== passage.lastIndexOf(text)) continue
    const start = source.start + position + part.indexOf(text)
    if (start < source.start || start + text.length > source.end) return []
    const shown = Array.from(text.replace(/\s+/gu, ' '))
    const label = shown.length <= 74 ? shown.join('') : shown.slice(0, 73).join('') + '…'
    result.push({ n: i + 1, start, end: start + text.length, label })
  }
  return result
}
