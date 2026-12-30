import { strictIdentifierOffset } from './identifier.js'
import type { SearchHit } from './types.js'

const fold = (s: string) => s.normalize('NFKC').toLowerCase()
const alias = (s: string) => s.replace(/\s*\([^()]*\)\s*$/u, '').trim()

/** When every document is named e.g. "Report", use a named subject at
 * the start of the text for scoring. It must be a literal prefix, never
 * an invented title or part of the returned citation. */
function subject(text: string): string {
  const start = text.slice(0, 192).trimStart().replace(/^["“'‘]+/u, '')
  const prefix = start.split(/(?:\s+(?:is|are|was|were|has|had|became|refers|served|began|also)\s+|[([,;:|"\n\r”]|[.!?]\s)/u, 1)[0].trim()
  if (prefix.length < 3 || prefix.length > 100 || !/^\p{Lu}/u.test(prefix)) return ''
  const words = prefix.split(/\s+/u)
  if (words.length > 12 || words.some(w=>!/^(?:\p{Lu}[\p{L}\p{M}\d.'’&-]*|of|the|and|at|for|in|de|van|\d+)$/u.test(w))) return ''
  return prefix
}

function counts(entries: string[]) {
  const result = new Map<string, number>()
  for (const name of entries) result.set(name, (result.get(name) ?? 0) + 1)
  return result
}

/** Local graph over the already authorized shortlist. A question or
 * another source must mention the whole name. Equal titles, bare articles,
 * and fragments of codes cannot unlock a source with no lexical support. */
export function linkTopology(query: string, hits: readonly SearchHit[]) {
  const titles = hits.map(h => h.documentTitle.length <= 192 ? h.documentTitle.trim() : '')
  const freq = counts(titles.map(fold))
  const documents = hits.map((h, i) => ({
    title: titles[i] && freq.get(fold(titles[i])) === 1 ? titles[i] : subject(h.text),
    text: h.text.slice(0, 4096),
  }))
  const names = documents.map(d => fold(alias(d.title)))
  const unique = counts(names)
  // Two extra characters keep the original boundary of a title or key.
  const text = hits.map(h => fold(h.text.slice(0, 4098)))
  const question = fold(query)
  const mentions = (body: string, name: string) => {
    if (name.length < 3 || name.length > 128 || unique.get(name) !== 1 || !/[\p{L}\d]/u.test(name)
      || /^(the|and|for|that|with|from|this|what|who|all|none)$/u.test(name) || !body.includes(name)) return false
    const start = strictIdentifierOffset(body,{value:name,kind:'compound'})
    return start >= 0 && start + name.length <= 4096
  }
  const anchors = names.map(name => mentions(question, name))
  const outgoing = text.map((body, i) => names.map((name, j) => i !== j && mentions(body, name)))
  return { documents, anchors, outgoing }
}

/** Prune a slightly larger set before the quadratic model. An otherwise
 * silent source is worth keeping if it is named by a topical document. */
export function linkShortlist(
  graph: ReturnType<typeof linkTopology>, support: readonly string[][], limit: number, primaryCount = 0,
) {
  const { documents, anchors, outgoing } = graph
  const indices = documents.map((_,i)=>i)
  if (indices.length <= limit) return indices
  const weight = support.map((terms,i)=>terms.length + (anchors[i] ? 4 : 0))
  const score = indices.map(i => {
    let nearby = 0
    for (const j of indices) {
      if (outgoing[j][i] || outgoing[i][j]) nearby = Math.max(nearby,weight[j])
    }
    return weight[i] + nearby
  })
  const key = documents.map(d=>d.title+'\n'+d.text)
  const connected = indices.filter(i=>i<primaryCount || score[i]>0)
  // Keep silent intermediate nodes on an explicit path. A wholly
  // disconnected supplement cannot be returned by the eligibility gate.
  const useful = indices.filter(i=>i<primaryCount || score[i]>0 || connected.some(j=>outgoing[j][i]))
  const pool = useful.length >= 2 ? useful : indices
  return pool.sort((a,b)=>score[b]-score[a] || weight[b]-weight[a]
    || (key[a]<key[b] ? -1 : key[a]===key[b] ? 0 : 1)).slice(0,limit).sort((a,b)=>a-b)
}
