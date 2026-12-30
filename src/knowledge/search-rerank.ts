import { estimateContextTokens, serializeContextWindow } from './context-protocol.js'
import { localModelCacheDir } from './embed.js'
import { rankingIdentifiers } from './identifier.js'
import { localRerankChildIsWarm } from './local-rerank.js'
import { throwIfAborted } from './net.js'
import { rerankCandidates, rerankErrorDetail, rerankTechnicalMessage } from './rerank.js'
import { attachContextWindows, type DocumentCheck, type SearchCandidate, type SearchFocus } from './search-context.js'
import type { Store } from './store.js'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'
import type { KnowledgeConfig, RerankErrorDetail, RerankStatus, SearchHit } from './types.js'

/** Extra deadline granted to a COLD local rerank child so its model load is not
 *  charged to the inference budget of the query that triggered it (issue #18). */
const LOCAL_RERANK_LOAD_ALLOWANCE_MS = 120_000

const RERANK_EVIDENCE_TOKENS = 352
const RERANK_QUERY_TOKENS = 128
const RERANK_TITLE_TOKENS = 64
const BGE_RERANKER = 'local:Xenova/bge-reranker-base'

/** Local BGE pads a batch to its longest pair. Limit both dimensions, while
 * preserving the complete question budget. Allow wider excerpts and more
 * alternatives for complex prompts or disagreement between the two lanes.
 * Similar model numbers and settings need more text around the shared key.
 * This budget applies only to scoring. Search returns freshly composed
 * full-size context for the winners. */
function localBudget(query: string, hits: SearchCandidate[], topK: number) {
  // A shared first hit says little about coverage of later clauses. Give
  // each lane additional seats for enumerations and multi-part questions.
  const compound = /[；;、]|[?？]\s*\S|[，,].+[，,]|以及|同时还|\b(?:both|as well as)\b/iu.test(query)
  if (compound) return { limit: Math.max(4, topK), depth: Math.min(4, topK), evidence: 48 }
  const complex = estimateContextTokens(query) > 48
    || /分别|各自|对比|比较|区别|差异|\b(?:compare|versus|vs)\b/iu.test(query)
  const lexical = hits[0]?.lexicalScore
  const dense = hits[0]?.vectorScore
  const consensus = lexical !== undefined && dense !== undefined
    && hits.every(hit => (hit.lexicalScore ?? -Infinity) <= lexical && (hit.vectorScore ?? -Infinity) <= dense)
  const extra = complex ? 2 : consensus ? 0 : 1
  return {
    limit: Math.max(4, topK + extra),
    depth: 1,
    evidence: complex ? 72 : rankingIdentifiers(query).length ? 64 : 48,
  }
}

/** The local cross-encoder pays per pair. Keep the best individual lane
 * candidates even with extreme fusion weights. Never truncate the fallback
 * ranking, a grouped request, a multi-query search or a remote request. */
export function hybridRerankPool<T extends SearchCandidate>(
  hits: T[], topK: number, limit = Math.max(12, 2 * topK), depth = 1,
): T[] {
  if (hits.length <= limit) return hits
  const keep = new Set(hits.slice(0, topK))
  for (const key of ['lexicalScore', 'vectorScore'] as const) {
    if (depth > 1) {
      const leaders = hits.filter(hit => hit[key] !== undefined).sort((a, b) => b[key]! - a[key]!)
      for (const hit of leaders.slice(0, depth)) keep.add(hit)
      continue
    }
    const leader = hits.reduce((best, hit) => (hit[key] ?? -Infinity) > (best[key] ?? -Infinity) ? hit : best)
    if (leader[key] !== undefined) keep.add(leader)
  }
  for (const hit of hits) {
    if (keep.size >= limit) break
    keep.add(hit)
  }
  return hits.filter(hit => keep.has(hit))
}

export class SearchReranker {
  private readonly rerankLogState = new Map<string, string>()

  constructor(
    private readonly warn: (message: string) => void,
    private readonly localInference?: (active: boolean) => void,
  ) {}

