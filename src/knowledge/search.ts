import { embeddingKey, EmbeddingChangedError, hasValidEmbeddingNorm, runtimeSettings, type EmbeddingRuntime } from './embedding-runtime.js'
import { documentHeaderById, documentHeaders, documentHeadersByIds, type DocumentHeader } from './document-header.js'
import { clampInt } from './bounds.js'
import { preferNeighbors } from './folder-rank.js'
import type { LaneHit, LaneResult, RetrievalDocumentFilter } from './chunkdb.js'
import { comparisonSubjects, coverComparison } from './comparison.js'
import { refinePassages } from './han-relevance.js'
import { containsStrictIdentifier, rankingIdentifiers } from './identifier.js'
import { compileLexicalQuery, isShortCode, MAX_MATCH_TERMS } from './lexical-query.js'
import { DEFAULT_LOCAL_MODEL, embedTexts, isLocalModelDownloaded } from './embed.js'
import { assertSearchScope } from './search-scope.js'
import { cosineFloat32, magnitude } from './vector-cache.js'
import { throwIfAborted } from './net.js'
import { maximalMarginalRelevance, mmrTarget, normalizeBm25, queryReferenceMatcher, rankWithLanes, reciprocalRankFusion, RRF_K, searchTextOf, type RankedHit } from './retrieval.js'
import { attachContextWindows, publishedHits, searchHitOf } from './search-context.js'
import { SearchReranker, type ResultPolicy } from './search-rerank.js'
import type { Store } from './store.js'
import type {
  KnowledgeChunk, KnowledgeConfig, RetrievalStatus, SearchHit, SearchMode, SearchRequest, SearchResult, SearchScoreKind,
} from './types.js'

/** Per-call execution controls that are deliberately kept out of the public
 * search request/HTTP contract. Proactive retrieval uses these controls to
 * obtain lexical candidates without accidentally invoking a configured
 * reranker. */
export interface SearchExecutionOptions {
  /** Prefer a bounded evidence set for model-facing lookups. */
  readonly focus?: boolean
  /** Report only work counts, never document metadata. */
  readonly onVectorScan?: (scanned: number) => void
  readonly timing?: boolean
  /** Agent-local omissions apply before reranking, context expansion and top-K. */
  readonly omitted?: ReadonlySet<string>
  readonly rerank?: 'configured' | 'skip'
  /** Pause keeps search available without starting an inference worker. */
  readonly lexicalOnly?: boolean
  /** Revalidate the exact publication authorized before asynchronous work. */
  readonly freshPermissions?: boolean
  readonly accepts?: (documentId: string) => boolean
  readonly signal?: AbortSignal
  /** Absolute deadline for synchronous retrieval lanes. Internal callers use
   * this alongside signal so SQLite can interrupt itself while JS is blocked. */
  readonly deadlineAt?: number
}

/** Candidate-pool cap for SQL retrieval lanes, bounding FTS + brute-force vector scans. */
const LANE_CANDIDATE_CAP = 200

const SEARCH_EVIDENCE_TOKENS = 768

const QUERY_VECTOR_CACHE_MAX = 256

interface SearchPolicy extends ResultPolicy {
  includesBase(id: string): boolean
}

// A combined query reranks once. Apply shared overrides when possible.
// The destination must still agree across all selected libraries.
function sharedRerank(global: KnowledgeConfig, bases: KnowledgeConfig[]): KnowledgeConfig {
  const first = bases[0]
  if (!first || first === global) return global
  const fields = ['rerankModel', 'rerankBaseUrl', 'rerankApiKey', 'rerankCandidates', 'localRerankTimeoutMs'] as const
  if (!bases.every(base => fields.every(field => base[field] === first[field]))) return global
  return { ...global, rerankModel: first.rerankModel, rerankBaseUrl: first.rerankBaseUrl, rerankApiKey: first.rerankApiKey,
    rerankCandidates: first.rerankCandidates, localRerankTimeoutMs: first.localRerankTimeoutMs }
}

function sameReranker(config: KnowledgeConfig, other: KnowledgeConfig): boolean {
  return config.rerankModel === other.rerankModel && config.rerankBaseUrl === other.rerankBaseUrl
    && config.rerankApiKey === other.rerankApiKey
}

/** Supplement a sparse trigram result through the same scoped reader. All
 * derived lookups stay local and inherit the original omissions and budget. */
