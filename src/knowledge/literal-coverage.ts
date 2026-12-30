import { containsStrictIdentifier, rankingIdentifiers } from './identifier.js'
import { lexicalLeader, preferHybridLiteral, searchTextOf, type RankedHit } from './retrieval.js'
import type { KnowledgeChunk } from './types.js'

type Pool = ReadonlyMap<string, Pick<KnowledgeChunk, 'text' | 'context'>>

/** Compare actual displayed order, including the existing first-slot promotion.
 * An exact anchor from any earlier prefix must still occur in that prefix.
 * Reject ambiguous or unbounded input rather than guessing a partial phrase. */
export function retainsLiteralCoverage(
  query: string,
  prior: readonly RankedHit[],
  proposed: readonly RankedHit[],
  pool: Pool,
) {
  const identifiers = rankingIdentifiers(query)
  const phrases: string[] = []
  const unquoted = query.replace(
    /“([^“”]+)”|"([^"]+)"|《([^《》]+)》|\x60([^\x60]+)\x60/gu,
    (_, zh, en, title, code) => {
      phrases.push(zh ?? en ?? title ?? code)
      return ''
    },
  )
  if (/["“”《》\x60]/u.test(unquoted) || identifiers.length + phrases.length > 8) return false
  if (!identifiers.length && !phrases.length) return true
  // Public topK is capped at 50 and constrained grouping falls back to
  // the original path. Include the best lexical row in case it gets
  // promoted from the reserve. Never read every body in a large store.
  if (prior.length > 4096 || proposed.length > 4096) return false
  const prefix = (hits: readonly RankedHit[]) => {
    const sorted = hits.slice().sort((a, b) => b.score - a.score)
    const head = sorted.slice(0, 50)
    const best = lexicalLeader(sorted)
    if (best >= head.length) head.push(sorted[best])
    return head
  }
  const left = prefix(prior),
    right = prefix(proposed)
  const texts = new Map<string, string>()
  let size = 0
  for (const { id } of [...left, ...right]) {
    if (texts.has(id)) continue
    const row = pool.get(id)
    if (!row || (size += row.text.length + (row.context?.length ?? 0)) > 256_000) return false
    texts.set(id, searchTextOf(row))
  }
  const readable = (hits: RankedHit[]) =>
    preferHybridLiteral(query, hits, pool)
      .slice(0, 50)
      .map((h) => texts.get(h.id)!)
  const before = readable(left)
  const after = readable(right)
  const keeps = (match: (text: string) => boolean) => {
    const first = before.findIndex(match)
    if (first < 0) return true
    const next = after.findIndex(match)
    return next >= 0 && next <= first
  }
  return (
    identifiers.every((key) => keeps((text) => containsStrictIdentifier(text, key))) &&
    phrases.every((phrase) => keeps((text) => text.includes(phrase)))
  )
}
