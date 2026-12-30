import { clampInt } from './bounds.js'
import { adaptableQuestion, adaptiveFusion, canAdaptFusion, type LiteralBaseline } from './adaptive-fusion.js'
import { NEIGHBOR_DEPTH } from './neighborhood.js'
import type { LaneResult, RetrievalDocumentFilter } from './chunkdb.js'
import { DEFAULT_LOCAL_MODEL, embedTexts, embedWarmLocal, isLocalModelDownloaded } from './embed.js'
import { embeddingBatchSize, isEmbeddingBatchLimitError, isEmbeddingOutOfMemory } from './embedding-batch.js'
import { embeddingKey as defaultEmbeddingKey } from './embedding-key.js'
import { embeddingKey as runtimeEmbeddingKey, hasValidEmbeddingNorm, runtimeSettings, type EmbeddingRuntime } from './embedding-runtime.js'
import { expandMultiHop } from './multi-hop.js'
import { LINK_POOL, pairQuestion, pairSelection } from './link-ranking.js'
import { rankingIdentifiers } from './identifier.js'
import { sourceEligible } from './source-library.js'
import { GRAPH_SEEDS } from './source-neighbors.js'
import { adaptiveSpans, questionClause, semanticOffsets, semanticQuery, semanticSpans, semanticWeight } from './semantic-query.js'
import { screenEvidence } from './evidence-support.js'
import { reviewEvidence } from './answerability.js'
import { throwIfAborted } from './net.js'
import { fuseHybrid, maximalMarginalRelevance, preferHybridLiteral, rank, reciprocalRankFusion, RRF_K, searchTextOf, type RankedHit } from './retrieval.js'
import { attachContextWindows, searchHitOf, type DocumentCheck, type SearchCandidate, type SearchFocus } from './search-context.js'
import { SearchReranker } from './search-rerank.js'
import type { Store } from './store.js'
import type {
  KnowledgeChunk, KnowledgeConfig, RetrievalStatus, SearchHit, SearchMode, SearchRequest, SearchResult, SearchScoreKind,
} from './types.js'

/** Per-call execution controls that are deliberately kept out of the public
 * search request/HTTP contract. Proactive retrieval uses these controls to
 * avoid starting providers and rerankers in the background. */
export interface SearchExecutionOptions {
  /** Only model-facing searches inherit the live invocation switch and selection. */
  readonly invocation?: boolean
  readonly warmLocalModel?: string
  readonly rerank?: 'configured' | 'skip'
  /** A consumer rendering whole windows can skip all auxiliary focus work. */
  readonly skipAdaptiveFocus?: boolean
  readonly signal?: AbortSignal
  /** Absolute deadline for synchronous retrieval lanes. Internal callers use
   * this alongside signal so SQLite can interrupt itself while JS is blocked. */
  readonly deadlineAt?: number
}

/** Candidate-pool cap for SQL retrieval lanes, bounding FTS + brute-force vector scans. */
const LANE_CANDIDATE_CAP = 200

const SEARCH_EVIDENCE_TOKENS = 768

/** Intermediate variants only need current anchors for RRF. Defer reranking
 * and excerpt composition until the result is ready for a caller. */
type EvidenceStage = { allowRerank: boolean; focus: SearchFocus } | null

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
  /** Invocation-local only. Preserve the winning variant and avoid encoding the primary twice. */
  primaryVector?: number[]
  primaryQuery?: string
  variantFocus?: (hit: SearchCandidate) => string
  radius: number
  scope: string[]
  invocation?: boolean
  warmLocalModel?: string
  config: KnowledgeConfig
  requestedMode: SearchMode
  documentFilter?: RetrievalDocumentFilter
  matchesDocument?: DocumentCheck
  embedding?: KnowledgeConfig
  vectorFilter?: RetrievalDocumentFilter
  vectorUnavailable: boolean
}

