import { clampInt } from './bounds.js'
import type { LaneResult, RetrievalDocumentFilter } from './chunkdb.js'
import { DEFAULT_LOCAL_MODEL, embedTexts, isLocalModelDownloaded } from './embed.js'
import { embeddingBatchSize, isEmbeddingBatchLimitError, isEmbeddingOutOfMemory } from './embedding-batch.js'
import { embeddingKey } from './embedding-key.js'
import { throwIfAborted } from './net.js'
import { maximalMarginalRelevance, rank, reciprocalRankFusion, RRF_K, searchTextOf, type RankedHit } from './retrieval.js'
import { attachContextWindows, searchHitOf, type DocumentCheck, type SearchCandidate } from './search-context.js'
import { SearchReranker } from './search-rerank.js'
import type { Store } from './store.js'
import type {
  KnowledgeChunk, KnowledgeConfig, RetrievalStatus, SearchHit, SearchMode, SearchRequest, SearchResult, SearchScoreKind,
} from './types.js'

/** Per-call execution controls that are deliberately kept out of the public
 * search request/HTTP contract. Proactive retrieval uses these controls to
 * obtain lexical candidates without accidentally invoking a configured
 * reranker. */
export interface SearchExecutionOptions {
  /** Only model-facing searches inherit the live invocation switch and selection. */
  readonly invocation?: boolean
  readonly rerank?: 'configured' | 'skip'
  readonly signal?: AbortSignal
  /** Absolute deadline for synchronous retrieval lanes. Internal callers use
   * this alongside signal so SQLite can interrupt itself while JS is blocked. */
  readonly deadlineAt?: number
}

/** Candidate-pool cap for SQL retrieval lanes, bounding FTS + brute-force vector scans. */
const LANE_CANDIDATE_CAP = 200

const SEARCH_EVIDENCE_TOKENS = 768

/** Only select from the ranked pool. Keep the winning chunk and its original
 * location, scores and evidence intact, even when the document has siblings. */
function selectHits<T extends SearchCandidate>(hits: T[], topK: number, group?: boolean): T[] {
  if (!group) return hits.slice(0, topK)
  const seen = new Set<string>()
  const selected: T[] = []
  for (const hit of hits) {
    if (seen.has(hit.docId)) continue
    selected.push(hit)
    seen.add(hit.docId)
    if (selected.length >= topK) break
  }
  return selected
}

function candidateLimit(topK: number, group?: boolean): number {
  return Math.min(Math.max(topK * 4, group ? 50 : 20), LANE_CANDIDATE_CAP)
}

interface PreparedVectorLane {
  embedding?: number[]
  result?: LaneResult
  error?: unknown
}

interface SearchPlan {
  scope: string[]
  invocation?: boolean
  config: KnowledgeConfig
  requestedMode: SearchMode
  documentFilter?: RetrievalDocumentFilter
  matchesDocument?: DocumentCheck
  embedding?: KnowledgeConfig
  vectorFilter?: RetrievalDocumentFilter
  vectorUnavailable: boolean
}

function sameEmbeddingSource(a: KnowledgeConfig, b: KnowledgeConfig): boolean {
  return a.embeddingProvider === b.embeddingProvider && a.embeddingModel === b.embeddingModel
    && a.embeddingBaseUrl === b.embeddingBaseUrl && a.embeddingApiKey === b.embeddingApiKey
}

function compatibleVector(chunk: KnowledgeChunk, plan: SearchPlan): number[] | undefined {
  return chunk.embeddingModel === undefined || chunk.embeddingModel === plan.vectorFilter?.embeddingModel
    ? chunk.embedding : undefined
}

export class KnowledgeSearch {
  private readonly reranker: SearchReranker

  constructor(
    private readonly getStore: () => Store,
    private readonly getConfigFor: (baseId?: string) => KnowledgeConfig,
    private readonly warn: (message: string) => void,
  ) {
    this.reranker = new SearchReranker(warn)
  }