  /** One canonical rerank stage for both single-query retrieval and RRF-fused
   * multi-query retrieval. It owns contextual input, deadline/retry policy,
   * stable tie handling, structured degradation, and original-order fallback. */
  async apply(
    store: Store,
    config: KnowledgeConfig,
    query: string,
    input: readonly SearchCandidate[],
    topK: number,
    options: { allowed: () => boolean; matchesDocument?: DocumentCheck; signal?: AbortSignal; focus?: SearchFocus; hybrid?: boolean },
  ): Promise<{ hits: SearchCandidate[]; reranked: boolean; rerank?: RerankStatus }> {
    const { signal, allowed, matchesDocument } = options
    throwIfAborted(signal)
    const original = [...input]
    const rerankModel = allowed() ? config.rerankModel.trim() : ''
    if (rerankModel === '') return { hits: original, reranked: false }
    const budget = options.hybrid && rerankModel === BGE_RERANKER ? localBudget(query, original, topK) : undefined
    const pool = options.hybrid && rerankModel.startsWith('local:')
      ? hybridRerankPool(original, topK, budget?.limit, budget?.depth) : original
    const evidenceTokens = budget?.evidence ?? RERANK_EVIDENCE_TOKENS
    const titleTokens = Math.min(RERANK_TITLE_TOKENS, Math.floor(evidenceTokens / 4))
    const evidenceText = (hit: SearchHit) => rerankEvidenceText(hit, titleTokens, evidenceTokens)
    const currentEvidence = (selection = pool) => attachContextWindows(
      store, selection, options.focus ?? query, config.siblingChunks, evidenceTokens,
      matchesDocument, title => rerankTitleReserve(title, titleTokens),
    )
    let contextual = currentEvidence()
    // A WAL scan can outlive a document. In the exceptional case where
    // anchors disappeared, distrust the original consensus and use the
    // wider reserve pool to reselect both leaders from live evidence.
    if (pool !== original && contextual.length < pool.length) {
      contextual = hybridRerankPool(currentEvidence(original), topK)
    }
    const candidateCount = contextual.length
    if (candidateCount <= 1) {
      return {
        hits: contextual,
        reranked: false,
        rerank: this.notNeededRerankStatus(rerankModel, candidateCount),
      }
    }

    const rerankQuery = fitRerankQuery(query)
    const rerankStartedAt = Date.now()
    // A cold local child loads ~280MB before it can score anything, and that load
    // shares this single deadline with the inference it precedes. Without an
    // allowance the first query after a restart (or after an idle release) could
    // be killed mid-load, which used to latch the readiness gate and leave the
    // reranker unusable until a manual self-test (issue #18). The allowance is
    // granted only when the child has not scored anything yet.
    const rerankTimeoutMs = rerankModel.startsWith('local:')
      ? config.localRerankTimeoutMs + (localRerankChildIsWarm(rerankModel.slice('local:'.length).trim(), localModelCacheDir())
        ? 0 : LOCAL_RERANK_LOAD_ALLOWANCE_MS)
      : 60_000
    try {
      const candidates = contextual.map(hit => ({ id: hit.chunkId, text: evidenceText(hit) }))
      // Compare the exact input, including title, heading, source labels and
      // neighbours. Share a score only within this request. Keep the original
      // list for retry validation, citation identity and stable tie breaking.
      const distinct = new Map<string, typeof candidates[number]>()
      for (const candidate of candidates) {
        if (!distinct.has(candidate.text)) distinct.set(candidate.text, candidate)
      }
      const local = rerankModel.startsWith('local:')
      if (local) this.localInference?.(true)
      const scores = await rerankCandidates(
        config.rerankBaseUrl,
        rerankModel,
        config.rerankApiKey,
        rerankQuery,
        [...distinct.values()],
        {
          topN: Math.min(topK, distinct.size),
          timeoutMs: rerankTimeoutMs,
          deadlineAt: rerankStartedAt + rerankTimeoutMs,
          retries: local ? 0 : 1,
          retryAllowed: () => {
            if (!allowed()) return false
            // The HTTP retry would repeat the exact previous request body.
            // Validate the title and every excerpt, including neighbours.
            const live = currentEvidence()
            return live.length === candidates.length && live.every((hit, i) =>
              hit.chunkId === candidates[i].id && evidenceText(hit) === candidates[i].text)
          },
          ...(signal !== undefined ? { signal } : {}),
        },
      ).finally(() => { if (local) this.localInference?.(false) })
      throwIfAborted(signal)
      const order = new Map(contextual.map((hit, index) => [hit.chunkId, index]))
      const rescored = contextual
        .flatMap((hit, i) => {
          const score = scores.get(distinct.get(candidates[i].text)!.id)
          return score === undefined ? [] : [{ ...hit, score }]
        })
        .sort((left, right) => right.score - left.score
          || (order.get(left.chunkId) ?? 0) - (order.get(right.chunkId) ?? 0))
      // rerankCandidates rejects an empty response, but retain this defensive
      // branch for custom/test providers so an empty set never erases hits.
      if (rescored.length === 0) {
        const detail: RerankErrorDetail = {
          code: 'invalid_response',
          message: 'rerank provider returned no scored candidates',
          retryable: false,
          action: 'check_config',
        }
        const rerank = this.degradedRerankStatus(rerankModel, candidateCount, Date.now() - rerankStartedAt, detail)
        this.logRerankFailure(rerankModel, detail.code, candidateCount, rerank.elapsedMs ?? 0, detail.message)
        return { hits: original, reranked: false, rerank }
      }
      this.rerankLogState.delete(rerankModel)
      return {
        hits: rescored,
        reranked: true,
        rerank: this.appliedRerankStatus(rerankModel, candidateCount, Date.now() - rerankStartedAt),
      }
    } catch (error) {
      throwIfAborted(signal)
      const detail = rerankErrorDetail(error)
      const rerank = this.degradedRerankStatus(rerankModel, candidateCount, Date.now() - rerankStartedAt, detail)
      this.logRerankFailure(rerankModel, detail.code, candidateCount, rerank.elapsedMs ?? 0, rerankTechnicalMessage(error))
      return { hits: original, reranked: false, rerank }
    }
  }