async function lexicalCandidates(
  query: string, limit: number, lookup: (term: string, count: number) => Promise<LaneResult>,
): Promise<LaneResult> {
  if (!/[\p{Script=Han}_.\d]/u.test(query)) return lookup(query, limit)
  const { match, pairs, short } = compileLexicalQuery(query)
  const hanOnly = /^[\p{Script=Han}\p{P}\s]+$/u.test(query)
  // The trigram compiler otherwise keeps only the first 64 terms.
  const sampled = hanOnly && match.length === MAX_MATCH_TERMS && !short.length
  const result = await lookup(sampled ? match.join(' ') : query, limit)
  if (!result.total) return result
  const codes = short.filter(isShortCode)
  const accepts = (hit: LaneHit) => codes.every(value =>
    containsStrictIdentifier(searchTextOf(hit), { value, kind: 'compound' }))
  const pool = new Map(result.hits.filter(accepts).map(hit => [hit.id, hit]))
  async function supplement(term: string, matches: (body: string) => boolean) {
    if ([...pool.values()].some(hit => matches(searchTextOf(hit)))) return
    const extra = await lookup(term, Math.min(32, limit))
    for (const hit of extra.hits) {
      if (accepts(hit) && matches(searchTextOf(hit))) pool.set(hit.id, hit)
    }
  }
  // Two-character LIKE searches scan the scoped rows. Restrict additional
  // scans to small scopes, and require two distinct pairs as evidence.
  const subjects = comparisonSubjects(query)
  if (result.total <= 512) {
    if (codes.length && !pool.size && codes.join(' ') !== query) {
      await supplement(codes.join(' '), () => true)
    } else if (!subjects.length && hanOnly && pairs.length > 1) {
      const first = pairs[0], last = pairs.at(-1)!
      await supplement(first + ' ' + last, body => body.includes(first) && body.includes(last))
    }
  }
  for (const subject of subjects) {
    await supplement(subject.text, subject.matches)
  }
  const refined = refinePassages(query, [...pool.values()], pool.size)
  return { ...result, hits: coverComparison(query, refined, limit).slice(0, limit) }
}

export class KnowledgeSearch {
  private readonly reranker: SearchReranker
  private readonly queryVectors = new Map<string, number[]>()

  constructor(
    private readonly getStore: () => Store,
    private readonly getConfigFor: (baseId?: string) => KnowledgeConfig,
    private readonly warn: (message: string) => void,
    private readonly runtimeFor?: (config: KnowledgeConfig) => EmbeddingRuntime | undefined,
    private readonly localInference?: (active: boolean) => void,
    private readonly prepareEncoder?: (config: KnowledgeConfig, signal?: AbortSignal) => Promise<unknown>,
  ) {
    this.reranker = new SearchReranker(warn, localInference)
  }

