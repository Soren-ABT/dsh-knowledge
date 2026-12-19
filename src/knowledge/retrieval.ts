/**
 * Retrieval ranking. Three signals share one interface: BM25 lexical scoring,
 * cosine similarity over normalized vectors, and their Reciprocal Rank Fusion
 * hybrid, with optional Maximal Marginal Relevance for diverse results.
 * @module dsh-knowledge/knowledge/retrieval
 */

import type { KnowledgeChunk, SearchMode } from './types.js'
import { isShortCode, rankedQueryWords } from './lexical-query.js'
import { refinePassages } from './han-relevance.js'
import { coverComparison } from './comparison.js'
import { containsStrictIdentifier, identifierFragments, rankingIdentifiers } from './identifier.js'

/** The search/embedding text of a chunk: context (title/heading path) + body. */
export function searchTextOf(chunk: KnowledgeChunk): string {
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

const LATIN_WORD = /[a-z0-9_]+/gi
const CJK = /[\u3040-\u30ff\p{Script=Han}\uac00-\ud7af]+/gu

/**
 * Tokenize text: latin words (lowercased) plus CJK character bigrams, with
 * single CJK chars as a fallback so short queries still match. Deterministic.
 */
export function tokenize(text: string): string[] {
  return splitTerms(text.toLowerCase())
}

// Retain acronym casing until query filler has been removed. Iterate over
// Unicode code points so supplementary Han characters remain intact.
function splitTerms(text: string): string[] {
  const tokens: string[] = []
  for (const match of text.match(LATIN_WORD) ?? []) {
    if (match.length > 1) tokens.push(match)
  }
  for (const run of text.match(CJK) ?? []) {
    let previous = ''
    for (const point of run) {
      if (previous) tokens.push(previous + point)
      previous = point
    }
    if (previous === run) tokens.push(run)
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

const referenceCode = /^\p{L}[\p{L}\p{N}]{0,15}[-/]\d{2,16}(?:[-/][\p{L}\p{N}]{1,16}){0,3}$/u
const compounds = /[\p{L}\p{N}_]+(?:[-/][\p{L}\p{N}_]+)+/gu

/** A complete reference number is stronger evidence than a similar prefix. */
export function referenceMatcher(query: string): ((chunk: KnowledgeChunk) => boolean) | undefined {
  if (!referenceCode.test(query)) return
  const expected = query.toLowerCase()
  return chunk => (searchTextOf(chunk).match(compounds) ?? []).some(value => value.toLowerCase() === expected)
}

/** A descriptive query can still name a single record. Do not pick a side
 * in comparisons, or treat a code buried in a path as a requested record. */
export function queryReferenceMatcher(query: string) {
  const references = new Set<string>()
  for (const { 0: value, index } of query.matchAll(compounds)) {
    if (!referenceCode.test(value) || /[-/]/.test(query[index - 1] ?? '') ||
        /[-/]/.test(query[index + value.length] ?? '')) continue
    references.add(value.toLowerCase())
  }
  if (references.size === 1) return referenceMatcher([...references][0]!)
}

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

// Diversify for the requested result count, independently of the larger
// shortlist retained for optional reranking.
export const mmrTarget = (topK: number): number => Math.max(topK * 3, 12)

/** Re-rank hits for diversity using Maximal Marginal Relevance. */
export function maximalMarginalRelevance(
  hits: readonly RankedHit[],
  byId: ReadonlyMap<string, { embedding?: number[]; embeddingModel?: string }>,
  queryVector: readonly number[],
  lambda: number,
  topK: number,
  encoder?: string,
): RankedHit[] {
  if (lambda === 1) return [...hits]
  const remaining: RankedHit[] = []
  const slots: number[] = []
  for (const [index, hit] of hits.entries()) {
    const row = byId.get(hit.id)
    const valid = row?.embedding?.length === queryVector.length && (encoder === undefined || row.embeddingModel === encoder)
    if (valid) { remaining.push(hit); slots.push(index) }
  }
  if (remaining.length < 2) return [...hits]

  const selected: RankedHit[] = []
  const target = slots.filter(index => index < topK).length
  // The penalty is the maximum over all previous picks. Only the newest
  // pick can raise it, so evaluate each pair once and preserve tie order.
  const penalties = new Map<RankedHit, number>()
  while (selected.length < target && remaining.length > 0) {
    const latest = selected.at(-1)
    const picked = latest ? byId.get(latest.id)!.embedding : undefined
    let bestIndex = 0
    let bestScore = Number.NEGATIVE_INFINITY
    for (let i = 0; i < remaining.length; i += 1) {
      const hit = remaining[i]
      let maxSimilarity = 0
      if (picked) {
        const embedding = byId.get(hit.id)!.embedding!
        maxSimilarity = Math.max(penalties.get(hit) ?? 0, cosineSimilarity(embedding, picked))
        penalties.set(hit, maxSimilarity)
      }
      const score = lambda * hit.score - (1 - lambda) * maxSimilarity
      if (score > bestScore) {
        bestScore = score
        bestIndex = i
      }
    }
    selected.push(remaining.splice(bestIndex, 1)[0])
  }
  // A lexical hit has no defensible similarity penalty. Keep its fused
  // rank and diversify only the slots with comparable vectors.
  const ranked = [...hits]
  for (const [index, hit] of [...selected, ...remaining].entries()) ranked[slots[index]!] = hit
  return ranked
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
  rrfVectorWeight?: number
  queryVector?: number[]
}

export interface RankedHit {
  id: string
  score: number
  vectorScore?: number
  lexicalScore?: number
}

/** Rank candidates with the selected strategy, then threshold + top-k. */
export function rank(query: string, candidates: readonly RankableChunk[], options: RankOptions): RankedHit[] {
  return rankWithLanes(query, candidates, options).hits
}

/** Report whether vectors participated before the top-K cut. A query
 * embedding alone does not establish that any document used the encoder. */
export function rankWithLanes(query: string, candidates: readonly RankableChunk[], options: RankOptions, poolSize = options.topK) {
  const vectorAvailable = options.queryVector !== undefined
    && candidates.some(candidate => candidate.embedding !== undefined && candidate.embedding.length === options.queryVector!.length)

  let mode: 'hybrid' | 'vector' | 'lexical'
  if (options.mode === 'vector' || options.mode === 'hybrid') mode = options.mode
  else if (options.mode === 'lexical') mode = 'lexical'
  else mode = vectorAvailable ? 'hybrid' : 'lexical'
  if (mode === 'vector' && !vectorAvailable) return { hits: [], usedVectors: false }
  if (mode !== 'lexical' && !vectorAvailable) mode = 'lexical'

  const lexical = new Map<string, number>()
  if (mode !== 'vector') {
    const queryTokens = [...new Set(rankedQueryWords(splitTerms(query)).map(term => term.toLowerCase()))]
    const identifiers = rankingIdentifiers(query)
    const fragments = identifierFragments(identifiers)
    const codes = queryTokens.filter(term => isShortCode(term) && !fragments.has(term))
    const scorer = buildBm25(candidates)
    for (const candidate of candidates) {
      if (codes.length && !scorer.score(candidate.id, codes)) continue
      const score = normalizeBm25(scorer.score(candidate.id, queryTokens))
      if (score > 0) lexical.set(candidate.id, score)
    }
    if (lexical.size > 1 && (identifiers.length || /[\p{Script=Han}_]/u.test(query))) {
      const ordered = candidates.filter(c => lexical.has(c.id))
        .map(c => ({ id: c.id, text: c.text, score: lexical.get(c.id)! }))
        .sort((a, b) => b.score - a.score)
      const pool = ordered.slice(0, Math.max(32, poolSize))
      const cutoff = pool.at(-1)!.score
      for (const key of identifiers.slice(0, 8)) {
        const match = ordered.find(c => containsStrictIdentifier(c.text, key))
        if (match && !pool.includes(match)) pool.push(match)
      }
      const refined = coverComparison(query, refinePassages(query, pool, pool.length), pool.length, () => ordered)
      // Insert winners first so stable ties retain comparison coverage.
      // Scale the remaining BM25 results to the new cutoff for fusion.
      const ceiling = refined.at(-1)!.score / cutoff
      lexical.clear()
      for (const hit of refined) lexical.set(hit.id, hit.score)
      for (const { id, score } of ordered) if (!lexical.has(id)) lexical.set(id, Math.min(score, cutoff) * ceiling)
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
    const vectorOrder = [...vector.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)
    const lexicalOrder = [...lexical.entries()].sort((a, b) => b[1] - a[1]).map(([id]) => id)
    const vectorWeight = options.rrfVectorWeight ?? 1
    const fused = reciprocalRankFusion([vectorOrder, lexicalOrder], [vectorWeight, 1])
    const maxFused = (vectorWeight + 1) / (RRF_K + 1)
    ranked = candidates.filter(candidate => fused.has(candidate.id)).map(candidate => ({
      id: candidate.id,
      score: (fused.get(candidate.id) ?? 0) / maxFused,
      vectorScore: vector.get(candidate.id),
      lexicalScore: lexical.get(candidate.id),
    }))
  }

  ranked.sort((a, b) => b.score - a.score)

  if (options.mmr && options.mmrLambda > 0 && options.queryVector !== undefined) {
    const byId = new Map(candidates.map(candidate => [candidate.id, candidate]))
    ranked = maximalMarginalRelevance(ranked, byId, options.queryVector, options.mmrLambda, mmrTarget(options.topK))
  }

  return { hits: ranked.filter(hit => hit.score >= options.threshold).slice(0, poolSize), usedVectors: mode !== 'lexical' }
}