  private rerankProvider(model: string): 'local' | 'remote' {
    return model.startsWith('local:') ? 'local' : 'remote'
  }

  private notNeededRerankStatus(model: string, candidateCount: number): RerankStatus {
    return {
      configured: true,
      provider: this.rerankProvider(model),
      model,
      status: 'not_needed',
      attempted: false,
      applied: false,
      candidateCount,
    }
  }

  private appliedRerankStatus(model: string, candidateCount: number, elapsedMs: number): RerankStatus {
    return {
      configured: true,
      provider: this.rerankProvider(model),
      model,
      status: 'applied',
      attempted: true,
      applied: true,
      candidateCount,
      elapsedMs,
    }
  }

  private degradedRerankStatus(model: string, candidateCount: number, elapsedMs: number, error: RerankErrorDetail): RerankStatus {
    const skipped = ['model_not_downloaded', 'model_checking', 'model_unhealthy', 'unsupported_model', 'circuit_open', 'busy'].includes(error.code)
    return {
      configured: true,
      provider: this.rerankProvider(model),
      model,
      // A gate refusal is not a degradation: nothing was attempted, so say so
      // and omit the elapsed time rather than reporting a failure at 0ms.
      status: skipped ? 'skipped' : 'degraded',
      attempted: !skipped,
      applied: false,
      candidateCount,
      ...(skipped ? {} : { elapsedMs }),
      error,
    }
  }

  private logRerankFailure(model: string, code: string, candidateCount: number, elapsedMs: number, technicalMessage: string): void {
    if (this.rerankLogState.get(model) === code) return
    this.rerankLogState.set(model, code)
    this.warn(`rerank degraded model=${JSON.stringify(model)} code=${code} candidates=${candidateCount} elapsedMs=${elapsedMs} detail=${JSON.stringify(technicalMessage)}`)
  }
}

/** Deterministically retain both the intent at the start and qualifiers at the
 * end of an oversized rerank query. The estimator is the same one used for
 * evidence, so the pair budget remains enforceable without a model download. */
function fitRerankQuery(query: string): string {
  if (estimateContextTokens(query) <= RERANK_QUERY_TOKENS) return query
  let low = 0
  let high = query.length
  let best = ''
  while (low <= high) {
    const retained = Math.floor((low + high) / 2)
    const head = Math.ceil(retained * 0.6)
    const tail = retained - head
    const headEnd = snapSliceEnd(query, head)
    const tailStart = snapSliceStart(query, query.length - tail)
    const candidate = `${query.slice(0, headEnd).trimEnd()} … ${query.slice(tailStart).trimStart()}`
    if (estimateContextTokens(candidate) <= RERANK_QUERY_TOKENS) {
      best = candidate
      low = retained + 1
    } else {
      high = retained - 1
    }
  }
  return best || query.slice(0, snapSliceEnd(query, 1))
}

/** Bound untrusted document metadata before it enters the cross-encoder pair.
 * The title remains useful for disambiguation, but can never crowd the
 * query-centred anchor out of the scoring window. */
function fitRerankTitle(title: string, titleTokens: number): string {
  const trimmed = title.trim()
  if (estimateContextTokens(trimmed) <= titleTokens) return trimmed
  let low = 0
  let high = trimmed.length
  let best = ''
  while (low <= high) {
    const length = Math.floor((low + high) / 2)
    const candidate = `${trimmed.slice(0, snapSliceEnd(trimmed, length)).trimEnd()}…`
    if (estimateContextTokens(candidate) <= titleTokens) {
      best = candidate
      low = length + 1
    } else {
      high = length - 1
    }
  }
  return best
}

function rerankTitleReserve(title: string, titleTokens: number): number {
  const fitted = fitRerankTitle(title, titleTokens)
  return fitted.length === 0 ? 0 : estimateContextTokens(`${fitted}\n`)
}

function rerankEvidenceText(hit: SearchHit, titleTokens: number, evidenceTokens: number): string {
  const title = fitRerankTitle(hit.documentTitle, titleTokens)
  const evidence = hit.contextWindow !== undefined ? serializeContextWindow(hit.contextWindow) : hit.text
  const combined = title.length === 0 ? evidence : `${title}\n${evidence}`
  // attachContextWindows reserved the exact fitted-title cost. Keep this
  // defensive assertion local so a future serializer change degrades rerank
  // instead of silently violating the public pair budget.
  if (estimateContextTokens(combined) > evidenceTokens) {
    throw new Error(`rerank evidence exceeded the ${evidenceTokens}-token budget`)
  }
  return combined
}
