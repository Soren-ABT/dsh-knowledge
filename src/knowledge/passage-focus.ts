import { extractStrictIdentifiers, identifierOffsets, type StrictIdentifier } from './identifier.js'
import { compileLexicalQuery, isShortCode } from './lexical-query.js'

/** Numeric fragments inside a compound key cannot stand in for the key.
 * Short model codes are useful for focus even when they would not, alone,
 * be strong enough to trigger automatic search. */
export function passageIdentifiers(query: string): StrictIdentifier[] {
  const ids = extractStrictIdentifiers(query)
  const compound = ids.filter(id => id.kind === 'compound')
  const out = [...compound, ...ids.filter(id => id.kind === 'numeric' && !compound.some(c => c.value.includes(id.value)))]
  if (!compound.length) {
    for (const value of query.match(/[a-z0-9_]+/gi) ?? []) {
      if (isShortCode(value)) out.push({ value, kind: 'compound' })
    }
  }
  return out.slice(0, 8)
}

/** Unicode lowercasing can change lengths (e.g. İ). Never use offsets into
 * such a folded copy to slice the original source or its block mappings. */
export function foldForOffsets(text: string): string {
  const folded = text.toLowerCase()
  return folded.length === text.length ? folded : text.replace(/[A-Z]+/g, word => word.toLowerCase())
}

/** Prefer an intact key with nearby query terms over a bare mention in an
 * index. Otherwise locate the densest cluster of distinct words or pairs. */
export function passageFocus(text: string, query: string): { start: number; end: number } | undefined {
  const ids = passageIdentifiers(query)
  const { match, short, pairs } = compileLexicalQuery(query)
  const words = [...new Set([...match, ...short].filter(t => /^[a-z0-9_]{2,}$/i.test(t)).map(t => t.toLowerCase()))]
  for (const id of ids) {
    let best = -1
    let high = -1
    let inspected = 0
    for (const pos of identifierOffsets(text, id)) {
      if (!pairs.length && !words.length) return { start: pos, end: pos + id.value.length }
      const nearby = text.slice(Math.max(0, pos - 64), pos + id.value.length + 96).toLowerCase()
      let count = 0
      for (const term of pairs) if (nearby.includes(term)) count++
      for (const term of words) if (nearby.includes(term)) count++
      if (count > high) { high = count; best = pos }
      if (count === pairs.length + words.length || ++inspected >= 128) break
    }
    if (best >= 0) return { start: best, end: best + id.value.length }
  }

  const exact = query.trim()
  if (exact) {
    const start = foldForOffsets(text).indexOf(foldForOffsets(exact))
    if (start >= 0) return { start, end: start + exact.length }
  }
  if (words.length + pairs.length < 2) return
  const wanted = new Set([...pairs, ...words])
  // Keep the last occurrence of each distinct term, ordered by start offset.
  const active = new Map<string, number>()
  let best: { start: number; end: number } | undefined
  let count = 1
  const unit = words.length ? /[a-z0-9_]+|\p{Script=Han}/giu : /\p{Script=Han}/gu
  for (const { 0: token, index } of text.matchAll(unit)) {
    const term = /^[a-z0-9_]/i.test(token) ? token.toLowerCase() : text.slice(index, index + 2)
    if (!wanted.has(term)) continue
    active.delete(term)
    active.set(term, index)
    for (const [key, offset] of active) {
      if (index - offset <= (words.length ? 160 : 96)) break
      active.delete(key)
    }
    if (active.size < 2 || active.size < count) continue
    const start = active.values().next().value!
    const end = index + term.length
    if (active.size === count && best && end - start >= best.end - best.start) continue
    best = { start, end }
    count = active.size
  }
  return best
}