  async search(request: SearchRequest, execution: SearchExecutionOptions = {}): Promise<SearchResult> {
    assertSearchScope(request.baseId, request.baseIds)
    const startedAt = Date.now()
    throwIfAborted(execution.signal)
    throwIfDeadline(execution.deadlineAt)
    const query = request.query.trim()
    if (query.length > 2000) throw new Error('search query must not exceed 2000 characters')

    const variants = normalizeQueryVariants(query, request.queries)
    const store = this.getStore()
    const requested = request.baseId ? [request.baseId] : request.baseIds
    const scope = requested ? [...new Set(requested)].filter(id => store.getBase(id)) : store.listBases().map(base => base.id)
    const defaults = this.getConfigFor(scope.length === 1 ? scope[0] : undefined)
    const settings = new Map(scope.map(id =>
      [id, scope.length === 1 ? defaults : this.getConfigFor(id)] as const))
    const config = sharedRerank(defaults, [...settings.values()])
    const allowRerank = execution.rerank !== 'skip' && [...settings.values()].every(base => sameReranker(config, base))
    const resultPolicy: SearchPolicy = {
      includesBase: id => settings.has(id),
      radius: hit => (settings.get(hit.baseId) ?? config).siblingChunks,
      threshold: hit => request.threshold ?? (settings.get(hit.baseId) ?? config).similarityThreshold,
    }
    const modes = new Set([...settings.values()].map(base => base.searchMode))
    const requestedMode = request.mode ?? (modes.size > 1 ? 'auto' : modes.values().next().value ?? config.searchMode)
    const executionMode = execution.lexicalOnly ? 'lexical' : requestedMode
    let unavailableLocal = false
    let skippedEncoder = false
    let skippedVectorBase = false
    const report = (result: SearchResult): SearchResult => {
      if (!result.retrieval) return result
      const { vector } = result.retrieval
      // A successful encoder cannot speak for other nonempty groups. Expose
      // partial coverage without discarding results from responsive providers.
      const partial = skippedEncoder && (vector.succeeded || skippedVectorBase && result.retrieval.lexical.succeeded)
      if (result.retrieval.requestedMode === requestedMode && !unavailableLocal && !partial) return result
      return { ...result, retrieval: { ...result.retrieval, requestedMode, vector: unavailableLocal || partial
        ? { ...vector, attempted: true, errorCode: vector.errorCode ?? (unavailableLocal ? 'embedding_unavailable' : 'embedding_unconfigured') }
        : vector } }
    }
    if (!query.length) return report(emptySearchResult(query, executionMode, 0))
    if (!scope.length) return report(emptySearchResult(query, executionMode, Date.now() - startedAt))
    const topK = clampInt(request.topK ?? config.topK, 1, 50, 6)
    // Resolve once across variants and encoders, before any worker starts.
    const observed = store.headerGeneration?.()
    const { matches, documents } = resolveSearchFilter(store, request, scope)
    // IDs remain stable across a rename. Recheck live metadata for the
    // bounded candidates before a reranker sees them and before returning.
    const accepts = matches ? (id: string) => {
      if (execution.accepts && !execution.accepts(id)) return false
      const current = documentHeaderById(store, id)
      return !!current && matches(current)
    } : execution.accepts
    const documentFilter = execution.omitted?.size || execution.timing
      ? { ...documents, ...(execution.omitted?.size && { excludeChunkIds: [...execution.omitted] }), ...(execution.timing && { timing: true }) }
      : documents
    if (documentFilter?.docIds?.length === 0) return report(emptySearchResult(query, executionMode, Date.now() - startedAt))
    // Even two same-width encoders can represent unrelated vector spaces.
    // Resolve the effective provider per base, embed once per encoder/query
    // and fuse rankings only after scoring within the appropriate space.
    const groups = new Map<string, { ids: string[]; encoder: KnowledgeConfig; mode: SearchMode; key?: string }>()
    const inspected = new Map<string, string | undefined>()
    for (const [id, encoder] of settings) {
      const mode = execution.lexicalOnly ? 'lexical' : request.mode ?? encoder.searchMode
      if (mode !== 'lexical' && store.hasCandidates?.(id, documentFilter) === false) continue
      let key: string | undefined
      if (mode !== 'lexical' && encoder.embeddingProvider === 'local') {
        const selected = JSON.stringify([runtimeSettings(encoder), encoder.localModelCacheDir])
        if (!inspected.has(selected)) {
          try {
            await this.prepareEncoder?.(encoder, execution.signal)
            key = this.queryKey(encoder)
            if (!key) throw new Error('No complete local encoder is available')
          } catch (error) {
            throwIfAborted(execution.signal)
            unavailableLocal = true
            const model = encoder.embeddingModel.trim() || DEFAULT_LOCAL_MODEL
            const onDisk = await isLocalModelDownloaded(model).catch(() => false)
            this.warn(localEmbeddingErrorText(onDisk, safeErrorMessage(error)))
          }
          inspected.set(selected, key)
        } else key = inspected.get(selected)
      } else if (mode !== 'lexical') key = this.queryKey(encoder)
      if (!key && mode !== 'lexical') {
        skippedEncoder = true
        if (mode === 'vector') { skippedVectorBase = true; continue }
      }
      // Keep comparable rankings together. Context and thresholds apply
      // to individual hits and must never partition a BM25 corpus.
      const policy = !key ? mode : JSON.stringify([mode, key,
        request.mmr === false ? 0 : encoder.mmrDiversity, mode === 'vector' ? 0 : encoder.rrfVectorWeight])
      const group = groups.get(policy) ?? { ids: [], encoder, mode, key }
      group.ids.push(id)
      groups.set(policy, group)
    }
    if (!groups.size) return report(emptySearchResult(query, executionMode, Date.now() - startedAt, !skippedEncoder))
    const single = variants.length === 1 && groups.size === 1
    const groupTopK = single ? topK : Math.min(50, Math.max(topK * 2, 12))
    // Groups with different policies can still share an encoder. Share the
    // pending query vector within this call, including across concurrent tasks.
    const vectors = new Map<string, Promise<number[] | undefined>>()
    let comparisons = 0
    // Each encoder and query variant reports its own increasing scan count.
    // Merge only the delta so concurrent lanes cannot move progress backwards.
    const trackScan = () => {
      let last = 0
      return (count: number) => {
        comparisons += Math.max(0, count - last)
        last = Math.max(last, count)
        execution.onVectorScan?.(comparisons)
      }
    }
    const tasks = [...groups.values()].flatMap(({ key, ids, encoder, mode }) => variants.map(variant => () => this.searchSingle({
      ...request, query: variant, queries: undefined, mode, topK: groupTopK,
      baseId: request.baseId, baseIds: request.baseId ? undefined : ids,
    }, single && allowRerank, startedAt, config, resultPolicy, encoder, key, () => {
      if (!key) return Promise.resolve(undefined)
      const id = JSON.stringify([key, variant])
      const vector = vectors.get(id) ?? this.embedQuery(encoder, key, variant, execution.signal)
      vectors.set(id, vector)
      return vector
    }, (execution.focus !== undefined || mode === 'auto')
      ? { ...documentFilter, focus: true, globalVector: execution.focus === false, onVectorScan: execution.onVectorScan && trackScan() } : documentFilter,
    execution.signal, execution.deadlineAt, accepts, observed, execution.omitted)))
    if (single) return report(await tasks[0]!())
    const results: SearchResult[] = []
    // Bound query/endpoint fan-out even with a large heterogeneous catalog.
    for (let i = 0; i < tasks.length; i += 4) {
      results.push(...await Promise.all(tasks.slice(i, i + 4).map(run => run())))
      throwIfAborted(execution.signal)
    }
    const merged = await this.finishMultiQuerySearch(config, resultPolicy, query, executionMode, results, variants.length, topK,
      startedAt, allowRerank, execution.signal, accepts, observed, execution.omitted, execution.deadlineAt)
    let total = 0
    for (let i = 0; i < results.length; i += variants.length) {
      total += Math.max(...results.slice(i, i + variants.length).map(value => value.total))
    }
    return report({ ...merged, total })
  }

