import { extractStrictIdentifiers, strictIdentifierOffset } from './identifier.js'
import { compileLexicalQuery } from './lexical-query.js'

/** Prefer an intact key or a cluster of distinct Chinese terms to the
 * first mention of a topic in a long chapter. All offsets refer to the
 * original UTF-16 text for exact source-span trimming. */
export function identifierFocus(text: string, query: string): { start: number; end: number } | undefined {
  for (const id of extractStrictIdentifiers(query).slice(0, 8)) {
    const start = strictIdentifierOffset(text, id)
    if (start >= 0) return { start, end: start + id.value.length }
  }
}

export function passageFocus(text: string, query: string): { start: number; end: number } | undefined {
  if (!/\p{Script=Han}/u.test(query)) return
  const { pairs } = compileLexicalQuery(query)
  if (pairs.length < 2) return

  // Track only the last occurrence of each distinct pair. The tightest
  // maximum-coverage window wins ties, even if a header repeats many times.
  const active = new Map<string, number>()
  const wanted = new Set(pairs)
  let best: { start: number; end: number } | undefined
  let count = 1
  for (const match of text.matchAll(/(\p{Script=Han})(?=(\p{Script=Han}))/gu)) {
    const i = match.index
    const term = match[1] + match[2]
    if (!wanted.has(term)) continue
    active.delete(term)
    active.set(term, i)
    for (const [key, offset] of active) {
      if (i - offset <= 96) break
      active.delete(key)
    }
    if (active.size < 2 || active.size < count) continue
    const start = active.values().next().value!
    const end = i + term.length
    if (active.size === count && best && end - start >= best.end - best.start) continue
    best = { start, end }
    count = active.size
  }
  return best
}