  /** Resolve the live scope before any query text can leave this process.
   * A one-element list uses the same overrides as the singular API. A shared
   * query vector requires agreement on both the model and its destination. */
  private plan(request: SearchRequest): SearchPlan {
    const store = this.getStore()
    const scope = request.baseId !== undefined
      ? (store.getBase(request.baseId) && (!request.baseIds || request.baseIds.includes(request.baseId)) ? [request.baseId] : [])
      : request.baseIds !== undefined
        ? [...new Set(request.baseIds)].filter(id => store.getBase(id) !== undefined)
        : store.listBases().map(base => base.id)
    const config = this.getConfigFor(scope.length === 1 ? scope[0] : undefined)
    const requestedMode = request.mode ?? config.searchMode
    const selection = resolveSearchFilter(store, request.filter, scope)
    const documentFilter = {
      ...selection.documentFilter,
      // Context rendering, reranking and RRF never read candidate vectors.
      includeEmbeddings: config.mmrDiversity > 0 && request.mmr !== false && requestedMode !== 'lexical',
    }
    const requestedBases = new Set(scope)
    const matchesDocument: DocumentCheck = doc => requestedBases.has(doc.baseId)
      && (selection.matchesDocument?.(doc) ?? true)
    const plan: SearchPlan = { scope, config, requestedMode, documentFilter, matchesDocument, vectorUnavailable: false }
    if (!scope.length || requestedMode === 'lexical' || documentFilter?.docIds?.length === 0) return plan

    const sources = scope.length === 1 ? [config] : scope.map(id => this.getConfigFor(id))
    if (sources.every(source => source.embeddingProvider === 'none')) {
      plan.vectorUnavailable = requestedMode !== 'auto'
      return plan
    }
    if (sources.some(source => !sameEmbeddingSource(sources[0], source)
      || (request.mode === undefined && source.searchMode === 'lexical'))) {
      plan.vectorUnavailable = true
      return plan
    }
    plan.embedding = sources[0]
    plan.vectorFilter = {
      ...documentFilter, embeddingModel: embeddingKey(plan.embedding),
      ...(config.vectorIndex === 'int8' ? { vectorMode: request.exactVector ? 'exact' : 'int8' } : {}),
    }
    return plan
  }

  /** The tool already intersected the original scope. Never broaden it,
   * even if the user enables more libraries while a search is in flight. */
  private invocationCurrent(plan: SearchPlan): boolean {
    if (!plan.invocation) return true
    const store = this.getStore()
    if (!store.getEnabled()) return false
    const ids = store.getEnabledBaseIds()
    if (ids === null) return false
    const selected = ids.length ? new Set(ids) : undefined
    return plan.scope.every(id => (!selected || selected.has(id)) && store.getBase(id) !== undefined)
  }

  private checkInvocation(plan: SearchPlan): void {
    if (!this.invocationCurrent(plan)) throw new Error('knowledge invocation scope changed during search; search again')
  }

  /** Settings may have changed while a provider was preparing an embedding. */
  private embeddingCurrent(plan: SearchPlan): boolean {
    // A user can disable the index while a remote embedding is in flight.
    if (plan.vectorFilter?.vectorMode === 'int8' && this.getConfigFor().vectorIndex !== 'int8') {
      plan.vectorFilter = { ...plan.vectorFilter, vectorMode: 'exact' }
    }
    const source = plan.embedding
    return source !== undefined && plan.scope.every(id =>
      this.getStore().getBase(id) !== undefined && sameEmbeddingSource(source, this.getConfigFor(id)))
  }

  async search(request: SearchRequest, execution: SearchExecutionOptions = {}): Promise<SearchResult> {
    const startedAt = Date.now()
    throwIfAborted(execution.signal)
    throwIfDeadline(execution.deadlineAt)
    const query = request.query.trim()
    if (query.length === 0) return emptySearchResult(query, request.mode ?? 'lexical', 0)
    if (query.length > 2000) throw new Error('search query must not exceed 2000 characters')
    const variants = normalizeQueryVariants(query, request.queries)
    const plan = this.plan(request)
    const { scope, config, requestedMode, embedding } = plan
    if (!scope.length || plan.documentFilter?.docIds?.length === 0) {
      return emptySearchResult(query, requestedMode, Date.now() - startedAt)
    }
    if (execution.invocation) {
      plan.invocation = true
      this.checkInvocation(plan)
    }
    const allowRerank = execution.rerank !== 'skip' && this.canRerank(config, scope)
    if (variants.length === 1) {
      return this.searchSingle({ ...request, query, queries: undefined }, plan, allowRerank, startedAt, execution.signal, execution.deadlineAt)
    }

    const topK = clampInt(request.topK ?? config.topK, 1, 50, 6)
    const subTopK = request.groupByDocument ? 50 : Math.min(50, Math.max(topK * 2, 12))
    const store = this.getStore()
    const lane = store.retrievalLane
    let prepared: PreparedVectorLane[] | undefined
    if (lane?.vectorMany && embedding) {
      prepared = await this.embedVariants(plan, embedding, variants, execution)
      const available = prepared.filter((entry): entry is PreparedVectorLane & { embedding: number[] } => entry.embedding !== undefined)
      if (available.length && this.embeddingCurrent(plan)) {
        try {
          const results = await lane.vectorMany(available.map(entry => entry.embedding), scope, candidateLimit(subTopK), plan.vectorFilter, execution.deadlineAt, execution.signal)
          available.forEach((entry, index) => { entry.result = results[index] })
        } catch (error) {
          for (const entry of available) entry.error = error
        }
      }
    }
    const results = await Promise.all(variants.map((variant, index) => this.searchSingle({
      ...request,
      query: variant,
      queries: undefined,
      groupByDocument: false, // fuse chunks first so a shared anchor keeps every vote
      topK: subTopK,
    }, plan, false, startedAt, execution.signal, execution.deadlineAt, prepared?.[index])))
    throwIfAborted(execution.signal)
    return this.finishMultiQuerySearch(plan, query, results, topK, request.threshold, startedAt,
      allowRerank, execution.signal, request.groupByDocument)
  }