  /** One retrieval pass. Multi-query orchestration lives in search() so each
   * variant cannot independently invoke an expensive reranker. */
  private async searchSingle(
    request: SearchRequest,
    allowRerank: boolean,
    startedAt: number,
    config: KnowledgeConfig,
    resultPolicy: SearchPolicy,
    encoder: KnowledgeConfig,
    key: string | undefined,
    queryEmbedding: () => Promise<number[] | undefined>,
    documentFilter: RetrievalDocumentFilter | undefined,
    signal?: AbortSignal,
    deadlineAt?: number,
    accepts?: SearchExecutionOptions['accepts'],
    observed?: string,
    omitted?: ReadonlySet<string>,
  ): Promise<SearchResult> {
    throwIfAborted(signal)
    throwIfDeadline(deadlineAt)
    const store = this.getStore()
    const query = request.query.trim()
    if (query.length === 0) return emptySearchResult(query, request.mode ?? config.searchMode, 0)
    const requestedMode = request.mode ?? config.searchMode
    const topK = clampInt(request.topK ?? config.topK, 1, 50, 6)
    if (request.baseId === undefined && request.baseIds !== undefined && request.baseIds.length === 0) {
      return emptySearchResult(query, requestedMode, Date.now() - startedAt)
    }
    // A stale base id (e.g. a base deleted without sweeping child records)
    // must not surface orphaned content.
    if (request.baseId !== undefined && store.getBase(request.baseId) === undefined) {
      return emptySearchResult(query, requestedMode, 0)
    }


    const lane = store.retrievalLane
    if (lane !== undefined) {
      const scope = request.baseId !== undefined
        ? [request.baseId]
        : request.baseIds !== undefined && request.baseIds.length > 0
          ? [...request.baseIds]
          : store.listBases().map(base => base.id)
      const poolSize = Math.min(Math.max(topK * 4, 20), LANE_CANDIDATE_CAP)

      // Start lexical retrieval and query embedding together. A specific
      // query may be resolved against the returned passage vectors directly.
      const wantLexical = requestedMode !== 'vector'
      const lexicalSoon = wantLexical
        ? lexicalCandidates(query, poolSize, (term, count) =>
            lane.lexical(term, scope, count, documentFilter, deadlineAt, signal))
            .then(hits => ({ hits }))
            .catch((error: unknown) => ({ error }))
        : undefined

      const queryVector = (requestedMode === 'vector' || requestedMode === 'hybrid' || requestedMode === 'auto') && key !== undefined
        ? await queryEmbedding()
        : undefined

      const useVector = queryVector !== undefined && requestedMode !== 'lexical'
      let ranked: RankedHit[] = []
      const byId = new Map<string, KnowledgeChunk>()
      let total = 0
      let vectorAttempted = requestedMode !== 'lexical' && key !== undefined
      let vectorSucceeded = false
      let vectorReturned = 0
      let vectorError: string | undefined
      let lexicalAttempted = false
      let lexicalSucceeded = false
      let lexicalReturned = 0
      let lexicalError: string | undefined

      let vec: Awaited<ReturnType<typeof lane.vector>> | undefined
      if (useVector) {
        vectorAttempted = true
        try {
          const early = documentFilter?.focus && !documentFilter.globalVector && lexicalSoon ? await lexicalSoon : undefined
          throwIfAborted(signal)
          throwIfDeadline(deadlineAt)
          const shortlist = early && 'hits' in early && early.hits.focused ? early.hits : undefined
          if (shortlist) {
            const needle = Float32Array.from(queryVector!)
            const norm = magnitude(needle)
            const hits = shortlist.hits.flatMap(hit => {
              if (hit.embeddingModel !== key || hit.embedding?.length !== needle.length) return []
              const score = cosineFloat32(needle, Float32Array.from(hit.embedding), norm)
              return [{ ...hit, score }]
            }).sort((a, b) => b.score - a.score)
            vec = hits.length ? { total: hits.length, hits }
              : await lane.vector(queryVector!, scope, poolSize, { ...documentFilter, encoder: key }, deadlineAt, signal)
          } else {
            vec = await lane.vector(queryVector!, scope, poolSize, { ...documentFilter, encoder: key }, deadlineAt, signal)
          }
          vectorSucceeded = true
          vectorReturned = vec.hits.length
          total = Math.max(total, vec.total)
          for (const hit of vec.hits) byId.set(hit.id, hit)
        } catch (error) {
          throwIfAborted(signal)
          vectorError = retrievalErrorCode(error)
          this.warn(`vector retrieval failed: ${safeErrorMessage(error)}`)
        }
      } else if (requestedMode !== 'lexical' && key !== undefined && queryVector === undefined) {
        vectorError = 'embedding_unavailable'
      }

      // Hybrid/auto always execute lexical when vector worked, even when the
      // vector lane returned zero rows: a successful empty lane is distinct
      // from a failed lane in the public contract.
      let lex: Awaited<ReturnType<typeof lane.lexical>> | undefined
      if (lexicalSoon !== undefined && (requestedMode !== 'vector' || vec === undefined)) {
        lexicalAttempted = true
        const settled = await lexicalSoon
        if ('hits' in settled) {
          lex = settled.hits
          lexicalSucceeded = true
          lexicalReturned = lex.hits.length
          total = Math.max(total, lex.total)
          // A rename can finish between lexical and vector scoring. Never
          // combine the old title's BM25 score with the new title's vector.
          lex = { ...lex, hits: lex.hits.filter(hit => {
            const vector = byId.get(hit.id)
            if (vector) return vector.context === hit.context
            byId.set(hit.id, hit)
            return true
          }) }
        } else {
          lexicalError = retrievalErrorCode(settled.error)
          this.warn(`lexical retrieval failed: ${safeErrorMessage(settled.error)}`)
        }
      }

      if (vec !== undefined && lex !== undefined) {
        // Hybrid/auto: fuse both lanes with Reciprocal Rank Fusion; the vector
        // lane carries the configured relative weight.
        const vectorOrder = vec.hits.map(hit => hit.id)
        const lexicalOrder = lex.hits.map(hit => hit.id)
        const vectorWeight = encoder.rrfVectorWeight
        // A substring can collect votes from both lanes while a newly
        // published name still awaits its vector. Vote separately for
        // strong literal leaders, including passages that match several
        // nearby terms. Compare raw BM25 before normalization hides gaps.
        const peak = Math.max(0, ...lex.hits.map(hit => hit.wordScore ?? 0))
        const cutoff = Math.max(2, peak * 0.8)
        const identifiers = rankingIdentifiers(query)
        const matchesId = queryReferenceMatcher(query) ?? (identifiers.length === 1
          ? (chunk: KnowledgeChunk) => containsStrictIdentifier(searchTextOf(chunk), identifiers[0]) : undefined)
        const literalOrder = lex.hits.filter(hit => matchesId ? matchesId(hit) : (hit.wordScore ?? 0) >= cutoff).map(hit => hit.id)
        // When the entire lexical lane matches an ID, keep its extra vote.
        // Otherwise a near miss at vector rank 1 beats an exact match at lexical rank 2.
        const literalWeight = literalOrder.length && (matchesId || literalOrder.length < lex.hits.length) ? 1 : 0
        const fused = reciprocalRankFusion([vectorOrder, lexicalOrder, literalOrder], [vectorWeight, 1, literalWeight])
        const maxFused = (vectorWeight + 1 + literalWeight) / (RRF_K + 1)
        const vectorScores = new Map(vec.hits.map(hit => [hit.id, hit.score]))
        const lexicalScores = new Map(lex.hits.map(hit => [hit.id, hit.score]))
        const exact = new Map(lex.hits.map(hit => [hit.id, normalizeBm25(hit.wordScore ?? 0)]))
        ranked = [...new Set([...vectorOrder, ...lexicalOrder])].map(id => {
          const rankScore = (fused.get(id) ?? 0) / maxFused
          // Rank fusion discards the margin between strong literal evidence
          // and a weak substring. Restore part of it without changing cosine
          // thresholds or the configured relative weight of the vector lane.
          const strength = Math.max(0, ((exact.get(id) ?? 0) - 0.75) * 4)
          const score = rankScore + (1 - rankScore) * strength / (1 + vectorWeight)
          return { id, score, vectorScore: vectorScores.get(id), lexicalScore: lexicalScores.get(id) }
        })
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
        ...(vectorError !== undefined ? { errorCode: vectorError } : {}),
      })

      ranked.sort((a, b) => b.score - a.score)
      if (request.mmr ?? encoder.mmrDiversity > 0) {
        if (encoder.mmrDiversity > 0 && queryVector !== undefined) {
          ranked = maximalMarginalRelevance(ranked, byId, queryVector, encoder.mmrDiversity, mmrTarget(topK), key)
        }
      }
      throwIfAborted(signal)
      return this.finishSearch(store, config, resultPolicy, query, ranked, byId, topK, total, startedAt, laneStatus, allowRerank, signal, accepts, observed, omitted, deadlineAt)
    }

