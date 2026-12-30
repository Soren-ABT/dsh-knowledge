/**
 * Retrieval ranking. Three signals share one interface: BM25 lexical scoring,
 * cosine similarity over normalized vectors, and their Reciprocal Rank Fusion
 * hybrid, with optional Maximal Marginal Relevance for diverse results.
 * @module dsh-knowledge/knowledge/retrieval
 */

import type { KnowledgeChunk, SearchMode } from './types.js'
import { compileLexicalQuery, isShortCode, rankedQueryWords } from './lexical-query.js'
import { refinePassages } from './han-relevance.js'
import { coverComparison } from './comparison.js'
import { containsStrictIdentifier, identifierFragments, rankingIdentifiers, type StrictIdentifier } from './identifier.js'

/** The search/embedding text of a chunk: context (title/heading path) + body. */
export function searchTextOf(chunk: Pick<KnowledgeChunk, 'text' | 'context'>): string {
  return chunk.context !== undefined && chunk.context.length > 0 ? `${chunk.context}\n${chunk.text}` : chunk.text
}

// ── primitives ──────────────────────────────────────────────────────────────

/** Cosine similarity between two (assumed L2-normalized) vectors. */
export function cosineSimilarity(a: readonly number[], b: readonly number[]): number {
  if (a.length !== b.length || a.length === 0) return 0
  let dot = 0
  for (let i = 0; i < a.length; i += 1) dot += a[i] * b[i]
  return clamp01(dot)
}

const LATIN_WORD = /[a-z0-9_]+/g
const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]+/g

/**
 * Tokenize text: latin words (lowercased) plus CJK character bigrams, with
 * single CJK chars as a fallback so short queries still match. Deterministic.
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = []
  const lowered = text.toLowerCase()
  for (const match of lowered.match(LATIN_WORD) ?? []) {
    if (match.length > 1) tokens.push(match)
  }
  for (const run of lowered.match(CJK) ?? []) {
    if (run.length === 1) {
      tokens.push(run)
      continue
    }
    for (let i = 0; i < run.length - 1; i += 1) tokens.push(run.slice(i, i + 2))
  }
  return tokens
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value))
}

// ── BM25 ────────────────────────────────────────────────────────────────────

const BM25_K1 = 1.5
const BM25_B = 0.75

/** A corpus-built BM25 scorer: `score(id, queryTokens)` → raw BM25 score. */
export interface Bm25Scorer {
  score(id: string, queryTokens: readonly string[]): number
}

/** Build a BM25 scorer over a corpus of `{ id, text }` documents. */
export function buildBm25(documents: ReadonlyArray<{ id: string; text: string }>): Bm25Scorer {
  const docTokens = new Map<string, string[]>()
  const df = new Map<string, number>()
  let totalLength = 0
  for (const doc of documents) {
    const tokens = tokenize(doc.text)
    docTokens.set(doc.id, tokens)
    totalLength += tokens.length
    const seen = new Set<string>()
    for (const token of tokens) {
      if (!seen.has(token)) {
        df.set(token, (df.get(token) ?? 0) + 1)
        seen.add(token)
      }
    }
  }
  const n = documents.length
  const avgdl = n > 0 ? totalLength / n : 0
  return {
    score(id, queryTokens) {
      const tokens = docTokens.get(id)
      if (tokens === undefined || tokens.length === 0) return 0
      const tf = new Map<string, number>()
      for (const token of tokens) tf.set(token, (tf.get(token) ?? 0) + 1)
      let sum = 0
      for (const token of queryTokens) {
        const documentFrequency = df.get(token)
        if (documentFrequency === undefined) continue
        const idf = Math.log((n - documentFrequency + 0.5) / (documentFrequency + 0.5) + 1)
        const termFrequency = tf.get(token) ?? 0
        if (termFrequency === 0) continue
        const norm = termFrequency / (termFrequency + BM25_K1 * (1 - BM25_B + BM25_B * (tokens.length / avgdl)))
        sum += idf * norm
      }
      return sum
    },
  }
}

/** Map an unbounded BM25 score into [0, 1). */
export function normalizeBm25(raw: number): number {
  return raw / (raw + 1)
}

// ── fusion and diversity ────────────────────────────────────────────────────

export const RRF_K = 60

/**
 * Reciprocal Rank Fusion over id-ranked lists; returns id → fused score.
 * `weights` (parallel to `rankedLists`, defaults to 1 for each) scales each
 * list's contribution — e.g. [2, 1] doubles the first lane's pull.
 */
export function reciprocalRankFusion(
  rankedLists: ReadonlyArray<readonly string[]>,
  weights?: readonly number[],
): Map<string, number> {
  const fused = new Map<string, number>()
  for (let i = 0; i < rankedLists.length; i += 1) {
    const weight = weights?.[i] ?? 1
    rankedLists[i].forEach((id, index) => {
      fused.set(id, (fused.get(id) ?? 0) + weight / (RRF_K + index + 1))
    })
  }
  return fused
}

