import { snapSliceEnd, snapSliceStart } from './text-safety.js'

/** Absolute UTF-16 offsets in the stored source, never offsets into HTML. */
export interface TextRange { start: number; end: number }
export interface CitationTextWindow extends TextRange {
  text: string
  line: number
  total: number
  revision: string
  title: string
  focus?: TextRange
}

const WIDTH = 64 * 1024
const folded = (value: string): string => value.replace(/\s+/g, ' ')

/** Recover the cited occurrence for old and new documents, including repeated
 * paragraphs and overlapping chunks. Never materialize sibling embeddings. */
export function locateCitationText(
  text: string, chunk: string, preceding: () => Iterable<string>, quote?: string,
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
  }
  const exact = folded(quote ?? '').trim()
  const sub = exact ? needle.indexOf(exact) : -1
  const start = at + Math.max(0, sub)
  const end = start + (sub < 0 ? needle.length : exact.length)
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

export function citationTextWindow(
  source: string, revision: string, title: string,
  anchor: { before?: number; after?: number; focus?: TextRange },
): CitationTextWindow {
  const total = source.length
  let start = anchor.after ?? Math.max(0, (anchor.before ?? (anchor.focus?.start ?? 0) + WIDTH / 2) - WIDTH)
  let end = anchor.before ?? Math.min(total, start + WIDTH)
  // Prefer paragraph/line boundaries. A request for the adjacent window
  // must still meet the previous one exactly, including CRLF and surrogate pairs.
  if (start > 0 && anchor.after === undefined) {
    const prefix = source.slice(start, Math.min(end, start + WIDTH / 4))
    const gap = prefix.indexOf('\n\n')
    const line = gap < 0 ? prefix.indexOf('\n') : gap + 1
    start = line < 0 ? snapSliceStart(source, start) : start + line + 1
  }
  if (end < total && anchor.before === undefined) {
    const suffix = source.slice(end - WIDTH / 4, end)
    const gap = suffix.lastIndexOf('\n\n')
    const line = gap < 0 ? suffix.lastIndexOf('\n') : gap + 1
    end = line < 0 ? snapSliceEnd(source, end) : end - suffix.length + line + 1
  }
  let line = 1
  for (let at = source.indexOf('\n'); at >= 0 && at < start; at = source.indexOf('\n', at + 1)) line++
  return { text: source.slice(start, end), revision, title, total, start, end, line,
    ...(anchor.focus ? { focus: anchor.focus } : {}) }
}