    const allowed = documentFilter?.docIds !== undefined ? new Set(documentFilter.docIds) : undefined
    const excluded = new Set(documentFilter?.excludeDocIds)
    const chunks = (request.baseId !== undefined
      ? store.listChunks(request.baseId)
      : request.baseIds !== undefined && request.baseIds.length > 0
        ? request.baseIds.flatMap(id => store.listChunks(id))
        : store.listBases().flatMap(base => store.listChunks(base.id)))
      .filter(chunk => !omitted?.has(chunk.id) && (allowed === undefined || allowed.has(chunk.docId)) && !excluded.has(chunk.docId))
      .filter(chunk => requestedMode !== 'vector' || (key !== undefined && chunk.embeddingModel === key))
    if (chunks.length === 0) return emptySearchResult(query, requestedMode, 0, requestedMode !== 'vector')

    const byId = new Map(chunks.map(chunk => [chunk.id, chunk]))
    const candidates = chunks.map(chunk => ({
      id: chunk.id,
      text: searchTextOf(chunk),
      embedding: key && chunk.embeddingModel === key ? chunk.embedding : undefined,
    }))

    const queryVector = requestedMode !== 'lexical' && key !== undefined
      ? await queryEmbedding()
      : undefined

    // Retrieval produces a candidate pool; rerank (if configured) re-scores it
    // before the threshold + Top K cut, exactly like Cherry Studio's pipeline.
    const poolSize = Math.min(chunks.length, Math.max(topK * 4, 20))
    const { hits: ranked, usedVectors } = rankWithLanes(query, candidates, {
      mode: requestedMode,
      topK,
      threshold: 0,
      mmr: request.mmr ?? encoder.mmrDiversity > 0,
      mmrLambda: encoder.mmrDiversity,
      rrfVectorWeight: encoder.rrfVectorWeight,
      queryVector,
    }, poolSize)
    throwIfAborted(signal)
    const retrieval = retrievalStatus(
      requestedMode,
      { attempted: requestedMode !== 'vector', succeeded: requestedMode !== 'vector', returnedCount: ranked.filter(hit => hit.lexicalScore !== undefined).length },
      {
        attempted: requestedMode !== 'lexical' && key !== undefined,
        succeeded: usedVectors,
        ...(key && !queryVector ? { errorCode: 'embedding_unavailable' } : {}),
        returnedCount: ranked.filter(hit => hit.vectorScore !== undefined).length,
      },
    )
    return this.finishSearch(store, config, resultPolicy, query, ranked, byId, topK, chunks.length, startedAt, retrieval, allowRerank, signal, accepts, observed, omitted, deadlineAt)
  }

  /** Merge independent query rankings with RRF, then optionally rerank once. */
  private async finishMultiQuerySearch(
    config: KnowledgeConfig,
    resultPolicy: SearchPolicy,
    query: string,
    requestedMode: SearchMode,
    results: readonly SearchResult[],
    variantCount: number,
    topK: number,
    startedAt: number,
    allowRerank: boolean,
    signal?: AbortSignal,
    accepts?: SearchExecutionOptions['accepts'],
    observed?: string,
    omitted?: ReadonlySet<string>,
    deadlineAt?: number,
  ): Promise<SearchResult> {
    const store = this.getStore()
    throwIfAborted(signal)
    const orders = results.map(result => result.hits.map(hit => hit.chunkId))
    const fused = reciprocalRankFusion(orders)
    // Each chunk belongs to exactly one encoder group. Only that group's
    // query variants can contribute to the chunk's maximum possible score.
    const maxFused = variantCount / (RRF_K + 1)
    const byId = new Map<string, SearchHit>()
    for (const result of results) {
      for (const hit of result.hits) {
        const first = byId.get(hit.chunkId)
        if (!first) byId.set(hit.chunkId, hit)
        else if (hit.lexicalScore !== undefined && hit.lexicalScore > (first.lexicalScore ?? -Infinity)) {
          // Fusion determines order. Keep the strongest actual word match
          // across variants for callers that need an absolute relevance gate.
          byId.set(hit.chunkId, { ...first, lexicalScore: hit.lexicalScore })
        }
      }
    }
    let hits = [...byId.values()]
      .filter(hit => !omitted?.has(hit.chunkId) && (!accepts || accepts(hit.docId)))
      .map(hit => ({ ...hit, score: (fused.get(hit.chunkId) ?? 0) / maxFused }))
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(50, Math.max(topK * 4, 20)))
    const applied = await this.reranker.apply(store, config, query, hits, topK, allowRerank, signal,
      this.rerankAllowed(store, config, accepts), observed, omitted, deadlineAt, resultPolicy)
    hits = applied.hits.filter(publishedHits(store, observed)).filter(hit => !omitted?.has(hit.chunkId) && (!accepts || accepts(hit.docId)))

    const retrieval = combineRetrievalStatus(requestedMode, results)
    const mode = retrieval.effectiveMode
    // Each variant already threshold-filtered its own lane scores inside
    // finishSearch (raw cosine for a vector query). After fusion the score is
    // an RRF rank value, so the vector threshold must not be re-applied here —
    // only rerank relevance scores share the threshold's 0–1 semantics.
    if (applied.reranked) hits = hits.filter(hit => hit.score >= resultPolicy.threshold(hit))
    const finalHits = attachContextWindows(store, hits.slice(0, topK), query, resultPolicy.radius, SEARCH_EVIDENCE_TOKENS, undefined, omitted)
    return {
      query,
      mode,
      scoreKind: applied.reranked ? 'rerank' : 'rrf',
      retrieval,
      total: results.reduce((max, result) => Math.max(max, result.total), 0),
      reranked: applied.reranked,
      ...(applied.rerank !== undefined ? { rerank: applied.rerank } : {}),
      elapsedMs: Date.now() - startedAt,
      hits: finalHits,
    }
  }

  /** Shared tail: rerank (optional), threshold + top-K cut, and hit mapping. */
  private async finishSearch(
    store: Store,
    config: KnowledgeConfig,
    resultPolicy: SearchPolicy,
    query: string,
    initial: RankedHit[],
    byId: ReadonlyMap<string, KnowledgeChunk>,
    topK: number,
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
    accepts?: SearchExecutionOptions['accepts'],
    observed?: string,
    omitted?: ReadonlySet<string>,
    deadlineAt?: number,
  ): Promise<SearchResult> {
    throwIfAborted(signal)
    const ranked = initial
    const changed = observed === undefined || observed !== store.headerGeneration?.()
    const candidates = ranked
      .filter(hit => !omitted?.has(hit.id))
      .filter(hit => {
        const chunk = byId.get(hit.id)
        if (!chunk || !resultPolicy.includesBase(chunk.baseId) || (accepts && !accepts(chunk.docId))) return false
        return !changed || store.getChunk(chunk.id, false)?.context === chunk.context
      })
      .map(hit => searchHitOf(store, byId.get(hit.id), hit))
      .filter((hit): hit is SearchHit => hit !== undefined)
    const ordered = retrieval.effectiveMode === 'hybrid'
      ? preferNeighbors(candidates, id => documentHeaderById(store, id)) : candidates
    const applied = await this.reranker.apply(store, config, query, ordered, topK, allowRerank, signal,
      this.rerankAllowed(store, config, accepts), observed, omitted, deadlineAt, resultPolicy)

    // Cherry's applyRelevanceThreshold: only 'relevance' scores are
    // threshold-filtered — pure-vector cosine (mode 'vector') and reranked
    // relevance. Raw BM25/hybrid ranking scores (incomparable scales) never
    // are, even with a threshold configured.
    const relevanceScores = applied.reranked || retrieval.effectiveMode === 'vector'
    const hits = attachContextWindows(
      store,
      applied.hits
        .filter(publishedHits(store, observed))
        .filter(hit => !omitted?.has(hit.chunkId) && (!accepts || accepts(hit.docId)))
        .filter(hit => (relevanceScores ? hit.score >= resultPolicy.threshold(hit) : true))
        .slice(0, topK),
      query,
      resultPolicy.radius,
      SEARCH_EVIDENCE_TOKENS, undefined, omitted,
    )

    return {
      query,
      mode: retrieval.effectiveMode,
      scoreKind: applied.reranked ? 'rerank' : scoreKindForMode(retrieval.effectiveMode),
      retrieval,
      total,
      reranked: applied.reranked,
      ...(applied.rerank !== undefined ? { rerank: applied.rerank } : {}),
      elapsedMs: Date.now() - startedAt,
      hits,
    }
  }

  /** Recheck the destination immediately before each provider request,
   * including retries after settings changed during an asynchronous scan. */
  private rerankAllowed(store: Store, config: KnowledgeConfig, accepts?: SearchExecutionOptions['accepts']) {
    return (id: string) => {
      if (accepts && !accepts(id)) return false
      const doc = documentHeaderById(store, id)
      return !!doc && !!store.getBase(doc.baseId) && sameReranker(config, this.getConfigFor(doc.baseId))
    }
  }

  private queryKey(config: KnowledgeConfig): string | undefined {
    try { return embeddingKey(config, this.runtimeFor?.(config)) } catch {
      // Keep an invalidated runtime in its own group. embedQuery reports
      // the failure without suppressing lexical hits or healthy encoders.
      return 'unavailable:changed-local-runtime'
    }
  }

  private async embedQuery(config: KnowledgeConfig, expectedKey: string, query: string, signal?: AbortSignal): Promise<number[] | undefined> {
    try {
      const runtime = this.runtimeFor?.(config)
      const identity = embeddingKey(config, runtime)
      // A different group may have waited for model preparation. Pin both
      // cache reads and new query vectors to the index selected at grouping.
      if (identity !== expectedKey) throw new EmbeddingChangedError()
      const cacheKey = JSON.stringify([identity, query])
      const cached = this.queryVectors.get(cacheKey)
      if (cached !== undefined) {
        this.queryVectors.delete(cacheKey)
        const width = identity && this.getStore().embeddingWidthFor(identity)
        if (!width || cached.length === width) {
          this.queryVectors.set(cacheKey, cached)
          return [...cached]
        }
      }
      const local = config.embeddingProvider === 'local'
      if (local) this.localInference?.(true)
      const [vector] = await embedTexts(
        config.embeddingProvider, config.embeddingBaseUrl, config.embeddingModel, config.embeddingApiKey, [query], signal, undefined, runtime, 'query',
      ).finally(() => { if (local) this.localInference?.(false) })
      throwIfAborted(signal)
      if (identity !== embeddingKey(config, this.runtimeFor?.(config))) throw new EmbeddingChangedError()
      const width = identity && this.getStore().embeddingWidthFor(identity)
      if (!hasValidEmbeddingNorm(vector)) throw new Error('Query embedding has an invalid norm')
      if (width && vector.length !== width) throw new Error('Query dimensions differ from the indexed encoder')
      this.queryVectors.delete(cacheKey)
      if (this.queryVectors.size >= QUERY_VECTOR_CACHE_MAX) this.queryVectors.delete(this.queryVectors.keys().next().value!)
      this.queryVectors.set(cacheKey, [...vector])
      return vector
    } catch (error) {
      throwIfAborted(signal)
      if (config.embeddingProvider === 'local') {
        // Preparation already selected an encoder. Its worker may use
        // OpenVINO or CUDA, independent of the CPU model cache.
        this.warn(retrievalErrorCode(error) === 'main_gpu_parked'
          ? 'Query embedding is paused. Wait for the main GPU to resume or enable another embedding lane.'
          : `Local query embedding failed (${safeErrorMessage(error)}). Check the selected runtime and worker status.`)
        return undefined
      }
      this.warn(`embedding failed: ${safeErrorMessage(error)}`)
      return undefined
    }
  }
}