/** Re-rank hits for diversity using Maximal Marginal Relevance. */
export function maximalMarginalRelevance(
  hits: readonly RankedHit[],
  byId: ReadonlyMap<string, { embedding?: number[] }>,
  queryVector: readonly number[],
  lambda: number,
  topK: number,
): RankedHit[] {
  // Missing vectors and incompatible model widths give no diversity signal.
  // Keep their fused positions, even when an index is only partially built.
  const slots: number[] = []
  const remaining: { hit: RankedHit; embedding: number[]; penalty: number }[] = []
  for (let i = 0; i < hits.length; i++) {
    const hit = hits[i]
    const embedding = byId.get(hit.id)?.embedding
    if (embedding === undefined || embedding.length !== queryVector.length) continue
    slots.push(i)
    remaining.push({ hit, embedding, penalty: 0 })
  }
  const result = [...hits]
  if (remaining.length < 2) return result
  // The maximum similarity to the selected set changes only through the
  // latest addition. Each pair needs at most one dot product, O(nk) total.
  let last: number[] | undefined
  const target = Math.min(remaining.length, topK)
  let count = 0
  while (count < target) {
    let bestIndex = 0
    let bestScore = Number.NEGATIVE_INFINITY
    for (let i = 0; i < remaining.length; i += 1) {
      const candidate = remaining[i]
      if (last && lambda !== 1 && candidate.penalty < 1) {
        candidate.penalty = Math.max(candidate.penalty, cosineSimilarity(candidate.embedding, last))
      }
      const score = lambda * candidate.hit.score - (1 - lambda) * candidate.penalty
      if (score > bestScore) {
        bestScore = score
        bestIndex = i
      }
    }
    const [picked] = remaining.splice(bestIndex, 1)
    result[slots[count++]] = picked.hit
    last = picked.embedding
  }
  for (const { hit } of remaining) result[slots[count++]] = hit
  return result
}

function lookupIdentifier(query: string): StrictIdentifier | undefined {
  const ids = rankingIdentifiers(query)
  if (ids.length) {
    // INC-123456 can yield both the ticket and its numeric component. Avoid
    // pinning one side of a genuine comparison between different tickets.
    const key = ids.find(id => id.kind === 'compound') ?? ids[0]
    if (ids.every(id => id === key || (key.kind === 'compound' && id.kind === 'numeric'
      && containsStrictIdentifier(key.value, id)))) return key
    return
  }
  const codes = compileLexicalQuery(query).short.filter(isShortCode)
  if (codes.length === 1) return { value: codes[0], kind: 'compound' }
}

/** Keep stable ties in the original display order. */
export function lexicalLeader(hits: readonly RankedHit[]): number {
  let best = 0
  for (let i = 1; i < hits.length; i++) {
    if ((hits[i].lexicalScore ?? 0) > (hits[best].lexicalScore ?? 0)) best = i
  }
  return hits.length ? best : -1
}

/** A literal lookup can lose its exact match to a suffix collision voted for
 * by both lanes, especially when the exact row is still awaiting its vector.
 * Reserve just the first slot for a verified lexical winner. Keep RRF scores
 * and the remainder of the fused/diversified ranking intact. */
export function preferHybridLiteral(
  query: string, hits: RankedHit[], byId: ReadonlyMap<string, Pick<KnowledgeChunk, 'text' | 'context'>>,
): RankedHit[] {
  if (hits.length < 2 || !/[0-9_.]/.test(query)) return hits
  const identifier = lookupIdentifier(query)
  if (!identifier) return hits
  const best = lexicalLeader(hits)
  if (best === 0) return hits
  const matches = (hit: RankedHit) => {
    const chunk = byId.get(hit.id)
    return chunk !== undefined && containsStrictIdentifier(searchTextOf(chunk), identifier)
  }
  if (matches(hits[0]) || !matches(hits[best])) return hits
  return [hits[best], ...hits.slice(0, best), ...hits.slice(best + 1)]
}

// ── orchestration ───────────────────────────────────────────────────────────

export interface RankableChunk {
  id: string
  text: string
  embedding?: number[]
}

export interface RankOptions {
  mode: SearchMode
  topK: number
  threshold: number
  mmr: boolean
  mmrLambda: number
  queryVector?: number[]
  rrfVectorWeight?: number
  /** The semantic router may have adjusted the neutral configuration. */
  automaticFusion?: boolean
  /** Same optional local collection step as the SQLite branch. */
  refineHybrid?: (dense: Lane, sparse: Lane, base: RankedHit[]) => RankedHit[]
}

export interface RankedHit {
  id: string
  score: number
  vectorScore?: number
  lexicalScore?: number
}

