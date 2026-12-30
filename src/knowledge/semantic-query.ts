import { extractStrictIdentifiers } from './identifier.js'
import { queryTerms } from './evidence-support.js'
import { cosineSimilarity } from './retrieval.js'
import type { SearchHit } from './types.js'

/** Query-side transformations only. Indexing, BM25, explicit variants,
 * citation anchors and the caller's original question stay unchanged. */
export function semanticQuery(query: string, model: string): string {
  const id = model.trim().toLowerCase().split('/').pop()!
  if (/^qwen3-embedding(?:-|$)/.test(id) && !/^Instruct:/i.test(query)) {
    return 'Instruct: Given a question, retrieve relevant passages that answer it\nQuery: ' + query
  }
  if (/^bge-(?:small|base|large)-zh-v1\.5$/.test(id) && /\p{Script=Han}/u.test(query)) {
    const task = '为这个句子生成表示以用于检索相关文章：'
    return query.startsWith(task) ? query : task + query
  }
  if (/^bge-(?:small|base|large)-en-v1\.5$/.test(id)) {
    const task = 'Represent this sentence for searching relevant passages: '
    return query.startsWith(task) ? query : task + query
  }
  return query
}

export function semanticWeight(query: string, weight: number, model: string): number {
  // A monolingual model may still give useful votes out of language,
  // but should not displace an exact match. Keep both sides of comparisons.
  if (extractStrictIdentifiers(query).length || /[“《"]|分别|各自|各是|对比|比较|区别|差异|\b(?:compare|versus|vs)\b/iu.test(query)) return weight
  if (/bge-(small|base|large)-zh-v1\.5$/i.test(model) && !/\p{Script=Han}/u.test(query)) return weight * 0.55
  if (/bge-(small|base|large)-en-v1\.5$/i.test(model) && /\p{Script=Han}/u.test(query)) return weight * 0.55
  return Math.min(5, weight * 1.65)
}

interface Span { start: number; text: string; chunkId: string; owner: string }

/** The original ranking is a control. A query rewrite may change the
 * excerpt only. Avoid new inference for named lookups, obvious lexical
 * matches, incompatible monolingual encoders and short windows. */
export function adaptiveSpans(query: string, hits: readonly SearchHit[], model: string, limit: number): Span[] {
  const head = hits[0]
  if (!head?.contextWindow || !(Number(head.vectorScore) > 0) || limit < 2 || extractStrictIdentifiers(query).length
    || /[“《"]|分别|各自|对比|比较|区别|差异|\b(?:compare|versus|vs)\b/iu.test(query)) return []
  const han = /\p{Script=Han}/u.test(query)
  if (/bge-\w+-en-v1\.5$/i.test(model) && han) return []
  const { before, anchor, after } = head.contextWindow
  const text = [...before, anchor, ...after].map(p => p.text).join('\n')
  if (text.length < (han ? 72 : 144)) return []
  // With a cross-language encoder, require a positive lexical anchor
  // and actual support from the dense lane before spending another batch.
  if (!han && /bge-\w+-zh-v1\.5$/i.test(model) && ((head.lexicalScore ?? 0) <= 0 || (head.vectorScore ?? 0) < 0.6)) return []
  const clause = questionClause(query)
  const match = queryTerms(clause ?? query)
  const support = match(text)
  if (!clause && (support.count < 2 || support.coverage >= 0.55)) return []
  if (!han && !/[A-Za-z]{3}/u.test(text)) return []
  const spans = semanticSpans([head])
  if (spans.length <= limit) return spans
  const strongest = spans.map((s, i) => ({ i, n: match(s.text).matches.length })).sort((a, b) => b.n - a.n)[0]
  const keep = new Set<number>([strongest.n ? strongest.i : 0, spans.length - 1])
  for (let j = 0; j < spans.length && keep.size < limit; j++) {
    const distance = (i: number) => Math.min(...Array.from(keep, k => Math.abs(k - i)))
    keep.add(spans.reduce((a, _, i) => distance(a) >= distance(i) ? a : i, 0))
  }
  return spans.filter((_, i) => keep.has(i))
}

/** Separate the actual question from long conversational setup when
 * scoring answer sentences. Keep the full query for document retrieval.
 * Only reuse verbatim text; never invent a subject for a follow-up. */
export function questionClause(query: string): string | undefined {
  if (query.length < 64 || !/[?？]$/u.test(query)) return
  const parts = query.split(/(?:[。！？]|[.!?](?=\s)|\r?\n)+/u).map(s => s.trim()).filter(Boolean)
  if (parts.length < 2) return
  const last = parts.at(-1)!
  if (last.length < 12 || last.length > 512 || last.length > query.length * 0.85) return
  return last
}

/** Select an extractive focus for long anchors using the already loaded
 * local encoder. No passage is sent to a remote query endpoint. Sample
 * throughout each anchor so the final paragraph also has a chance. */
export function semanticSpans(hits: readonly SearchHit[]): Span[] {
  const spans: Span[] = []
  for (const hit of hits.slice(0, 4)) {
    const window = hit.contextWindow
    if (!window || hit.hop) continue
    const parts = [...window.before, window.anchor, ...window.after]
    if (parts.reduce((n, p) => n + p.text.length, 0) < 100) continue
    const list: Span[] = []
    for (const part of parts) {
      if (/[|｜]|\x60{3}/u.test(part.text)
        || part.sourceSpans?.some(s => ['code', 'table', 'equation'].includes(s.blockType ?? ''))) continue
      let start = 0
      const append = (end: number) => {
        const text = part.text.slice(start, end).trim()
        if (text.length >= 6 && text.length <= 320) {
          list.push({ start: part.text.indexOf(text, start) + part.textStart, text, chunkId: part.chunkId, owner: hit.chunkId })
        }
        start = end
      }
      for (const m of part.text.matchAll(/[。！？]+[”’」』]*|[.?!](?=\s|$)|\r?\n+/gu)) append(m.index + m[0].length)
      append(part.text.length)
    }
    if (list.length < 2) continue
    const width = Math.min(6, list.length)
    for (let i = 0; i < width; i++) spans.push(list[Math.round(i * (list.length - 1) / (width - 1))])
  }
  return spans
}

export function semanticOffsets(spans: Span[], vectors: number[][]): Map<string, Span> {
  const best = new Map<string, Span>()
  const scores = new Map<string, number>()
  const query = vectors[0]
  if (!query?.length || vectors.length !== spans.length + 1) return best
  for (const [i, span] of spans.entries()) {
    if (query.length !== vectors[i + 1]?.length) continue
    const score = cosineSimilarity(query, vectors[i + 1])
    if (score > (scores.get(span.owner) ?? 0)) {
      scores.set(span.owner, score)
      best.set(span.owner, span)
    }
  }
  return best
}