/**
 * Resolve inclusion metadata and title exclusions within the requested base
 * scope. Exclusion-only requests leave docIds absent rather than enumerating
 * every remaining document. An empty docIds array matches no documents.
 */
function resolveSearchFilter(store: Store, request: SearchRequest, scope: readonly string[]): {
  documents?: RetrievalDocumentFilter
  matches?: (doc: DocumentHeader) => boolean
} {
  const filter = request.filter
  if (filter === undefined) return {}
  const { docIds, excludeDocIds, titleIncludes, titleExcludes, sourceTypes, updatedAfter, updatedBefore } = filter
  // Presence is semantically distinct from absence: callers use an empty
  // allow-list to mean "match no documents", never "remove the filter".
  if (docIds !== undefined && docIds.length === 0) return { documents: { docIds: [] } }
  if (sourceTypes !== undefined && sourceTypes.length === 0) return { documents: { docIds: [] } }
  const hasDocIds = docIds !== undefined
  const title = titleIncludes?.trim().toLowerCase()
  const hasTitle = title !== undefined && title.length > 0
  const hasTypes = sourceTypes !== undefined
  const hasTime = updatedAfter !== undefined || updatedBefore !== undefined
  const hasInclusion = hasDocIds || hasTitle || hasTypes || hasTime
  const excludedTitles = [...new Set((titleExcludes ?? []).map(term => term.trim().toLowerCase()).filter(term => term.length > 0))]
  const excluded = new Set(excludeDocIds)
  if (!hasInclusion && excluded.size === 0 && excludedTitles.length === 0) return {}
  if (!hasInclusion && excludedTitles.length === 0) return { documents: { excludeDocIds: [...excluded] } }

  const bases = new Set(scope)
  const allowed = hasInclusion ? new Set<string>() : undefined
  const candidates = docIds ? documentHeadersByIds(store, docIds.filter(id => !excluded.has(id))) : scope.flatMap(baseId => documentHeaders(store, baseId))
  const matches = (doc: DocumentHeader) => {
    const normalizedTitle = doc.title.toLowerCase()
    const updated = doc.sharePointContentUpdatedAt ?? doc.updatedAt ?? doc.createdAt
    return bases.has(doc.baseId) && !excludedTitles.some(term => normalizedTitle.includes(term))
      && (!hasTitle || normalizedTitle.includes(title!))
      && (!hasTypes || sourceTypes!.includes(doc.sourceType))
      && (updatedAfter === undefined || updated >= updatedAfter)
      && (updatedBefore === undefined || updated <= updatedBefore)
  }
  for (const doc of candidates) {
    if (excluded.has(doc.id)) continue
    if (matches(doc)) allowed?.add(doc.id)
    else if (!allowed) excluded.add(doc.id)
  }
  return {
    matches: hasTitle || hasTypes || hasTime || excludedTitles.length ? matches : undefined,
    documents: {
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
    : vector.succeeded || (!lexical.succeeded && requestedMode === 'vector')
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

function emptySearchResult(query: string, requestedMode: SearchMode, elapsedMs: number, emptyScope = true): SearchResult {
  const retrieval = emptyRetrievalStatus(requestedMode)
  return {
    query,
    mode: retrieval.effectiveMode,
    scoreKind: scoreKindForMode(retrieval.effectiveMode),
    retrieval: emptyScope ? { ...retrieval, emptyScope: true } : retrieval,
    total: 0,
    reranked: false,
    elapsedMs,
    hits: [],
  }
}

export function combineRetrievalStatus(requestedMode: SearchMode, results: readonly SearchResult[]): RetrievalStatus {
  const lexical = results.reduce((total, result) => total + (result.retrieval?.lexical.returnedCount ?? 0), 0)
  const vector = results.reduce((total, result) => total + (result.retrieval?.vector.returnedCount ?? 0), 0)
  const lexicalAttempted = results.some(result => result.retrieval?.lexical.attempted === true)
  const vectorAttempted = results.some(result => result.retrieval?.vector.attempted === true)
  const lexicalSucceeded = results.some(result => result.retrieval?.lexical.succeeded === true)
  const vectorSucceeded = results.some(result => result.retrieval?.vector.succeeded === true)
  const lexicalError = results.find(result => result.retrieval?.lexical.errorCode !== undefined)?.retrieval?.lexical.errorCode
  const vectorError = results.find(result => result.retrieval?.vector.errorCode !== undefined)?.retrieval?.vector.errorCode
  // A paused search may have executed only lexical rounds despite a
  // vector request. Use the first executed mode for the no-attempt case.
  const combined = retrievalStatus(results[0]?.mode ?? requestedMode, {
    attempted: lexicalAttempted,
    succeeded: lexicalSucceeded,
    returnedCount: lexical,
    ...(lexicalError !== undefined ? { errorCode: lexicalError } : {}),
  }, {
    attempted: vectorAttempted,
    succeeded: vectorSucceeded,
    returnedCount: vector,
    ...(vectorError !== undefined ? { errorCode: vectorError } : {}),
  })
  const emptyScope = results.length > 0 && results.every(result => result.retrieval?.emptyScope)
  return { ...combined, requestedMode, ...(emptyScope && { emptyScope }) }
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