function sameEmbeddingSource(a: KnowledgeConfig, b: KnowledgeConfig): boolean {
  if (a.embeddingProvider !== b.embeddingProvider || a.embeddingModel !== b.embeddingModel
    || a.embeddingBaseUrl !== b.embeddingBaseUrl || a.embeddingApiKey !== b.embeddingApiKey) return false
  return a.embeddingProvider !== 'local' || runtimeSettings(a) === runtimeSettings(b)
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
    private readonly runtimeFor?: (config: KnowledgeConfig) => EmbeddingRuntime | undefined,
    private readonly localInference?: (active: boolean) => void,
  ) {
    this.reranker = new SearchReranker(warn, localInference)
  }

  private resolvedEmbeddingKey(config: KnowledgeConfig): string | undefined {
    const runtime = this.runtimeFor?.(config)
    return runtime ? runtimeEmbeddingKey(config, runtime) : defaultEmbeddingKey(config)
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
      // Adaptive fusion opts in separately for the two primary lanes.
      includeEmbeddings: config.mmrDiversity > 0 && request.mmr !== false && requestedMode !== 'lexical',
    }
    const requestedBases = new Set(scope)
    const matchesDocument: DocumentCheck = doc => requestedBases.has(doc.baseId)
      && (selection.matchesDocument?.(doc) ?? true)
    // Following a reference also permits reading a short continuation in
    // this same document. Honour an explicit zero and the existing token cap.
    const radius = request.multiHop === true && config.siblingChunks > 0
      ? Math.max(3, config.siblingChunks) : config.siblingChunks
    const plan: SearchPlan = { scope, config, requestedMode, documentFilter, matchesDocument, vectorUnavailable: false, radius }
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
    let key: string | undefined
    try {
      key = this.resolvedEmbeddingKey(plan.embedding)
    } catch {
      plan.vectorUnavailable = true
      plan.embedding = undefined
      return plan
    }
    plan.vectorFilter = {
      ...documentFilter, embeddingModel: key,
      ...(config.vectorIndex === 'int8' || config.vectorIndex === 'compact'
        ? { vectorMode: request.exactVector ? 'exact' : config.vectorIndex } : {}),
    }
    return plan
  }

  /** The tool already intersected the original scope. Never broaden it,
   * even if the user enables more libraries while a search is in flight. */
  private invocationCurrent(plan: SearchPlan): boolean {
    if (!plan.invocation) return true
    if (plan.warmLocalModel !== undefined) {
      const matches = (config: KnowledgeConfig) => config.searchMode === 'hybrid'
        && config.embeddingProvider === 'local' && config.embeddingModel.trim() === plan.warmLocalModel
      if (!plan.warmLocalModel || plan.requestedMode !== 'hybrid' || !plan.embedding
        || !matches(plan.embedding) || !matches(this.getConfigFor())
        || !plan.scope.every(id => matches(this.getConfigFor(id)))) return false
    }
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
    if ((plan.vectorFilter?.vectorMode === 'int8' || plan.vectorFilter?.vectorMode === 'compact')
      && this.getConfigFor().vectorIndex !== plan.vectorFilter.vectorMode) {
      plan.vectorFilter = { ...plan.vectorFilter, vectorMode: 'exact' }
    }
    const source = plan.embedding
    if (source === undefined) return false
    try {
      if (this.resolvedEmbeddingKey(source) !== plan.vectorFilter?.embeddingModel) return false
    } catch {
      return false
    }
    return plan.scope.every(id =>
      this.getStore().getBase(id) !== undefined && sameEmbeddingSource(source, this.getConfigFor(id)))
  }

  async search(request: SearchRequest, execution: SearchExecutionOptions = {}): Promise<SearchResult> {
    const startedAt = Date.now()
    throwIfAborted(execution.signal)
    throwIfDeadline(execution.deadlineAt)
    const query = request.query.trim()
    if (request.adaptive && request.semantic) request = { ...request, semantic: false }
    let focused = false
    const complete = (result: SearchResult): SearchResult => {
      if (!request.adaptive && !request.requireEvidence && !request.semantic) return result
      const evidence = request.requireEvidence ? screenEvidence(result) : undefined
      return { ...result, elapsedMs: Date.now() - startedAt,
        ...(request.adaptive ? { semanticRoute: focused ? 'focus' : 'base' } as const
          : request.semantic ? { semanticRoute: 'forced' } as const : {}),
        ...(evidence ? { evidenceStatus: evidence.status, hits: evidence.hits } : {}) }
    }
    if (query.length === 0) return complete(emptySearchResult(query, request.mode ?? 'lexical', 0))
    if (query.length > 2000) throw new Error('search query must not exceed 2000 characters')
    const variants = normalizeQueryVariants(query, request.queries)
    const plan = this.plan(request)
    if (request.semantic === true || request.adaptive === true) plan.primaryQuery = query
    const { scope, config, requestedMode, embedding } = plan
    if (!scope.length || plan.documentFilter?.docIds?.length === 0) {
      return complete(emptySearchResult(query, requestedMode, Date.now() - startedAt))
    }
    if (execution.invocation || execution.warmLocalModel !== undefined) {
      plan.invocation = true
      plan.warmLocalModel = execution.warmLocalModel
      this.checkInvocation(plan)
    }
    const allowRerank = plan.warmLocalModel === undefined && execution.rerank !== 'skip' && this.canRerank(config, scope)
    const topK = clampInt(request.topK ?? config.topK, 1, 50, 6)
    const paired = request.multiHop === true && request.adaptive === true && request.groupByDocument === true
      && scope.length === 1 && !embedding && !config.rerankModel.trim() && variants.length === 1
      && topK > 1 && topK <= LINK_POOL && execution.deadlineAt === undefined && plan.warmLocalModel === undefined
      && pairQuestion(query)
    const graph = paired && request.filter === undefined && rankingIdentifiers(query).length === 0
      && sourceEligible(this.getStore(), scope[0])
    const followLinks = async (first: SearchResult): Promise<SearchResult> => {
      if (paired) {
        throwIfAborted(execution.signal)
        this.checkInvocation(plan)
        if (graph) {
          // Defer the graph ranking models until an eligible request.
          const { sourceSelection } = await import('./source-selection.js')
          throwIfAborted(execution.signal)
          this.checkInvocation(plan)
          const store = this.getStore()
          const selected = await sourceSelection(store, scope[0], first, topK, plan.matchesDocument,
            plan.radius, SEARCH_EVIDENCE_TOKENS, () => this.checkInvocation(plan), execution.signal)
          throwIfAborted(execution.signal)
          this.checkInvocation(plan)
          if (selected && store === this.getStore()) return { ...first, ...selected, graphRanked: true,
            total: Math.max(first.total, selected.hits.length),
            scoreKind: 'graph_fusion', elapsedMs: Date.now() - startedAt }
          first = { ...first, hits: attachContextWindows(this.getStore(), first.hits.slice(0, LINK_POOL),
            query, plan.radius, SEARCH_EVIDENCE_TOKENS, plan.matchesDocument) }
        }
        const selected = pairSelection(this.getStore(), scope[0], first, topK, plan.documentFilter,
          plan.matchesDocument, plan.radius, SEARCH_EVIDENCE_TOKENS)
        if (selected) return { ...first, hits: selected, pairRanked: true, elapsedMs: Date.now() - startedAt }
        first = { ...first, hits: first.hits.slice(0, topK) }
      }
      if (request.multiHop !== true || !first.hits.length || topK === 1) return first
      this.checkInvocation(plan)
      const result = await expandMultiHop(first, {
        adaptive: request.adaptive,
        metadata: request.adaptive ? {
          catalog: this.getStore().catalog, filter: plan.documentFilter, check: plan.matchesDocument,
        } : undefined,
        topK, scope, groupByDocument: request.groupByDocument, filter: request.filter,
        signal: execution.signal, deadlineAt: execution.deadlineAt,
        lexical: (probe, options) => {
          this.checkInvocation(plan)
          if (!probe.baseId || !scope.includes(probe.baseId)) throw new Error('invalid follow-up scope')
          // Reuse the original resolved document predicates. Never route text
          // from an untrusted hit into an embedding provider or reranker.
          const local: SearchPlan = { ...plan, scope: [probe.baseId], requestedMode: 'lexical',
            documentFilter: { ...plan.documentFilter, includeEmbeddings: false },
            embedding: undefined, warmLocalModel: undefined, vectorFilter: undefined, vectorUnavailable: false }
          return this.searchSingle({ ...probe, threshold: request.threshold }, local,
            { allowRerank: false, focus: probe.query }, startedAt, options.signal, options.deadlineAt)
        },
        refresh: hits => {
          this.checkInvocation(plan)
          return attachContextWindows(this.getStore(), hits, hit => hit.hop?.focus ?? plan.variantFocus?.(hit) ?? query,
            plan.radius, SEARCH_EVIDENCE_TOKENS, plan.matchesDocument)
        },
      })
      this.checkInvocation(plan)
      return { ...result, elapsedMs: Date.now() - startedAt }
    }
    const focusSentences = async (result: SearchResult) => {
      if ((!request.adaptive && request.semantic !== true) || (request.adaptive && execution.skipAdaptiveFocus)
        || embedding?.embeddingProvider !== 'local'
        || !result.retrieval?.vector.succeeded || execution.deadlineAt !== undefined
        || plan.warmLocalModel !== undefined || !this.embeddingCurrent(plan)) return result
      const model = embedding.embeddingModel.trim() || DEFAULT_LOCAL_MODEL
      const batch = embeddingBatchSize('local', embedding.embeddingBatchSize)
      const clause = questionClause(query)
      const rewrite = semanticQuery(clause ?? query, model)
      const extra = request.adaptive ? rewrite !== query : !!clause
      const spans = request.adaptive
        ? adaptiveSpans(query, result.hits, model, Math.min(4, batch - Number(extra))) : semanticSpans(result.hits)
      if (!spans.length || !plan.primaryVector?.length) return result
      this.checkInvocation(plan)
      const vectors: number[][] = plan.primaryVector ? [plan.primaryVector] : []
      const inputs = spans.map(s => s.text)
      if (extra) inputs.unshift(rewrite)
      const runtime = this.runtimeFor?.(embedding)
      for (let i = 0; vectors.length && i < inputs.length && this.embeddingCurrent(plan); i += batch) {
        const texts = inputs.slice(i, i + batch)
        const part = runtime
          ? await (async () => {
              this.localInference?.(true)
              try { return await runtime.embed(texts, 'query', execution.signal) }
              catch { return undefined }
              finally { this.localInference?.(false) }
            })()
          : await embedWarmLocal(model, texts, execution.signal)
        throwIfAborted(execution.signal)
        this.checkInvocation(plan)
        if (!part || part.length !== texts.length) break
        vectors.push(...part)
      }
      if (extra && vectors.length > 1) {
        const [focused] = vectors.splice(1, 1)
        // Keep some weight on the complete question for pronoun resolution.
        if (focused.length === vectors[0].length) vectors[0] = focused.map((v, i) => 0.7 * v + 0.3 * vectors[0][i])
      }
      const offsets = this.embeddingCurrent(plan) ? semanticOffsets(spans, vectors) : undefined
      // Even a failed optional inference can yield while a document changes.
      const live = attachContextWindows(this.getStore(), result.hits, plan.variantFocus ?? query,
        plan.radius, SEARCH_EVIDENCE_TOKENS, plan.matchesDocument)
      const hits = live.map(hit => {
        const chosen = offsets?.get(hit.chunkId)
        const window = hit.contextWindow
        if (!chosen || !window) return hit
        const part = [window.anchor, ...window.before, ...window.after].find(p => p.chunkId === chosen.chunkId)
        if (!part || chosen.start < part.textStart || !part.text.startsWith(chosen.text, chosen.start - part.textStart)) return hit
        return { ...hit, semanticFocus: chosen.start, semanticChunkId: chosen.chunkId }
      })
      focused = hits.some(h => h.semanticFocus !== undefined)
      return { ...result, hits, elapsedMs: Date.now() - startedAt }
    }
    const finish = async (first: SearchResult) => {
      const source = await followLinks(await focusSentences(first))
      const result = complete(source)
      const directory = process.env.DSH_KNOWLEDGE_QA_DIR?.trim()
      if (!request.requireEvidence || !directory || result.evidenceStatus === 'unavailable'
        || execution.deadlineAt !== undefined || plan.warmLocalModel !== undefined) return result
      const reviewed = await reviewEvidence(source, directory, () => {
        this.checkInvocation(plan)
        return attachContextWindows(this.getStore(), source.hits, plan.variantFocus ?? query, plan.radius,
          SEARCH_EVIDENCE_TOKENS, plan.matchesDocument)
      },execution.signal)
      return reviewed ? { ...result, ...reviewed, elapsedMs: Date.now()-startedAt } : result
    }
    if (variants.length === 1) {
      return finish(await this.searchSingle({ ...request, query, queries: undefined, ...(paired ? { topK: graph ? GRAPH_SEEDS : LINK_POOL } : {}) }, plan, { allowRerank, focus: query },
        startedAt, execution.signal, execution.deadlineAt))
    }

    const subTopK = request.groupByDocument ? 50 : Math.min(50, Math.max(topK * 2, 12))
    const store = this.getStore()
    const lane = store.retrievalLane
    let prepared: PreparedVectorLane[] | undefined
    if (lane?.vectorMany && embedding) {
      const inputs = request.semantic === true ? variants.map(q => semanticQuery(q, queryModel(embedding))) : variants
      prepared = await this.embedVariants(plan, embedding, inputs, execution)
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
    }, plan, null, startedAt, execution.signal, execution.deadlineAt, prepared?.[index])))
    throwIfAborted(execution.signal)
    return finish(await this.finishMultiQuerySearch(plan, query, results, topK, request.threshold, startedAt,
      allowRerank, execution.signal, request.groupByDocument))
  }

  /** One retrieval pass. Multi-query orchestration lives in search() so each
   * variant cannot independently invoke an expensive reranker. */
  private async searchSingle(
    request: SearchRequest,
    plan: SearchPlan,
    stage: EvidenceStage,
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
    const input = request.semantic === true && embedding ? semanticQuery(query, queryModel(embedding)) : query
    const vectorWeight = request.semantic === true && embedding
      ? semanticWeight(query, config.rrfVectorWeight, queryModel(embedding)) : config.rrfVectorWeight

    // Only the primary, single-query hybrid request can opt in. Preserve
    // explicit weighting, MMR, constrained automatic lookups, and every
    // local-only follow-up. No query variant or model call is added.
    const adaptive = request.adaptive === true && !!stage && !!embedding
      && (requestedMode === 'hybrid' || requestedMode === 'auto')
      && deadlineAt === undefined && plan.warmLocalModel === undefined
      && !config.rerankModel.trim() && config.rrfVectorWeight === 1 && !(config.mmrDiversity > 0 && request.mmr !== false)
      && (adaptableQuestion(query) || (!request.groupByDocument && canAdaptFusion(query, queryModel(embedding))))
    const limit = candidateLimit(topK, request.groupByDocument)
    let refined = false
    type Lane = readonly Pick<RankedHit, 'id' | 'score'>[]
    const refine = (dense: Lane, sparse: Lane, initial: RankedHit[], vector: number[],
      pool: Map<string, KnowledgeChunk>, original?: LiteralBaseline) => {
      const updated = embedding && adaptiveFusion(query, queryModel(embedding), vector, dense, sparse, initial, pool, original)
      refined = updated !== undefined
      return updated ?? initial
    }

    const lane = store.retrievalLane
    if (lane !== undefined) {
      const vector = prepared !== undefined ? prepared.embedding : embedding ? await this.embedQuery(plan, embedding, input, signal) : undefined
      const queryVector = vector && this.embeddingCurrent(plan) ? vector : undefined
      const poolSize = adaptive && queryVector ? Math.max(NEIGHBOR_DEPTH, limit) : limit
      if (plan.primaryQuery === query) plan.primaryVector = queryVector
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
          const filter = adaptive ? { ...plan.vectorFilter, includeEmbeddings: true } : plan.vectorFilter
          vec = prepared?.result ?? await lane.vector(queryVector, scope, poolSize, filter, deadlineAt, signal)
          vectorSucceeded = true
          vectorReturned = vec.hits.length
          total = Math.max(total, vec.total)
          for (const hit of vec.hits) {
            byId.set(hit.id, adaptive && hit.embedding && !compatibleVector(hit, plan)
              ? { ...hit, embedding: undefined } : hit)
          }
        } catch (error) {
          throwIfAborted(signal)
          throwIfDeadline(deadlineAt)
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
          const collect = adaptive && vec && vec.hits.length >= NEIGHBOR_DEPTH
          const filter = collect ? { ...documentFilter, includeEmbeddings: true } : documentFilter
          lex = await lane.lexical(query, scope, collect ? poolSize : limit, filter, deadlineAt, signal)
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
          throwIfAborted(signal)
          throwIfDeadline(deadlineAt)
          lexicalError = retrievalErrorCode(error)
          this.warn(`lexical retrieval failed: ${safeErrorMessage(error)}`)
        }
      }

      if (vec !== undefined && lex !== undefined) {
        ranked = fuseHybrid(vec.hits, lex.hits, vectorWeight, query, config.rrfVectorWeight === 1)
        if (adaptive && queryVector && this.embeddingCurrent(plan)) {
          const original = poolSize > limit && !adaptableQuestion(query)
            ? fuseHybrid(vec.hits.slice(0, limit), lex.hits.slice(0, limit), vectorWeight, query, true)
            : ranked
          ranked = refine(vec.hits, lex.hits, ranked, queryVector, byId, { ranking: original, chunks: byId })
        }
        // Never let the wider collection window supply extra RRF votes
        // when validation rejected one or both neighborhoods.
        if (!refined && poolSize > limit) {
          ranked = fuseHybrid(vec.hits.slice(0, limit), lex.hits.slice(0, limit),
            vectorWeight, query, config.rrfVectorWeight === 1)
        }
      } else if (vec !== undefined) {
        const selected = poolSize > limit ? vec.hits.slice(0, limit) : vec.hits
        ranked = selected.map(hit => ({ id: hit.id, score: hit.score, vectorScore: hit.score }))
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
      if (vec && lex) ranked = preferHybridLiteral(query, ranked, byId)
      throwIfAborted(signal)
      return this.finishSearch(store, plan, query, ranked, byId, topK, threshold, total, startedAt, laneStatus,
        stage, signal, request.groupByDocument, refined)
    }

    const allowed = documentFilter?.docIds !== undefined ? new Set(documentFilter.docIds) : undefined
    const excluded = new Set(documentFilter?.excludeDocIds)
    const chunks = scope.flatMap(id => store.listChunks(id))
      .filter(chunk => (allowed === undefined || allowed.has(chunk.docId)) && !excluded.has(chunk.docId))
    if (chunks.length === 0) return emptySearchResult(query, requestedMode, 0)

    const byId = new Map(chunks.map(chunk => [chunk.id, chunk]))
    const vector = embedding ? await this.embedQuery(plan, embedding, input, signal) : undefined
    const queryVector = vector && this.embeddingCurrent(plan) ? vector : undefined
    if (plan.primaryQuery === query) plan.primaryVector = queryVector
    const vectorOnly = requestedMode === 'vector' && queryVector !== undefined
    const candidates = chunks.flatMap(chunk => {
      const values = compatibleVector(chunk, plan)
      if (vectorOnly && values?.length !== queryVector.length) return []
      return [{ id: chunk.id, text: searchTextOf(chunk), embedding: values }]
    })

    // Retrieval produces a candidate pool; rerank (if configured) re-scores it
    // before the threshold + Top K cut, exactly like Cherry Studio's pipeline.
    const poolSize = Math.min(chunks.length, limit)
    const ranked = rank(query, candidates, {
      mode: requestedMode,
      topK: poolSize,
      threshold: 0,
      mmr: request.mmr ?? config.mmrDiversity > 0,
      mmrLambda: config.mmrDiversity,
      rrfVectorWeight: vectorWeight,
      automaticFusion: config.rrfVectorWeight === 1,
      refineHybrid: adaptive && queryVector ? (dense, sparse, initial) => {
        const pool = new Map<string, KnowledgeChunk>()
        for (const lane of [dense, sparse]) {
          for (const { id } of lane.slice(0, NEIGHBOR_DEPTH)) {
            const chunk = byId.get(id)
            if (chunk && compatibleVector(chunk, plan)) pool.set(id, chunk)
          }
        }
        // The in-memory fusion keeps its full reserve. Only the two
        // prefixes need compatible embeddings, but an earlier literal
        // match may occur in a text-only reserve.
        return refine(dense, sparse, initial, queryVector, pool, { ranking: initial, chunks: byId })
      } : undefined,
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
      stage, signal, request.groupByDocument, refined)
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
    // Keep the first (normally primary) variant as the focus, favouring
    // lexical support over a vector-only vote for locating exact excerpts.
    // The cross-encoder still scores against the original user query.
    const lexicalFocus = new Map<string, string>()
    const firstFocus = new Map<string, string>()
    for (const result of results) {
      for (const hit of result.hits) {
        if (!byId.has(hit.chunkId)) {
          byId.set(hit.chunkId, hit)
          firstFocus.set(hit.chunkId, result.query)
        }
        if (hit.lexicalScore !== undefined && !lexicalFocus.has(hit.chunkId)) {
          lexicalFocus.set(hit.chunkId, result.query)
        }
      }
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
    plan.variantFocus = hit => lexicalFocus.get(hit.chunkId) ?? firstFocus.get(hit.chunkId) ?? query
    const applied = await this.selectCurrent(store, plan, query, candidates, topK, threshold, false, {
      allowRerank,
      focus: plan.variantFocus,
    }, signal, group)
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
    stage: EvidenceStage,
    signal?: AbortSignal,
    group?: boolean,
    refined = false,
  ): Promise<SearchResult> {
    throwIfAborted(signal)
    const candidates = initial.map(hit => searchHitOf(byId.get(hit.id), hit))
      .filter((hit): hit is SearchCandidate => hit !== undefined)
    const applied = await this.selectCurrent(store, plan, query, candidates, topK, threshold,
      retrieval.effectiveMode === 'vector', stage, signal, group, retrieval.effectiveMode === 'hybrid')

    return {
      query,
      mode: retrieval.effectiveMode,
      scoreKind: applied.reranked ? 'rerank' : refined ? 'adaptive_fusion' : scoreKindForMode(retrieval.effectiveMode),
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
    topK: number, threshold: number, cosine: boolean, stage: EvidenceStage, signal?: AbortSignal, group?: boolean,
    hybrid = false,
  ): Promise<Pick<SearchResult, 'hits' | 'rerank' | 'reranked'>> {
    const { config, matchesDocument } = plan
    this.checkInvocation(plan)
    const applied = await this.reranker.apply(store, config, query, candidates, group ? candidates.length : topK, {
      allowed: () => stage?.allowRerank === true && this.invocationCurrent(plan) && this.canRerank(config, plan.scope),
      matchesDocument, signal, focus: stage?.focus, hybrid: hybrid && !group,
    })
    throwIfAborted(signal)
    this.checkInvocation(plan)
    const current = (hits: SearchCandidate[]) => attachContextWindows(
      store, hits, stage?.focus ?? null, plan.radius, SEARCH_EVIDENCE_TOKENS, matchesDocument,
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
      if (plan.warmLocalModel !== undefined) {
        const vectors = await embedWarmLocal(plan.warmLocalModel, batch, signal)
        for (let i = 0; i < batch.length; i++) out.push({ embedding: vectors?.[i] })
        continue
      }
      if (batch.length === 1) {
        out.push({ embedding: await this.embedQuery(plan, config, batch[0], signal) })
        continue
      }
      try {
        const runtime = this.runtimeFor?.(config)
        const local = config.embeddingProvider === 'local'
        if (local) this.localInference?.(true)
        const vectors = await embedTexts(config.embeddingProvider, config.embeddingBaseUrl,
          config.embeddingModel, config.embeddingApiKey, batch, signal,
          () => this.invocationCurrent(plan) && this.embeddingCurrent(plan),
          runtime, 'query').finally(() => { if (local) this.localInference?.(false) })
        if (vectors.length !== batch.length) throw new Error('invalid vector count')
        if (runtime && vectors.some(vector => !hasValidEmbeddingNorm(vector))) throw new Error('Query embedding has an invalid norm')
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
      if (plan.warmLocalModel !== undefined) {
        const vectors = await embedWarmLocal(plan.warmLocalModel, [query], signal)
        this.checkInvocation(plan)
        return vectors?.[0]
      }
      const runtime = this.runtimeFor?.(config)
      const local = config.embeddingProvider === 'local'
      if (local) this.localInference?.(true)
      const [vector] = await embedTexts(
        config.embeddingProvider, config.embeddingBaseUrl, config.embeddingModel, config.embeddingApiKey, [query], signal,
        () => this.invocationCurrent(plan) && this.embeddingCurrent(plan),
        runtime, 'query',
      ).finally(() => { if (local) this.localInference?.(false) })
      throwIfAborted(signal)
      this.checkInvocation(plan)
      if (runtime && (vector === undefined || !hasValidEmbeddingNorm(vector))) throw new Error('Query embedding has an invalid norm')
      return vector
    } catch (error) {
      throwIfAborted(signal)
      this.checkInvocation(plan)
      return this.handleEmbeddingError(config, error)
    }
  }

  private async handleEmbeddingError(config: KnowledgeConfig, error: unknown): Promise<undefined> {
    if (config.embeddingProvider === 'local') {
      if (this.runtimeFor?.(config)) {
        this.warn(retrievalErrorCode(error) === 'main_gpu_parked'
          ? 'Query embedding is paused. Wait for the main GPU to resume or enable another embedding lane.'
          : `Local query embedding failed (${safeErrorMessage(error)}). Check the selected runtime and worker status.`)
        return undefined
      }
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

function queryModel(config: KnowledgeConfig): string {
  return config.embeddingModel.trim() || (config.embeddingProvider === 'local' ? DEFAULT_LOCAL_MODEL : '')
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
