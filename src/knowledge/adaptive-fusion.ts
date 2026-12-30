import { rankingIdentifiers } from './identifier.js'
import { retainsLiteralCoverage } from './literal-coverage.js'
import { NEIGHBOR_DEPTH, backgroundSimilarity, geometry, lexicalFeedback, neighborhood } from './neighborhood.js'
import trees from './neighborhood-model.json' with { type: 'json' }
import type { RankedHit } from './retrieval.js'
import { treeMargin } from './tree-model.js'
import type { KnowledgeChunk } from './types.js'

type Lane = readonly Pick<RankedHit, 'id' | 'score'>[]
type Pool = ReadonlyMap<string, Pick<KnowledgeChunk, 'text' | 'context' | 'embedding'>>
export type LiteralBaseline = { ranking: readonly RankedHit[]; chunks: Pool }

/** Only use the general learned model for unconstrained natural language. */
export function adaptableQuestion(query: string) {
  return query.length <= 512 && !/["“《\x60]|分别|各自|对比|比较|区别|差异|\b(?:compare|versus|vs)\b/iu.test(query)
    && rankingIdentifiers(query).length === 0
}

const nestedEncoder = (model: string) => model.trim().toLowerCase() === 'ieityuan/yuan-embedding-2.0-zh'

/** The separate literal-aware path requires a known encoder. Never infer
 * that an arbitrary vector has nested representations from its width. */
export function canAdaptFusion(query: string, model: string) {
  return adaptableQuestion(query) || (query.length <= 512 && nestedEncoder(model) && /\p{Script=Han}/u.test(query))
}

function prefixCosine(a: ArrayLike<number>, b: ArrayLike<number>, length: number) {
  let ab = 0, aa = 0, bb = 0
  for (let i = 0; i < length; i++) {
    ab += a[i] * b[i]
    aa += a[i] * a[i]
    bb += b[i] * b[i]
  }
  return ab / Math.sqrt(aa * bb)
}

/** This particular encoder trains nested representations. Only use its
 * prefix similarities as additional signals after full-width retrieval.
 * Arbitrary embeddings of the same width need not have that property. */
function nestedScores(
  query: string, vector: readonly number[], dense: Lane, sparse: Lane, pool: Pool,
  base: readonly RankedHit[], ordinary: boolean,
) {
  const local = geometry(query, vector, dense, sparse, pool, 1)
  if (!local) return
  const { ids, docs, d } = local
  const votes = new Map(ids.map(id => [id, NaN]))
  for (const hit of base) {
    if (votes.has(hit.id)) votes.set(hit.id, hit.score)
  }
  if (!ordinary || sparse.length < 10) {
    // With few lexical hits or explicit terms, use the existing lexical
    // prior as a bounded adjustment in the scale of the dense neighborhood.
    return { ids, scores: docs.map(({ sim }, i) => sim + d.span * votes.get(ids[i])!) }
  }
  const corroborated = docs.some(row => row.dr < 15 && row.lr < 3)
  const feedback = corroborated ? lexicalFeedback(local) : undefined
  const background = backgroundSimilarity(local)
  const consensus = d.span * (corroborated ? 0.04 : 0.01)
  const uncertainty = 1 - Math.min(1, Math.max(0, d.gap))
  const scores = docs.map(({ embedding, sim }, i) => {
    let raw = sim
    if (feedback) {
      const short = prefixCosine(vector, embedding, 256)
      const medium = prefixCosine(vector, embedding, 896)
      raw = (0.5 * sim + 0.25 * (short + medium) + 0.12 * feedback[i]) / 1.12
    }
    // Suppress generic neighbors when the leading dense votes are close.
    return raw + uncertainty * (consensus * votes.get(ids[i])! - 0.06 * background[i])
  })
  return { ids, scores }
}

function learnedScores(query: string, vector: readonly number[], dense: Lane, sparse: Lane, pool: Pool) {
  const features = neighborhood(query, vector, dense, sparse, pool)
  if (features) return { ids: features.ids, scores: features.rows.map(row => treeMargin(trees, row)) }
}

/** Rerank a bounded union without new embeddings or a second database
 * scan. Keep both native scores and every tail candidate for live refill.
 * A returned score describes this ordering, not answerability. */
export function adaptiveFusion(
  query: string, model: string, vector: readonly number[], dense: Lane, sparse: Lane,
  base: readonly RankedHit[], pool: Pool,
  original?: LiteralBaseline,
): RankedHit[] | undefined {
  const ordinary = adaptableQuestion(query)
  const nested = nestedEncoder(model) && vector.length === 1792
  if (!ordinary && (!nested || !canAdaptFusion(query, model))) return
  const result = nested ? nestedScores(query, vector, dense, sparse, pool, base, ordinary)
    : learnedScores(query, vector, dense, sparse, pool)
  if (!result) return
  const { ids, scores } = result
  if (!scores.every(Number.isFinite)) return
  const values = new Map(ids.map((id, i) => [id, scores[i]]))
  if (!nested) {
    const sorted = [...scores].sort((a, b) => b - a)
    const scale = Math.max(0.1, sorted[0] - sorted[NEIGHBOR_DEPTH / 2 - 1])
    // Shrink the learned margin back towards the original fusion. A tied
    // prediction alone does not displace a candidate backed by both lanes.
    for (const hit of base) {
      const score = values.get(hit.id)
      if (score !== undefined) values.set(hit.id, (score - sorted[0]) / scale + 0.65 * hit.score)
    }
  }
  const strongest = Math.max(...values.values())
  const weakest = Math.min(...values.values())
  if (!(strongest - weakest > 1e-8)) return
  // Map the union into a positive range. Lower untouched reserves must
  // stay behind it, in the original order, even for very flat predictions.
  const ranked = base.map(hit => {
    const value = values.get(hit.id)
    const score = value === undefined ? 0.05 * hit.score :
      0.06 + 0.94 * ((value - weakest) / (strongest - weakest))
    return { ...hit, score }
  })
  if (!ordinary && !retainsLiteralCoverage(query, original?.ranking ?? base, ranked, original?.chunks ?? pool)) return
  return ranked
}
