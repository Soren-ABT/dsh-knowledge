import { reciprocalRankFusion, RRF_K } from './retrieval.js'
import { snapSliceEnd } from './text-safety.js'
import type { SearchHit } from './types.js'

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'how', 'in', 'is', 'it',
  'of', 'on', 'or', 'that', 'the', 'their', 'this', 'to', 'was', 'what', 'when', 'where',
  'which', 'who', 'why', 'with', 'about', 'does', 'do', 'did', 'can', 'could', 'should',
  'would', 'will', 'may', 'might', 'tell', 'me', 'please', 'explain', 'describe', 'summary',
])

function generatedQuery(value: string): string {
  return value.slice(0, snapSliceEnd(value, 2000)).trim()
}

/** Query variants for a deep pass: the original, a keyword form, and a background form. */
export function deepResearchQueries(query: string, keywords: readonly string[] = []): string[] {
  const trimmed = query.trim()
  const words = trimmed.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(word => word.length > 2 && !STOPWORDS.has(word))
  const keywordQuery = words.slice(0, 6).join(' ')
  const variants = [
    trimmed,
    ...keywords.filter(keyword => keyword.trim() !== ''),
    keywordQuery.length >= 3 && keywordQuery !== trimmed.toLowerCase() ? generatedQuery(keywordQuery) : '',
    keywordQuery.length >= 3 ? generatedQuery(`${keywordQuery} background`) : '',
  ]
  const unique = new Map<string, string>()
  for (const variant of variants) {
    const value = variant.trim()
    if (value && !unique.has(value.toLowerCase())) unique.set(value.toLowerCase(), value)
  }
  return [...unique.values()].slice(0, 4)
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
    follow.push({ docId: hit.docId, query: generatedQuery(text) })
    if (follow.length >= 2) break
  }
  return follow
}

// Scores from independently reranked, lexical and hybrid passes are not
// comparable. Each pass casts one rank vote per distinct passage.
export function mergeDeepHits(rounds: readonly (readonly SearchHit[])[], limit: number): SearchHit[] {
  const byId = new Map<string, SearchHit>()
  const orders = rounds.map(hits => {
    const order = new Set<string>()
    for (const hit of hits) {
      order.add(hit.chunkId)
      if (!byId.has(hit.chunkId)) byId.set(hit.chunkId, hit)
    }
    return [...order]
  })
  const scores = reciprocalRankFusion(orders)
  const maximum = rounds.length / (RRF_K + 1)
  const sorted = [...scores].sort((a, b) => b[1] - a[1])
  const perDoc = new Map<string, number>()
  const merged: SearchHit[] = []
  for (const [id, score] of sorted) {
    const hit = byId.get(id)!
    const count = perDoc.get(hit.docId) ?? 0
    if (count >= 4) continue
    perDoc.set(hit.docId, count + 1)
    merged.push({ ...hit, score: score / maximum })
    if (merged.length >= limit) break
  }
  return merged
}
