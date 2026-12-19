import { containsStrictIdentifier, extractStrictIdentifiers } from './identifier.js'
import { compileLexicalQuery } from './lexical-query.js'

interface Candidate {
  id: string
  text: string
  context?: string
  score: number
}

export function comparisonSubjects(query: string) {
  if (!/分别|各自|对比|比较|不同之处|区别|差异|各是多少/u.test(query)) return []
  const codes = extractStrictIdentifiers(query)
  if (codes.length >= 2) return codes.slice(0, 3).map(code => ({
    text: code.value,
    matches: (text: string) => containsStrictIdentifier(text, code),
  }))
  // Split just one explicit coordination. Do not reinterpret all punctuation
  // in a long prompt as new searches or send derived queries to a provider.
  for (const clause of query.split(/[，。！？,;；\n]/u)) {
    const parts = clause.replace(/^.*?(?:对比|比较)/u, '').split(/分别|各自|有何|有什么/u)[0]
      .split(/以及|和|与|、/u).map(part => part.trim()).filter(Boolean)
    if (parts.length < 2 || parts.length > 3) continue
    const facets = parts.map(text => {
      const { pairs } = compileLexicalQuery(text)
      if (pairs.length < 2 || text.length > 48) return
      return {
        text,
        matches: (body: string) => {
          let count = 0
          for (const pair of pairs) if (body.includes(pair)) count++
          return count >= Math.max(2, Math.ceil(pairs.length / 2))
        },
      }
    })
    if (facets.every(facet => facet !== undefined)) return facets
  }
  return []
}

/** Cover independent subjects in an explicit comparison. Keep the best
 * original hit. Give the strongest supporting hit per missing subject a
 * position before repetitive siblings, retaining a monotone lexical score. */
export function coverComparison<T extends Candidate>(
  query: string, hits: T[], limit: number, lookup?: (subject: string) => T[],
): T[] {
  if (limit < 2) return hits
  const facets = comparisonSubjects(query)
  if (facets.length < 2) return hits
  const selected = new Map<string, T>()
  if (hits.length) selected.set(hits[0].id, hits[0])
  for (const facet of facets) {
    const matches = (hit: T) => facet.matches(hit.context ? hit.context + '\n' + hit.text : hit.text)
    if ([...selected.values()].some(matches)) continue
    const hit = hits.find(matches) ?? lookup?.(facet.text).find(matches)
    if (hit) selected.set(hit.id, hit)
    if (selected.size >= limit) break
  }
  if (!selected.size) return hits
  const remaining = hits.filter(hit => !selected.has(hit.id))
  const winners = [...selected.values()]
  const high = winners[0].score
  const low = Math.min(high, remaining[0]?.score ?? 0)
  return [...winners.map((hit, i) => i ? { ...hit, score: high - (high - low) * i / winners.length } : hit),
    ...remaining].slice(0, limit)
}