  /** One retrieval pass. Multi-query orchestration lives in search() so each
   * variant cannot independently invoke an expensive reranker. */
  private async searchSingle(
    request: SearchRequest,
    plan: SearchPlan,
    allowRerank: boolean,
    startedAt: number,
    signal?: AbortSignal,
    deadlineAt?: number,
    prepared?: PreparedVectorLane,
  ): Promise<SearchResult> {
    throwIfAborted(signal)
    throwIfDeadline(deadlineAt)
    const store = this.getStore()
    const { scope, config, requestedMode, documentFilter, embedding } = plan
    const query = request.query.trim()
    const topK = clampInt(request.topK ?? config.topK, 1, 50, 6)
    const threshold = request.threshold ?? config.similarityThreshold

    const lane = store.retrievalLane
    if (lane !== undefined) {
      const poolSize = candidateLimit(topK, request.groupByDocument)

      const vector = prepared !== undefined ? prepared.embedding : embedding ? await this.embedQuery(plan, embedding, query, signal) : undefined
      const queryVector = vector && this.embeddingCurrent(plan) ? vector : undefined
      let ranked: RankedHit[] = []
      const byId = new Map<string, KnowledgeChunk>()
      let total = 0
      let vectorAttempted = false
      let vectorSucceeded = false
      let vectorReturned = 0
      let vectorError: string | undefined
      let lexicalAttempted = false
      let lexicalSucceeded = false
      let lexicalReturned = 0
      let lexicalError: string | undefined

      let vec: Awaited<ReturnType<typeof lane.vector>> | undefined
      if (queryVector !== undefined) {
        vectorAttempted = true
        try {
          if (prepared?.error !== undefined) throw prepared.error
          vec = prepared?.result ?? await lane.vector(queryVector, scope, poolSize, plan.vectorFilter, deadlineAt, signal)
          vectorSucceeded = true
          vectorReturned = vec.hits.length
          total = Math.max(total, vec.total)
          for (const hit of vec.hits) byId.set(hit.id, hit)
        } catch (error) {
          vectorError = retrievalErrorCode(error)
          this.warn(`vector retrieval failed, using lexical retrieval: ${safeErrorMessage(error)}`)
        }
      } else if (plan.vectorUnavailable || embedding !== undefined) {
        vectorError = 'embedding_unavailable'
      }

      // Hybrid/auto always execute lexical when vector worked, even when the
      // vector lane returned zero rows: a successful empty lane is distinct
      // from a failed lane in the public contract.
      let lex: Awaited<ReturnType<typeof lane.lexical>> | undefined
      if (requestedMode !== 'vector' || vec === undefined) {
        lexicalAttempted = true
        try {
          lex = await lane.lexical(query, scope, poolSize, documentFilter, deadlineAt)
          lexicalSucceeded = true
          lexicalReturned = lex.hits.length
          total = Math.max(total, lex.total)
          for (const hit of lex.hits) {
            if (byId.has(hit.id)) continue
            // MMR can consult embeddings on lexical-only candidates as well.
            byId.set(hit.id, queryVector && hit.embedding && !compatibleVector(hit, plan)
              ? { ...hit, embedding: undefined } : hit)
          }
        } catch (error) {
          lexicalError = retrievalErrorCode(error)
          this.warn(`lexical retrieval failed: ${safeErrorMessage(error)}`)
        }
      }

      if (vec !== undefined && lex !== undefined) {
        // Hybrid/auto: fuse both lanes with Reciprocal Rank Fusion; the vector
        // lane carries the configured relative weight.
        const vectorOrder = vec.hits.map(hit => hit.id)
        const lexicalOrder = lex.hits.map(hit => hit.id)
        const vectorWeight = config.rrfVectorWeight
        const fused = reciprocalRankFusion([vectorOrder, lexicalOrder], [vectorWeight, 1])
        const maxFused = (vectorWeight + 1) / (RRF_K + 1)
        const vectorScores = new Map(vec.hits.map(hit => [hit.id, hit.score]))
        const lexicalScores = new Map(lex.hits.map(hit => [hit.id, hit.score]))
        ranked = [...new Set([...vectorOrder, ...lexicalOrder])].map(id => ({
          id,
          score: (fused.get(id) ?? 0) / maxFused,
          vectorScore: vectorScores.get(id),
          lexicalScore: lexicalScores.get(id),
        }))
      } else if (vec !== undefined) {
        ranked = vec.hits.map(hit => ({ id: hit.id, score: hit.score, vectorScore: hit.score }))
      } else if (lex !== undefined) {
        ranked = lex.hits.map(hit => ({ id: hit.id, score: hit.score, lexicalScore: hit.score }))
      }
      const laneStatus = retrievalStatus(requestedMode, {
        attempted: lexicalAttempted,
        succeeded: lexicalSucceeded,
        returnedCount: lexicalReturned,
        ...(lexicalError !== undefined ? { errorCode: lexicalError } : {}),
      }, {
        attempted: vectorAttempted,
        succeeded: vectorSucceeded,
        returnedCount: vectorReturned,
        ...(vec && plan.vectorFilter?.vectorMode ? { vectorMode: vec.vectorMode ?? 'exact' } : {}),
        ...(vec?.reranked !== undefined ? { rescored: vec.reranked } : {}),
        ...(vectorError !== undefined ? { errorCode: vectorError } : {}),
      })

      ranked.sort((a, b) => b.score - a.score)
      if (request.mmr ?? config.mmrDiversity > 0) {
        if (config.mmrDiversity > 0 && queryVector !== undefined) {
          ranked = maximalMarginalRelevance(ranked, byId, queryVector, config.mmrDiversity, Math.max(topK * 3, 12))
        }
      }
      throwIfAborted(signal)
      return this.finishSearch(store, plan, query, ranked, byId, topK, threshold, total, startedAt, laneStatus,
        allowRerank, signal, request.groupByDocument)
    }

    const allowed = documentFilter?.docIds !== undefined ? new Set(documentFilter.docIds) : undefined
    const excluded = new Set(documentFilter?.excludeDocIds)
    const chunks = scope.flatMap(id => store.listChunks(id))
      .filter(chunk => (allowed === undefined || allowed.has(chunk.docId)) && !excluded.has(chunk.docId))
    if (chunks.length === 0) return emptySearchResult(query, requestedMode, 0)

    const byId = new Map(chunks.map(chunk => [chunk.id, chunk]))
    const vector = embedding ? await this.embedQuery(plan, embedding, query, signal) : undefined
    const queryVector = vector && this.embeddingCurrent(plan) ? vector : undefined
    const vectorOnly = requestedMode === 'vector' && queryVector !== undefined
    const candidates = chunks.flatMap(chunk => {
      const values = compatibleVector(chunk, plan)
      if (vectorOnly && values?.length !== queryVector.length) return []
      return [{ id: chunk.id, text: searchTextOf(chunk), embedding: values }]
    })

    // Retrieval produces a candidate pool; rerank (if configured) re-scores it
    // before the threshold + Top K cut, exactly like Cherry Studio's pipeline.
    const poolSize = Math.min(chunks.length, candidateLimit(topK, request.groupByDocument))
    const ranked = rank(query, candidates, {
      mode: requestedMode,
      topK: poolSize,
      threshold: 0,
      mmr: request.mmr ?? config.mmrDiversity > 0,
      mmrLambda: config.mmrDiversity,
      rrfVectorWeight: config.rrfVectorWeight,
      queryVector,
    })
    throwIfAborted(signal)
    const retrieval = retrievalStatus(
      requestedMode,
      { attempted: !vectorOnly, succeeded: !vectorOnly, returnedCount: ranked.filter(hit => hit.lexicalScore !== undefined).length },
      {
        attempted: queryVector !== undefined,
        succeeded: queryVector !== undefined,
        returnedCount: ranked.filter(hit => hit.vectorScore !== undefined).length,
        ...(queryVector && plan.vectorFilter?.vectorMode ? { vectorMode: 'exact' as const } : {}),
        ...(plan.vectorUnavailable || (embedding && !queryVector) ? { errorCode: 'embedding_unavailable' } : {}),
      },
    )
    return this.finishSearch(store, plan, query, ranked, byId, topK, threshold, chunks.length, startedAt, retrieval,
      allowRerank, signal, request.groupByDocument)
  }