// A two-lane shortlist has a very different depth from query-variant
// consensus (RRF_K=60). With k=1, either lane's first result beats a
// document ranked fourth in both lanes at equal weights. Keep the two raw
// scores: neither a fused rank nor a missing lane is a confidence estimate.
const HYBRID_K = 1
const CALIBRATED_K = 5
const CALIBRATION_DEPTH = 40
type Lane = readonly Pick<RankedHit, 'id' | 'score'>[]

/** Relative separation within a lane. A nearly flat top ten has little
 * evidence for its leader. The small floor dampens rounding noise; never
 * compare raw BM25 and cosine values to each other. */
function leaderSeparation(hits: Lane): number {
  const range = hits[0].score - hits[Math.min(9, hits.length - 1)].score
  return (hits[0].score - hits[1].score) / (range + 0.01)
}

// Measure asymmetric agreement. A lane's leaders are more credible when
// they also appear in the other shortlist. Bound this work for in-memory
// stores where a lane may contain the entire corpus.
function confirmedLeaders(lane: Lane, other: Lane): number {
  let count = 0
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < Math.min(20, other.length); j++) {
      if (lane[i].id !== other[j].id) continue
      count++
      break
    }
  }
  return count / 5
}

function fusionPolicy(vector: Lane, lexical: Lane, weight: number, query: string | undefined, automatic: boolean) {
  const fixed = { vectorWeight: weight, calibrated: false }
  // Preserve explicit weights and cross-language penalties.
  if (!automatic || weight < 1 || !query || vector.length < 3 || lexical.length < 3) return fixed
  for (const lane of [vector, lexical]) {
    for (let index = 0; index < Math.min(CALIBRATION_DEPTH, lane.length); index++) {
      const score = lane[index].score
      if (!Number.isFinite(score) || score < 0 || score > 1 || (index && score > lane[index - 1].score)) return fixed
    }
  }
  const preferText = /["“《`]|分别|各自|对比|比较|区别|差异|\b(?:compare|versus|vs)\b/iu.test(query)
    || rankingIdentifiers(query).length > 0
  const margin = leaderSeparation(vector) - leaderSeparation(lexical)
  if (preferText || Math.min(vector.length, lexical.length) < 10) {
    // Keep the existing text prior for literals, comparisons and short lists.
    if (weight !== 1) return fixed
    const bounded = Math.max(0.5, Math.min(preferText ? 0.85 : 2, 0.85 * Math.exp(1.25 * margin)))
    return { vectorWeight: bounded, calibrated: false }
  }
  const agreement = confirmedLeaders(vector, lexical) - confirmedLeaders(lexical, vector)
  // Halve the automatic semantic boost on the log scale before combining
  // it with query-local evidence. Neither lane can get over twice the vote.
  const prior = Math.sqrt(weight) * Math.exp(1.25 * margin + 0.5 * agreement)
  return { vectorWeight: Math.max(0.5, Math.min(2, prior)), calibrated: true }
}

// Use a less top-heavy k=5 for two deep lists. The cubed relative score
// limits tail votes. Flat scores fall back smoothly to rank alone.
function calibratedVote(lane: Lane) {
  const tail = lane[Math.min(CALIBRATION_DEPTH, lane.length) - 1].score
  const range = lane[0].score - tail
  const share = 0.5 * range / (range + 0.01)
  return (index: number) => {
    const relative = range && index < CALIBRATION_DEPTH ? (lane[index].score - tail) / range : 0
    const rank = (CALIBRATED_K + 1) / (CALIBRATED_K + 1 + index)
    return ((1 - share) * rank + share * relative ** 3) / (HYBRID_K + 1)
  }
}

export function fuseHybrid(
  vector: Lane,
  lexical: Lane,
  weight: number,
  query?: string,
  automatic = weight === 1,
): RankedHit[] {
  const { vectorWeight, calibrated } = fusionPolicy(vector, lexical, weight, query, automatic)
  const denseVote = calibrated ? calibratedVote(vector) : undefined
  const textVote = calibrated ? calibratedVote(lexical) : undefined
  const maxScore = (vectorWeight + 1) / (HYBRID_K + 1)
  const merged = new Map<string, RankedHit>()
  for (let i = 0; i < vector.length; i++) {
    const { id, score } = vector[i]
    const vote = denseVote ? vectorWeight * denseVote(i) : vectorWeight / (HYBRID_K + i + 1)
    merged.set(id, { id, vectorScore: score, score: vote })
  }
  for (let i = 0; i < lexical.length; i++) {
    const { id, score } = lexical[i]
    const hit = merged.get(id) ?? { id, score: 0 }
    hit.lexicalScore = score
    hit.score += textVote ? textVote(i) : 1 / (HYBRID_K + i + 1)
    merged.set(id, hit)
  }
  const hits = [...merged.values()]
  for (const hit of hits) hit.score /= maxScore
  return hits
}

/** Rank candidates with the selected strategy, then threshold + top-k. */
export function rank(query: string, candidates: readonly RankableChunk[], options: RankOptions): RankedHit[] {
  const queryTokens = [...new Set(rankedQueryWords(tokenize(query)))]
  const identifiers = rankingIdentifiers(query)
  const fragments = identifierFragments(identifiers)
  const codes = queryTokens.filter(term => isShortCode(term) && !fragments.has(term))
  const vectorAvailable = options.queryVector !== undefined
    && candidates.some(candidate => candidate.embedding !== undefined && candidate.embedding.length === options.queryVector!.length)

  let mode: 'hybrid' | 'vector' | 'lexical'
  if (options.mode === 'vector' || options.mode === 'hybrid') mode = options.mode
  else if (options.mode === 'lexical') mode = 'lexical'
  else mode = vectorAvailable ? 'hybrid' : 'lexical'
  if (mode !== 'lexical' && !vectorAvailable) mode = 'lexical'

  const lexical = new Map<string, number>()
  if (mode !== 'vector') {
    const scorer = buildBm25(candidates)
    // The word tokenizer intentionally skips isolated letters and digits.
    // Keep whole keys like X-1 eligible via the same exact-match fallback
    // used by the SQL lane, without admitting their one-letter fragments.
    const literalOnly = identifiers.slice(0, 8).filter(key => !tokenize(key.value).length)
    for (const candidate of candidates) {
      if (codes.length && !scorer.score(candidate.id, codes)) continue
      const score = normalizeBm25(scorer.score(candidate.id, queryTokens))
      if (score > 0) lexical.set(candidate.id, score)
      else if (literalOnly.some(key => containsStrictIdentifier(candidate.text, key))) lexical.set(candidate.id, 0.25)
    }
    if (lexical.size > 1 && (identifiers.length || /[\p{Script=Han}_]/u.test(query))) {
      const ordered = candidates.filter(c => lexical.has(c.id))
        .map(c => ({ id: c.id, text: c.text, score: lexical.get(c.id)! }))
        .sort((a, b) => b.score - a.score)
      const pool = ordered.slice(0, Math.max(32, options.topK))
      const cutoff = pool.at(-1)!.score
      for (const key of identifiers.slice(0, 8)) {
        const match = ordered.find(c => containsStrictIdentifier(c.text, key))
        if (match && !pool.includes(match)) pool.push(match)
      }
      const refined = coverComparison(query, refinePassages(query, pool, pool.length), pool.length)
      // Preserve the tail for fusion without comparing its uncalibrated
      // BM25 values to scores on a different scale.
      const remaining = new Set(pool.map(hit => hit.id))
      const ceiling = refined.at(-1)!.score / cutoff
      for (const [id, score] of lexical) if (!remaining.has(id)) lexical.set(id, score * ceiling)
      for (const hit of refined) lexical.set(hit.id, hit.score)
    }
  }

  const vector = new Map<string, number>()
  if (options.queryVector !== undefined) {
    for (const candidate of candidates) {
      if (candidate.embedding !== undefined && candidate.embedding.length === options.queryVector.length) {
        vector.set(candidate.id, cosineSimilarity(options.queryVector, candidate.embedding))
      }
    }
  }

  let ranked: RankedHit[]
  if (mode === 'vector') {
    ranked = [...vector.entries()].map(([id, score]) => ({ id, score, vectorScore: score }))
  } else if (mode === 'lexical') {
    ranked = [...lexical.entries()].map(([id, score]) => ({ id, score, lexicalScore: score }))
  } else {
    const ordered = (scores: Map<string, number>) => [...scores].sort((a, b) => b[1] - a[1])
      .map(([id, score]) => ({ id, score }))
    const dense = ordered(vector), sparse = ordered(lexical)
    ranked = fuseHybrid(dense, sparse, options.rrfVectorWeight ?? 1, query, options.automaticFusion)
    if (options.refineHybrid) ranked = options.refineHybrid(dense, sparse, ranked)
  }

  ranked.sort((a, b) => b.score - a.score)

  const diversify = options.mmr && options.mmrLambda > 0 && options.queryVector !== undefined
  const literal = mode === 'hybrid' && (identifiers.length > 0 || codes.length > 0)
  if (diversify || literal) {
    const byId = new Map(candidates.map(candidate => [candidate.id, candidate]))
    if (diversify) {
      ranked = maximalMarginalRelevance(ranked, byId, options.queryVector!, options.mmrLambda, Math.max(options.topK * 3, 12))
    }
    if (literal) ranked = preferHybridLiteral(query, ranked, byId)
  }

  return ranked.filter(hit => hit.score >= options.threshold).slice(0, options.topK)
}
