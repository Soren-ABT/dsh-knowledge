import { containsStrictIdentifier, type StrictIdentifier } from '../knowledge/identifier.js'
import type { KnowledgeService } from '../knowledge/index.js'
import { compileLexicalQuery } from '../knowledge/lexical-query.js'
import type { KnowledgeConfig, SearchResult } from '../knowledge/types.js'
import { lexicalFloor, LEXICAL_MIN_SCORE, quotedSubjects, type AutoRetrieveCandidate } from './auto-retrieve-selection.js'

/** A request may borrow a resident model only when the global configuration
 * and every participating library explicitly selected that hybrid target.
 * Recheck the snapshot after each await, including a failed model probe. */
export function localSearchPlan(knowledge: KnowledgeService, ids: readonly string[]) {
  const global = knowledge.getConfig()
  if (global.searchMode !== 'hybrid' || global.embeddingProvider !== 'local'
    || typeof knowledge.getLocalModelStatus !== 'function') return
  const target = global.embeddingModel
  const model = target?.trim()
  const url = global.embeddingBaseUrl
  const key = global.embeddingApiKey
  const matches = (config: KnowledgeConfig) => config.autoRetrieve && config.searchMode === 'hybrid'
    && config.embeddingProvider === 'local' && config.embeddingModel === target
    && config.embeddingBaseUrl === url && config.embeddingApiKey === key
  const eligible = (id: string) => {
    const config = knowledge.getConfigFor(id)
    return config.autoRetrieveWeight > 0 && matches(config)
  }
  if (!model || !ids.every(eligible)) return
  return {
    model,
    current: () => {
      if (!knowledge.isEnabled() || !matches(knowledge.getConfig())) return false
      const active = new Set(knowledge.resolveInvocationScope(undefined, true).enabled.map(base => base.id))
      return ids.every(id => active.has(id) && eligible(id))
    },
  }
}

// A rank alone does not tell us whether any neighbour is relevant. Demand
// both an absolute cosine floor and proximity to the strongest visible match.
const MIN_COSINE = 0.5
const COSINE_RATIO = 0.9

function validScore(score: number | undefined): score is number {
  return score !== undefined && Number.isFinite(score) && score >= 0 && score <= 1 + 1e-6
}

/** Use raw lane scores for admission. Preserve the searcher's fused order
 * only among admitted hits. A semantic supplement needs independent support
 * in the rendered anchor itself, never just in metadata or nearby chunks. */
export function localEvidenceGate(
  knowledge: KnowledgeService,
  result: SearchResult,
  candidates: readonly AutoRetrieveCandidate[],
  { query, text, identifiers, comparison, relevant }: {
    query: string
    text: string
    identifiers: readonly StrictIdentifier[]
    comparison: boolean
    relevant: (candidate: AutoRetrieveCandidate) => boolean
  },
) {
  const lexical = result.retrieval?.lexical
  const vector = result.retrieval?.vector
  const scores = candidates.map(({ hit }) => hit.lexicalScore).filter(validScore).sort((a, b) => b - a)
  const floor = Math.max(LEXICAL_MIN_SCORE, lexicalFloor(scores[0], scores[1]))
  const best = Math.max(0, ...candidates.map(({ hit }) => hit.vectorScore).filter(validScore))
  const cosine = Math.max(MIN_COSINE, COSINE_RATIO * best, knowledge.getConfig().similarityThreshold ?? 0)
  const { pairs, match } = compileLexicalQuery(query.toLowerCase())
  const quoted = quotedSubjects(text).filter(name => name.length >= 2 && name.length <= 40)
  const terms = pairs.filter(pair => !/[的了吗呢吧着过]/u.test(pair))
  const words = match.filter(term => /^[a-z]{3,}$/u.test(term))
  function grounded(body: string): boolean {
    if (identifiers.length) {
      const found = (id: StrictIdentifier) => containsStrictIdentifier(body, id)
      return comparison ? identifiers.some(found) : identifiers.every(found)
    }
    if (quoted.length && !quoted.some(value => containsStrictIdentifier(body, { value, kind: 'compound' }))) return false
    let count = 0
    for (const pair of terms) if (body.includes(pair) && ++count >= 2) return true
    const tokens = new Set(body.toLowerCase().match(/[a-z0-9_]+/gu))
    for (const word of words) if (tokens.has(word) && ++count >= 2) return true
    return false
  }
  return (candidate: AutoRetrieveCandidate): boolean => {
    const { hit, anchorText } = candidate
    if (lexical?.attempted && lexical.succeeded && lexical.returnedCount > 0
      && validScore(hit.lexicalScore) && hit.lexicalScore >= floor) return true
    if (!vector?.attempted || !vector.succeeded || !(vector.returnedCount > 0) || !validScore(hit.vectorScore)
      || hit.vectorScore < Math.max(cosine, knowledge.getConfigFor(hit.baseId).similarityThreshold ?? 0)) return false
    return !!anchorText && grounded(anchorText) && relevant({ ...candidate, matchText: anchorText, bodyText: anchorText })
  }
}
