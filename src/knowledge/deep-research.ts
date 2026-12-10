import type { SearchHit } from './types.js'

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'in', 'is', 'it',
  'of', 'on', 'or', 'that', 'the', 'their', 'this', 'to', 'was', 'what', 'when', 'where',
  'which', 'who', 'why', 'with', 'about', 'does', 'do', 'did', 'can', 'could', 'should',
  'would', 'will', 'may', 'might', 'tell', 'me', 'please', 'explain', 'describe', 'summary',
])

/** Query variants for a deep pass: the original, a keyword form, and a background form. */
export function deepResearchQueries(query: string, keywords: readonly string[] = []): string[] {
  const trimmed = query.trim()
  const words = trimmed.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2 && !STOPWORDS.has(word))
  const keywordQuery = words.slice(0, 6).join(' ')
  const variants = [
    trimmed,
    ...keywords.filter(keyword => keyword.trim() !== ''),
    keywordQuery.length >= 3 && keywordQuery !== trimmed.toLowerCase() ? keywordQuery : '',
    keywordQuery.length >= 3 ? `${keywordQuery} background` : '',
  ]
  return [...new Set(variants.map(value => value.trim()).filter(value => value !== ''))].slice(0, 4)
}

/** Follow-up queries aimed at the strongest documents from the first round. */
export function followUpQueries(query: string, hits: readonly SearchHit[]): Array<{ docId: string; query: string }> {
  const words = query.trim().toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2 && !STOPWORDS.has(word))
  const focus = words.slice(0, 4).join(' ')
  const seen = new Set<string>()
  const follow: Array<{ docId: string; query: string }> = []
  for (const hit of hits) {
    if (seen.has(hit.docId)) continue
    seen.add(hit.docId)
    const title = hit.documentTitle.replace(/\s+—\s+\d+\.md$/i, '').trim()
    const text = focus === '' ? title : `${title} ${focus}`
    follow.push({ docId: hit.docId, query: text })
    if (follow.length >= 2) break
  }
  return follow
}

/** Merge search rounds: strongest score per chunk, at most four hits per document. */
export function mergeDeepHits(rounds: readonly (readonly SearchHit[])[], limit: number): SearchHit[] {
  const best = new Map<string, { hit: SearchHit; score: number }>()
  for (const hits of rounds) {
    for (const hit of hits) {
      const score = hit.score
      const previous = best.get(hit.chunkId)
      if (previous === undefined || score > previous.score) best.set(hit.chunkId, { hit, score })
    }
  }
  const sorted = [...best.values()].sort((left, right) => right.score - left.score)
  const perDoc = new Map<string, number>()
  const merged: SearchHit[] = []
  for (const entry of sorted) {
    const count = perDoc.get(entry.hit.docId) ?? 0
    if (count >= 4) continue
    perDoc.set(entry.hit.docId, count + 1)
    merged.push(entry.hit)
    if (merged.length >= limit) break
  }
  return merged
}