  /** Merge independent query rankings with RRF, then optionally rerank once. */
  private async finishMultiQuerySearch(
    plan: SearchPlan,
    query: string,
    results: readonly SearchResult[],
    topK: number,
    requestedThreshold: number | undefined,
    startedAt: number,
    allowRerank: boolean,
    signal?: AbortSignal,
    group?: boolean,
  ): Promise<SearchResult> {
    const store = this.getStore()
    throwIfAborted(signal)
    const { requestedMode, config } = plan
    const orders = results.map(result => result.hits.map(hit => hit.chunkId))
    const fused = reciprocalRankFusion(orders)
    const maxFused = results.length / (RRF_K + 1)
    const byId = new Map<string, SearchHit>()
    for (const result of results) {
      for (const hit of result.hits) if (!byId.has(hit.chunkId)) byId.set(hit.chunkId, hit)
    }
    const candidates = [...byId.values()]
      .map(hit => ({ ...hit, score: (fused.get(hit.chunkId) ?? 0) / maxFused }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(50, candidateLimit(topK, group)))
    const retrieval = combineRetrievalStatus(requestedMode, results)
    const mode = retrieval.effectiveMode
    const threshold = requestedThreshold ?? config.similarityThreshold
    // Each variant already threshold-filtered its own lane scores inside
    // finishSearch (raw cosine for a vector query). After fusion the score is
    // an RRF rank value, so the vector threshold must not be re-applied here —
    // only rerank relevance scores share the threshold's 0–1 semantics.
    const applied = await this.selectCurrent(store, plan, query, candidates, topK, threshold, false, allowRerank, signal, group)
    return {
      query,
      mode,
      scoreKind: applied.reranked ? 'rerank' : 'rrf',
      retrieval,
      total: results.reduce((max, result) => Math.max(max, result.total), 0),
      reranked: applied.reranked,
      ...(applied.rerank !== undefined ? { rerank: applied.rerank } : {}),
      elapsedMs: Date.now() - startedAt,
      hits: applied.hits,
    }
  }

  /** Shared tail: rerank (optional), threshold + top-K cut, and hit mapping. */
  private async finishSearch(
    store: Store,
    plan: SearchPlan,
    query: string,
    initial: RankedHit[],
    byId: ReadonlyMap<string, KnowledgeChunk>,
    topK: number,
    threshold: number,
    total: number,
    startedAt: number,
    // Required, and placed before the optional tail so the compiler enforces it:
    // the status must come from the lanes that actually ran. The old row-derived
    // default is gone because that inference IS the #16 defect — a search whose
    // vector lane contributed reported `mode: "lexical"` whenever no single row
    // happened to carry both scores.
    retrieval: RetrievalStatus,
    allowRerank = true,
    signal?: AbortSignal,
    group?: boolean,
  ): Promise<SearchResult> {
    throwIfAborted(signal)
    const candidates = initial.map(hit => searchHitOf(byId.get(hit.id), hit))
      .filter((hit): hit is SearchCandidate => hit !== undefined)
    const applied = await this.selectCurrent(store, plan, query, candidates, topK, threshold,
      retrieval.effectiveMode === 'vector', allowRerank, signal, group)

    return {
      query,
      mode: retrieval.effectiveMode,
      scoreKind: applied.reranked ? 'rerank' : scoreKindForMode(retrieval.effectiveMode),
      retrieval,
      total,
      reranked: applied.reranked,
      ...(applied.rerank !== undefined ? { rerank: applied.rerank } : {}),
      elapsedMs: Date.now() - startedAt,
      hits: applied.hits,
    }
  }

  /** Revalidate only the requested page on the common path. If an async
   * scan or reranker lost a winner, refill from the bounded candidate pool.
   * Re-apply grouping after validation so a fresh sibling can still win. */
  private async selectCurrent(
    store: Store, plan: SearchPlan, query: string, candidates: SearchCandidate[],
    topK: number, threshold: number, cosine: boolean, allowRerank: boolean, signal?: AbortSignal, group?: boolean,
  ): Promise<Pick<SearchResult, 'hits' | 'rerank' | 'reranked'>> {
    const { config, matchesDocument } = plan
    this.checkInvocation(plan)
    const applied = await this.reranker.apply(store, config, query, candidates, group ? candidates.length : topK, {
      allowed: () => allowRerank && this.invocationCurrent(plan) && this.canRerank(config, plan.scope),
      matchesDocument, signal,
    })
    throwIfAborted(signal)
    this.checkInvocation(plan)
    const current = (hits: SearchCandidate[]) => attachContextWindows(
      store, hits, query, config.siblingChunks, SEARCH_EVIDENCE_TOKENS, matchesDocument,
    )
    // Only cosine and rerank scores share the threshold's relevance scale.
    const above = (hits: SearchCandidate[], relevance: boolean) => relevance ? hits.filter(hit => hit.score >= threshold) : hits
    const ranked = above(applied.hits, applied.reranked || cosine)
    const selected = selectHits(ranked, topK, group)
    const live = current(selected)
    if (live.length === selected.length) return { ...applied, hits: live }

    // Do not expand up to 400 hybrid candidates and their sibling windows
    // at once just because the first document disappeared.
    const refill = (pool: SearchCandidate[]) => {
      let hits: SearchHit[] = []
      const batch = Math.max(topK, 16)
      for (let i = 0; i < pool.length && hits.length < topK; i += batch) {
        const next = pool.slice(i, i + batch)
        hits = selectHits([...hits, ...current(next)], topK, group)
      }
      return hits
    }
    if (applied.reranked && applied.rerank && applied.rerank.candidateCount > applied.hits.length
      && ranked.length === applied.hits.length) {
      // A remote top-N response omits the scores of reserves. Fall back to
      // the original ranking as a whole, keeping the two score scales apart.
      return {
        hits: refill(above(candidates, cosine)),
        reranked: false, rerank: { ...applied.rerank, status: 'degraded', applied: false },
      }
    }
    return { ...applied, hits: ranked.length === selected.length ? live : refill(ranked) }
  }

  /** A global search must not forward excerpts from a base that disabled or
   * replaced the remote reranker. Recheck after any asynchronous embedding. */
  private canRerank(config: KnowledgeConfig, baseIds: readonly string[]): boolean {
    const model = config.rerankModel.trim()
    if (!model) return true
    for (const baseId of baseIds) {
      if (!this.getStore().getBase(baseId)) return false
      const current = this.getConfigFor(baseId)
      if (current.rerankModel.trim() !== model || current.rerankBaseUrl !== config.rerankBaseUrl
        || current.rerankApiKey !== config.rerankApiKey) return false
    }
    return true
  }

  /** Keep each multi-query search within one agreed provider and one vector
   * scan. Retry only a rejected batch at smaller sizes. Revalidate scope
   * before each subsequent provider call. */
  private async embedVariants(
    plan: SearchPlan, config: KnowledgeConfig, queries: string[], execution: SearchExecutionOptions,
  ): Promise<PreparedVectorLane[]> {
    const { signal, deadlineAt } = execution
    const out: PreparedVectorLane[] = []
    let size = Math.min(queries.length, embeddingBatchSize(config.embeddingProvider, config.embeddingBatchSize) || 1)
    while (out.length < queries.length) {
      throwIfAborted(signal)
      throwIfDeadline(deadlineAt)
      this.checkInvocation(plan)
      if (!this.embeddingCurrent(plan)) return queries.map(() => ({}))
      const batch = queries.slice(out.length, out.length + size)
      if (batch.length === 1) {
        out.push({ embedding: await this.embedQuery(plan, config, batch[0], signal) })
        continue
      }
      try {
        const vectors = await embedTexts(config.embeddingProvider, config.embeddingBaseUrl,
          config.embeddingModel, config.embeddingApiKey, batch, signal,
          () => this.invocationCurrent(plan) && this.embeddingCurrent(plan))
        if (vectors.length !== batch.length) throw new Error('invalid vector count')
        for (const embedding of vectors) out.push({ embedding })
      } catch (error) {
        throwIfAborted(signal)
        this.checkInvocation(plan)
        const detail = safeErrorMessage(error)
        if (isEmbeddingBatchLimitError(error) || isEmbeddingOutOfMemory(error)
          || /HTTP (?:400|413|422)\b|one vector per input|invalid vector count/.test(detail)) {
          size = Math.max(1, Math.floor(batch.length / 2))
          continue
        }
        await this.handleEmbeddingError(config, error)
        for (const _ of batch) out.push({})
      }
    }
    throwIfAborted(signal)
    throwIfDeadline(deadlineAt)
    this.checkInvocation(plan)
    return out
  }

  private async embedQuery(plan: SearchPlan, config: KnowledgeConfig, query: string, signal?: AbortSignal): Promise<number[] | undefined> {
    try {
      const [vector] = await embedTexts(
        config.embeddingProvider, config.embeddingBaseUrl, config.embeddingModel, config.embeddingApiKey, [query], signal,
        () => this.invocationCurrent(plan) && this.embeddingCurrent(plan),
      )
      throwIfAborted(signal)
      this.checkInvocation(plan)
      return vector
    } catch (error) {
      throwIfAborted(signal)
      this.checkInvocation(plan)
      return this.handleEmbeddingError(config, error)
    }
  }

  private async handleEmbeddingError(config: KnowledgeConfig, error: unknown): Promise<undefined> {
    if (config.embeddingProvider === 'local') {
      const model = config.embeddingModel.trim() || DEFAULT_LOCAL_MODEL
      const onDisk = await isLocalModelDownloaded(model).catch(() => false)
      throw new Error(localEmbeddingErrorText(onDisk, safeErrorMessage(error)))
    }
    // Remote errors can echo query text or credentials. Keep only the status.
    const status = safeErrorMessage(error).match(/\bHTTP \d{3}\b/)?.[0]
    this.warn(`embedding failed${status ? ' (' + status + ')' : ''}, using lexical retrieval`)
    return undefined
  }
}

/**
 * Resolve inclusion metadata and title exclusions within the requested base
 * scope. Exclusion-only requests leave docIds absent rather than enumerating
 * every remaining document. An empty docIds array matches no documents.
 */
function resolveSearchFilter(
  store: Store, filter: SearchRequest['filter'], scope: readonly string[],
): Pick<SearchPlan, 'documentFilter' | 'matchesDocument'> {
  if (filter === undefined) return {}
  const { docIds, excludeDocIds, titleIncludes, titleExcludes, sourceTypes, updatedAfter, updatedBefore } = filter
  // Presence is semantically distinct from absence: callers use an empty
  // allow-list to mean "match no documents", never "remove the filter".
  if (docIds?.length === 0 || sourceTypes?.length === 0) return { documentFilter: { docIds: [] } }
  const hasDocIds = docIds !== undefined
  const title = titleIncludes?.trim().toLowerCase()
  const hasTitle = title !== undefined && title.length > 0
  const hasTypes = sourceTypes !== undefined
  const hasTime = updatedAfter !== undefined || updatedBefore !== undefined
  const hasInclusion = hasDocIds || hasTitle || hasTypes || hasTime
  const excludedTitles = [...new Set((titleExcludes ?? []).map(term => term.trim().toLowerCase()).filter(term => term.length > 0))]
  const excluded = new Set(excludeDocIds)
  if (!hasInclusion && excludedTitles.length === 0) {
    return excluded.size ? { documentFilter: { excludeDocIds: [...excluded] } } : {}
  }

  const included = hasDocIds ? new Set(docIds) : undefined
  const allowed = hasInclusion ? new Set<string>() : undefined
  // Document ids are immutable. Titles and timestamps can change during a
  // scan or rerank. Reuse the same predicate for live candidates only.
  const matchesDocument: DocumentCheck = doc => {
    const normalizedTitle = hasTitle || excludedTitles.length ? doc.title.toLowerCase() : ''
    if (excludedTitles.some(term => normalizedTitle.includes(term))) return false
    if (hasTitle && !normalizedTitle.includes(title!)) return false
    if (hasTypes && !sourceTypes!.includes(doc.sourceType)) return false
    const updated = doc.updatedAt ?? doc.createdAt
    return (updatedAfter === undefined || updated >= updatedAfter)
      && (updatedBefore === undefined || updated <= updatedBefore)
  }
  for (const baseId of scope) {
    const documents = included ? store.catalog.select(baseId, included) : store.listDocuments(baseId)
    for (const doc of documents) {
      if (excluded.has(doc.id)) continue
      if (matchesDocument(doc)) allowed?.add(doc.id)
      else if (!hasInclusion) excluded.add(doc.id)
    }
  }
  return {
    matchesDocument,
    documentFilter: {
      ...(allowed !== undefined ? { docIds: [...allowed] } : {}),
      ...(excluded.size > 0 ? { excludeDocIds: [...excluded] } : {}),
    },
  }
}

/** User-facing message for a local-model embedding failure. Classifies the
 *  model-cache reality (checked from disk) so a broken binding/runtime error
 *  is NOT misrouted to "download the model" — the files may be intact and the
 *  fault is a worker/binding reload (e.g. "Module did not self-register"). */
export function localEmbeddingErrorText(onDisk: boolean, detail: string): string {
  if (onDisk) {
    return `local embedding model failed to load (${detail}); `
      + 'the model files are present but the runtime could not start — '
      + 'restart the service or retry later. If it persists, check the local model runtime install.'
  }
  return `local embedding model is unavailable (${detail}); `
    + 'download it in Settings → Local Models, or switch the embedding provider'
}

function retrievalStatus(
  requestedMode: SearchMode,
  lexical: RetrievalStatus['lexical'],
  vector: RetrievalStatus['vector'],
): RetrievalStatus {
  const effectiveMode: SearchMode = lexical.succeeded && vector.succeeded
    ? 'hybrid'
    : vector.succeeded
      ? 'vector'
      : 'lexical'
  return { requestedMode, effectiveMode, lexical, vector }
}

function emptyRetrievalStatus(requestedMode: SearchMode): RetrievalStatus {
  return retrievalStatus(
    requestedMode,
    { attempted: false, succeeded: false, returnedCount: 0 },
    { attempted: false, succeeded: false, returnedCount: 0 },
  )
}

function emptySearchResult(query: string, requestedMode: SearchMode, elapsedMs: number): SearchResult {
  const retrieval = emptyRetrievalStatus(requestedMode)
  return {
    query,
    mode: retrieval.effectiveMode,
    scoreKind: scoreKindForMode(retrieval.effectiveMode),
    retrieval,
    total: 0,
    reranked: false,
    elapsedMs,
    hits: [],
  }
}

function combineRetrievalStatus(requestedMode: SearchMode, results: readonly SearchResult[]): RetrievalStatus {
  const lexical = results.reduce((total, result) => total + (result.retrieval?.lexical.returnedCount ?? 0), 0)
  const vector = results.reduce((total, result) => total + (result.retrieval?.vector.returnedCount ?? 0), 0)
  const lexicalAttempted = results.some(result => result.retrieval?.lexical.attempted === true)
  const vectorAttempted = results.some(result => result.retrieval?.vector.attempted === true)
  const lexicalSucceeded = results.some(result => result.retrieval?.lexical.succeeded === true)
  const vectorSucceeded = results.some(result => result.retrieval?.vector.succeeded === true)
  const lexicalError = results.find(result => result.retrieval?.lexical.errorCode !== undefined)?.retrieval?.lexical.errorCode
  const vectorError = results.find(result => result.retrieval?.vector.errorCode !== undefined)?.retrieval?.vector.errorCode
  const modes = new Set(results.flatMap(result => result.retrieval?.vector.vectorMode ?? []))
  // All variants share one vectorMany scan. Its count is already deduplicated.
  const rescored = results.find(result => result.retrieval?.vector.rescored !== undefined)?.retrieval?.vector.rescored
  return retrievalStatus(requestedMode, {
    attempted: lexicalAttempted,
    succeeded: lexicalSucceeded,
    returnedCount: lexical,
    ...(lexicalError !== undefined ? { errorCode: lexicalError } : {}),
  }, {
    attempted: vectorAttempted,
    succeeded: vectorSucceeded,
    returnedCount: vector,
    ...(modes.size ? { vectorMode: modes.size === 1 ? [...modes][0] : 'mixed' } : {}),
    ...(rescored !== undefined ? { rescored } : {}),
    ...(vectorError !== undefined ? { errorCode: vectorError } : {}),
  })
}

function scoreKindForMode(mode: SearchMode): SearchScoreKind {
  if (mode === 'hybrid') return 'rrf'
  if (mode === 'vector') return 'vector_similarity'
  return 'lexical_relevance'
}

function safeErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function retrievalErrorCode(error: unknown): string {
  if (error !== null && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string') {
    return (error as { code: string }).code
  }
  return 'lane_error'
}

function throwIfDeadline(deadlineAt: number | undefined): void {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new DOMException('knowledge search deadline exceeded', 'TimeoutError')
  }
}

/** Trim, validate, normalize, and cap multi-query variants. */
function normalizeQueryVariants(primary: string, queries?: readonly string[]): string[] {
  const variants = [primary]
  const seen = new Set([primary.toLowerCase()])
  for (const raw of (queries ?? []) as readonly unknown[]) {
    if (typeof raw !== 'string') continue
    const query = raw.trim()
    if (query.length === 0) continue
    if (query.length > 2000) throw new Error('extra search query must not exceed 2000 characters')
    const key = query.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    variants.push(query)
    if (variants.length >= 4) break
  }
  return variants
}
