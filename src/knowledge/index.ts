/**
 * The host knowledge service (`ctx.knowledge`): durable bases/documents/chunks
 * over `ctx.storageDomain`, heading-aware chunking with context injection,
 * batched embeddings, hybrid retrieval (BM25 + vector + MMR), deduplication,
 * reindexing, URL import, and statistics — plus a JSON HTTP surface.
 * @module dsh-knowledge/knowledge
 */

import { Context, Service } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { cp, mkdir, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { isDeepStrictEqual } from 'node:util'
import { chunkText, mergeSemanticSegments, refineChunksByTokenLimit, splitSemanticSegments } from './chunk.js'
import type { ChunkPiece } from './chunk.js'
import { estimateDocumentTokens as estimateTokens } from './context-protocol.js'
import { chunkParsedDocument } from './structured-chunk.js'
import { ArtifactRepository } from './artifacts.js'
import { processDocumentFile, processorErrorCode, processorErrorMessage, type ProcessedFile } from './document-processing.js'
import { probeMineruLocal } from './mineru-local.js'
import { MineruDeployment } from './mineru-deployment.js'
import type { DocumentEvidence, ProcessingProgress } from './processing-types.js'
import { composeDocumentEvidence } from './evidence.js'
import { BackgroundWork, IngestQueue, KeyedSerial } from './work-queue.js'
import { ConflictError, DirectorySourceError, InvalidRequestError, NotFoundError } from './service-errors.js'
export { ConflictError, DirectorySourceError, InvalidRequestError, NotFoundError } from './service-errors.js'
import { ProcessingQueue } from './processing-queue.js'
import { processingBudget } from './processor-transport.js'
import { DocumentQueries, reconstructFromChunks, safeIndexingErrorMessage } from './document-queries.js'
export { clampRawTextLimit, MAX_RAW_TEXT_LIMIT } from './document-queries.js'
import { KnowledgeSearch, type SearchExecutionOptions } from './search.js'
import { Config, resolveConfig, resolveConfigFor } from './config.js'
import { embeddingBatchSize, embedWithMemoryFallback, isEmbeddingBatchLimitError, isEmbeddingOutOfMemory } from './embedding-batch.js'
import { DirectorySyncScheduler } from './directory-sync-scheduler.js'
import type { ConfigOverrides } from './domain.js'
import { embeddingKey } from './embedding-key.js'
import {
  DEFAULT_LOCAL_MODEL,
  disposeLocalModelWorker,
  embedTexts,
  expandHomePath,
  getLocalModelStatus,
  hasActiveLocalModelDownload,
  isLocalModelDownloaded,
  localModelCacheDir,
  setHfEndpoint,
  setLocalModelCacheDir,
  setLocalWorkerIdleTimeoutMs,
} from './embed.js'
import type { LocalModelStatus } from './embed.js'
import { cancelLocalModelDownload, deleteLocalModel, downloadLocalModel, hasActiveLocalRerankDownload, listLocalModels, LOCAL_MODELS, registerCustomLocalReranker, selfTestLocalModel } from './localModels.js'
import type { LocalModelSummary } from './localModels.js'
import { disposeLocalRerankProcess, setLocalRerankIdleTimeoutMs } from './local-rerank.js'
import { disposeGraphProcess } from './graph-inference.js'
import { downloadOcrModels, disposeOcrWorker, getOcrModelStatus, removeOcrModels, setOcrWorkerIdleTimeoutMs, type OcrModelStatus } from './ocr.js'
import { fetchUrlDocument } from './url-document.js'
import { knowledgeRoute } from './http.js'
import { SUPPORTED_DOCUMENT_EXTENSIONS, extensionOf, mimeTypeForFileName, disposePdfParseWorker } from './parse.js'
import { searchTextOf } from './retrieval.js'
import { hashEmbeddingText, resolveChunkStorePath } from './chunkdb.js'
import { completedChunkState, hasCompletedEmptyIndex, openStore, StorageUnavailableError } from './store.js'
import { restoreOrder } from './restore.js'
import type { StorageDomainFacility, Store } from './store.js'
import { AUTO_RERANKER, currentEvidence, scoreResidentEvidence, type AutoEvidenceInput } from './auto-evidence.js'
import { createEvidenceVerifier, bridgeCandidates, type EvidenceReview, type EvidenceVerifierOptions } from './verification.js'
export type { EvidenceVerifierOptions } from './verification.js'
import { isMetadataWriteFailure } from './metadata-write.js'
import {
  activeOllamaPulls as activeOllamaPullsHelper,
  cancelOllamaPull as cancelOllamaPullHelper,
  deleteOllamaModel as deleteOllamaModelHelper,
  getOllamaPullStatus as getOllamaPullStatusHelper,
  listOllamaModels as listOllamaModelsHelper,
  pullOllamaModel as pullOllamaModelHelper,
  type OllamaPullStatus,
} from './ollama.js'
import { AccessController, graphPublicationPending } from './acl.js'
import { AuthError, AuthService } from './auth/service.js'
export { AuthError } from './auth/service.js'
import type { AuthStatus, Permission, SessionUser } from './auth/session.js'
import { documentHeader, documentHeaders, type DocumentHeader } from './document-header.js'
import { DOCUMENT_ROW_BYTES, estimateFileStorageBytes, storedDocumentBytes } from './storage-estimate.js'
import { baseSourceLines } from './document-catalog.js'
import { delegatedSourceId, OneDriveConnector } from './onedrive.js'
import { OriginalCache } from './original-cache.js'
import { sameAcl } from './publication.js'
import {
  GraphClient,
  GraphDeltaExpired,
  sharePointItemDigest,
  syncSharePoint,
  type SharePointIngestInput,
} from './sharepoint.js'
import type {
  AclMode,
  AddFileDocumentRequest,
  AddFilesRequest,
  AddFilesResult,
  AddTextDocumentRequest,
  AuthMode,
  BaseConfig,
  BaseSourceInfo,
  BaseStats,
  BaseSummary,
  CreateBaseRequest,
  DeleteImpact,
  DocumentSourceType,
  DocumentSummary,
  DirectoryImportResult,
  SharePointAclEntry,
  SharePointResolvedDrive,
  SharePointSource,
  SharePointSyncResult,
  SharePointSyncRun,
  DirectorySyncItem,
  DirectoryScanProgress,
  DirectoryScanSnapshot,
  DirectorySyncResult,
  DirectorySyncRun,
  EmbeddingProvider,
  ImportDirectoryRequest,
  ImportUrlRequest,
  InvocationScope,
  KnowledgeBase,
  KnowledgeChunk,
  KnowledgeConfig,
  KnowledgeDocument,
  SearchRequest,
  SearchResult,
  PathImportResult,
  ReindexDocumentResult,
  ReindexDocumentsResult,
  UpdateBaseRequest,
} from './types.js'

export type * from './types.js'
export { Config } from './config.js'
export { openStore, StorageUnavailableError } from './store.js'
export { knowledgeDomainSpec } from './domain.js'
export { chunkText } from './chunk.js'
export { extractWithMineruLocal, probeMineruLocal } from './mineru-local.js'
export { composeContextWindow, estimateContextTokens, serializeContextWindow } from './context.js'
export { embedTexts, getLocalModelStatus, DEFAULT_LOCAL_MODEL } from './embed.js'
export { tokenize, cosineSimilarity, rank } from './retrieval.js'
export { localEmbeddingErrorText, type SearchExecutionOptions } from './search.js'

declare module '@deepseek-ai/cordis' {
  interface Context {
    knowledge: KnowledgeService
  }
}

/** Curated model-id suggestions for the settings comboboxes (DSH exposes chat models, not embedding models). */
export const MODEL_SUGGESTIONS = {
  embedding: [
    'text-embedding-3-small',
    'text-embedding-3-large',
    'text-embedding-ada-002',
    'bge-m3',
    'bge-large-zh-v1.5',
    'bge-small-zh-v1.5',
    'nomic-embed-text',
    'mxbai-embed-large',
    'snowflake-arctic-embed2',
  ],
  // Local models mirror the shipped registry (localModels.ts) — every entry is
  // a real, downloadable transformers.js ONNX repo with a known pooling rule.
  local: LOCAL_MODELS.filter(model => model.kind === 'embedding').map(model => model.id),
  rerank: [
    'jina-reranker-v2-base-multilingual',
    'BAAI/bge-reranker-v2-m3',
    'bge-reranker-base',
    'bce-reranker-base_v1',
    // Local cross-encoder: download it in Settings → Local Models, then use
    // the `local:` prefix (e.g. `local:Xenova/bge-reranker-base`).
    'local:Xenova/bge-reranker-base',
  ],
  // Ollama registry recommendations (embedding + vision), mirroring the local
  // model registry posture: real, downloadable model names for the Ollama API.
  ollamaEmbedding: [
    'nomic-embed-text',
    'bge-m3',
    'qwen3-embedding:0.6b',
    'mxbai-embed-large',
    'snowflake-arctic-embed',
  ],
  ollamaVision: [
    'llava',
    'qwen2.5vl:7b',
    'llama3.2-vision:11b',
    'minicpm-v:8b',
  ],
} as const

/** How long a finished job's final progress stays visible (Cherry's linger TTL). */
const PROGRESS_LINGER_TTL_MS = 60_000
/** A terminal indexing FAILURE stays visible far longer than an in-progress
 *  linger: the reported embedding failure expired after 60s, so a user who
 *  looked a minute later saw the job simply vanish with no recorded error. */
const FAILURE_LINGER_TTL_MS = 10 * 60_000
/** Embedding batch retry policy (Cherry's job retry contract). */
const EMBED_MAX_ATTEMPTS = 3
const EMBED_RETRY_BASE_DELAY_MS = 1000
const EMBED_RETRY_MAX_DELAY_MS = 30_000
/** Startup artifact GC is I/O-bound; a few workers finish it faster without
 *  letting a huge library monopolize the disk while the app becomes usable. */
const ARTIFACT_CLEANUP_CONCURRENCY = 4

interface RebuiltSource {
  text: string
  bindPath?: string
  processed?: ProcessedFile
  title?: string
  upload?: { mimeType?: string }
  urlCheckedAt?: number
  rawFilePath?: string
  candidateRawFilePath?: string
  previousRawFilePath?: string
  importedBy?: string
}

interface UrlTaskResult {
  document: KnowledgeDocument
  changed: boolean
}

interface BackgroundJob {
  readonly baseId: string
  /** Human label for the unit of work (file name or document title). */
  kind: 'directory' | 'reindex'
  cancelled: boolean
  imported: number
  skipped: number
  total: number
  current: string
  errors: Array<{ file: string; error: string }>
  done: boolean
}

interface DirectoryScan {
  readonly runId: string
  readonly items: DirectorySyncItem[]
  readonly result: Promise<ReindexDocumentResult>
}

interface IndexingFailure {
  readonly baseId: string
  readonly title: string
  readonly phase: 'parsing' | 'embedding'
  readonly code: string
  readonly message: string
  readonly progress?: number
  readonly expireAt: number
}

export class KnowledgeService extends Service {
  static inject = ['webServer']
  static Config = Config

  private readonly baseConfig: Config
  private store: Store | undefined
  /** Set when the durable backend exists but could not be opened, so every
   *  store-backed call can report the real reason instead of an empty library. */
  private storageError: Error | undefined
  private readonly storeReady: Promise<void>
  private resolveStore: () => void = () => {}
  private readonly jobs = new Map<string, BackgroundJob>()
  private readonly indexing = new Map<string, { baseId: string; title: string; phase: 'parsing' | 'embedding'; total: number; progress: number; controller?: AbortController }>()
  /**
   * Progress values that linger after a job exits (Cherry's 60s TTL), so the
   * list keeps showing the final percentage until the poll observes the
   * terminal status instead of blanking mid-frame. Purely a display aid —
   * every guard still consults {@link indexing}, never this map.
   */
  private readonly progressLinger = new Map<string, { baseId: string; title: string; phase: 'parsing' | 'embedding'; progress: number; expireAt: number }>()
  private readonly indexingFailures = new Map<string, IndexingFailure>()
  private readonly shutdown = new AbortController()
  private verifier?: ReturnType<typeof createEvidenceVerifier>
  private reviewScope = new AbortController()
  private readonly ingest = new IngestQueue(error => this.reportBackgroundError('ingest task', error))
  private readonly background = new BackgroundWork((label, error) => this.reportBackgroundError(label, error))
  private readonly renaming = new Set<string>()
  // Acquire the group registry before a base lock, never in reverse. A
  // group move only holds one base at a time so other edits can proceed.
  private readonly groupWrites = new KeyedSerial(this.shutdown.signal)
  private readonly baseWrites = new KeyedSerial(this.shutdown.signal)
  private readonly userQuotaLocks = new KeyedSerial(this.shutdown.signal)
  private readonly inFlightQuotaReservations = new Map<string, { userId: string; bytes: number }>()
  private readonly directorySyncs = new KeyedSerial(this.shutdown.signal)
  private readonly sharepointSyncs = new KeyedSerial(this.shutdown.signal)
  private readonly authService: AuthService
  private readonly access: AccessController
  readonly oneDrive: OneDriveConnector
  private readonly originalCache: OriginalCache
  private readonly localEmbeddingBatchLimits = new Map<string, number>()
  private readonly directoryScans = new Map<string, DirectoryScan>()
  private browsingUntil = 0
  /** Manual and scheduled refreshes of the same snapshot share one writer. */
  private readonly urlTasks = new Map<string, Promise<UrlTaskResult>>()
  private readonly directorySyncScheduler = new DirectorySyncScheduler(
    id => this.reindexDocument(id),
    (id, error) => this.ctx.logger.warn(`knowledge: scheduled directory sync ${id} failed: ${error instanceof Error ? error.message : String(error)}`),
  )
  private readonly documents = new DocumentQueries(() => this.requireStore())
  private readonly searchEngine = new KnowledgeSearch(
    () => this.requireStore(),
    baseId => this.getConfigFor(baseId),
    message => this.warn(message),
  )
  private artifacts = new ArtifactRepository()
  private readonly processingQueue = new ProcessingQueue()
  private readonly processingProgress = new Map<string, ProcessingProgress>()
  private readonly processingControllers = new Map<string, AbortController>()

  constructor(ctx: Context, config: Config) {
    super(ctx, 'knowledge')
    this.baseConfig = config
    this.originalCache = new OriginalCache(join(dirname(resolveChunkStorePath(config.chunkStorePath)), 'kb-originals'))
    this.authService = new AuthService({
      store: () => this.store,
      config: () => this.baseConfig,
      logger: {
        warn: message => this.ctx.logger.warn(message),
        error: message => this.ctx.logger.error(message),
      },
    })
    this.oneDrive = new OneDriveConnector({
      settings: () => {
        const current = this.getConfig()
        return {
          sharepointBaseUrl: current.sharepointBaseUrl,
          sharepointTokenUrl: current.sharepointTokenUrl,
          sharepointTenantId: current.sharepointTenantId,
        }
      },
      bind: async (user, fingerprint, name, signal) => {
        signal.throwIfAborted()
        const store = this.requireStore()
        const existing = store.listBases().find(
          base => base.config?.ownerId === user.id && base.config.sharepoint?.delegated === fingerprint,
        )
        if (existing?.config?.sharepoint?.driveId) {
          return { baseId: existing.id, sourceId: existing.config.sharepoint.driveId }
        }
        return this.withUserQuotaLock(user, async () => {
          const currentExisting = store.listBases().find(
            base => base.config?.ownerId === user.id && base.config.sharepoint?.delegated === fingerprint,
          )
          if (currentExisting?.config?.sharepoint?.driveId) {
            return { baseId: currentExisting.id, sourceId: currentExisting.config.sharepoint.driveId }
          }
          this.assertStorageQuota(user, DOCUMENT_ROW_BYTES)
          const sourceId = delegatedSourceId()
          const created = await this.createBaseUnlocked({
            name,
            description: 'Delegated OneDrive folder',
            config: {
              ownerId: user.id,
              sharepoint: { target: 'Private OneDrive folder', oneDrive: true, driveId: sourceId, delegated: fingerprint },
            },
          }, true)
          return { baseId: created.id, sourceId }
        })
      },
      open: async (baseId, sourceId, user) => {
        const store = this.requireStore()
        const base = store.getBase(baseId)
        if (!base || base.config?.sharepoint?.delegated === undefined || base.config.ownerId !== user.id) {
          throw new NotFoundError('OneDrive base not found')
        }
        const rows = store.listDocuments(baseId).filter(doc => doc.sharePointDriveId === sourceId)
        return {
          rows,
          healthy: async (doc) => {
            if (doc.incomplete || doc.embeddingError) return false
            if (doc.externalOriginal) return true
            if (doc.rawFilePath && store.raw) return (await store.raw.read(doc.rawFilePath)) !== null
            return doc.chunkCount > 0 || doc.rawText !== undefined
          },
          checkQuota: (additionalBytes: number) => {
            const chunkSize = this.getConfigFor(baseId).chunkSize
            const delta = additionalBytes > 0 ? estimateFileStorageBytes(additionalBytes, chunkSize) : 0
            this.assertStorageQuota(user, delta)
          },
          ingest: input => this.ingestGraphItem(input, true),
          remove: async (_baseId, documentId) => { await this.deleteDocument(documentId) },
          restrict: (driveId, itemId) => this.restrictGraphItem(baseId, driveId, itemId),
        }
      },
    }, this.shutdown.signal)
    this.access = new AccessController({
      store: () => this.requireStore(),
      authMode: () => this.authMode,
      ad: () => this.authService.backend,
      delegatedFile: (user, row, signal) => this.oneDrive.allowsFile(user, row, signal),
    })
    if (config.evidenceVerifierBaseIds?.trim()) {
      this.registerEvidenceVerifier({
        baseIds: config.evidenceVerifierBaseIds.split(','),
        baseUrl: config.evidenceVerifierBaseUrl ?? '', model: config.evidenceVerifierModel ?? '',
        apiKey: config.evidenceVerifierApiKey,
        reasoning: config.evidenceVerifierReasoning,
        reviewMissing: config.evidenceVerifierReviewMissing,
      })
    }
    this.storeReady = new Promise<void>(resolve => { this.resolveStore = resolve })
    ctx.effect(() => ctx.webServer.register(knowledgeRoute(this)), 'knowledge: /knowledge route')
  }

  protected async [Service.init](): Promise<void> {
    setLocalModelCacheDir(this.baseConfig.localModelCacheDir)
    setHfEndpoint(this.baseConfig.hfEndpoint)
    const facility = this.ctx.get('storageDomain') as StorageDomainFacility | undefined
    try {
      this.store = await openStore(facility, { chunkStorePath: this.baseConfig.chunkStorePath })
    } catch (error) {
      // The durable backend exists but could not be opened or healed. Keep the
      // plugin alive so the failure is visible and diagnosable, but never
      // substitute an in-memory store: that would present an empty library
      // while the data sits intact on disk, and discard every later write.
      this.storageError = error instanceof Error ? error : new Error(String(error))
      this.ctx.logger.error(`knowledge: ${this.storageError.message}`)
    }
    const store = this.store
    // Teardown is registered unconditionally: without a store the plugin still
    // answers status/model calls, so a local model worker it started must not
    // outlive it.
    this.ctx.effect(() => async () => {
      this.cancelProcessors()
      await this.authService.dispose()
      await Promise.allSettled([
        ...this.urlTasks.values(), this.directorySyncs.drain(), this.sharepointSyncs.drain(), this.groupWrites.drain(), this.baseWrites.drain(),
      ])
      // A writer can release its base lock before handing a raw upload to
      // ingest. Foreground rebuilds also own rollback after cancellation.
      // Keep SQLite open until both producers and consumers have settled.
      do {
        await Promise.all([this.background.drain(), this.ingest.drain()])
      } while (this.background.busy || this.ingest.busy)
      // A processor may have reached a worker between its first disposal and
      // the cancellation checkpoint. Close any such late worker as well.
      await Promise.allSettled([disposeLocalModelWorker(), disposeLocalRerankProcess(), disposeGraphProcess(), disposePdfParseWorker(), disposeOcrWorker()])
      await store?.close()
    }, 'knowledge: close store')
    // Terminate the local-model inference worker on teardown so a loaded
    // ~600MB model can never outlive the plugin (Cherry: lifecycle-managed worker).
    this.ctx.effect(() => () => disposeLocalModelWorker(), 'knowledge: dispose local model worker')
    this.ctx.effect(() => () => disposeLocalRerankProcess(), 'knowledge: dispose local rerank process')
    this.ctx.effect(() => () => disposeGraphProcess(), 'knowledge: dispose local graph process')
    this.ctx.effect(() => () => disposePdfParseWorker(), 'knowledge: dispose PDF worker')
    this.ctx.effect(() => () => disposeOcrWorker(), 'knowledge: dispose OCR worker')
    this.ctx.effect(() => () => this.mineruDeployment.dispose(), 'knowledge: dispose MinerU deployment')
    if (store === undefined) { await this.authService.initialize(); this.resolveStore(); return }
    this.artifacts = new ArtifactRepository(store.raw !== undefined
      ? join(dirname(resolveChunkStorePath(this.baseConfig.chunkStorePath)), 'knowledge-artifacts')
      : undefined)
    await this.authService.initialize()
    this.resolveStore()
    for (const doc of store.listDocuments()) {
      if (doc.embeddingError === undefined) continue
      const counts = doc.embeddingProgress
      this.indexingFailures.set(doc.id, { baseId: doc.baseId, title: doc.title,
        phase: doc.errorCode === 'parse_failed' ? 'parsing' : 'embedding',
        code: doc.errorCode ?? 'embedding_provider', message: safeIndexingErrorMessage(doc.embeddingError),
        progress: counts && counts.total > 0 ? Math.round(100 * counts.completed / counts.total) : 0,
        expireAt: Infinity })
    }
    this.ctx.effect(() => () => this.cancelProcessors(), 'knowledge: cancel document processors')
    // Artifact GC deletes revision directories older than seven days; it is not
    // needed for readiness. Scanning every document here used to put two
    // filesystem calls per document on the startup path — on a large library
    // (7k+ documents) that could exceed the host's 60s startup budget. Run it
    // detached so the panel and tools become available immediately.
    // File-only cleanup may be waiting on an uninterruptible filesystem
    // call. The collector checks shutdown before every further store access.
    void this.collectStaleArtifacts().catch(error => this.reportBackgroundError('artifact cleanup', error))
    // Reapply the RUNTIME overrides persisted in the domain (they survive
    // restarts): without this, a saved localModelCacheDir / hfEndpoint was
    // only live after the next explicit save — model downloads/checks and the
    // mirror would silently use the deployment defaults until then.
    const resolved = this.getConfig()
    setHfEndpoint(resolved.hfEndpoint)
    setLocalModelCacheDir(resolved.localModelCacheDir)
    setLocalWorkerIdleTimeoutMs(resolved.localWorkerIdleTimeoutMs)
    setLocalRerankIdleTimeoutMs(resolved.localWorkerIdleTimeoutMs)
    setOcrWorkerIdleTimeoutMs(resolved.localWorkerIdleTimeoutMs)
    for (const source of store.listDocuments()) {
      if (source.sourceType === 'directory' && source.sourcePath !== undefined && source.parentDirectoryId === undefined
          && store.getBase(source.baseId) !== undefined) {
        this.directorySyncScheduler.configure(source.id, source.syncIntervalMinutes ?? 0)
      }
    }
    // One-time compatibility path for caches created before readiness markers:
    // validate only rerankers that are actually configured, in the background.
    const configuredLocalRerankers = new Set<string>()
    for (const effective of [resolved, ...store.listBases().map(base => resolveConfigFor(this.baseConfig, store.getConfigOverrides(), base.config))]) {
      if (effective.rerankModel.startsWith('local:')) {
        const modelId = effective.rerankModel.slice('local:'.length).trim()
        if (modelId !== '') configuredLocalRerankers.add(modelId)
      }
    }
    if (configuredLocalRerankers.size > 0) {
      void listLocalModels(configuredLocalRerankers).then(models => {
        for (const model of models) {
          if (this.shutdown.signal.aborted) return
          if (model.status === 'unhealthy' && model.health === 'unchecked') {
            this.background.run('local reranker validation', selfTestLocalModel(model.id, this.shutdown.signal))
          }
        }
      }).catch(() => {})
    }
    // Resume documents a previous process left mid-embedding: their chunks are
    // partially persisted, so re-running the embed with hash reuse completes
    // them without re-embedding the batches that already landed. Reuse the
    // durable store's recovery result, or recover here when opening could not
    // finish recovery or the service is using an in-memory store.
    // The resumeInterruptedOnStartup setting controls whether to reindex or
    // mark these documents interrupted for a manual retry.
    const recovery = store.startupRecovery ?? store.recoverInterruptedImports(Date.now())
    const resume = Promise.resolve(recovery).then(async ({ resume: resumeIds }) => {
      if (resumeIds.length === 0 || this.shutdown.signal.aborted) return
      if (!this.getConfig().resumeInterruptedOnStartup) {
        const reason = 'import was interrupted by a shutdown; reindex to resume'
        let marked = 0
        for (const id of resumeIds) {
          if (this.shutdown.signal.aborted) return
          try {
            const doc = store.getDocument(id)
            if (doc !== undefined) {
              // Clear the resumable marker only after the status is durable.
              // A failed write retains the old row for a later recovery.
              const { incomplete: _resumableMarker, ...rest } = doc
              await store.putDocument({ ...rest, embeddingError: reason, errorCode: 'interrupted', updatedAt: Date.now() })
              marked += 1
            }
          } catch (error) {
            this.ctx.logger.warn(`knowledge: could not mark interrupted import ${id} failed; previous metadata retained: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        this.ctx.logger.info(`knowledge: marked ${marked} interrupted import(s) failed (auto-resume disabled)`)
        return
      }
      this.ctx.logger.info(`knowledge: resuming ${resumeIds.length} interrupted import(s)`)
      await this.resumeInterruptedDocuments(resumeIds)
    })
    this.background.run('interrupted-import recovery', resume)
    this.armUrlRefreshTimer()
  }

  // ── scheduled URL refresh (Cherry's snapshot + manual refresh, automated) ──

  /** Read settings at sweep time so changes in the panel apply to a running service. */
  private armUrlRefreshTimer(): void {
    let timer: ReturnType<typeof setTimeout>
    const arm = (delay: number): void => {
      if (this.shutdown.signal.aborted) return
      timer = setTimeout(() => {
        this.background.run('URL refresh sweep', this.refreshStaleUrls().finally(() => arm(60 * 60_000)))
      }, delay)
      timer.unref?.()
    }
    arm(5 * 60_000)
    this.ctx.effect(() => () => clearTimeout(timer), 'knowledge: URL refresh timer')
  }

  private async refreshStaleUrls(): Promise<void> {
    const store = this.requireStore()
    const cutoffs = new Map<string, number>()
    const now = Date.now()
    for (const base of store.listBases()) {
      const hours = this.getConfigFor(base.id).urlRefreshHours
      if (hours > 0) cutoffs.set(base.id, now - hours * 3600_000)
    }
    if (cutoffs.size === 0) return
    const stale: string[] = []
    for (const doc of store.listDocuments()) {
      const cutoff = cutoffs.get(doc.baseId)
      if (doc.sourceType === 'url' && doc.url && cutoff !== undefined && (doc.urlCheckedAt ?? doc.updatedAt ?? 0) < cutoff) stale.push(doc.id)
    }
    for (const id of stale) {
      if (this.shutdown.signal.aborted) return
      try {
        const result = await this.refreshUrlDocument(id)
        if (result.changed) this.ctx.logger.info(`knowledge: URL auto-refreshed: ${result.title}`)
      } catch (error) {
        if (this.shutdown.signal.aborted) return
        this.ctx.logger.warn(`knowledge: URL auto-refresh failed for ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  /**
   * Re-index documents a crash left mid-import. Each document holds rawText
   * and/or a persisted raw source file; hash reuse (decision A4) makes the
   * re-embed re-embed only missing batches. A placeholder that only has the
   * raw file (crash before/during parse) is re-parsed from source. Runs in
   * the background so startup is not blocked.
   */
  private async resumeInterruptedDocuments(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      // Recovery can rewrite a large metadata file per item. Give interactive
      // browsing a short turn between jobs, with a hard cap against starvation.
      const deadline = performance.now() + 5000
      let wait = Math.min(this.browsingUntil, deadline) - performance.now()
      while (wait > 0) {
        try { await sleep(wait, undefined, { signal: this.shutdown.signal }) }
        catch (error) {
          if (this.shutdown.signal.aborted) return
          throw error
        }
        wait = Math.min(this.browsingUntil, deadline) - performance.now()
      }
      if (this.shutdown.signal.aborted) return
      try {
        const store = this.requireStore()
        const doc = store.getDocument(id)
        if (doc === undefined || doc.sourceType === 'directory') continue
        if (doc.rawFilePath !== undefined && doc.rawText === undefined) {
          // Crash before the text was persisted: rebuild from the raw copy.
          const bytes = await store.raw?.read(doc.rawFilePath)
          if (this.shutdown.signal.aborted) return
          if (bytes === null || bytes === undefined || bytes.byteLength === 0) {
            this.ctx.logger.warn(`knowledge: raw source missing for interrupted import "${doc.title}", dropping it`)
            await store.deleteDocument(id)
            continue
          }
          // Same processor chain as the import: a crash during a MinerU import
          // is resumed through MinerU instead of failing on a local parser that
          // cannot read the scanned source.
          const processed = await this.extractDocumentText({
            baseId: doc.baseId,
            documentId: doc.id,
            fileName: doc.fileName ?? doc.title,
            ...(doc.mimeType !== undefined ? { mimeType: doc.mimeType } : {}),
            bytes,
            resume: true,
          })
          const { text } = processed
          if (text.trim().length === 0) throw new Error('parsed document is empty')
          await this.ingestDocument({
            baseId: doc.baseId,
            title: doc.title,
            sourceType: 'file',
            ...(doc.fileName !== undefined ? { fileName: doc.fileName } : {}),
            ...(doc.mimeType !== undefined ? { mimeType: doc.mimeType } : {}),
            ...(doc.parentDirectoryId !== undefined ? { parentDirectoryId: doc.parentDirectoryId } : {}),
            placeholderId: doc.id,
            ...(doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath } : {}),
            rawFilePath: doc.rawFilePath,
            text,
            processed,
          })
        } else {
          const staged = store.getStagedDocumentGeneration(id)
          if (staged?.document.processing !== undefined) {
            const parsed = await this.artifacts.load(doc.baseId, id, staged.document.processing)
            await this.finishRecoveredGeneration(doc, staged.document, { text: parsed.text, parsed, processing: staged.document.processing })
          } else {
            await this.reindexDocument(id, { mode: doc.processing === undefined ? undefined : 'rechunk' })
          }
        }
      } catch (error) {
        if (this.shutdown.signal.aborted) return
        // A storage failure says nothing about parsing/embedding. Preserve the
        // resumable row and any published-generation journal for the next boot.
        if (isMetadataWriteFailure(error) || (error as { published?: boolean } | null)?.published === true) {
          this.ctx.logger.warn(`knowledge: interrupted import recovery deferred for ${id}; previous metadata retained: ${error instanceof Error ? error.message : String(error)}`)
          continue
        }
        this.ctx.logger.warn(`knowledge: interrupted import recovery failed (${processorErrorCode(error)})`)
        // A settled recovery failure must not be selected again on every boot.
        // Keep raw sources/chunks for a manual rebuild, but leave the row failed.
        // Best-effort: the marker writes the same metadata unit that may have
        // caused the recovery failure. Guard both lookup and write so another
        // failure cannot escape the per-document recovery loop.
        try {
          const store = this.requireStore()
          const current = store.getDocument(id)
          if (current !== undefined) {
            await store.putDocument({ ...current, incomplete: false, embeddingError: processorErrorMessage(error),
              errorCode: current.rawText === undefined ? 'parse_failed' : 'embedding_provider', updatedAt: Date.now() })
          }
        } catch (writeError) {
          this.ctx.logger.warn(`knowledge: could not record failed recovery for ${id}; previous metadata retained: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
        }
      }
    }
  }

  /** Resume the persisted candidate without paying for a second parse. */
  private async finishRecoveredGeneration(previous: KnowledgeDocument, candidate: KnowledgeDocument, processed: ProcessedFile): Promise<void> {
    this.shutdown.signal.throwIfAborted()
    const store = this.requireStore()
    const controller = new AbortController()
    this.indexing.set(previous.id, { baseId: previous.baseId, title: previous.title, phase: 'embedding', total: 0, progress: 0, controller })
    try {
      const config = this.getConfigFor(previous.baseId)
      const result = await this.buildChunks(previous.baseId, previous.id, candidate.title, processed.text, config,
        this.processingChunks(processed, config), (batch, replace) => store.stageDocumentGeneration(candidate, batch, replace), controller.signal, processed.processing.revision)
      controller.signal.throwIfAborted()
      if (result.embeddingError !== undefined) {
        if (previous.chunkCount > 0 && !previous.embeddingProgress) throw new Error('embedding recovery failed; previous generation preserved')
        await this.saveEmbeddingCheckpoint(candidate, result.chunks, result.embeddingError, result.embeddingErrorCode)
        return
      }
      const { incomplete: _incomplete, embeddingError: _error, errorCode: _code, embeddingProgress: _progress, ...rest } = candidate
      await store.commitDocumentGeneration({ ...rest, processing: processed.processing, rawText: processed.text,
        contentHash: sha256(processed.text), charCount: processed.text.length, tokenCount: estimateTokens(processed.text),
        ...completedChunkState(result.chunks.length), updatedAt: Date.now(),
      }, result.chunks)
    } finally { this.indexing.delete(previous.id); this.processingProgress.delete(previous.id) }
  }

  /** Wait until the durable store is ready; the HTTP route awaits this. */
  async whenReady(): Promise<void> {
    await this.storeReady
  }

  // ── authentication & access control ───────────────────────────────────────

  get auth(): AuthService {
    return this.authService
  }

  get authMode(): AuthMode {
    return this.authService.mode()
  }

  authStatus(req: { headers: { cookie?: string } }): AuthStatus {
    return this.authService.authStatus(req)
  }

  login(username: string, password: string, peer = '') {
    return this.authService.login(username, password, peer)
  }

  logout(token: string | undefined): Promise<boolean> {
    return this.authService.logout(token)
  }

  setAdminPassword(password: string, actor?: SessionUser, setupToken?: string): Promise<SessionUser> {
    return this.authService.setAdminPassword(password, actor, setupToken)
  }

  requirePermission(req: { headers: { cookie?: string } }, permission: Permission): SessionUser {
    return this.authService.requirePermission(req, permission)
  }

  createSessionFor(user: SessionUser, maxAgeSeconds: number) {
    return this.authService.createSession(user, maxAgeSeconds)
  }

  listManagedUsers() {
    return this.requireStore().listManagedUsers()
  }

  /** One-time first-run local admin setup token (if generated and still pending). */
  bootstrapSetupToken(): string | undefined {
    return this.authService.bootstrapToken()
  }

  setManagedUser(
    userId: string,
    patch: { disabled?: boolean; storageLimitBytes?: number | null },
    actor?: SessionUser,
  ) {
    if (patch.disabled === undefined && patch.storageLimitBytes === undefined) {
      throw new InvalidRequestError('Specify disabled or storageLimitBytes')
    }
    if (userId === 'service') {
      throw new ConflictError('The internal service principal cannot be modified')
    }
    if (patch.disabled === true) {
      if (userId === 'local-admin' || userId === 'public') {
        throw new ConflictError('The built-in local administrator cannot be disabled')
      }
      if (actor?.id === userId) {
        throw new ConflictError('An administrator cannot disable their own account')
      }
    }
    const updated = this.requireStore().setManagedUser(userId, patch)
    if (updated.disabled) this.authService.revokeUser(userId)
    return updated
  }

  private withUserQuotaLock<T>(actor: SessionUser | null | undefined, fn: () => Promise<T>): Promise<T> {
    if (this.authMode === 'none' || !actor || actor.permissions.includes('settings')) return fn()
    return this.userQuotaLocks.run(actor.id, fn)
  }

  private userStorageUsageBytes(userId: string): number {
    const store = this.requireStore()
    let total = 0
    for (const base of store.listBases()) {
      const ownedBase = base.config?.ownerId === userId
      for (const doc of store.listDocuments(base.id)) {
        if (!ownedBase && doc.importedBy !== userId) continue
        const actual = storedDocumentBytes(doc.fileSize, doc.charCount, doc.chunkCount)
        total += Math.max(actual, doc.quotaReservedBytes ?? 0)
      }
    }
    for (const reservation of this.inFlightQuotaReservations.values()) {
      if (reservation.userId === userId) total += reservation.bytes
    }
    return total
  }

  private assertStorageQuotaForUserId(userId: string, additionalBytes: number): void {
    if (this.authMode === 'none') return
    const limit = this.requireStore().managedUser?.(userId)?.storageLimitBytes
    if (limit === undefined) return
    const delta = Number.isFinite(additionalBytes) && additionalBytes > 0 ? additionalBytes : 0
    const current = this.userStorageUsageBytes(userId)
    if (current + delta > limit) {
      throw new AuthError(413, 'storage_quota_exceeded', `Storage quota exceeded (${current + delta} > ${limit} bytes)`)
    }
  }

  assertStorageQuota(actor: SessionUser | null | undefined, additionalBytes: number): void {
    if (this.authMode === 'none' || !actor) return
    if (actor.permissions.includes('settings')) return
    this.assertStorageQuotaForUserId(actor.id, additionalBytes)
  }

  listAuthEvents(limit = 100) {
    return this.requireStore().listAuthEvents(limit)
  }

  isDelegatedOneDriveBase(baseId: string): boolean {
    return this.requireStore().getBase(baseId)?.config?.sharepoint?.delegated !== undefined
  }

  oneDriveDocumentSignal(documentId: string): AbortSignal | undefined {
    const doc = this.requireStore().getDocument(documentId)
    if (!doc) return undefined
    return this.oneDrive.baseSignal(doc.baseId)
  }

  syncOneDrive(user: SessionUser, signal: AbortSignal) {
    return this.oneDrive.sync(user, signal)
  }

  /** Synchronous visibility for sessionless model-facing tools (no browser session). */
  baseVisibleToService(baseId: string): boolean {
    const base = this.store?.getBase(baseId)
    if (!base) return false
    if (base.config?.sharepoint?.delegated !== undefined) return false
    if (this.authMode !== 'none' && base.config?.ownerId !== undefined) return false
    if (this.authMode !== 'ad') return true
    if (base.config?.shared === true) return true
    if (base.config?.sharepoint) return false
    return base.config?.smb == null
  }

  documentVisibleToService(id: string): boolean {
    const store = this.requireStore()
    const doc = store.getDocument(id)
    return !!doc && this.baseVisibleToService(doc.baseId) && !graphPublicationPending(store.getBase(doc.baseId), doc)
  }

  /** Verified directory users can use source ACLs. Local users can only use
   *  internal libraries, explicitly shared libraries, and owner-bound OneDrive. */
  baseEligibleForReaderTools(baseId: string): boolean {
    const base = this.requireStore().getBase(baseId)
    const config = base?.config
    return base !== undefined && (this.authMode === 'ad' || config?.shared === true
      || (config?.smb == null && (!config?.sharepoint || config.sharepoint.delegated !== undefined)))
  }

  /** Document IDs visible to sessionless tools in `baseIds` (excludes graphPublicationPending). */
  serviceAllowedDocIds(baseIds: readonly string[]): Set<string> | undefined {
    const store = this.requireStore()
    const needsFilter = baseIds.some(baseId => store.getBase(baseId)?.config?.sharepoint !== undefined)
    if (!needsFilter) return undefined
    const allowed = new Set<string>()
    for (const baseId of baseIds) {
      if (!this.baseVisibleToService(baseId)) continue
      const base = store.getBase(baseId)
      for (const doc of documentHeaders(store, baseId)) {
        if (!graphPublicationPending(base, doc)) allowed.add(doc.id)
      }
    }
    return allowed
  }

  async hasFullBaseAccess(user: SessionUser | undefined, baseId: string, signal?: AbortSignal, fresh = false): Promise<boolean> {
    const store = this.requireStore()
    if (!await this.canAccessBase(user, baseId, signal, fresh)) return false
    const headers = documentHeaders(store, baseId)
    if (headers.length === 0) return true
    const allowed = await this.access.allowedRows(user, headers, signal, fresh)
    return allowed.size === headers.length
  }

  async assertFullBaseAccess(actor: SessionUser | undefined, baseId: string, signal?: AbortSignal): Promise<void> {
    const store = this.requireStore()
    if (!await this.canAccessBase(actor, baseId, signal, true)) {
      throw new NotFoundError(`knowledge base not found: ${baseId}`)
    }
    const headers = documentHeaders(store, baseId)
    const allowed = await this.access.allowedRows(actor, headers, signal, true)
    if (allowed.size !== headers.length) {
      throw new AuthError(403, 'forbidden', 'This action requires access to every document in the knowledge base')
    }
  }

  async filterDocumentIds(
    user: SessionUser | undefined,
    ids: readonly string[],
    signal?: AbortSignal,
    fresh = false,
  ): Promise<Set<string>> {
    const store = this.requireStore()
    const baseAccess = new Map<string, boolean>()
    const headers: DocumentHeader[] = []
    for (const id of ids) {
      const doc = store.getDocument(id)
      if (!doc) continue
      let baseOk = baseAccess.get(doc.baseId)
      if (baseOk === undefined) {
        baseOk = await this.canAccessBase(user, doc.baseId, signal, fresh)
        baseAccess.set(doc.baseId, baseOk)
      }
      if (!baseOk) continue
      headers.push(documentHeader(doc))
    }
    if (headers.length === 0) return new Set()
    return this.access.allowedRows(user, headers, signal, fresh)
  }

  async hasSubtreeAccess(
    user: SessionUser | undefined,
    ids: readonly string[],
    signal?: AbortSignal,
    fresh = false,
  ): Promise<boolean> {
    const store = this.requireStore()
    const byBase = new Map<string, string[]>()
    for (const id of ids) {
      const doc = store.getDocument(id)
      if (!doc) return false
      const list = byBase.get(doc.baseId)
      if (list) list.push(doc.id)
      else byBase.set(doc.baseId, [doc.id])
    }
    for (const [baseId, rootIds] of byBase) {
      if (!await this.canAccessBase(user, baseId, signal, fresh)) return false
      const subtree = store.catalog.tree(baseId, rootIds)
      if (subtree.length === 0) return false
      const allowed = await this.filterDocumentIds(user, subtree.map(doc => doc.id), signal, fresh)
      if (allowed.size !== subtree.length) return false
    }
    return true
  }

  async assertSubtreeAccess(
    user: SessionUser | undefined,
    ids: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    const store = this.requireStore()
    const byBase = new Map<string, string[]>()
    for (const id of ids) {
      const doc = store.getDocument(id)
      if (!doc) throw new NotFoundError(`document not found: ${id}`)
      const list = byBase.get(doc.baseId)
      if (list) list.push(doc.id)
      else byBase.set(doc.baseId, [doc.id])
    }
    for (const [baseId, rootIds] of byBase) {
      if (!await this.canAccessBase(user, baseId, signal, true)) {
        throw new NotFoundError(`document not found: ${rootIds[0]}`)
      }
      const subtree = store.catalog.tree(baseId, rootIds)
      const allowed = await this.filterDocumentIds(user, subtree.map(doc => doc.id), signal, true)
      for (const rootId of rootIds) {
        if (!allowed.has(rootId)) throw new NotFoundError(`document not found: ${rootId}`)
      }
      if (allowed.size !== subtree.length) {
        throw new AuthError(403, 'forbidden', 'This action requires access to every document in the folder')
      }
    }
  }

  documentRequiresHostRescan(ids: readonly string[], mode?: 'reparse' | 'rechunk'): boolean {
    if (mode !== undefined) return false
    const store = this.requireStore()
    const byBase = new Map<string, string[]>()
    for (const id of ids) {
      const doc = store.getDocument(id)
      if (!doc) continue
      if (doc.sourcePath !== undefined) return true
      if (doc.sourceType === 'directory') {
        const list = byBase.get(doc.baseId)
        if (list) list.push(doc.id)
        else byBase.set(doc.baseId, [doc.id])
      }
    }
    for (const [baseId, rootIds] of byBase) {
      for (const node of store.catalog.tree(baseId, rootIds)) {
        if (node.sourcePath !== undefined) return true
      }
    }
    return false
  }

  baseRequiresHostRescan(baseId: string, mode?: 'reparse' | 'rechunk'): boolean {
    if (mode !== undefined) return false
    const store = this.requireStore()
    return store.listDocuments(baseId).some(doc => doc.sourcePath !== undefined)
  }

  async canAccessBase(user: SessionUser | undefined, baseId: string, signal?: AbortSignal, fresh = false): Promise<boolean> {
    const base = this.requireStore().getBase(baseId)
    if (!base) return false
    if (base.config?.sharepoint?.delegated !== undefined) {
      return this.oneDrive.allowsBase(user, baseId)
    }
    if (base.config?.ownerId && this.authMode !== 'none') {
      if (!user || (user.id !== base.config.ownerId && !user.permissions.includes('settings'))) return false
    }
    return this.access.baseVisible(user, base, signal, fresh)
  }

  async canAccessDocument(user: SessionUser | undefined, documentId: string, signal?: AbortSignal, fresh = false): Promise<boolean> {
    const store = this.requireStore()
    const doc = store.getDocument(documentId)
    if (!doc) return false
    if (!await this.canAccessBase(user, doc.baseId, signal, fresh)) return false
    const allowed = await this.access.allowedRows(user, [documentHeader(doc)], signal, fresh)
    return allowed.has(doc.id)
  }

  async listBasesFor(user: SessionUser | undefined, baseIds?: readonly string[], signal?: AbortSignal): Promise<BaseSummary[]> {
    const all = this.listBases(baseIds)
    const store = this.requireStore()
    const isAdmin = user?.permissions.includes('settings') === true
    const visible: BaseSummary[] = []
    for (const summary of all) {
      if (!await this.canAccessBase(user, summary.id, signal)) continue
      const headers = documentHeaders(store, summary.id)
      const allowed = await this.access.allowedRows(user, headers, signal)
      const sanitizeSources = (items: readonly BaseSourceInfo[] | undefined): BaseSourceInfo[] | undefined => {
        if (!items || items.length === 0) return undefined
        return items.map(item => {
          const fullDir = isAdmin && (item.kind === 'sharepoint' || store.catalog.tree(summary.id, [item.sourceId]).every(node => allowed.has(node.id)))
          return redactSourceInfoItem(item, !isAdmin, !fullDir)
        })
      }
      if (allowed.size === headers.length) {
        const sourceInfo = sanitizeSources(summary.sourceInfo)
        visible.push(sourceInfo !== undefined ? { ...summary, sourceInfo } : summary)
        continue
      }
      const docs = store.listDocuments(summary.id).filter(doc => allowed.has(doc.id))
      let storedDocCount = 0, chunkCount = 0, charCount = 0, tokenCount = 0
      const roots: KnowledgeDocument[] = []
      for (const doc of docs) {
        if (doc.rawFilePath !== undefined) storedDocCount += 1
        chunkCount += doc.chunkCount
        charCount += doc.charCount
        tokenCount += doc.tokenCount ?? 0
        if (doc.parentDirectoryId === undefined && roots.length < 4) roots.push(doc)
      }
      const rootLines = baseSourceLines(roots)
      const sharepoint = summary.config?.sharepoint
      const rawSourceInfo = sharepoint
        ? [{ sourceId: sharepoint.driveId, kind: 'sharepoint' as const, text: sharepoint.target }, ...rootLines]
        : (rootLines.length ? rootLines : undefined)
      const sourceInfo = sanitizeSources(rawSourceInfo)
      const { sourceInfo: _prevSources, ...rest } = summary
      visible.push({
        ...rest,
        documentCount: docs.length,
        storedDocCount,
        chunkCount,
        charCount,
        tokenCount,
        ...(sourceInfo !== undefined ? { sourceInfo } : {}),
      })
    }
    return visible
  }

  async listDocumentsFor(user: SessionUser | undefined, baseId: string, signal?: AbortSignal): Promise<DocumentSummary[]> {
    if (!await this.canAccessBase(user, baseId, signal)) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    const store = this.requireStore()
    const headers = documentHeaders(store, baseId)
    const allowed = await this.access.allowedRows(user, headers, signal)
    const isAdmin = user?.permissions.includes('settings') === true
    const hasFullDir = (id: string): boolean =>
      isAdmin && store.catalog.tree(baseId, [id]).every(node => allowed.has(node.id))
    const summaries = store.catalog.summaries(
      baseId,
      { ...store.docChunkStatus(baseId), indexing: this.indexing },
      this.directoryScans.size ? (id, title) => this.activeDirectoryScan(id, title) : undefined,
      allowed,
    )
    return summaries.map(doc => {
      const safe = redactSummaryScanDetails(doc, hasFullDir(doc.id))
      if (isAdmin || safe.sourcePath === undefined) return safe
      const { sourcePath: _sp, ...rest } = safe
      return { ...rest, bound: true }
    })
  }

  async documentPageFor(
    user: SessionUser | undefined,
    baseId: string,
    request: { parent?: string; query: string; page: number; size: number },
    signal?: AbortSignal,
  ) {
    if (!await this.canAccessBase(user, baseId, signal)) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    const store = this.requireStore()
    const headers = documentHeaders(store, baseId)
    const allowed = await this.access.allowedRows(user, headers, signal)
    const isAdmin = user?.permissions.includes('settings') === true
    const hasFullDir = (id: string): boolean =>
      isAdmin && store.catalog.tree(baseId, [id]).every(node => allowed.has(node.id))
    this.browsingUntil = performance.now() + 1000
    const result = store.catalog.page(
      baseId,
      request,
      ids => store.docChunkStatus(baseId, ids),
      this.indexing,
      this.directoryScans.keys(),
      (id, title) => this.activeDirectoryScan(id, title),
      allowed,
    )
    const failed: string[] = []
    for (const [id, entry] of this.indexingFailures) {
      if (entry.baseId === baseId && !this.indexing.has(id) && allowed.has(id)) failed.push(id)
    }
    return {
      ...result,
      scans: result.scans.map(scan => {
        if (hasFullDir(scan.sourceId) || scan.lastPath === undefined) return scan
        const { lastPath: _lp, ...rest } = scan
        return rest
      }),
      documents: result.documents.map(doc => redactSummaryScanDetails(doc, hasFullDir(doc.id))),
      context: result.context.map(doc => redactSummaryScanDetails(doc, hasFullDir(doc.id))),
      failed,
    }
  }

  async statsFor(user: SessionUser | undefined, baseId?: string, signal?: AbortSignal): Promise<BaseStats> {
    const store = this.requireStore()
    const bases = baseId !== undefined ? [store.getBase(baseId)].filter((b): b is KnowledgeBase => b !== undefined) : store.listBases()
    if (baseId !== undefined && bases.length === 0) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    const visibleBases: KnowledgeBase[] = []
    for (const base of bases) {
      if (await this.canAccessBase(user, base.id, signal)) visibleBases.push(base)
    }
    if (baseId !== undefined && visibleBases.length === 0) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    let allFull = true
    const allowedByBase = new Map<string, Set<string>>()
    for (const base of visibleBases) {
      const headers = documentHeaders(store, base.id)
      const allowed = await this.access.allowedRows(user, headers, signal)
      allowedByBase.set(base.id, allowed)
      if (allowed.size !== headers.length) allFull = false
    }
    if (allFull && visibleBases.length === bases.length) {
      return this.stats(baseId)
    }
    let documentCount = 0, storedDocCount = 0, chunkCount = 0, charCount = 0, tokenCount = 0
    let embedded = false
    for (const base of visibleBases) {
      const allowed = allowedByBase.get(base.id)!
      if (allowed.size === 0) continue
      const docs = store.listDocuments(base.id).filter(doc => allowed.has(doc.id))
      for (const doc of docs) {
        documentCount += 1
        if (doc.rawFilePath !== undefined) storedDocCount += 1
        chunkCount += doc.chunkCount
        charCount += doc.charCount
        tokenCount += doc.tokenCount ?? 0
      }
      const coverage = store.docChunkStatus(base.id, [...allowed])
      if (coverage.withChunks.size > 0 && coverage.missingEmbedding.size < coverage.withChunks.size) {
        embedded = true
      }
    }
    return {
      ...(baseId !== undefined ? { baseId } : {}),
      documentCount,
      storedDocCount,
      chunkCount,
      charCount,
      tokenCount,
      embedded,
    }
  }

  async getDocumentFor(
    user: SessionUser | undefined,
    id: string,
    opts?: { includeChunks?: boolean; rawTextLimit?: number },
    signal?: AbortSignal,
  ) {
    if (!await this.canAccessDocument(user, id, signal)) throw new NotFoundError(`document not found: ${id}`)
    const detail = this.getDocument(id, opts)
    const isAdmin = user?.permissions.includes('settings') === true
    const fullDetails = isAdmin && await this.hasSubtreeAccess(user, [id], signal)
    let out = detail
    if (!isAdmin && out.sourcePath !== undefined) {
      const { sourcePath: _sp, ...rest } = out
      out = { ...rest, bound: true }
    }
    if (!fullDetails && out.lastDirectorySync?.error !== undefined) {
      const { error: _err, ...safeRun } = out.lastDirectorySync
      out = { ...out, lastDirectorySync: safeRun }
    }
    return out
  }

  private async loadExternalOriginalBytes(
    doc: KnowledgeDocument,
    signal?: AbortSignal,
    verifyAccess?: (signal: AbortSignal) => Promise<void>,
  ): Promise<Uint8Array | undefined> {
    const store = this.requireStore()
    if (!doc.externalOriginal || !doc.sharePointDriveId || !doc.sharePointItemId) return undefined
    const base = store.getBase(doc.baseId)
    if (!base?.config?.sharepoint) return undefined
    const effectiveSignal = signal ? AbortSignal.any([this.shutdown.signal, signal]) : this.shutdown.signal
    const client = this.createGraphClient()
    const fetchBytes = async () => {
      const bytes = await client.downloadItem(doc.sharePointDriveId!, doc.sharePointItemId!, effectiveSignal)
      if (doc.sourceHash && sharePointItemDigest(bytes) !== doc.sourceHash) {
        throw new ConflictError('External original content changed since last sync')
      }
      return bytes
    }
    const cap = this.getConfig().originalCacheBytes ?? 256 * 1024 * 1024
    return doc.sourceHash && doc.fileSize !== undefined
      ? await this.originalCache.load(
        {
          base: doc.baseId,
          item: doc.sharePointItemId,
          revision: doc.sharePointETag ?? String(doc.updatedAt ?? doc.createdAt),
          digest: doc.sourceHash,
          bytes: doc.fileSize,
        },
        cap,
        effectiveSignal,
        verifyAccess ? () => verifyAccess(effectiveSignal) : async () => {},
        fetchBytes,
      )
      : await fetchBytes()
  }

  async getRawFileFor(user: SessionUser | undefined, id: string, signal?: AbortSignal) {
    if (!await this.canAccessDocument(user, id, signal, true)) throw new NotFoundError(`document not found: ${id}`)
    const store = this.requireStore()
    const doc = store.getDocument(id)
    if (!doc) return undefined
    if (!doc.externalOriginal) return this.getRawFile(id)
    const bytes = await this.loadExternalOriginalBytes(doc, signal, async effectiveSignal => {
      if (!await this.canAccessDocument(user, id, effectiveSignal, true)) {
        throw new NotFoundError(`document not found: ${id}`)
      }
    })
    if (bytes === undefined) return undefined
    return {
      bytes,
      fileName: doc.fileName ?? doc.title,
      mimeType: doc.mimeType,
    }
  }

  async searchFor(user: SessionUser | undefined, request: SearchRequest, execution: SearchExecutionOptions = {}): Promise<SearchResult> {
    const store = this.requireStore()
    const requestedScope = request.baseId !== undefined
      ? (store.getBase(request.baseId) && (!request.baseIds || request.baseIds.includes(request.baseId)) ? [request.baseId] : [])
      : request.baseIds !== undefined
        ? [...new Set(request.baseIds)].filter(id => store.getBase(id) !== undefined)
        : store.listBases().map(base => base.id)
    const aclStart = Date.now()
    const fresh = execution.freshPermissions === true
    const visibleBaseIds: string[] = []
    let hasSharePoint = false
    let hasDelegated = false
    for (const baseId of requestedScope) {
      if (await this.canAccessBase(user, baseId, execution.signal, fresh)) {
        visibleBaseIds.push(baseId)
        const base = store.getBase(baseId)
        if (base?.config?.sharepoint?.delegated) hasDelegated = true
        else if (base?.config?.sharepoint) hasSharePoint = true
      }
    }
    const candidateRows = visibleBaseIds.flatMap(baseId => documentHeaders(store, baseId))
    const needsAcl = this.authMode === 'ad' || hasDelegated || candidateRows.some(row => graphPublicationPending(store.getBase(row.baseId), row))
    if (!needsAcl) {
      const scopedRequest: SearchRequest = request.baseId !== undefined
        ? (visibleBaseIds.includes(request.baseId) ? request : { ...request, baseIds: [], baseId: undefined })
        : { ...request, baseIds: visibleBaseIds }
      return this.search(scopedRequest, execution)
    }
    const allowed = await this.access.allowedRows(user, candidateRows, execution.signal, fresh)
    const aclElapsedMs = Date.now() - aclStart
    const hidden = Math.max(0, candidateRows.length - allowed.size)
    const mode: AclMode = this.authMode === 'ad' ? 'ad' : hasDelegated ? 'delegated' : hasSharePoint ? 'sharepoint' : 'none'
    const isAdmin = user?.permissions.includes('settings') === true
    const acl = {
      mode,
      checked: isAdmin ? candidateRows.length : Math.min(1, candidateRows.length),
      hidden: isAdmin ? hidden : Math.min(1, hidden),
      elapsedMs: aclElapsedMs,
    }
    const scopedRequest: SearchRequest = request.baseId !== undefined
      ? (visibleBaseIds.includes(request.baseId) ? request : { ...request, baseIds: [], baseId: undefined })
      : { ...request, baseIds: visibleBaseIds }
    return this.search(scopedRequest, {
      ...execution,
      allowedDocIds: allowed,
      acl,
    })
  }

  // ── SharePoint / Microsoft Graph ──────────────────────────────────────────

  sharePointConfigured(): boolean {
    const config = this.getConfig()
    return (config.sharepointTenantId ?? '').trim() !== ''
      && (config.sharepointClientId ?? '').trim() !== ''
      && (config.sharepointClientSecret ?? '') !== ''
  }

  private createGraphClient(): GraphClient {
    const config = this.getConfig()
    return new GraphClient({
      tenantId: (config.sharepointTenantId ?? '').trim(),
      clientId: (config.sharepointClientId ?? '').trim(),
      clientSecret: config.sharepointClientSecret ?? '',
      resolveDirectorySids: this.authService.usesDirectorySids,
      ...(config.sharepointBaseUrl?.trim() ? { baseUrl: config.sharepointBaseUrl.trim() } : {}),
      ...(config.sharepointTokenUrl?.trim() ? { tokenUrl: config.sharepointTokenUrl.trim() } : {}),
      warn: message => this.ctx.logger.warn(message),
    })
  }

  async resolveSharePoint(target: string): Promise<SharePointResolvedDrive> {
    return this.createGraphClient().resolveDrive(target)
  }

  sharePointStatus(baseId: string): { configured: boolean; source?: SharePointSource; lastSync?: SharePointSyncRun } {
    const base = this.requireStore().getBase(baseId)
    if (!base) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    const source = base.config?.sharepoint
    return {
      configured: this.sharePointConfigured(),
      ...(source !== undefined ? { source, lastSync: source.lastSync } : {}),
    }
  }

  async syncSharePointBase(baseId: string): Promise<SharePointSyncResult> {
    return this.sharepointSyncs.run(baseId, async () => {
      const store = this.requireStore()
      const base = store.getBase(baseId)
      if (!base) throw new NotFoundError(`knowledge base not found: ${baseId}`)
      const source = base.config?.sharepoint
      if (!source) throw new ConflictError('Knowledge base is not backed by SharePoint/OneDrive')
      if (source.delegated) throw new ConflictError('Sync delegated OneDrive bases through the OneDrive connector')
      const driveId = source.driveId
      const client = this.createGraphClient()
      const runSync = (current: SharePointSource) => syncSharePoint({
        baseId,
        source: current,
        client,
        signal: this.shutdown.signal,
        directorySids: this.authService.usesDirectorySids,
        host: {
          reconciledFiles: epoch => store.listDocuments(baseId)
            .filter(doc => doc.sharePointDriveId === driveId && doc.sharePointReconciliation === epoch && doc.sharePointItemId !== undefined)
            .map(doc => ({
              id: doc.sharePointItemId!,
              path: doc.sharePointPath,
              eTag: doc.sharePointETag,
              size: doc.fileSize,
              acl: doc.acl,
            })),
          findDocument: async (_b, dId, itemId) => {
            const match = store.listDocuments(baseId).find(
              doc => doc.sharePointDriveId === dId && doc.sharePointItemId === itemId,
            )
            return match ? { id: match.id, sourceHash: match.sourceHash } : undefined
          },
          ingest: input => this.ingestGraphItem(input, false),
          remove: async (_b, docId) => { await this.deleteDocument(docId) },
          restrict: (dId, itemId) => this.restrictGraphItem(baseId, dId, itemId),
        },
      })

      let activeEpoch = source.reconciliation
      let syncSource = source
      if (
        activeEpoch === undefined
        && !source.deltaToken
        && !source.deltaLink
        && store.listDocuments(baseId).some(doc => doc.sharePointDriveId === driveId)
      ) {
        activeEpoch = crypto.randomUUID()
        syncSource = {
          ...source,
          reconciliation: activeEpoch,
          continuation: undefined,
        }
        await this.updateSharePointSource(baseId, driveId, () => syncSource)
      }

      let outcome
      try {
        outcome = await runSync(syncSource)
      } catch (error) {
        if (error instanceof GraphDeltaExpired) {
          const epoch = crypto.randomUUID()
          activeEpoch = epoch
          const resetSource: SharePointSource = {
            ...source,
            reconciliation: epoch,
            deltaToken: undefined,
            deltaLink: undefined,
            continuation: undefined,
          }
          await this.updateSharePointSource(baseId, driveId, () => resetSource)
          outcome = await runSync(resetSource)
        } else {
          const failedRun: SharePointSyncRun = {
            startedAt: Date.now(),
            finishedAt: Date.now(),
            status: 'failed',
            created: 0,
            updated: 0,
            unchanged: 0,
            deleted: 0,
            failed: 1,
            error: error instanceof Error ? error.message : String(error),
          }
          await this.updateSharePointSource(baseId, driveId, current => ({ ...current, lastSync: failedRun })).catch(() => {})
          throw error
        }
      }

      let purgeFailure: unknown
      if (activeEpoch !== undefined && outcome.deltaCommitted) {
        for (const doc of store.listDocuments(baseId)) {
          if (doc.sharePointDriveId === driveId && doc.sharePointReconciliation !== activeEpoch) {
            try {
              await this.deleteDocument(doc.id)
            } catch (error) {
              purgeFailure ??= error
              if (doc.sharePointItemId !== undefined) {
                await this.restrictGraphItem(baseId, driveId, doc.sharePointItemId).catch(() => {})
              }
              const remaining = store.getDocument(doc.id)
              if (remaining && !remaining.sharePointWithheld) {
                await store.putDocument({ ...remaining, sharePointWithheld: true, updatedAt: Date.now() }).catch(() => {})
              }
            }
          }
        }
      }

      if (purgeFailure !== undefined) {
        const failedRun: SharePointSyncRun = {
          startedAt: outcome.startedAt,
          finishedAt: Date.now(),
          status: 'failed',
          created: outcome.created,
          updated: outcome.updated,
          unchanged: outcome.unchanged,
          deleted: outcome.deleted,
          failed: outcome.failed + 1,
          error: purgeFailure instanceof Error ? purgeFailure.message : String(purgeFailure),
        }
        await this.updateSharePointSource(baseId, driveId, current => ({
          ...current,
          reconciliation: activeEpoch,
          lastSync: failedRun,
        })).catch(() => {})
        throw purgeFailure
      }

      const lastSync: SharePointSyncRun = {
        startedAt: outcome.startedAt,
        finishedAt: outcome.finishedAt,
        status: outcome.status,
        created: outcome.created,
        updated: outcome.updated,
        unchanged: outcome.unchanged,
        deleted: outcome.deleted,
        failed: outcome.failed,
        ...(outcome.pendingRetries > 0 ? { pendingRetries: outcome.pendingRetries } : {}),
        ...(outcome.pendingRetriesLowerBound ? { pendingRetriesLowerBound: true } : {}),
      }
      await this.updateSharePointSource(baseId, driveId, current => ({
        ...current,
        ...(outcome.deltaCommitted
          ? {
            deltaToken: outcome.deltaToken,
            deltaLink: outcome.deltaLink,
            reconciliation: undefined,
            continuation: undefined,
          }
          : {
            continuation: outcome.continuation,
          }),
        lastSync,
      }))
      const { continuation: _c, deltaToken: _dt, deltaLink: _dl, ...publicResult } = outcome
      return publicResult
    })
  }

  private async updateSharePointSource(
    baseId: string,
    driveId: string,
    mutate: (source: SharePointSource) => SharePointSource,
  ): Promise<void> {
    await this.withBaseWriteLock(baseId, async () => {
      const store = this.requireStore()
      const current = store.getBase(baseId)
      if (!current?.config?.sharepoint || current.config.sharepoint.driveId !== driveId) {
        throw new ConflictError('Graph source changed during synchronization')
      }
      const nextSource = mutate(current.config.sharepoint)
      await store.putBase({
        ...current,
        config: { ...current.config, sharepoint: nextSource },
        updatedAt: Date.now(),
      })
    })
  }

  private async restrictGraphItem(baseId: string, driveId: string, itemId: string): Promise<void> {
    const store = this.requireStore()
    const match = store.listDocuments(baseId).find(
      doc => doc.sharePointDriveId === driveId && doc.sharePointItemId === itemId,
    )
    if (!match || match.sharePointWithheld) return
    await store.putDocument({ ...match, sharePointWithheld: true, updatedAt: Date.now() })
  }

  private async ingestGraphItem(
    input: SharePointIngestInput,
    delegated: boolean,
  ): Promise<{ readonly documentId: string; readonly action: 'created' | 'updated' | 'unchanged'; readonly reason?: string }> {
    const store = this.requireStore()
    const existing = store.listDocuments(input.baseId).find(
      doc => doc.sharePointDriveId === input.driveId && doc.sharePointItemId === input.itemId,
    )
    const bytes = input.bytes
    const sourceHash = sharePointItemDigest(bytes)
    const fileSize = bytes.byteLength
    const mimeType = mimeTypeForFileName(input.name, input.mimeType)
    const title = input.relPath || input.name
    const external = !delegated && (existing?.externalOriginal ?? (!existing?.rawFilePath && this.getConfig().externalOriginals === true))

    // Unchanged bytes on an existing healthy document: refresh ACL/metadata without re-parsing!
    if (existing && !existing.incomplete && !existing.embeddingError && existing.sourceHash === sourceHash
      && existing.title === title && existing.sharePointPath === input.relPath) {
      const acl = input.refreshGrant ? await input.refreshGrant() : input.acl
      if (!sameAcl(existing.acl, acl) || existing.sharePointWithheld || existing.sharePointETag !== input.eTag
        || existing.sharePointReconciliation !== input.reconciliation) {
        await store.putDocument({
          ...existing,
          acl: [...acl],
          sharePointWithheld: undefined,
          sharePointETag: input.eTag,
          sharePointReconciliation: input.reconciliation,
          fileSize,
          updatedAt: Date.now(),
        })
      }
      input.releaseBytes?.()
      return { documentId: existing.id, action: 'unchanged' }
    }

    const docId = existing?.id ?? crypto.randomUUID()
    const config = this.getConfigFor(input.baseId)
    const processed = await processDocumentFile({
      baseId: input.baseId,
      documentId: docId,
      fileName: input.name,
      ...(mimeType !== undefined ? { mimeType } : {}),
      bytes,
      config,
      artifacts: this.artifacts,
      signal: input.signal ?? this.shutdown.signal,
    })
    let rawFilePath: string | undefined
    if (!external && store.raw) {
      rawFilePath = await store.raw.write(input.baseId, docId, safeRawExtension(input.name), bytes)
    }
    input.releaseBytes?.()
    const finalAcl: readonly SharePointAclEntry[] = input.refreshGrant ? await input.refreshGrant() : input.acl
    const text = processed.text
    const contentHash = sha256(text)
    const now = Date.now()
    const createdAt = existing?.createdAt ?? now
    const baseDoc: KnowledgeDocument = {
      id: docId,
      baseId: input.baseId,
      title,
      sourceType: 'file',
      fileName: input.name,
      ...(mimeType !== undefined ? { mimeType } : {}),
      ...(rawFilePath !== undefined ? { rawFilePath } : {}),
      ...(external ? { externalOriginal: true } : {}),
      sourceHash,
      fileSize,
      contentHash,
      rawText: text,
      processing: processed.processing,
      charCount: text.length,
      tokenCount: estimateTokens(text),
      chunkCount: 0,
      incomplete: true,
      sharePointDriveId: input.driveId,
      sharePointItemId: input.itemId,
      sharePointPath: input.relPath,
      ...(input.reconciliation !== undefined ? { sharePointReconciliation: input.reconciliation } : {}),
      ...(input.eTag !== undefined ? { sharePointETag: input.eTag } : {}),
      sharePointContentUpdatedAt: now,
      acl: [...finalAcl],
      createdAt,
      updatedAt: now,
    }
    await store.putDocument(baseDoc)
    const pieces = this.processingChunks(processed, config)
    const { chunks, embeddingError, embeddingErrorCode } = await this.buildChunks(
      input.baseId,
      docId,
      title,
      text,
      config,
      pieces,
      (batch, replace) => store.stageDocumentGeneration(baseDoc, batch, replace),
      input.signal ?? this.shutdown.signal,
      processed.processing.revision,
    )
    if (embeddingError !== undefined) {
      await this.saveEmbeddingCheckpoint(baseDoc, chunks, embeddingError, embeddingErrorCode)
    } else {
      const { incomplete: _inc, sharePointWithheld: _w, ...completed } = baseDoc
      await store.commitDocumentGeneration({
        ...completed,
        ...completedChunkState(chunks.length),
        updatedAt: Date.now(),
      }, chunks)
    }
    await this.touchBase(input.baseId)
    return { documentId: docId, action: existing ? 'updated' : 'created' }
  }

  // ── configuration ─────────────────────────────────────────────────────────

  getConfig(): KnowledgeConfig {
    return resolveConfig(this.baseConfig, this.requireStore().getConfigOverrides())
  }

  /** Static model-id suggestions for the settings comboboxes. */
  modelSuggestions(): typeof MODEL_SUGGESTIONS {
    return MODEL_SUGGESTIONS
  }

  /** Resolve one base's effective config (global + that base's overrides). */
  getConfigFor(baseId?: string): KnowledgeConfig {
    const store = this.requireStore()
    if (baseId !== undefined) {
      const base = store.getBase(baseId)
      if (base !== undefined) {
        return resolveConfigFor(this.baseConfig, store.getConfigOverrides(), base.config)
      }
    }
    return this.getConfig()
  }

  /** Prefix warnings from both the search engine and model-facing retrieval. */
  warn(message: string): void {
    this.ctx.logger.warn(`knowledge: ${message}`)
  }

  private cancelProcessors(): void {
    this.shutdown.abort()
    this.verifier?.dispose()
    this.directorySyncScheduler.dispose()
    for (const job of this.jobs.values()) if (!job.done) job.cancelled = true
    for (const controller of this.processingControllers.values()) controller.abort()
    for (const active of this.indexing.values()) active.controller?.abort()
  }

  /** A caller awaiting a request is independent of the plugin's lifetime.
   * Keep the complete operation visible to teardown, including its cleanup. */
  private trackImport<T>(work: () => Promise<T>): Promise<T> {
    this.shutdown.signal.throwIfAborted()
    return this.background.track(work())
  }

  private reportBackgroundError(label: string, error: unknown): void {
    if (!this.shutdown.signal.aborted) this.ctx.logger.warn(`knowledge: ${label} failed: ${error instanceof Error ? error.message : String(error)}`)
  }

  /**
   * Detached startup GC for the artifact store: drop revision directories
   * older than seven days while keeping live/staged revisions. The scan uses a
   * small worker pool and stops on teardown; it never gates readiness, so a
   * large library cannot delay the host's startup walk.
   */
  private async collectStaleArtifacts(): Promise<void> {
    // Defer even the in-memory target enumeration until init has returned.
    await new Promise<void>(resolve => setImmediate(resolve))
    const store = this.store
    const signal = this.shutdown.signal
    if (store === undefined || signal.aborted) return
    const targets = store.listDocuments()
      .filter(doc => store.getBase(doc.baseId) !== undefined)
      .map(doc => ({ baseId: doc.baseId, documentId: doc.id }))
    if (targets.length === 0 || signal.aborted) return
    let cursor = 0
    let removed = 0
    let deferred = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (signal.aborted) return
        const target = targets[cursor]
        cursor += 1
        if (target === undefined) return
        try {
          if (store.getDocument(target.documentId)?.baseId !== target.baseId) continue
          // A queued document may have been rebuilt since enumeration. Resolve
          // live and staged pins again immediately before a stale deletion.
          const pinned = (): string[] => {
            if (signal.aborted) return []
            const current = store.getDocument(target.documentId)
            const staged = store.getStagedDocumentGeneration(target.documentId)
            return [current?.processing?.revision, staged?.document.processing?.revision]
              .filter((value): value is string => value !== undefined)
          }
          removed += await this.artifacts.collectDocument(target.baseId, target.documentId, pinned, Date.now(), signal)
        } catch {
          deferred += 1
        }
      }
    }
    await Promise.all(Array.from(
      { length: Math.min(ARTIFACT_CLEANUP_CONCURRENCY, targets.length) },
      () => worker(),
    ))
    if (signal.aborted || (removed === 0 && deferred === 0)) return
    const summary = `knowledge: artifact cleanup scanned ${targets.length} document(s), removed ${removed} stale revision(s)`
      + (deferred > 0 ? `, ${deferred} deferred` : '')
    if (deferred > 0) this.ctx.logger.warn(summary)
    else this.ctx.logger.info(summary)
  }

  /**
   * A proactive batch may use a single reranker only when every participating
   * base resolves to the same settings. Never send one base's excerpts to a
   * provider configured exclusively for another base.
   */
  rerankSettings(bases?: ReadonlyArray<Pick<KnowledgeBase, 'id'>>): { model: string; baseUrl: string; apiKey: string } | undefined {
    let common: { model: string; baseUrl: string; apiKey: string } | undefined
    for (const base of bases ?? this.resolveInvocationScope().enabled) {
      const config = this.getConfigFor(base.id)
      if (!config.autoRetrieve || config.autoRetrieveWeight === 0) continue
      const model = config.rerankModel.trim()
      if (!model) return undefined
      if (common !== undefined && (common.model !== model || common.baseUrl !== config.rerankBaseUrl
        || common.apiKey !== config.rerankApiKey)) return undefined
      common = { model, baseUrl: config.rerankBaseUrl, apiKey: config.rerankApiKey }
    }
    return common
  }

  /** Trusted host API only. Replacement/revocation aborts existing reviews. */
  registerEvidenceVerifier(options: EvidenceVerifierOptions): () => void {
    const next = createEvidenceVerifier(options)
    this.verifier?.dispose()
    this.verifier = next
    return () => {
      if (this.verifier === next) this.verifier = undefined
      next.dispose()
    }
  }

  private invalidateReviews(): void {
    const old = this.reviewScope
    this.reviewScope = new AbortController()
    old.abort()
  }

  evidenceVerifierFor(baseIds: readonly string[]): EvidenceReview | undefined {
    const verifier = this.verifier
    if (!verifier || !baseIds.length || !baseIds.every(verifier.includes)) return
    const bases = new Set(baseIds)
    const generation = this.reviewScope.signal
    const weights = new Map(baseIds.map(id => [id, this.getConfigFor(id).autoRetrieveWeight]))
    return async (query, candidates, active, signal) => {
      if (candidates.some(hit => !bases.has(hit.baseId) || !this.documentVisibleToService(hit.docId))) return
      let budget = 24000
      const hits = candidates.filter(hit => {
        if (!hit.text.trim() || hit.text.length > budget) return false
        budget -= hit.text.length
        return true
      }).map(hit => ({ ...hit, contextWindow: undefined }))
      const inputs = hits.map(hit => ({ hit, text: hit.text }))
      const seen = new Set(hits.map(hit => hit.chunkId))
      const stop = this.shutdown.signal
      const current = () => {
        if (generation.aborted || !active() || this.verifier !== verifier || !this.isEnabled() || !this.getConfig().autoRetrieve) return false
        const selected = new Set(this.resolveInvocationScope(undefined, true).enabled.map(b => b.id))
        return [...bases].every(id => {
          if (!selected.has(id)) return false
          const config = this.getConfigFor(id)
          return config.autoRetrieve && config.autoRetrieveWeight > 0 && config.autoRetrieveWeight === weights.get(id)
        }) && inputs.every(({ hit }) => this.documentVisibleToService(hit.docId))
          && currentEvidence(this.requireStore(), inputs)
      }
      try {
        const caller = AbortSignal.any(signal ? [stop, generation, signal] : [stop, generation])
        return await verifier.review(query, hits, current, caller,
          async (questions, reviewSignal) => {
            // Per-fact recovery can only read the original libraries. Model
            // suggestions cannot change the mode, budget, scope or provider.
            const deadlineAt = Date.now() + 4000
            // A rule may mention only the intermediate object. Probe locally
            // with short anchor text, without sending it to another embedder.
            // Keep the same per-review ceiling of four additional passages.
            const anchors = hits.slice(0, 3).filter(hit => hit.text.length <= 512)
            const probes = [
              ...anchors.map(hit => ({ query: hit.text, baseIds: [hit.baseId], anchor: true })),
              ...questions.map(query => ({ query, baseIds: [...bases], anchor: false })),
            ]
            let remaining = 4
            for (const { anchor, ...probe } of probes) {
              if (hits.length >= 24 || !budget || !current()) return
              const allowedDocIds = this.serviceAllowedDocIds(probe.baseIds)
              const result = await this.search({ ...probe, mode: 'lexical', topK: anchor ? 12 : 5 },
                { invocation: true, rerank: 'skip', signal: reviewSignal, deadlineAt, ...(allowedDocIds !== undefined ? { allowedDocIds } : {}) })
              const candidates = anchor ? bridgeCandidates(result.hits, anchors, query, seen) : result.hits
              for (const candidate of candidates) {
                if (seen.has(candidate.chunkId) || !bases.has(candidate.baseId) || !this.documentVisibleToService(candidate.docId)
                  || !candidate.text.trim() || candidate.text.length > budget) continue
                const hit = { ...candidate, contextWindow: undefined }
                seen.add(hit.chunkId)
                hits.push(hit)
                inputs.push({ hit, text: hit.text })
                budget -= hit.text.length
                if (--remaining === 0) return
                break
              }
            }
          }, id => {
            const doc = this.requireStore().getDocument(id)
            return doc?.sourceType === 'text' && !doc.fileName && !doc.url && !doc.sourcePath
          })
      } catch {
        // Never propagate raw provider responses, URLs, excerpts or secrets.
        if (!stop.aborted && !generation.aborted && !signal?.aborted && this.verifier === verifier) throw new Error('Evidence verification failed')
        return undefined
      }
    }
  }

  /** Internal automatic evidence pass. This is deliberately not an HTTP endpoint. */
  async scoreAutoEvidence(query: string, inputs: readonly AutoEvidenceInput[], deadlineAt: number, signal: AbortSignal) {
    const ids = new Set(inputs.map(({ hit }) => hit.baseId))
    const embedding = this.getConfig().embeddingModel
    const matches = (config: KnowledgeConfig) => config.autoRetrieve && config.searchMode === 'hybrid'
      && config.embeddingProvider === 'local' && !!embedding.trim() && config.embeddingModel === embedding
      && config.rerankModel.trim() === 'local:' + AUTO_RERANKER
    return scoreResidentEvidence(this.requireStore(), query, inputs, () => {
      if (this.shutdown.signal.aborted || !this.isEnabled() || !matches(this.getConfig())) return false
      const selected = new Set(this.resolveInvocationScope(undefined, true).enabled.map(b => b.id))
      return [...ids].every(id => selected.has(id) && matches(this.getConfigFor(id)) && this.getConfigFor(id).autoRetrieveWeight > 0)
    }, deadlineAt, signal)
  }

  async setConfig(overrides: ConfigOverrides): Promise<KnowledgeConfig> {
    const store = this.requireStore()
    const current = store.getConfigOverrides()
    const previousIndex = resolveConfig(this.baseConfig, current).vectorIndex
    const next = { ...current, ...overrides }
    const backfill: string[] = []
    for (const base of store.listBases()) {
      const before = resolveConfigFor(this.baseConfig, current, base.config)
      const after = resolveConfigFor(this.baseConfig, next, base.config)
      if (this.checkEmbeddingModelChange(base, before, after)) backfill.push(base.id)
    }
    this.invalidateReviews()
    await store.setConfigOverrides(overrides)
    this.invalidateReviews()
    const resolved = this.getConfig()
    if (overrides.vectorIndex !== undefined && overrides.vectorIndex === resolved.vectorIndex
      && resolved.vectorIndex !== previousIndex && (resolved.vectorIndex !== 'int8' || previousIndex === 'compact')) {
      // Only derived pages are removed. Leave VACUUM to ordinary maintenance.
      try { store.retrievalLane?.dropVectorIndex?.() }
      catch (error) { this.reportBackgroundError('remove optional vector index', error) }
    }
    // Reapply the mirror switch, model cache dir, and worker idle timeout
    // live, so the panel can change them without a restart.
    setHfEndpoint(resolved.hfEndpoint)
    setLocalModelCacheDir(resolved.localModelCacheDir)
    setLocalWorkerIdleTimeoutMs(resolved.localWorkerIdleTimeoutMs)
    setLocalRerankIdleTimeoutMs(resolved.localWorkerIdleTimeoutMs)
    setOcrWorkerIdleTimeoutMs(resolved.localWorkerIdleTimeoutMs)
    for (const baseId of backfill) this.background.run('in-place embedding backfill', this.reindexBase(baseId))
    return resolved
  }

  /** Validate a model change before saving; return whether existing sources need vector backfill. */
  private checkEmbeddingModelChange(base: KnowledgeBase, before: KnowledgeConfig, after: KnowledgeConfig): boolean {
    if (before.embeddingProvider === 'none' && after.embeddingProvider === 'none') return false
    if (before.embeddingProvider === after.embeddingProvider && before.embeddingModel === after.embeddingModel) return false
    const documents = this.requireStore().listDocuments(base.id)
    if (documents.length === 0) return false
    if (before.embeddingProvider !== 'none' && before.embeddingModel.trim() !== '') {
      throw new Error(`知识库「${base.name}」切换嵌入模型会使已有向量全部失效——请使用「重建知识库」以新模型重建（Cherry Studio 语义）`)
    }
    if (this.indexing.size > 0) {
      throw new Error('有文档正在处理中——请等待导入/重建完成后再启用嵌入模型（Cherry Studio 语义）')
    }
    if (documents.some(doc =>
      doc.sourceType !== 'directory'
      && doc.rawText === undefined
      && doc.rawFilePath === undefined
      && doc.externalOriginal !== true
      && doc.sourcePath === undefined
    )) {
      throw new Error(`知识库「${base.name}」存在无源文本的文档，无法回填向量——请删除后重新添加（Cherry Studio 语义）`)
    }
    return true
  }

  // ── invocation toggle ─────────────────────────────────────────────────────

  isEnabled(): boolean {
    return this.requireStore().getEnabled()
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await this.setInvocationSettings({ enabled })
  }

  getEnabledBaseIds(): string[] | null {
    return this.requireStore().getEnabledBaseIds()
  }

  async setEnabledBaseIds(ids: readonly string[] | null): Promise<void> {
    await this.setInvocationSettings({ enabledBaseIds: ids })
  }

  async setInvocationSettings(patch: { enabled?: boolean; enabledBaseIds?: readonly string[] | null }): Promise<void> {
    if (patch.enabled === undefined && patch.enabledBaseIds === undefined) return
    this.invalidateReviews()
    await this.requireStore().setInvocationSettings({
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.enabledBaseIds !== undefined
        ? { enabledBaseIds: patch.enabledBaseIds === null ? null : [...new Set(patch.enabledBaseIds)] }
        : {}),
    })
    this.invalidateReviews()
  }

  /**
   * Intersect a caller's requested ids with the saved selection and live bases.
   * An absent request inherits the selection. An explicit empty request or an
   * entirely stale selection matches nothing.
   *
   * Persisted scope encodes three states: `[]`/absent = every base, `null` =
   * explicitly none, a non-empty array = an allow-list.
   */
  resolveInvocationScope(requestedBaseIds?: readonly string[], forTools = false): InvocationScope {
    const store = this.requireStore()
    const all = store.listBases()
      .filter(base => !forTools || this.baseVisibleToService(base.id))
      .map(({ id, name }) => ({ id, name }))
    const saved = store.getEnabledBaseIds()
    if (saved === null) return { all, enabled: [], baseIds: [] }
    if (saved.length === 0 && requestedBaseIds === undefined) {
      return { all, enabled: all, baseIds: forTools ? all.map(base => base.id) : undefined }
    }
    const existing = new Set(all.map(base => base.id))
    const requested = requestedBaseIds === undefined ? undefined : new Set(requestedBaseIds)
    const baseIds = (saved.length > 0 ? saved : Array.from(requested ?? []))
      .filter(id => existing.has(id) && (requested === undefined || requested.has(id)))
    const allowed = new Set(baseIds)
    return { all, enabled: all.filter(base => allowed.has(base.id)), baseIds }
  }

  enabledScope(): string[] | undefined {
    return this.resolveInvocationScope().baseIds
  }

  /** Existing bases inside the strict model-invocation scope. */
  enabledBases(): BaseSummary[] {
    return this.listBases(this.resolveInvocationScope(undefined, true).baseIds, true)
  }

  // ── bases ─────────────────────────────────────────────────────────────────

  async createBase(request: CreateBaseRequest): Promise<KnowledgeBase> {
    const create = () => this.createBaseUnlocked(request)
    return request.group?.trim() ? this.groupWrites.run('groups', create) : create()
  }

  private async createBaseUnlocked(request: CreateBaseRequest, allowDelegated = false): Promise<KnowledgeBase> {
    const name = request.name.trim()
    if (name.length === 0) throw new Error('base name is required')
    if (!allowDelegated && request.config?.sharepoint?.delegated !== undefined) {
      throw new Error('Create a delegated OneDrive base through the OneDrive connector.')
    }
    let mergedConfig = request.config !== undefined ? compactBaseConfig(request.config) : undefined
    if (request.sharepoint?.target) {
      const resolved = await this.resolveSharePoint(request.sharepoint.target)
      mergedConfig = compactBaseConfig({
        ...(mergedConfig ?? {}),
        sharepoint: {
          target: resolved.target,
          siteId: resolved.siteId,
          driveId: resolved.driveId,
          oneDrive: resolved.oneDrive,
        },
      })
    }
    const now = Date.now()
    const store = this.requireStore()
    const group = request.group?.trim()
    if (group !== undefined && group.length > 0 && !store.getGroups().includes(group)) {
      await store.setGroups([...store.getGroups(), group])
    }
    const base: KnowledgeBase = {
      id: crypto.randomUUID(),
      name,
      description: request.description?.trim() ?? '',
      ...(group !== undefined && group.length > 0 ? { group } : {}),
      ...(mergedConfig !== undefined ? { config: mergedConfig } : {}),
      createdAt: now,
      updatedAt: now,
    }
    await store.putBase(base)
    return base
  }

  /** Cherry-style restore: re-embed every source document into a fresh base
   *  (with the source's current config), returning the new base. Raw source
   *  files are copied across so the restored base keeps the rebuild source. */
  async restoreBase(
    sourceBaseId: string,
    name: string,
    config?: BaseConfig,
    actor: SessionUser | null = null,
    signal?: AbortSignal,
  ): Promise<KnowledgeBase> {
    return this.trackImport(() => this.restoreBaseContents(sourceBaseId, name, config, actor, signal))
  }

  private async restoreBaseContents(
    sourceBaseId: string,
    name: string,
    config?: BaseConfig,
    actor: SessionUser | null = null,
    signal?: AbortSignal,
  ): Promise<KnowledgeBase> {
    const store = this.requireStore()
    const initial = store.getBase(sourceBaseId)
    if (initial === undefined) throw new NotFoundError(`knowledge base not found: ${sourceBaseId}`)
    if (actor !== null && !await this.canAccessBase(actor, sourceBaseId, signal, true)) {
      throw new NotFoundError(`knowledge base not found: ${sourceBaseId}`)
    }
    if (initial.config?.sharepoint?.delegated !== undefined || config?.sharepoint?.delegated !== undefined) {
      throw new ConflictError('Delegated OneDrive bases cannot be restored')
    }
    if (actor !== null && config !== undefined && 'ownerId' in config && config.ownerId !== initial.config?.ownerId) {
      throw new ConflictError('base ownerId cannot be changed')
    }
    const { source, ordered } = await this.withBaseWriteLock(sourceBaseId, async () => {
      const current = store.getBase(sourceBaseId)
      if (current === undefined) throw new NotFoundError(`knowledge base not found: ${sourceBaseId}`)
      if (current.config?.sharepoint?.delegated !== undefined) {
        throw new ConflictError('Delegated OneDrive bases cannot be restored')
      }
      if (actor !== null) {
        await this.assertFullBaseAccess(actor, sourceBaseId, signal)
      }
      const snapshot = restoreOrder(store.listDocuments(sourceBaseId))
      if (current.config?.sharepoint?.reconciliation !== undefined
        && snapshot.some(doc => graphPublicationPending(current, doc))) {
        throw new ConflictError('SharePoint reconciliation is still in progress; retry after synchronization completes')
      }
      if (snapshot.some(doc => this.indexing.has(doc.id) || this.processingControllers.has(doc.id))) {
        throw new ConflictError('source is still being indexed; retry after processing completes')
      }
      if (actor !== null) {
        const restoreBytes = snapshot.reduce(
          (sum, doc) => sum + storedDocumentBytes(doc.fileSize, doc.charCount, doc.chunkCount),
          0,
        )
        this.assertStorageQuota(actor, Math.max(DOCUMENT_ROW_BYTES, restoreBytes))
      }
      return { source: current, ordered: snapshot }
    })
    // A model change overrides only the selected fields, including an
    // explicit opt-out of inherited reranking. No disk watcher is cloned.
    const rawMerged = config ? mergeBaseConfig(source.config, config) : source.config
    let mergedConfig = rawMerged
    if (rawMerged?.sharepoint) {
      const { reconciliation: _r, continuation: _c, ...cleanSharePoint } = rawMerged.sharepoint
      mergedConfig = { ...rawMerged, sharepoint: cleanSharePoint }
    }
    const base = await this.createBase({
      name: name.trim() || `${source.name} (恢复)`,
      description: source.description,
      group: source.group,
      config: mergedConfig,
    })
    const written = new Map<string, KnowledgeDocument>()
    try {
      await this.restoreDocuments(base, ordered, written)
      if (!store.getBase(base.id) || written.size !== ordered.length
        || [...written.keys()].some(id => !store.getDocument(id))) {
        throw new ConflictError('restore destination changed during processing')
      }
      return base
    } catch (error) {
      // A missing file or corrupt revision must not publish a partial copy.
      // Never remove a concurrent edit made to the new base through the UI.
      await this.directorySyncs.rollback(base.id, () => this.baseWrites.rollback(base.id, async () => {
        const current = store.getBase(base.id)
        if (!current) return
        if (!isDeepStrictEqual({ ...current, updatedAt: base.updatedAt }, base)
          || store.listDocuments(base.id).some(doc => !isDeepStrictEqual(written.get(doc.id), doc))) {
          throw new ConflictError('restore incomplete; destination was edited and has been left in place')
        }
        await this.deleteBaseUnlocked(base.id)
      }))
      throw error
    }
  }

  private async restoreDocuments(
    base: KnowledgeBase, ordered: KnowledgeDocument[], written: Map<string, KnowledgeDocument>,
  ): Promise<void> {
    const store = this.requireStore()
    const preserveSmb = base.config?.smb != null
    const preserveSharePoint = base.config?.sharepoint !== undefined
    const preservedMeta = (doc: KnowledgeDocument) => ({
      ...(preserveSmb && doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath } : {}),
      ...(doc.sourceHash !== undefined ? { sourceHash: doc.sourceHash } : {}),
      ...(doc.fileSize !== undefined ? { fileSize: doc.fileSize } : {}),
      ...(preserveSharePoint ? {
        ...(doc.externalOriginal === true ? { externalOriginal: true } : {}),
        ...(doc.acl !== undefined ? { acl: doc.acl } : {}),
        ...(doc.sharePointDriveId !== undefined ? { sharePointDriveId: doc.sharePointDriveId } : {}),
        ...(doc.sharePointItemId !== undefined ? { sharePointItemId: doc.sharePointItemId } : {}),
        ...(doc.sharePointPath !== undefined ? { sharePointPath: doc.sharePointPath } : {}),
        ...(doc.sharePointETag !== undefined ? { sharePointETag: doc.sharePointETag } : {}),
        ...(doc.sharePointContentUpdatedAt !== undefined ? { sharePointContentUpdatedAt: doc.sharePointContentUpdatedAt } : {}),
        ...(doc.sharePointWithheld !== undefined ? { sharePointWithheld: doc.sharePointWithheld } : {}),
      } : {}),
    })
    const copied = new Map<string, string>()
    for (const doc of ordered) {
      this.shutdown.signal.throwIfAborted()
      const parentDirectoryId = doc.parentDirectoryId ? copied.get(doc.parentDirectoryId) : undefined
      if (doc.sourceType === 'directory') {
        let directory = await this.createDirectory(base.id, doc.title, parentDirectoryId)
        if (preserveSmb && doc.sourcePath !== undefined) {
          await this.withBaseWriteLock(base.id, async () => {
            const current = store.getDocument(directory.id) ?? directory
            const updated: KnowledgeDocument = { ...current, sourcePath: doc.sourcePath }
            await store.putDocument(updated)
            directory = updated
          })
        }
        copied.set(doc.id, directory.id)
        written.set(directory.id, directory)
        continue
      }
      const documentId = crypto.randomUUID()
      const processed = doc.processing ? await this.artifacts.copyEvidence(
        doc.baseId, doc.id, doc.processing, base.id, documentId,
      ) : undefined
      const text = doc.rawText ?? processed?.text ?? reconstructFromChunks(store.listChunksByDoc(doc.id, undefined, undefined, false))
      if (processed && processed.text !== text) throw new Error('restore failed: evidence does not match the document text')
      // Copy the original bytes into the restored base so reindex stays
      // rebuildable from source there too (Cherry's restore carries raw/).
      let rawFilePath: string | undefined
      if (store.raw !== undefined && doc.rawFilePath !== undefined) {
        const raw = await store.raw.read(doc.rawFilePath)
        if (raw === null) throw new Error(`restore incomplete: missing original file for ${doc.title}`)
        rawFilePath = await store.raw.write(base.id, documentId, rawExtensionOf(doc.rawFilePath), raw)
      }
      if (!text.trim() && !hasCompletedEmptyIndex(doc)) {
        const hasExternal = preserveSharePoint && doc.externalOriginal === true
        if (!rawFilePath && !hasExternal) throw new Error(`restore incomplete: missing source for ${doc.title}`)
        // Preserve retryable parse failures without invoking an external parser.
        await this.withBaseWriteLock(base.id, async () => {
          this.assertDestination(base.id, parentDirectoryId)
          const failed: KnowledgeDocument = {
            id: documentId, baseId: base.id, sourceType: doc.sourceType, title: doc.title,
            ...(parentDirectoryId ? { parentDirectoryId } : {}),
            ...(doc.fileName ? { fileName: doc.fileName } : {}),
            ...(doc.mimeType ? { mimeType: doc.mimeType } : {}),
            ...(rawFilePath !== undefined ? { rawFilePath } : {}),
            ...preservedMeta(doc),
            charCount: 0, chunkCount: 0, createdAt: Date.now(), incomplete: false,
            errorCode: doc.errorCode ?? 'parse_failed', embeddingError: doc.embeddingError ?? 'source requires reparsing',
          }
          await store.putDocument(failed)
          written.set(documentId, failed)
        })
        continue
      }
      const restored = await this.ingestDocument({
        documentId, parentDirectoryId, processed,
        onInitialWrite: row => written.set(row.id, row),
        baseId: base.id,
        title: doc.title,
        sourceType: doc.sourceType,
        ...(doc.fileName !== undefined ? { fileName: doc.fileName } : {}),
        ...(doc.mimeType !== undefined ? { mimeType: doc.mimeType } : {}),
        ...(doc.url !== undefined ? { url: doc.url } : {}),
        ...(doc.urlTitleOverride ? { urlTitleOverride: true } : {}),
        ...(rawFilePath !== undefined ? { rawFilePath } : {}),
        ...preservedMeta(doc),
        text,
      })
      written.set(restored.id, restored)
    }
  }

  async deleteBase(id: string, actor: SessionUser | null = null, signal?: AbortSignal): Promise<void> {
    if (actor !== null && !await this.canAccessBase(actor, id, signal, true)) {
      throw new NotFoundError(`knowledge base not found: ${id}`)
    }
    return this.withDirectorySyncLock(id, () => this.withBaseWriteLock(id, () => this.deleteBaseUnlocked(id, actor, signal)))
  }

  private async deleteBaseUnlocked(id: string, actor: SessionUser | null = null, signal?: AbortSignal): Promise<void> {
    const store = this.requireStore()
    const existing = store.getBase(id)
    if (existing === undefined) throw new NotFoundError(`knowledge base not found: ${id}`)
    if (actor !== null) {
      if (existing.config?.sharepoint?.delegated !== undefined && (existing.config.ownerId !== actor.id || !this.oneDrive.allowsBase(actor, id))) {
        throw new NotFoundError(`knowledge base not found: ${id}`)
      }
      await this.assertFullBaseAccess(actor, id, signal)
    }
    const documents = store.listDocuments(id)
    for (const doc of documents) {
      this.processingControllers.get(doc.id)?.abort()
      this.processingProgress.delete(doc.id)
    }
    // Cancel in-flight imports/reindexes under the deleted base (Cherry cancels
    // active jobs before purging): their finishing writes must not recreate
    // rows or chunks under the removed base, and their paid requests abort.
    for (const [docId, active] of [...this.indexing]) {
      if (active.baseId === id) {
        active.controller?.abort()
        this.indexing.delete(docId)
      }
    }
    // Only reclaim bytes after the authoritative delete succeeds. A failed
    // metadata write must leave a live library searchable and rebuildable.
    await this.oneDrive.disconnectBase(id).catch(() => {})
    this.invalidateReviews()
    await store.deleteBase(id)
    this.access.clear()
    this.invalidateReviews()
    for (const doc of documents) this.clearDocumentStatus(doc.id)
    // The base is already gone. Retry cleanup independently so a locked
    // source cannot suppress removal of chunks or processed evidence.
    for (const cleanup of [
      () => store.deleteChunksByBase(id),
      () => store.raw?.deleteBase(id),
      () => this.originalCache.purge(id),
      () => this.artifacts.deleteBase(id),
      () => this.reconcileAfterDelete(),
    ]) {
      try { await cleanup() }
      catch {
        await sleep(50)
        try { await cleanup() }
        catch (error) {
          this.ctx.logger.warn(`knowledge: base ${id} deleted; cleanup pending: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    // Keep a selected id as a stale marker. If it was the last selected base,
    // enabledScope() must resolve to [] (fail closed), never broaden to all.
  }

  async renameBase(id: string, request: UpdateBaseRequest, actor: SessionUser | null = null, signal?: AbortSignal): Promise<KnowledgeBase> {
    if (actor !== null && !await this.canAccessBase(actor, id, signal, true)) {
      throw new NotFoundError(`knowledge base not found: ${id}`)
    }
    const update = () => this.withBaseWriteLock(id, () => this.renameBaseUnlocked(id, request, actor, signal))
    return request.group?.trim() ? this.groupWrites.run('groups', update) : update()
  }

  private async renameBaseUnlocked(
    id: string,
    request: UpdateBaseRequest,
    actor: SessionUser | null = null,
    signal?: AbortSignal,
  ): Promise<KnowledgeBase> {
    const store = this.requireStore()
    const existing = store.getBase(id)
    if (existing === undefined) throw new NotFoundError(`knowledge base not found: ${id}`)
    if (actor !== null) {
      if (existing.config?.sharepoint?.delegated !== undefined && (existing.config.ownerId !== actor.id || !this.oneDrive.allowsBase(actor, id))) {
        throw new NotFoundError(`knowledge base not found: ${id}`)
      }
      if (!await this.canAccessBase(actor, id, signal, true)) {
        throw new NotFoundError(`knowledge base not found: ${id}`)
      }
      if (request.config !== undefined) {
        if ('ownerId' in request.config && request.config.ownerId !== existing.config?.ownerId) {
          throw new ConflictError('base ownerId cannot be changed')
        }
        const hasSharepointPatch = 'sharepoint' in request.config
        if (existing.config?.sharepoint?.delegated !== undefined && hasSharepointPatch) {
          throw new ConflictError('Delegated OneDrive base settings are managed by the OneDrive connector')
        }
        if (existing.config?.sharepoint?.delegated === undefined && request.config.sharepoint?.delegated !== undefined) {
          throw new ConflictError('Create a delegated OneDrive base through the OneDrive connector.')
        }
      }
    }
    const next: KnowledgeBase = {
      ...existing,
      name: request.name?.trim() || existing.name,
      description: request.description?.trim() ?? existing.description,
      ...(request.group !== undefined && request.group !== null
        ? { group: request.group.trim().length > 0 ? request.group.trim() : undefined }
        : {}),
      ...(request.config !== undefined
        ? { config: mergeBaseConfig(existing.config, request.config) }
        : {}),
      updatedAt: Date.now(),
    }
    if (actor !== null && request.config !== undefined) {
      const relaxesShared = existing.config?.shared !== true && next.config?.shared === true
      const changesSmb = !isDeepStrictEqual(existing.config?.smb, next.config?.smb)
      const changesSharepoint = !isDeepStrictEqual(existing.config?.sharepoint, next.config?.sharepoint)
      if (relaxesShared || changesSmb || changesSharepoint) {
        await this.assertFullBaseAccess(actor, id, signal)
      }
    }
    // Cherry's embedding-model change routes (resolveEmbeddingModelChangeRoute):
    // an empty base saves directly; a BM25-only base gaining a model backfills
    // vectors in place; switching an already-configured model invalidates every
    // stored vector and must go through rebuild (restore) — refuse the direct
    // change with that guidance instead of silently breaking retrieval.
    let backfill = false
    if (request.config !== undefined) {
      const oldConfig = this.getConfigFor(id)
      const newConfig = resolveConfigFor(this.baseConfig, store.getConfigOverrides(), next.config)
      backfill = this.checkEmbeddingModelChange(existing, oldConfig, newConfig)
    }
    // Only an explicit assignment can add a group. Validate settings first
    // so a rejected model change cannot create an empty group.
    const group = request.group?.trim()
    if (group && !store.getGroups().includes(group)) {
      await store.setGroups([...store.getGroups(), group])
    }
    this.invalidateReviews()
    await store.putBase(next)
    if (request.config !== undefined) this.access.clear()
    this.invalidateReviews()
    if (backfill) this.background.run('in-place embedding backfill', this.reindexBase(id))
    return next
  }

  listBases(baseIds?: readonly string[], forTools = false): BaseSummary[] {
    const store = this.requireStore()
    const allowed = baseIds === undefined ? undefined : new Set(baseIds)
    const bases = store.listBases().filter(base =>
      (allowed === undefined || allowed.has(base.id)) && (!forTools || this.baseVisibleToService(base.id)),
    )
    if (bases.length === 0) return []
    return bases.map(base => {
      const sharepoint = base.config?.sharepoint
      let summary = store.catalog.summary(base.id)
      if (forTools) {
        const allDocs = store.listDocuments(base.id)
        const visibleDocs = allDocs.filter(doc => this.documentVisibleToService(doc.id))
        if (visibleDocs.length !== allDocs.length) {
          let storedDocCount = 0, chunkCount = 0, charCount = 0, tokenCount = 0
          const roots: KnowledgeDocument[] = []
          for (const doc of visibleDocs) {
            if (doc.rawFilePath !== undefined) storedDocCount += 1
            chunkCount += doc.chunkCount
            charCount += doc.charCount
            tokenCount += doc.tokenCount ?? 0
            if (doc.parentDirectoryId === undefined && roots.length < 4) roots.push(doc)
          }
          const rootLines = baseSourceLines(roots)
          summary = {
            documentCount: visibleDocs.length,
            storedDocCount,
            chunkCount,
            charCount,
            tokenCount,
            ...(rootLines.length ? { sourceInfo: rootLines } : {}),
          }
        }
      }
      const rawSources = sharepoint
        ? [
          {
            sourceId: sharepoint.driveId,
            kind: 'sharepoint' as const,
            text: sharepoint.target,
          },
          ...(summary.sourceInfo ?? []),
        ]
        : summary.sourceInfo
      const sourceInfo = forTools && this.authMode !== 'none' && rawSources !== undefined
        ? rawSources.map(item => redactSourceInfoItem(item, true, true))
        : rawSources
      return {
        id: base.id,
        name: base.name,
        description: base.description,
        ...(base.group !== undefined ? { group: base.group } : {}),
        ...summary,
        ...(sourceInfo !== undefined ? { sourceInfo } : {}),
        ...(base.config !== undefined ? { config: base.config } : {}),
        createdAt: base.createdAt,
        updatedAt: base.updatedAt,
      }
    })
  }

  // ── groups ────────────────────────────────────────────────────────────────

  listGroups(): string[] {
    return [...this.requireStore().getGroups()].sort((a, b) => a.localeCompare(b))
  }

  async createGroup(name: string): Promise<string[]> {
    return this.groupWrites.run('groups', () => this.createGroupUnlocked(name))
  }

  private async createGroupUnlocked(name: string): Promise<string[]> {
    const store = this.requireStore()
    const trimmed = name.trim()
    if (trimmed.length === 0) throw new Error('group name is required')
    const groups = new Set(store.getGroups())
    if (groups.has(trimmed)) throw new Error(`group "${trimmed}" already exists`)
    groups.add(trimmed)
    await store.setGroups([...groups])
    return [...groups].sort((a, b) => a.localeCompare(b))
  }

  async renameGroup(from: string, to: string): Promise<string[]> {
    return this.groupWrites.run('groups', () => this.renameGroupUnlocked(from, to))
  }

  private async renameGroupUnlocked(from: string, to: string): Promise<string[]> {
    const store = this.requireStore()
    const trimmed = to.trim()
    if (trimmed.length === 0) throw new Error('group name is required')
    const groups = new Set(store.getGroups())
    if (!groups.has(from)) throw new Error(`group "${from}" does not exist`)
    if (from === trimmed) return this.listGroups()
    if (groups.has(trimmed)) throw new Error(`group "${trimmed}" already exists`)
    // Keep both names registered while members are moving. A failed or
    // interrupted write must not strand a library outside the sidebar.
    groups.add(trimmed)
    await store.setGroups([...groups])
    await this.moveGroupMembers(from, trimmed)
    groups.delete(from)
    await store.setGroups([...groups])
    return [...groups].sort((a, b) => a.localeCompare(b))
  }

  async deleteGroup(name: string): Promise<void> {
    return this.groupWrites.run('groups', async () => {
      const store = this.requireStore()
      await this.moveGroupMembers(name)
      await store.setGroups(store.getGroups().filter(group => group !== name))
    })
  }

  private async moveGroupMembers(from: string, to?: string): Promise<void> {
    const store = this.requireStore()
    for (const { id, group } of store.listBases()) {
      if (group !== from) continue
      await this.withBaseWriteLock(id, async () => {
        // A previous member's write may have taken long enough for another
        // member to be edited, removed from the group or deleted entirely.
        const current = store.getBase(id)
        if (current?.group === from) await store.putBase({ ...current, group: to, updatedAt: Date.now() })
      })
    }
  }

  // ── documents ─────────────────────────────────────────────────────────────

  private assertDestination(baseId: string, parentDirectoryId?: string): void {
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    if (parentDirectoryId === undefined) return
    const parent = store.getDocument(parentDirectoryId)
    if (parent?.baseId !== baseId || parent.sourceType !== 'directory') {
      throw new Error('parentDirectoryId must identify a directory in the target knowledge base')
    }
  }

  async addTextDocument(request: AddTextDocumentRequest, actor: SessionUser | null = null): Promise<KnowledgeDocument> {
    this.shutdown.signal.throwIfAborted()
    const store = this.requireStore()
    if (store.getBase(request.baseId) === undefined) throw new Error(`knowledge base not found: ${request.baseId}`)
    if (request.content.trim().length === 0) throw new Error('document content is empty')
    const byteLength = encodeUtf8(request.content).byteLength
    return this.trackImport(() => this.withUserQuotaLock(actor, () => {
      this.assertStorageQuota(actor, estimateFileStorageBytes(byteLength, this.getConfigFor(request.baseId).chunkSize))
      return this.ingestDocument({
        baseId: request.baseId,
        title: request.title.trim(),
        sourceType: 'text',
        ...(request.parentDirectoryId !== undefined ? { parentDirectoryId: request.parentDirectoryId } : {}),
        ...(actor !== null ? { importedBy: actor.id } : {}),
        text: request.content,
      })
    }))
  }

  async addFileDocument(
    request: AddFileDocumentRequest,
    actor: SessionUser | null = null,
    signal?: AbortSignal,
  ): Promise<KnowledgeDocument & { skipped?: boolean; indexingStatus?: 'queued' }> {
    return this.trackImport(() => this.prepareFileImport(request, actor, signal))
  }

  private async prepareFileImport(
    request: AddFileDocumentRequest,
    actor: SessionUser | null = null,
    signal?: AbortSignal,
  ): Promise<KnowledgeDocument & { skipped?: boolean; indexingStatus?: 'queued' }> {
    const store = this.requireStore()
    if (store.getBase(request.baseId) === undefined) throw new Error(`knowledge base not found: ${request.baseId}`)
    // Reject unsupported formats before the row is created (Cherry's
    // `assertSupportedKnowledgeFilePath`): a binary/image/archive must not be
    // decoded into garbage text and imported as a real document.
    if (!SUPPORTED_DOCUMENT_EXTENSION_SET.has(extensionOf(request.fileName))) {
      throw new Error(`Unsupported knowledge file type: ${request.fileName}`)
    }
    // Directory imports (and some upload clients) omit the MIME; derive it from
    // the extension so raw previews do not fall back to octet-stream.
    const mimeType = mimeTypeForFileName(request.fileName, request.mimeType)
    // Cherry Studio parity: publish the row FIRST (with "parsing" status) and
    // return immediately; the parse+embed runs on a per-base worker pool
    // (concurrency 5) and the row flips processing → completed/failed as it
    // goes, exactly like Cherry's create-then-index jobs.
    //
    // Conflict resolution, rename suffixing and the placeholder persist all
    // run under the per-base write lock: two concurrent imports of the same
    // file name must not both pass the "taken" check and end up with the same
    // fileName (the rename strategy would silently degrade to keep).
    const lockResult = await this.withUserQuotaLock(actor, () => this.withBaseWriteLock(request.baseId, async () => {
      // Re-run the conflict check against the freshest document list (a
      // concurrent add may have landed since the first pass above).
      if (actor !== null && request.parentDirectoryId !== undefined) {
        if (!await this.canAccessDocument(actor, request.parentDirectoryId, signal, true)) {
          throw new NotFoundError(`parent directory not found: ${request.parentDirectoryId}`)
        }
      }
      this.assertDestination(request.baseId, request.parentDirectoryId)
      const conflictStrategyNow = request.conflict ?? this.getConfigFor(request.baseId).conflictStrategy
      const matches = store.catalog.files(request.baseId, request.parentDirectoryId, request.fileName)
      if (actor !== null && matches.length > 0) {
        for (const match of matches) {
          if (!await this.canAccessDocument(actor, match.id, signal, true)) {
            if (conflictStrategyNow !== 'rename') {
              throw new AuthError(403, 'forbidden', 'Cannot resolve same-name conflict with a restricted document')
            }
            break
          }
        }
      }
      const existing = matches[0]
      if (existing && conflictStrategyNow === 'keep') return { skippedDoc: existing }
      if (existing && conflictStrategyNow === 'detect') {
        throw new ConflictError(`same-name document exists: ${request.fileName} (id ${existing.id}) — re-upload with conflict=replace or conflict=rename`)
      }
      if (matches.length > 1 && conflictStrategyNow === 'replace') {
        throw new ConflictError('multiple same-name documents in this folder; select a different file name')
      }
      const replacing = conflictStrategyNow === 'replace' ? existing : undefined
      if (replacing && actor !== null && !actor.permissions.includes('settings')) {
        if (replacing.sourcePath !== undefined) {
          throw new AuthError(403, 'forbidden', 'Your account lacks the "settings" permission to replace a server-path-bound file')
        }
        const base = store.getBase(request.baseId)
        if (
          replacing.sharePointItemId !== undefined
          || replacing.sharePointDriveId !== undefined
          || replacing.externalOriginal === true
          || (base?.config?.sharepoint !== undefined && replacing.acl !== undefined)
        ) {
          throw new AuthError(403, 'forbidden', 'Cannot replace a SharePoint-managed document via manual upload')
        }
      }
      if (replacing && !request.contentBase64.trim()) throw new Error('replacement file content is required')
      const rawBytes = decodeBase64(request.contentBase64)
      const chunkSize = this.getConfigFor(request.baseId).chunkSize
      const incomingEstimate = estimateFileStorageBytes(rawBytes.byteLength, chunkSize)
      let quotaDelta = incomingEstimate
      if (actor !== null) {
        const baseOwnerId = store.getBase(request.baseId)?.config?.ownerId
        const replacedOwned = replacing !== undefined && (baseOwnerId === actor.id || replacing.importedBy === actor.id)
        const replacedBytes = replacedOwned
          ? Math.max(storedDocumentBytes(replacing.fileSize, replacing.charCount, replacing.chunkCount), replacing.quotaReservedBytes ?? 0)
          : 0
        quotaDelta = Math.max(0, incomingEstimate - replacedBytes)
        this.assertStorageQuota(actor, quotaDelta)
      }
      let resolvedFileName = request.fileName
      let resolvedTitle = request.title?.trim() || replacing?.title || request.fileName
      if (conflictStrategyNow === 'rename' && existing) {
        let candidate = resolvedFileName
        let counter = 1
        while (store.catalog.files(request.baseId, request.parentDirectoryId, candidate).length) {
          const dot = resolvedFileName.lastIndexOf('.')
          const base = dot > 0 ? resolvedFileName.slice(0, dot) : resolvedFileName
          const ext = dot > 0 ? resolvedFileName.slice(dot) : ''
          candidate = `${base}_${counter}${ext}`
          counter += 1
        }
        if (candidate !== resolvedFileName) {
          resolvedFileName = candidate
          resolvedTitle = request.title !== undefined ? `${request.title.trim()}_${counter - 1}` : candidate
        }
      }
      const newDocId = crypto.randomUUID()
      const manual = request.parentDirectoryId !== undefined && store.getDocument(request.parentDirectoryId)?.sourcePath !== undefined
      const placeholder: KnowledgeDocument = {
        id: newDocId,
        baseId: request.baseId,
        title: resolvedTitle,
        sourceType: 'file',
        fileName: resolvedFileName,
        fileSize: rawBytes.byteLength,
        ...(actor !== null ? { importedBy: actor.id, quotaReservedBytes: incomingEstimate } : {}),
        ...(manual ? { sourceDetached: true } : {}),
        ...(mimeType !== undefined ? { mimeType } : {}),
        ...(request.parentDirectoryId !== undefined ? { parentDirectoryId: request.parentDirectoryId } : {}),
        charCount: 0,
        chunkCount: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      // Persist the original bytes FIRST (Cherry's "import means copy"): the
      // base keeps its own stable source copy, reindex can re-read and re-parse
      // it, and a crash before/during parse is recoverable from the file
      // instead of being a lost upload.
      const newRawFilePath = store.raw !== undefined
        ? await store.raw.write(request.baseId, newDocId, safeRawExtension(resolvedFileName), rawBytes)
        : undefined
      try {
        this.shutdown.signal.throwIfAborted()
        // A published file remains the authority until its replacement has
        // parsed, embedded and committed. Only unfinished first imports use
        // the original new-placeholder behavior.
        const previous = replacing && store.getDocument(replacing.id)
        if (previous && (previous.rawFilePath !== undefined || previous.chunkCount > 0 || hasCompletedEmptyIndex(previous))) {
          if (this.indexing.has(previous.id)) throw new ConflictError('file is still being indexed')
          if (actor !== null && !actor.permissions.includes('settings') && quotaDelta > 0) {
            this.inFlightQuotaReservations.set(previous.id, { userId: actor.id, bytes: quotaDelta })
          }
          return { fileName: resolvedFileName, title: resolvedTitle, docId: previous.id,
            rawFilePath: newRawFilePath, fileSize: rawBytes.byteLength, importedBy: actor?.id, stored: previous, previous }
        }
        const stored = { ...placeholder, ...(newRawFilePath !== undefined ? { rawFilePath: newRawFilePath } : {}) }
        await store.putDocument(stored)
        if (previous) {
          try { await this.deleteDocumentRecursive(previous.id) }
          catch (error) {
            if (store.getDocument(previous.id)) {
              await store.deleteDocument(newDocId)
              throw error
            }
            this.ctx.logger.warn('knowledge: superseded placeholder cleanup deferred')
          }
        }
        return { fileName: resolvedFileName, title: resolvedTitle, docId: newDocId,
          rawFilePath: newRawFilePath, fileSize: rawBytes.byteLength, importedBy: actor?.id, stored, previous: undefined }
      } catch (error) {
        if (newRawFilePath && !store.getDocument(newDocId)) await store.raw?.delete(newRawFilePath)
        throw error
      }
    }))
    // keep-strategy skip: the duplicate already exists — report it instead of
    // creating a row (the caller surfaces it as "skipped", not as a failure).
    if (lockResult.skippedDoc) return { ...lockResult.skippedDoc, skipped: true }
    this.queueFileImport({
      ...lockResult, mimeType, baseId: request.baseId, parentDirectoryId: request.parentDirectoryId,
      fallbackPayload: lockResult.rawFilePath === undefined ? request.contentBase64 : undefined,
    })
    return { ...lockResult.stored, indexingStatus: 'queued' }
  }

  /** The upload request can hold tens of MiB. Create the callback in a
   * separate scope, so durable imports can release the entire request. */
  private queueFileImport(input: {
    baseId: string; parentDirectoryId?: string; mimeType?: string; fileName: string
    title: string; docId: string; rawFilePath?: string; fileSize?: number; importedBy?: string
    previous?: KnowledgeDocument; fallbackPayload?: string
  }): void {
    const store = this.requireStore()
    const { baseId, parentDirectoryId, mimeType, fileName, title, docId, rawFilePath, fileSize, importedBy, previous, fallbackPayload } = input
    // The task's abort controller: a delete of the row or base aborts the
    // in-flight MinerU batch and embedding requests (Cherry's job cancel).
    const taskController = new AbortController()
    this.indexingFailures.delete(docId)
    this.progressLinger.delete(docId)
    this.indexing.set(docId, { baseId, title, phase: 'parsing', total: 0, progress: 0, controller: taskController })
    // Queue the background parse+ingest. The task re-reads the persisted raw
    // copy instead of holding the payload in memory, so a large batch never
    // accumulates file contents in the queue; only a deployment without a raw
    // backend (e.g. in-memory test stores) keeps the payload for the task. A
    // failed import KEEPS its row (marked failed with the reason — Cherry
    // shows failed rows in the list, reindexable from the raw copy) instead of
    // vanishing from the list.
    this.ingest.enqueue(baseId, async () => {
      let handedOff = false
      try {
        this.shutdown.signal.throwIfAborted()
        taskController.signal.throwIfAborted()
        // Prefer re-reading the persisted raw copy (the queue never holds file
        // contents in memory); fall back to the request payload only when the
        // deployment has no raw backend (e.g. in-memory test stores).
        let bytes: Uint8Array | null = rawFilePath !== undefined ? (await store.raw?.read(rawFilePath)) ?? null : null
        if (bytes === null && fallbackPayload !== undefined) bytes = decodeBase64(fallbackPayload)
        if (bytes === null) throw new Error('raw copy is missing — cannot parse the file')
        // Cherry's fileProcessorId posture: when the MinerU remote processor
        // is configured, PDFs go through the API first (scanned/complex
        // layouts get true layout-aware Markdown); any failure falls back to
        // the local pipeline. A double failure reports BOTH reasons, so the
        // row shows why the remote processor rejected the file (log-only
        // before) instead of just the local parser's complaint.
        const extracted = await this.extractDocumentText({
          baseId,
          documentId: docId,
          fileName,
          ...(mimeType !== undefined ? { mimeType } : {}),
          bytes,
          signal: taskController.signal,
        })
        const text = extracted.text
        if (text.trim().length === 0) {
          throw new Error('parsed document is empty')
        }
        if (previous) {
          handedOff = true
          const target = {
            ...previous,
            ...(fileSize !== undefined ? { fileSize } : {}),
            ...(previous.importedBy === undefined && importedBy !== undefined ? { importedBy } : {}),
          }
          await this.commitRebuiltDocument(target, {
            text, title, upload: { mimeType }, processed: extracted, rawFilePath,
            candidateRawFilePath: rawFilePath, previousRawFilePath: previous.rawFilePath,
          }, taskController.signal)
          return
        }
        await this.ingestDocument({
          baseId,
          title,
          sourceType: 'file',
          fileName,
          ...(mimeType !== undefined ? { mimeType } : {}),
          ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
          placeholderId: docId,
          rawFilePath,
          text,
          processed: extracted,
        }, taskController.signal)
      } catch (error) {
        taskController.abort()
        if (previous && !handedOff && rawFilePath) await store.raw?.delete(rawFilePath)
        if (this.shutdown.signal.aborted) return
        if (isMetadataWriteFailure(error)) {
          this.ctx.logger.warn(`knowledge: import metadata write deferred for ${docId}; saved sources retained: ${error instanceof Error ? error.message : String(error)}`)
          if (previous && store.getDocument(docId)?.rawFilePath === previous.rawFilePath && store.getBase(baseId)) {
            this.indexingFailures.set(docId, { baseId, title, phase: 'parsing', code: 'metadata_write_failed',
              message: 'Could not save the replacement. The previous file was retained.', expireAt: Date.now() + FAILURE_LINGER_TTL_MS })
          }
          return
        }
        if ((error as { published?: boolean }).published === true) return
        const message = processorErrorMessage(error)
        // The row may have been deleted (or its base removed) while the task
        // was queued or running — never resurrect it (Cherry's deleting-guard).
        const current = store.getDocument(docId)
        if (current === undefined || store.getBase(baseId) === undefined) return
        if (previous && this.indexingFailures.has(docId)) return
        this.indexingFailures.set(docId, {
          baseId,
          title,
          phase: 'parsing',
          code: 'parse_failed',
          message: safeIndexingErrorMessage(message),
          expireAt: Date.now() + FAILURE_LINGER_TTL_MS,
        })
        if (previous) return
        try {
          const { quotaReservedBytes: _qr, ...currentWithoutReservation } = current
          await store.putDocument({ ...currentWithoutReservation, embeddingError: message, errorCode: 'parse_failed', updatedAt: Date.now() })
        } catch {
          // best-effort: the row already exists; the status flip is cosmetic
        }
      } finally {
        this.inFlightQuotaReservations.delete(docId)
        this.processingProgress.delete(docId)
        this.indexing.delete(docId)
      }
    })
  }

  /**
   * Batch file add with Cherry's server-authoritative conflict detection:
   * `conflict: 'detect'` reports every same-name collision (against existing
   * documents AND within the batch) without adding anything; `rename`/`replace`
   * add the whole batch under that strategy. The detect round may omit file
   * contents (names alone suffice); a clean detect returns `clean` so the
   * caller re-submits with contents under the rename strategy.
   */
  async addFiles(
    request: AddFilesRequest,
    actor: SessionUser | null = null,
    signal?: AbortSignal,
  ): Promise<AddFilesResult> {
    const store = this.requireStore()
    if (actor !== null && request.parentDirectoryId !== undefined) {
      if (!await this.canAccessDocument(actor, request.parentDirectoryId, signal, true)) {
        throw new NotFoundError(`parent directory not found: ${request.parentDirectoryId}`)
      }
    }
    this.assertDestination(request.baseId, request.parentDirectoryId)
    for (const file of request.files) {
      if (request.conflict !== 'detect' && !file.contentBase64?.trim()) {
        throw new Error(`file content is required: ${file.fileName}`)
      }
      if (!SUPPORTED_DOCUMENT_EXTENSION_SET.has(extensionOf(file.fileName))) {
        throw new Error(`Unsupported knowledge file type: ${file.fileName}`)
      }
    }
    const seen = new Set<string>()
    const conflicts: string[] = []
    const effectiveStrategy = request.conflict ?? this.getConfigFor(request.baseId).conflictStrategy
    for (const file of request.files) {
      const name = file.fileName
      const existingMatches = store.catalog.files(request.baseId, request.parentDirectoryId, name)
      if (actor !== null && existingMatches.length > 0 && effectiveStrategy !== 'rename') {
        for (const match of existingMatches) {
          if (!await this.canAccessDocument(actor, match.id, signal, true)) {
            throw new AuthError(403, 'forbidden', 'Cannot resolve same-name conflict with a restricted document')
          }
        }
      }
      if (seen.has(name) || existingMatches.length) conflicts.push(name)
      seen.add(name)
    }
    const uniqueConflicts = [...new Set(conflicts)]
    if (request.conflict === 'detect') {
      if (uniqueConflicts.length > 0) return { status: 'conflicts', conflicts: uniqueConflicts }
      // No contents in the detect round → nothing to add yet.
      if (request.files.some(file => file.contentBase64 === undefined)) return { status: 'clean' }
    }
    const strategy = request.conflict === 'detect' ? 'rename' : request.conflict
    if (actor !== null) {
      await this.withUserQuotaLock(actor, async () => {
        const chunkSize = this.getConfigFor(request.baseId).chunkSize
        const batchBytes = request.files.reduce(
          (sum, file) => sum + estimateFileStorageBytes(decodeBase64(file.contentBase64 ?? '').byteLength, chunkSize),
          0,
        )
        this.assertStorageQuota(actor, batchBytes)
      })
    }
    const accepted: Array<{ id: string; title: string; fileName: string; skipped?: boolean }> = []
    for (const file of request.files) {
      const doc = await this.addFileDocument({
        baseId: request.baseId,
        fileName: file.fileName,
        ...(file.mimeType !== undefined ? { mimeType: file.mimeType } : {}),
        ...(request.parentDirectoryId !== undefined ? { parentDirectoryId: request.parentDirectoryId } : {}),
        contentBase64: file.contentBase64 ?? '',
        ...(strategy !== undefined ? { conflict: strategy } : {}),
      }, actor, signal)
      accepted.push({
        id: doc.id,
        title: doc.title,
        fileName: doc.fileName ?? doc.title,
        ...(doc.skipped === true ? { skipped: true } : {}),
      })
    }
    return { status: 'added', accepted }
  }

  /** Start importing a local directory as a cancellable background job. */
  async importDirectory(request: ImportDirectoryRequest): Promise<{ jobId: string; total: number }> {
    this.shutdown.signal.throwIfAborted()
    const store = this.requireStore()
    if (store.getBase(request.baseId) === undefined) throw new Error(`knowledge base not found: ${request.baseId}`)
    const files = await scanDirectory(request.path)
    this.shutdown.signal.throwIfAborted()
    const jobId = crypto.randomUUID()
    this.pruneJobs()
    this.jobs.set(jobId, {
      baseId: request.baseId,
      kind: 'directory',
      cancelled: false,
      imported: 0,
      skipped: 0,
      total: files.length,
      current: '',
      errors: [],
      done: false,
    })
    this.background.run('directory import job', this.runDirectoryImport(jobId, files))
    return { jobId, total: files.length }
  }

  /** Progress snapshot of an active (or just-finished) directory import. */
  directoryImportStatus(jobId: string): BackgroundJob | undefined {
    return this.jobs.get(jobId)
  }

  cancelDirectoryImport(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (job !== undefined && !job.done) job.cancelled = true
  }

  private async runDirectoryImport(jobId: string, files: readonly string[]): Promise<void> {
    const job = this.jobs.get(jobId)
    if (job === undefined) return
    for (const file of files) {
      if (job.cancelled) break
      job.current = file
      try {
        await this.ingestPathFile(job.baseId, file, basename(file))
        job.imported += 1
      } catch (error) {
        job.errors.push({ file, error: error instanceof Error ? error.message : String(error) })
      }
    }
    job.done = true
    job.current = ''
  }

  private pruneJobs(): void {
    if (this.jobs.size < 50) return
    for (const [id, job] of this.jobs) {
      if (job.done) this.jobs.delete(id)
    }
  }

  /** Create a directory container item (no chunks) under an optional parent. */
  async createDirectory(baseId: string, title: string, parentDirectoryId?: string): Promise<KnowledgeDocument> {
    const store = this.requireStore()
    const document: KnowledgeDocument = {
      id: crypto.randomUUID(),
      baseId,
      title: title.trim() || 'directory',
      sourceType: 'directory',
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
      charCount: 0,
      chunkCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    await this.withBaseWriteLock(baseId, async () => {
      this.assertDestination(baseId, parentDirectoryId)
      await store.putDocument(document)
      await this.touchBaseUnlocked(baseId)
    })
    return document
  }

  /** Import a local directory as a nested tree of directory containers + file items. */
  async importDirectoryTree(
    baseId: string,
    path: string,
    parentDirectoryId?: string,
  ): Promise<DirectoryImportResult> {
    return this.withDirectorySyncLock(baseId, () => this.importDirectoryTreeUnlocked(baseId, path, parentDirectoryId))
  }

  private async importDirectoryTreeUnlocked(baseId: string, path: string, parentDirectoryId?: string): Promise<DirectoryImportResult> {
    const prepared = await this.prepareDirectoryImport(baseId, path, parentDirectoryId)
    const sync = await this.syncDirectorySource(prepared.root, prepared.sourcePath, prepared.mode)
    const errors = sync.items
      .filter(item => item.action === 'failed' && item.error !== undefined)
      .map(item => ({ file: item.relativePath, error: item.error!.message }))
    return {
      // `imported`/`directories` keep their pre-4.0 meaning of "items this call
      // wrote", i.e. created PLUS updated. Counting only `created` made a
      // re-sync that re-parsed and re-embedded every changed file report
      // `imported: 0` — success-shaped zeros for real work. The split lives in
      // `sync` for callers that need it.
      imported: sync.items.filter(item => item.kind === 'file' && (item.action === 'created' || item.action === 'updated')).length,
      directories: sync.items.filter(item => item.kind === 'directory' && (item.action === 'created' || item.action === 'updated')).length,
      errors,
      sourceId: prepared.root.id,
      mode: prepared.mode,
      sync,
    }
  }

  /** Resolve a directory to its real filesystem identity. The stored display
   * path remains usable for reads, while comparisons use {@link sourcePathKey}
   * so Windows casing and separators cannot create a second source root. */
  private async canonicalDirectoryPath(path: string): Promise<string> {
    const trimmed = path.trim()
    if (trimmed.length === 0) throw new Error('path is required')
    if (!isAbsolute(trimmed)) throw new Error(`path must be absolute: ${trimmed}`)
    let canonical: string
    try {
      canonical = await realpath(resolve(trimmed))
    } catch {
      throw new Error(`path not found: ${trimmed}`)
    }
    let sourceStat
    try {
      sourceStat = await stat(canonical)
    } catch {
      throw new Error(`path not found: ${trimmed}`)
    }
    if (!sourceStat.isDirectory()) throw new Error(`not a directory: ${trimmed}`)
    return canonical
  }

  /** Canonical identity for any one local source path. Two spellings of the
   * same real file — macOS `/var` versus `/private/var`, a symlink, or a
   * Windows junction — must never become two sources, so every stored local
   * path is written in its resolved form rather than the spelling the caller
   * happened to use. A path that cannot be resolved falls back to its
   * normalized form (validation has already proven it exists). */
  private async canonicalSourcePath(path: string): Promise<string> {
    try {
      return await realpath(path)
    } catch {
      return resolve(path)
    }
  }

  /** Stable comparison key for paths that are already validated as local
   * sources. `resolve` normalizes separators; Windows uses case-insensitive
   * identity even when the physical volume preserves the original case. */
  private sourcePathKey(path: string): string {
    const normalized = resolve(path).replace(/\\/g, '/')
    return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized
  }

  private sameSourcePath(left: string, right: string): boolean {
    return this.sourcePathKey(left) === this.sourcePathKey(right)
  }

  private relativeSourcePath(root: string, target: string): string {
    const value = relative(root, target).replace(/\\/g, '/')
    return value === '' ? '.' : value
  }

  /** Create or reuse exactly one source-root container. A duplicate path never
   * silently creates a second tree, and a legacy ambiguous tree is never
   * guessed or merged. */
  private async prepareDirectoryImport(
    baseId: string,
    path: string,
    parentDirectoryId?: string,
  ): Promise<{ root: KnowledgeDocument; sourcePath: string; mode: 'created' | 'synced' }> {
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    const sourcePath = await this.canonicalDirectoryPath(path)
    this.assertDestination(baseId, parentDirectoryId)
    const candidates = store.listDocuments(baseId).filter(document =>
      document.sourceType === 'directory'
      && document.sourcePath !== undefined
      && this.sameSourcePath(document.sourcePath, sourcePath),
    )
    if (candidates.length > 1) {
      throw new DirectorySourceError(
        'ambiguous_source',
        'more than one directory tree is already bound to this source path; inspect and delete the redundant tree manually',
        { sourcePath, candidateIds: candidates.map(candidate => candidate.id) },
      )
    }
    const existing = candidates[0]
    if (existing !== undefined) {
      this.assertSourceBindingReady(existing)
      if (existing.parentDirectoryId !== parentDirectoryId) {
        throw new DirectorySourceError(
          'source_path_conflict',
          'this directory source is already imported under a different parent and cannot be copied or moved automatically',
          { sourcePath, sourceId: existing.id, parentDirectoryId: existing.parentDirectoryId },
        )
      }
      return { root: existing, sourcePath, mode: 'synced' }
    }
    const root = await this.createDirectory(baseId, basename(sourcePath), parentDirectoryId)
    return { root, sourcePath, mode: 'created' }
  }

  /** Import a single local file by its absolute path (server-side). */
  async importFileFromPath(baseId: string, filePath: string): Promise<{ imported: boolean; title: string }> {
    this.shutdown.signal.throwIfAborted()
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    // The user-facing name keeps the spelling they chose; the stored source
    // identity is the resolved real path, so the same file reached twice
    // through different spellings is still one source.
    const name = basename(filePath)
    const sourcePath = await this.canonicalSourcePath(filePath)
    if (!SUPPORTED_DOCUMENT_EXTENSION_SET.has(extensionOf(name))) {
      throw new Error(`Unsupported knowledge file type: ${name}`)
    }
    await this.trackImport(() => this.ingestPathFile(baseId, sourcePath, name))
    return { imported: true, title: name }
  }

  /**
   * Import a local path (directory tree or single file) by its absolute path,
   * validating that it exists first. Directories reuse the tree import, which
   * records `sourcePath` on every container so reindex rescans the disk.
   */
  async importFromPath(baseId: string, path: string): Promise<PathImportResult> {
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    const trimmed = path.trim()
    if (trimmed.length === 0) throw new Error('path is required')
    if (!isAbsolute(trimmed)) throw new Error(`path must be absolute: ${trimmed}`)
    let st
    try {
      st = await stat(trimmed)
    } catch {
      throw new Error(`path not found: ${trimmed}`)
    }
    if (st.isDirectory()) {
      const result = await this.importDirectoryTree(baseId, trimmed)
      return {
        kind: 'directory',
        imported: result.imported,
        errors: result.errors,
        directories: result.directories,
        sourceId: result.sourceId,
        mode: result.mode,
        sync: result.sync,
      }
    }
    if (st.isFile()) {
      await this.importFileFromPath(baseId, trimmed)
      return { kind: 'file', imported: 1, errors: [] }
    }
    throw new Error(`not a file or directory: ${trimmed}`)
  }

  /**
   * Repoint exactly one top-level file or directory source. Source identity is
   * explicit: a base may contain several independent roots of the same kind,
   * and editing one must never redirect its siblings.
   */
  async setBaseSourcePath(baseId: string, sourceId: string, path: string): Promise<{ set: number }> {
    return this.withDirectorySyncLock(baseId, () => this.setBaseSourcePathUnlocked(baseId, sourceId, path))
  }

  private async setBaseSourcePathUnlocked(baseId: string, sourceId: string, path: string): Promise<{ set: number }> {
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    const source = store.getDocument(sourceId)
    if (source === undefined) throw new Error(`source document not found: ${sourceId}`)
    if (source.baseId !== baseId) throw new Error(`source ${sourceId} does not belong to knowledge base ${baseId}`)
    if (source.parentDirectoryId !== undefined) throw new Error('source path can only be changed for a top-level source')
    if (source.sourceType !== 'file' && source.sourceType !== 'directory') {
      throw new Error('source path can only be changed for a file or directory source')
    }
    const trimmed = path.trim()
    if (trimmed.length === 0) throw new Error('path is required')
    if (!isAbsolute(trimmed)) throw new Error(`path must be absolute: ${trimmed}`)
    let st
    try {
      st = await stat(trimmed)
    } catch {
      throw new Error(`path not found: ${trimmed}`)
    }
    const canonical = await this.canonicalSourcePath(trimmed)
    return this.withBaseWriteLock(baseId, () => this.commitSourcePath(source, trimmed, canonical, st))
  }

  private async commitSourcePath(
    previous: KnowledgeDocument, trimmed: string, canonical: string, st: Pick<import('node:fs').Stats, 'isDirectory' | 'isFile'>,
  ): Promise<{ set: number }> {
    // A replacement can commit while stat/realpath waits on a slow volume.
    // Never resurrect the old revision, raw path or neighboring metadata.
    const store = this.requireStore()
    const baseId = previous.baseId
    const source = store.getDocument(previous.id)
    if (!source || source.baseId !== baseId || source.parentDirectoryId !== undefined
      || source.createdAt !== previous.createdAt || source.sourceType !== previous.sourceType
      || source.processing?.revision !== previous.processing?.revision
      || source.contentHash !== previous.contentHash || source.rawFilePath !== previous.rawFilePath
      || source.sourcePath !== previous.sourcePath || this.indexing.has(source.id)) {
      throw new ConflictError('source changed while validating its path; refresh before rebinding')
    }
    if (source.sourceType === 'directory') {
      if (!st.isDirectory()) throw new Error('a directory source must be repointed to a directory')
      // Repointing must respect the same one-source-one-path invariant that
      // prepareDirectoryImport enforces. Without this check a repoint onto a path
      // another root already owns left TWO trees bound to one directory: the next
      // import then fails closed with `ambiguous_source` for both, and a rescan of
      // the repointed root matches no child by path, so every file is re-created
      // and rejected as a duplicate — a `partial` sync whose items are all failed.
      const documents = store.listDocuments(baseId)
      const managed = new Map([[source.id, source]])
      for (const child of this.documentTree(source)) {
        const parent = child.parentDirectoryId && managed.get(child.parentDirectoryId)
        if (!parent || !child.sourcePath || child.sourceDetached) continue
        if ((!parent.sourcePath || !this.sameSourcePath(dirname(child.sourcePath), parent.sourcePath))
          && parent.pendingSourceChildren?.[child.id] !== child.sourcePath) continue
        if (this.indexing.has(child.id)) throw new ConflictError('a source file is still being indexed; retry after processing completes')
        managed.set(child.id, child)
      }
      const prefix = this.sourcePathKey(canonical).replace(/\/?$/, '/')
      const conflict = documents.find(document =>
        document.id !== source.id
        && document.sourceType === 'directory'
        && document.sourcePath !== undefined
        && (this.sameSourcePath(document.sourcePath, canonical)
          || (!managed.has(document.id) && this.sourcePathKey(document.sourcePath).startsWith(prefix))),
      )
      if (conflict !== undefined) {
        throw new DirectorySourceError(
          'source_path_conflict',
          'another directory source in this knowledge base is already bound to that path',
          { sourcePath: canonical, sourceId: conflict.id },
        )
      }
      const children = documents.filter(doc => doc.parentDirectoryId === source.id)
      await store.putDocument(this.reboundDirectory(source, canonical, children))
    } else {
      if (!st.isFile()) throw new Error('a file source must be repointed to a file')
      const nextFileName = basename(trimmed)
      if (!SUPPORTED_DOCUMENT_EXTENSION_SET.has(extensionOf(nextFileName))) {
        throw new Error(`Unsupported knowledge file type: ${nextFileName}`)
      }
      // Drop stale MIME metadata so parser dispatch follows the new source's
      // extension. Preserve the user-facing title, which may have been renamed.
      const { mimeType: _staleMimeType, sourceDetached: _detached, ...withoutMimeType } = source
      await store.putDocument({
        ...withoutMimeType,
        sourcePath: canonical,
        fileName: nextFileName,
        updatedAt: Date.now(),
      })
    }
    await this.touchBaseUnlocked(baseId)
    return { set: 1 }
  }

  /** Publish the new directory path and the exact children it used to own in
   * one row. Rewriting descendant rows here would leave an unrepairable
   * half-move after a crash. Each nested directory performs the same handoff
   * when scanned, and a file switches paths only with a validated generation. */
  private reboundDirectory(directory: KnowledgeDocument, path: string, children: readonly KnowledgeDocument[]): KnowledgeDocument {
    const { pendingSourceChildren, ...rest } = directory
    const pending: Record<string, string> = {}
    if (directory.sourcePath) {
      for (const child of children) {
        if (!child.sourcePath || child.sourceDetached || child.parentDirectoryId !== directory.id) continue
        if (!this.sameSourcePath(dirname(child.sourcePath), directory.sourcePath)
          && pendingSourceChildren?.[child.id] !== child.sourcePath) continue
        if (!this.sameSourcePath(dirname(child.sourcePath), path)) pending[child.id] = child.sourcePath
      }
    }
    return { ...rest, sourcePath: path, updatedAt: Date.now(),
      ...(Object.keys(pending).length ? { pendingSourceChildren: pending } : {}),
    }
  }

  /** Single-item reindex must not follow an old disk path while the change
   * is awaiting a parent scan. A nested directory may itself be unmoved. */
  private assertSourceBindingReady(document: KnowledgeDocument): void {
    const store = this.requireStore()
    const seen = new Set<string>()
    let child = document
    while (child.parentDirectoryId && child.sourcePath) {
      if (seen.has(child.id)) throw new Error('cyclic directory hierarchy')
      seen.add(child.id)
      const parent = store.getDocument(child.parentDirectoryId)
      if (!parent) return
      if (parent.pendingSourceChildren?.[child.id] === child.sourcePath) {
        throw new DirectorySourceError('source_path_conflict', 'rescan the moved parent directory before reindexing this item')
      }
      child = parent
    }
  }

  async addUrlDocument(request: ImportUrlRequest, signal?: AbortSignal, actor: SessionUser | null = null): Promise<KnowledgeDocument> {
    this.assertDestination(request.baseId, request.parentDirectoryId)
    await this.withUserQuotaLock(actor, async () => { this.assertStorageQuota(actor, DOCUMENT_ROW_BYTES) })
    const docId = crypto.randomUUID()
    const result = await this.runUrlTask(docId, request.baseId, request.title ?? request.url, async taskSignal => {
      const active = signal ? AbortSignal.any([taskSignal, signal]) : taskSignal
      const extracted = await fetchUrlDocument(request.url, active)
      const byteLength = encodeUtf8(extracted.text).byteLength
      const document = await this.withUserQuotaLock(actor, () => {
        this.assertStorageQuota(actor, estimateFileStorageBytes(byteLength, this.getConfigFor(request.baseId).chunkSize))
        return this.ingestDocument({
          documentId: docId, baseId: request.baseId, sourceType: 'url', url: request.url,
          title: request.title?.trim() || extracted.title || request.url,
          urlTitleOverride: Boolean(request.title?.trim()),
          parentDirectoryId: request.parentDirectoryId, text: extracted.text,
          ...(actor !== null ? { importedBy: actor.id } : {}),
        }, active)
      })
      return { document, changed: true }
    })
    return result.document
  }

  /** Publish changed URL content through the same generation journal as file rebuilds. */
  async refreshUrlDocument(
    id: string,
    actor?: SessionUser | null,
  ): Promise<{ changed: boolean; title: string; chunkCount: number }> {
    const store = this.requireStore()
    const document = store.getDocument(id)
    if (document === undefined) throw new Error(`document not found: ${id}`)
    if (document.sourceType !== 'url' || document.url === undefined) {
      throw new Error(`document "${document.title}" is not a URL document`)
    }
    const url = document.url
    const result = await this.runUrlTask(id, document.baseId, document.title, async signal => {
      const extracted = await fetchUrlDocument(url, signal)
      signal.throwIfAborted()
      const current = store.getDocument(id)
      if (!current) throw new Error(`document not found: ${id}`)
      const title = current.urlTitleOverride ? current.title : extracted.title.trim() || current.title
      const urlCheckedAt = Date.now()
      if (extracted.text === current.rawText && title === current.title) {
        if (this.getConfigFor(current.baseId).urlRefreshHours > 0) await store.putDocument({ ...current, urlCheckedAt })
        return { document: current, changed: false }
      }
      const encoded = encodeUtf8(extracted.text)
      const baseOwnerId = store.getBase(current.baseId)?.config?.ownerId
      const quotaUserId = this.authMode === 'none'
        ? undefined
        : actor !== undefined
          ? (actor !== null && !actor.permissions.includes('settings') ? actor.id : undefined)
          : (current.importedBy ?? baseOwnerId)
      const commitRefresh = async (): Promise<UrlTaskResult> => {
        if (quotaUserId !== undefined) {
          const chunkSize = this.getConfigFor(current.baseId).chunkSize
          const incomingBytes = estimateFileStorageBytes(encoded.byteLength, chunkSize)
          const ownedByQuotaUser = baseOwnerId === quotaUserId || current.importedBy === quotaUserId
          const existingBytes = ownedByQuotaUser
            ? Math.max(storedDocumentBytes(current.fileSize, current.charCount, current.chunkCount), current.quotaReservedBytes ?? 0)
            : 0
          const delta = Math.max(0, incomingBytes - existingBytes)
          this.assertStorageQuotaForUserId(quotaUserId, delta)
        }
        const rawFilePath = await store.raw?.write(current.baseId, crypto.randomUUID(), '.md', encoded)
        const refreshed = await this.commitRebuiltDocument(current, {
          text: extracted.text, title, urlCheckedAt, rawFilePath,
          candidateRawFilePath: rawFilePath, previousRawFilePath: current.rawFilePath,
          ...(this.authMode !== 'none' && actor ? { importedBy: actor.id } : {}),
        }, signal)
        return { document: refreshed, changed: true }
      }
      return quotaUserId !== undefined
        ? this.userQuotaLocks.run(quotaUserId, commitRefresh)
        : commitRefresh()
    })
    return { changed: result.changed, title: result.document.title, chunkCount: result.document.chunkCount }
  }

  private runUrlTask(id: string, baseId: string, title: string, work: (signal: AbortSignal) => Promise<UrlTaskResult>): Promise<UrlTaskResult> {
    this.shutdown.signal.throwIfAborted()
    const existing = this.urlTasks.get(id)
    if (existing) return existing
    if (this.renaming.has(id)) throw new ConflictError('document rename is still in progress')
    if (this.indexing.has(id)) throw new Error(`"${title}" is still being indexed — try again when it finishes`)
    const controller = new AbortController()
    this.indexing.set(id, { baseId, title, phase: 'parsing', total: 0, progress: 0, controller })
    const task = work(AbortSignal.any([this.shutdown.signal, controller.signal])).finally(() => {
      this.indexing.delete(id)
      this.urlTasks.delete(id)
    })
    this.urlTasks.set(id, task)
    return task
  }

  /** Use one snapshot for previews, sync preflight and recursive removal. */
  private documentTree(root: KnowledgeDocument, trackedOnly = false): KnowledgeDocument[] {
    if (root.sourceType !== 'directory') return [root]
    const childrenByParent = new Map<string, KnowledgeDocument[]>()
    for (const document of this.requireStore().listDocuments(root.baseId)) {
      if (document.parentDirectoryId === undefined) continue
      const children = childrenByParent.get(document.parentDirectoryId) ?? []
      children.push(document)
      childrenByParent.set(document.parentDirectoryId, children)
    }
    const nodes = [root]
    const seen = new Set([root.id])
    for (const node of nodes) {
      for (const child of childrenByParent.get(node.id) ?? []) {
        if (seen.has(child.id)) throw new Error('cyclic directory hierarchy')
        // Disk sync only owns direct, path-bound descendants. Preserve
        // notes, manual uploads and independently bound sources.
        if (trackedOnly && (child.sourceDetached || this.indexing.has(child.id)
          || !node.sourcePath || !child.sourcePath || !this.sameSourcePath(dirname(child.sourcePath), node.sourcePath))) {
          throw new Error(`cannot remove folder containing an independently managed item: ${child.title}`)
        }
        seen.add(child.id)
        nodes.push(child)
      }
    }
    return nodes
  }

  /** Preview the exact tree and durable raw snapshots affected by a delete.
   * This is read-only and is safe to call before showing a destructive UI. */
  getDeleteImpact(id: string): DeleteImpact {
    const root = this.requireStore().getDocument(id)
    if (root === undefined) throw new Error(`document not found: ${id}`)
    const nodes = this.documentTree(root)
    const descendants = nodes.length - 1
    return {
      documentId: root.id,
      baseId: root.baseId,
      directories: nodes.filter(document => document.sourceType === 'directory').length,
      files: nodes.filter(document => document.sourceType !== 'directory').length,
      chunks: nodes.reduce((sum, document) => sum + document.chunkCount, 0),
      rawSnapshots: new Set(nodes.flatMap(document => document.rawFilePath === undefined ? [] : [document.rawFilePath])).size,
      requiresRecursive: root.sourceType === 'directory' && descendants > 0,
    }
  }

  private assertDeleteImpacts(ids: readonly string[], recursive: boolean): string[] {
    const store = this.requireStore()
    const roots = this.outermostSelectedIds(ids).filter(id => store.getDocument(id) !== undefined)
    const impacts = roots.map(id => this.getDeleteImpact(id))
    const recursiveImpacts = impacts.filter(impact => impact.requiresRecursive)
    if (recursiveImpacts.length > 0 && !recursive) {
      throw new DirectorySourceError(
        'recursive_confirmation_required',
        'deleting a non-empty directory requires explicit recursive confirmation',
        { impacts: recursiveImpacts },
      )
    }
    return roots
  }

  async deleteDocument(id: string, options?: { recursive?: boolean }): Promise<void> {
    const store = this.requireStore()
    const existing = store.getDocument(id)
    if (existing === undefined) throw new Error(`document not found: ${id}`)
    this.assertDeleteImpacts([id], options?.recursive === true)
    await this.withDirectorySyncLock(existing.baseId, () => this.withBaseWriteLock(existing.baseId, async () => {
      this.assertDeleteImpacts([id], options?.recursive === true)
      await this.deleteDocumentRecursive(id)
      // One updatedAt write per delete, not per descendant.
      await this.touchBaseUnlocked(existing.baseId)
      await this.reconcileAfterDelete()
    }))
  }

  /** Post-delete cleanup: drop chunk rows whose document is already gone (a
   *  batch that landed after the row was deleted keeps matching the retrieval
   *  lanes, which scope by base rather than by document existence), then
   *  reclaim space. */
  private async reconcileAfterDelete(): Promise<void> {
    const store = this.requireStore()
    try {
      const removed = await store.reconcileOrphanChunks()
      if (removed > 0) this.ctx.logger.warn(`knowledge: removed chunks left by ${removed} deleted document(s)`)
    } catch (error) {
      this.ctx.logger.warn(`knowledge: orphan chunk reconciliation failed: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.reclaimAfterDelete()
  }

  /** Threshold-gated space reclamation after a delete (Cherry's reclaimSpace). */
  private reclaimAfterDelete(): void {
    const store = this.requireStore()
    const outcome = store.reclaimSpace?.()
    if (outcome !== undefined && outcome.vacuumed) {
      this.ctx.logger.info(`knowledge: reclaimed ${outcome.reclaimedBytes} bytes after delete`)
    }
  }

  private async deleteDocumentRecursive(id: string, trackedOnly = false): Promise<KnowledgeDocument[]> {
    const store = this.requireStore()
    const existing = store.getDocument(id)
    if (existing === undefined) return []
    const nodes = this.documentTree(existing, trackedOnly)
    for (const doc of nodes) {
      this.processingControllers.get(doc.id)?.abort()
      this.processingProgress.delete(doc.id)
      this.indexing.get(doc.id)?.controller?.abort()
      this.indexing.delete(doc.id)
    }
    if (nodes.length === 1) await store.deleteDocument(id)
    else await store.deleteDocuments(nodes.map(doc => doc.id).reverse())
    for (const doc of nodes) this.clearDocumentStatus(doc.id)
    // One locked file must not leave other removed documents searchable.
    for (const doc of nodes) await store.deleteChunks(doc.id, doc.baseId)
    let failure: unknown
    for (const doc of nodes) {
      try {
        if (doc.rawFilePath !== undefined) await store.raw?.delete(doc.rawFilePath)
        await this.artifacts.deleteDocument(doc.baseId, doc.id)
      } catch (error) { failure ??= error }
    }
    if (failure) throw failure
    return nodes
  }

  private clearDocumentStatus(id: string): void {
    this.directorySyncScheduler.remove(id)
    this.progressLinger.delete(id)
    this.indexingFailures.delete(id)
  }

  /**
   * Throw when the document (or its base) vanished while indexing was in
   * flight — Cherry's deleting-guard: a delete that lands mid-import or
   * mid-reindex must never be resurrected by the finishing writes, and chunks
   * must never land under a deleted base.
   */
  private assertIndexTargetAlive(docId: string, baseId: string): void {
    const store = this.requireStore()
    if (store.getDocument(docId) === undefined || store.getBase(baseId) === undefined) {
      throw new Error('indexing target no longer exists (deleted while indexing)')
    }
  }

  async renameDocument(id: string, title: string): Promise<KnowledgeDocument> {
    // A refresh publishes the title together with its chunks. Apply a user's
    // rename after that write, including when the refresh rolled back.
    const refreshing = this.urlTasks.get(id)
    if (refreshing) await refreshing.catch(() => {})
    this.shutdown.signal.throwIfAborted()
    const store = this.requireStore()
    const existing = store.getDocument(id)
    if (existing === undefined) throw new Error(`document not found: ${id}`)
    return this.withBaseWriteLock(existing.baseId, async () => {
      // A generation publishes its title and chunks together. Never report
      // a successful rename that an already-running job can later undo.
      if (this.indexing.has(id) || this.processingControllers.has(id)) {
        throw new ConflictError('document is still being indexed; retry the rename after it finishes')
      }
      const current = store.getDocument(id)
      if (!current || current.baseId !== existing.baseId || current.createdAt !== existing.createdAt) {
        throw new NotFoundError(`document not found: ${id}`)
      }
      const next = { ...current, title: title.trim() || current.title, updatedAt: Date.now(),
        ...(current.sourceType === 'url' && title.trim() ? { urlTitleOverride: true } : {}),
      }
      this.renaming.add(id)
      try { await store.putDocument(next) } finally { this.renaming.delete(id) }
      return next
    })
  }

  async reindexDocument(id: string, options: { mode?: 'reparse' | 'rechunk'; strictSource?: boolean; allowHostSource?: boolean } = {}): Promise<ReindexDocumentResult> {
    return this.trackImport(() => this.reindexTarget(id, options))
  }

  private async reindexTarget(id: string, options: { mode?: 'reparse' | 'rechunk'; strictSource?: boolean; allowHostSource?: boolean }): Promise<ReindexDocumentResult> {
    const store = this.requireStore()
    const document = store.getDocument(id)
    if (document === undefined) throw new Error(`document not found: ${id}`)
    if (options.mode !== 'rechunk' && options.allowHostSource !== false) this.assertSourceBindingReady(document)
    // A directory container has no content of its own: reindexing it means
    // reindexing its whole subtree (Cherry's reindex-subtree semantics).
    // In-flight leaves are skipped (Cherry's REINDEX_ALLOWED_STATUSES), not
    // failed, so reindexing a busy directory never aborts mid-subtree.
    if (document.sourceType === 'directory') {
      // Cherry's reindex-subtree semantics. A container with a remembered
      // source path RESCANS the disk: files added since the import are
      // ingested, files removed from disk are deleted from the base, and
      // everything else is re-chunked/re-embedded. Legacy containers without
      // a source path fall back to re-indexing the existing children only.
      if (document.sourcePath !== undefined && options.mode === undefined) {
        return this.rescanDirectory(document).result
      }
      // One bad leaf must not abort the rest of the subtree (Cherry's
      // reindex-subtree job keeps going; failing leaves are surfaced, not
      // fatal). Failures are collected and reported as a summary after the
      // sweep, so the user sees "N failed" instead of a silent partial run.
      let failed = 0
      let firstError = ''
      for (const child of store.listDocuments(document.baseId)) {
        this.shutdown.signal.throwIfAborted()
        if (child.parentDirectoryId !== document.id) continue
        if (this.indexing.has(child.id)) continue
        try {
          await this.reindexDocument(child.id, options)
        } catch (error) {
          failed += 1
          if (firstError === '') firstError = error instanceof Error ? error.message : String(error)
        }
      }
      if (failed > 0) {
        throw new Error(`directory reindex finished with ${failed} failed item(s): ${firstError}`)
      }
      // Refresh the container row's timestamp too (Cherry's updatedAt moves
      // with every status flip of the item).
      return this.withBaseWriteLock(document.baseId, async () => {
        const current = store.getDocument(id)
        if (!current || current.sourceType !== 'directory') throw new NotFoundError('directory no longer exists')
        const refreshed = { ...current, updatedAt: Date.now() }
        await store.putDocument(refreshed)
        return refreshed
      })
    }
    return this.rebuildLeaf(document, options)
  }

  private async rebuildLeaf(document: KnowledgeDocument, options: {
    mode?: 'reparse' | 'rechunk'; strictSource?: boolean; bindPath?: string; allowHostSource?: boolean
  }): Promise<KnowledgeDocument> {
    const store = this.requireStore()
    const id = document.id
    this.shutdown.signal.throwIfAborted()
    if (this.renaming.has(id)) throw new ConflictError('document rename is still in progress')
    if (this.indexing.has(id)) {
      throw new Error(`"${document.title}" is still being indexed — try again when it finishes`)
    }
    // Re-read and re-parse the original source when it was persisted (Cherry's
    // `canKnowledgeItemRebuildSource`): a reindex after a parser upgrade gets
    // the better extraction, and the raw copy is the stable rebuild source.
    // Fall back to the persisted text (then to reconstructed chunks) when the
    // file is gone or unreadable — a reindex must never wipe vectors for a
    // source that cannot be rebuilt.
    const controller = new AbortController()
    this.indexingFailures.delete(id)
    this.progressLinger.delete(id)
    this.indexing.set(id, { baseId: document.baseId, title: document.title, phase: 'parsing', total: 0, progress: 0, controller })
    let rebuilt: RebuiltSource
    try {
      if (options.mode === 'rechunk') {
        const parsed = document.processing !== undefined
          ? await this.artifacts.load(document.baseId, document.id, document.processing) : undefined
        rebuilt = { text: parsed?.text ?? document.rawText ?? reconstructFromChunks(store.listChunksByDoc(id, undefined, undefined, false)),
          ...(parsed !== undefined && document.processing !== undefined ? { processed: { text: parsed.text, parsed, processing: { ...document.processing, reused: true } } } : {}),
        }
      } else {
        // Validate against the proposed path, but only publish the binding
        // together with the successfully parsed replacement generation.
        const source = options.bindPath ? { ...document, sourcePath: options.bindPath } : document
        rebuilt = await this.sourceTextOf(source, controller.signal, options.strictSource, options.allowHostSource !== false)
        if (options.bindPath) rebuilt.bindPath = options.bindPath
      }
      return await this.commitRebuiltDocument(document, rebuilt, controller.signal)
    } finally {
      this.indexing.delete(id)
      this.processingProgress.delete(id)
    }
  }

  /** File rebuilds and URL refreshes publish through the same generation journal. */
  private async commitRebuiltDocument(document: KnowledgeDocument, rebuilt: RebuiltSource, signal: AbortSignal): Promise<KnowledgeDocument> {
    const store = this.requireStore()
    const id = document.id
    const discardCandidate = async (): Promise<void> => {
      if (rebuilt.candidateRawFilePath === undefined) return
      try {
        await store.raw?.delete(rebuilt.candidateRawFilePath)
      } catch (error) {
        this.ctx.logger.warn(`knowledge: failed to discard uncommitted raw source ${rebuilt.candidateRawFilePath}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    let generationStarted = false
    let candidateCommitted = false
    let checkpointSaved = false
    try {
      signal.throwIfAborted()
      if (!rebuilt.text.trim()) throw new Error('parsed document is empty')
      const config = this.getConfigFor(document.baseId)
      const contentHash = sha256(rebuilt.text)
      if (rebuilt.upload) this.assertUniqueContent(document.baseId, contentHash, id)
      // Mark the document incomplete so a crash mid-reindex is resumed on the
      // next start (buildChunks persists each embedded batch; hash reuse makes
      // the resume re-embed only what never landed). The document continues to
      // reference the previous raw copy until the complete replacement commits.
      // A partially embedded previous upload owns the only staging slot.
      // Keep that checkpoint intact until a complete replacement can publish.
      const changedText = document.rawText !== undefined
        ? document.rawText !== rebuilt.text
        : document.contentHash !== undefined && document.contentHash !== contentHash
      const replacing = rebuilt.upload !== undefined || rebuilt.urlCheckedAt !== undefined || changedText
        || (rebuilt.bindPath !== undefined && document.sourcePath !== rebuilt.bindPath)
      const preserveCheckpoint = replacing && document.embeddingProgress !== undefined
      if (!preserveCheckpoint) {
        await store.putDocument({ ...document, incomplete: true, updatedAt: Date.now() })
        generationStarted = true
      }
      const { processing: _staleProcessing, quotaReservedBytes: _qr, ...documentWithoutProcessing } = document
      if (rebuilt.upload) {
        // Uploading a replacement detaches a prior filesystem source. Do
        // not silently re-read the stale path on the next manual rebuild.
        delete documentWithoutProcessing.sourcePath
        delete documentWithoutProcessing.mimeType
        if (document.parentDirectoryId && (document.sourcePath || store.getDocument(document.parentDirectoryId)?.sourcePath)) {
          documentWithoutProcessing.sourceDetached = true
        }
      }
      const candidate: KnowledgeDocument = { ...documentWithoutProcessing, rawText: rebuilt.text,
        contentHash, charCount: rebuilt.text.length, tokenCount: estimateTokens(rebuilt.text),
        ...(rebuilt.bindPath ? { sourcePath: rebuilt.bindPath } : {}),
        ...(rebuilt.title !== undefined ? { title: rebuilt.title } : {}),
        ...(rebuilt.upload?.mimeType ? { mimeType: rebuilt.upload.mimeType } : {}),
        ...(rebuilt.urlCheckedAt !== undefined ? { urlCheckedAt: rebuilt.urlCheckedAt } : {}),
        ...(rebuilt.rawFilePath !== undefined ? { rawFilePath: rebuilt.rawFilePath } : {}),
        ...(rebuilt.importedBy !== undefined ? { importedBy: rebuilt.importedBy } : {}),
        ...(rebuilt.processed?.processing !== undefined ? { processing: rebuilt.processed.processing } : {}),
      }
      const pieces = this.processingChunks(rebuilt.processed, config)
      const { chunks, embeddingError, embeddingErrorCode } = await this.buildChunks(document.baseId, id, candidate.title, rebuilt.text, config, pieces,
        preserveCheckpoint ? undefined : (batch, replace) => store.stageDocumentGeneration(candidate, batch, replace), signal, candidate.processing?.revision)
      signal.throwIfAborted()
      if (embeddingError !== undefined) {
        if (!replacing && (document.embeddingProgress || (document.chunkCount === 0 && !hasCompletedEmptyIndex(document)))) {
          await this.saveEmbeddingCheckpoint(candidate, chunks, embeddingError, embeddingErrorCode)
          checkpointSaved = true
        }
        throw Object.assign(new Error(`embedding failed; ${checkpointSaved ? 'completed batches retained' : 'the previous document generation was preserved'}: ${safeIndexingErrorMessage(embeddingError)}`), { code: embeddingErrorCode })
      }
      const { embeddingError: _staleError, errorCode: _staleCode, embeddingProgress: _progress, incomplete: _staleIncomplete, ...rest } = candidate
      const next: KnowledgeDocument = {
        ...rest,
        ...completedChunkState(chunks.length),
        updatedAt: Date.now(),
      }
      // putChunks overwrites the doc's chunk bundle in one write (legacy
      // per-chunk rows, if any, stay hidden because a bundle record is
      // authoritative). A delete that landed mid-reindex must not resurrect
      // rows, chunks, or the candidate raw source.
      if (store.getDocument(document.id) === undefined || store.getBase(document.baseId) === undefined) {
        await discardCandidate()
        return document
      }
      if (rebuilt.urlCheckedAt !== undefined || rebuilt.upload) {
        await this.withBaseWriteLock(document.baseId, async () => {
          signal.throwIfAborted()
          this.assertUniqueContent(document.baseId, contentHash, id)
          await store.commitDocumentGeneration(next, chunks)
        })
      } else {
        await store.commitDocumentGeneration(next, chunks)
      }
      candidateCommitted = true

      if (rebuilt.previousRawFilePath !== undefined && rebuilt.previousRawFilePath !== rebuilt.rawFilePath) {
        try {
          await store.raw?.delete(rebuilt.previousRawFilePath)
        } catch (error) {
          // The new document already points at the committed candidate. Leave
          // an undeleted predecessor for startup orphan reconciliation.
          this.ctx.logger.warn(`knowledge: failed to remove superseded raw source ${rebuilt.previousRawFilePath}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      await this.touchBase(document.baseId)
      return next
    } catch (error) {
      if (checkpointSaved || candidateCommitted || (error as { published?: boolean } | null)?.published === true) throw error
      if (!generationStarted) {
        await discardCandidate()
      } else if (!isMetadataWriteFailure(error)) {
        await store.discardStagedDocumentGeneration(id)
        await discardCandidate()
        if (store.getDocument(id) !== undefined) await store.putDocument(document)
      }
      throw error
    }
  }

  /**
   * Extract a file's text through the base's configured processor chain: the
   * remote MinerU API first when this base selects it for a PDF, then the local
   * parsers. Returns the text plus the remote failure reason when one occurred.
   *
   * Import and every later rebuild (reindex, startup resume) go through here,
   * so a document imported with MinerU is rebuilt with MinerU too — a scanned
   * PDF whose remote extraction failed is recoverable by reindexing instead of
   * being stuck on a local parser that cannot read it. Throws only when the
   * remote processor was tried AND the local parsers also failed, with both
   * reasons in the message (the import row then shows why the remote failed,
   * which used to be log-only). An aborted extraction (the document was
   * deleted) is rethrown as-is: it must not fall back to a local parse that can
   * hold the worker for minutes.
   */
  private async extractDocumentText(input: {
    baseId: string
    documentId: string
    fileName: string
    mimeType?: string
    bytes: Uint8Array
    signal?: AbortSignal
    resume?: boolean
  }): Promise<ProcessedFile> {
    this.shutdown.signal.throwIfAborted()
    const controller = new AbortController()
    this.processingControllers.set(input.documentId, controller)
    const signal = input.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, input.signal])
    const config = this.getConfigFor(input.baseId)
    const budget = processingBudget(config.documentProcessingTimeoutMs ?? 1_800_000, signal)
    this.processingProgress.set(input.documentId, { stage: 'queued' })
    try {
      return await this.processingQueue.run(() => processDocumentFile({ ...input, config, artifacts: this.artifacts, signal: budget.signal,
        onProgress: progress => { this.processingProgress.set(input.documentId, progress) },
      }), budget.signal)
    } catch (error) {
      this.ctx.logger.warn(`knowledge: document processor ${processorErrorCode(error)}`)
      throw error
    } finally {
      budget.dispose()
      if (this.processingControllers.get(input.documentId) === controller) this.processingControllers.delete(input.documentId)
    }
  }

  /** Rebuild source text of a document. A path-imported single file (sourcePath)
   *  is re-read from disk first so EDITS and a repointed source (setBaseSourcePath)
   *  are picked up, refreshing the persisted raw copy; otherwise the raw copy
   *  (parsed through the base's configured processor: MinerU first when set),
   *  then persisted text, then reconstructed chunks are used. Returns the rebuilt
   *  text and, when the raw copy was refreshed, its new base-relative path. */
  private async sourceTextOf(document: KnowledgeDocument, signal?: AbortSignal, strictSource = false, allowHostSource = true): Promise<RebuiltSource> {
    const store = this.requireStore()
    const sourceFailures: string[] = []
    let failedLiveSourceBytes: Uint8Array | undefined
    let failedLiveSourceWasPdf = false
    // A single-file path import tracks its live source on disk. Reindex re-reads
    // that path so edits and a repointed source (setBaseSourcePath) are actually
    // applied — the old behavior rebuilt only from the persisted raw copy and
    // ignored sourcePath. An unreadable path falls through to the stored copy.
    if (allowHostSource && document.sourceType === 'file' && document.sourcePath !== undefined) {
      try {
        const buffer = await readFile(document.sourcePath)
        if (strictSource && buffer.byteLength === 0) throw new Error('source file is empty')
        if (buffer.byteLength > 0) {
          const fileName = basename(document.sourcePath)
          // A repointed source may use a different extension. Dispatch from
          // the live source identity rather than stale fileName/MIME metadata.
          let text: string
          let processed: ProcessedFile
          try {
            const extracted = await this.extractDocumentText({
              baseId: document.baseId,
              documentId: document.id,
              fileName,
              bytes: buffer,
              signal,
            })
            processed = extracted
            text = extracted.text
            if (text.trim().length === 0) throw new Error('parsed document is empty')
          } catch (error) {
            failedLiveSourceBytes = buffer
            failedLiveSourceWasPdf = extensionOf(fileName) === 'pdf'
            throw error
          }
          if (store.raw !== undefined) {
            // Always stage to a fresh path. The caller switches the document
            // reference only after chunks and metadata commit successfully.
            const nextRaw = await store.raw.write(document.baseId, crypto.randomUUID(), safeRawExtension(fileName), buffer)
            return {
              text,
              processed,
              rawFilePath: nextRaw,
              candidateRawFilePath: nextRaw,
              ...(document.rawFilePath !== undefined ? { previousRawFilePath: document.rawFilePath } : {}),
            }
          }
          return { text, processed }
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (strictSource) throw error
        const reason = error instanceof Error ? error.message : String(error)
        sourceFailures.push(`source path: ${reason}`)
        this.ctx.logger.warn(`knowledge: re-reading source path failed, falling back to stored copy: ${reason}`)
      }
    }
    if (document.rawFilePath !== undefined) {
      const raw = await store.raw?.read(document.rawFilePath)
      if (raw !== null && raw !== undefined && raw.byteLength > 0) {
        if (failedLiveSourceWasPdf && extensionOf(document.fileName ?? document.title) === 'pdf'
          && failedLiveSourceBytes !== undefined && Buffer.compare(raw, failedLiveSourceBytes) === 0) {
          // The live path already failed on these exact bytes. A second MinerU
          // request in the same reindex cannot help and may incur another cost.
          this.ctx.logger.warn('knowledge: stored raw source matches the failed live source; skipping duplicate parse')
        } else {
          try {
            // A distinct cached source is still a valid recovery candidate.
            const processed = await this.extractDocumentText({
              baseId: document.baseId,
              documentId: document.id,
              fileName: document.fileName ?? document.title,
              ...(document.mimeType !== undefined ? { mimeType: document.mimeType } : {}),
              bytes: raw,
              signal,
            })
            const { text } = processed
            if (text.trim().length > 0) return { text, processed }
            throw new Error('parsed document is empty')
          } catch (error) {
            signal?.throwIfAborted()
            const reason = error instanceof Error ? error.message : String(error)
            sourceFailures.push(`stored raw source: ${reason}`)
            this.ctx.logger.warn(`knowledge: re-parsing raw source failed, falling back to stored text: ${reason}`)
          }
        }
      } else {
        this.ctx.logger.warn(`knowledge: raw source file missing for "${document.title}", falling back to stored text`)
      }
    } else if (document.externalOriginal === true) {
      try {
        const bytes = await this.loadExternalOriginalBytes(document, signal)
        if (bytes !== undefined && bytes.byteLength > 0) {
          const processed = await this.extractDocumentText({
            baseId: document.baseId,
            documentId: document.id,
            fileName: document.fileName ?? document.title,
            ...(document.mimeType !== undefined ? { mimeType: document.mimeType } : {}),
            bytes,
            signal,
          })
          const { text } = processed
          if (text.trim().length > 0) return { text, processed }
          throw new Error('parsed document is empty')
        }
        this.ctx.logger.warn(`knowledge: external original unavailable for "${document.title}", falling back to stored text`)
      } catch (error) {
        signal?.throwIfAborted()
        const reason = error instanceof Error ? error.message : String(error)
        sourceFailures.push(`external original: ${reason}`)
        this.ctx.logger.warn(`knowledge: re-parsing external original failed, falling back to stored text: ${reason}`)
      }
    }
    const text = document.rawText?.trim()
      ? document.rawText
      : reconstructFromChunks(this.requireStore().listChunksByDoc(document.id, undefined, undefined, false))
    if (text.trim().length === 0) {
      const detail = sourceFailures.length > 0
        ? sourceFailures.join('; ')
        : 'its source could not be parsed — check the document processor settings, or re-import the file'
      throw new Error(`document "${document.title}" has no source text to reindex (${detail})`)
    }
    if (document.processing !== undefined) {
      try {
        const parsed = await this.artifacts.load(document.baseId, document.id, document.processing)
        if (parsed.text === text) return { text, processed: { text, parsed, processing: {
          ...document.processing, reused: true,
          warnings: [...document.processing.warnings.filter(warning => warning.code !== 'source_unavailable'),
            { code: 'source_unavailable', message: 'Could not reparse the source; previous evidence was retained.' }],
        } } }
      } catch { /* Legacy text remains readable even when an artifact is lost. */ }
    }
    return { text }
  }

  /** Reindexing a tracked directory is the same operation as re-importing its
   * source: one source identity, one diff engine, and one truthful result. */
  private rescanDirectory(document: KnowledgeDocument, runId: string = crypto.randomUUID()): DirectoryScan {
    const pending = this.directoryScans.get(document.id)
    if (pending !== undefined) return pending
    const items: DirectorySyncItem[] = []
    const result = this.withDirectorySyncLock(document.baseId, async () => {
      const source = this.requireStore().getDocument(document.id)
      if (source === undefined) throw new NotFoundError('directory source no longer exists')
      this.assertSourceBindingReady(source)
      const sync = await this.syncDirectorySource(source, source.sourcePath!, 'synced', items, runId)
      const current = this.requireStore().getDocument(source.id) ?? source
      return { ...current, sync }
    })
    const scan = { runId, items, result }
    this.directoryScans.set(document.id, scan)
    const clear = (): void => { this.directoryScans.delete(document.id) }
    void result.then(clear, clear)
    return scan
  }

  private activeDirectoryScan(sourceId: string, title: string): DirectoryScanProgress | undefined {
    const scan = this.directoryScans.get(sourceId)
    if (scan === undefined) return undefined
    return { runId: scan.runId, sourceId, title, processed: scan.items.length, lastPath: scan.items.at(-1)?.relativePath }
  }

  getDirectoryRescan(sourceId: string): DirectoryScanSnapshot {
    const doc = this.requireStore().getDocument(sourceId)
    return doc === undefined ? {} : { active: this.activeDirectoryScan(doc.id, doc.title), last: doc.lastDirectorySync }
  }

  startDirectoryRescan(sourceId: string, runId?: string): DirectoryScanSnapshot {
    const doc = this.requireStore().getDocument(sourceId)
    if (doc === undefined) throw new NotFoundError('directory source not found')
    if (doc.sourceType !== 'directory' || doc.sourcePath === undefined) {
      throw new DirectorySourceError('invalid_sync_source', 'rescan requires a directory bound to a server path')
    }
    if (!this.directoryScans.has(sourceId) && (runId === undefined || runId !== doc.lastDirectorySync?.runId)) {
      this.background.run('directory rescan', this.rescanDirectory(doc, runId).result)
    }
    return this.getDirectoryRescan(sourceId)
  }

  /** Separate from the short metadata write lock: a scan itself performs writes. */
  private withDirectorySyncLock<T>(baseId: string, task: () => Promise<T>): Promise<T> {
    return this.directorySyncs.run(baseId, task)
  }

  async setDirectorySyncInterval(sourceId: string, intervalMinutes: number): Promise<{ intervalMinutes: number }> {
    if (![0, 5, 15, 60].includes(intervalMinutes)) throw new Error('sync interval must be 0, 5, 15 or 60 minutes')
    const store = this.requireStore()
    const source = store.getDocument(sourceId)
    if (source === undefined) throw new NotFoundError('directory source not found')
    return this.withDirectorySyncLock(source.baseId, async () => {
      const current = store.getDocument(sourceId)
      if (current === undefined) throw new NotFoundError('directory source no longer exists')
      if (current.sourceType !== 'directory' || current.sourcePath === undefined || current.parentDirectoryId !== undefined) {
        throw new DirectorySourceError('invalid_sync_source', 'scheduled sync requires a top-level directory bound to a server path')
      }
      await store.putDocument({ ...current, syncIntervalMinutes: intervalMinutes, updatedAt: Date.now() })
      this.directorySyncScheduler.configure(sourceId, intervalMinutes)
      return { intervalMinutes }
    })
  }

  /** Synchronize a single source-root against disk. Root validation happens
   * before any write; child failures are preserved as itemized `partial`
   * outcomes instead of being rethrown after useful work succeeds. */
  private async syncDirectorySource(
    root: KnowledgeDocument,
    sourcePath: string,
    mode: 'created' | 'synced',
    items: DirectorySyncItem[] = [],
    runId?: string,
  ): Promise<DirectorySyncResult> {
    const startedAt = Date.now()
    const record = async (run: DirectorySyncRun): Promise<void> => {
      const current = this.requireStore().getDocument(root.id)
      if (current !== undefined) await this.requireStore().putDocument({ ...current, lastDirectorySync: { ...run, ...(runId === undefined ? {} : { runId }) } })
    }
    try {
      const result = await this.performDirectorySync(root, sourcePath, mode, items)
      const { items: _items, sourceId: _sourceId, ...summary } = result
      const firstFailure = result.items.find(item => item.action === 'failed')
      await record({ ...summary, startedAt, finishedAt: Date.now(),
        ...(firstFailure !== undefined ? { error: safeIndexingErrorMessage(`${firstFailure.relativePath}: ${firstFailure.error?.message ?? 'sync failed'}`) } : {}) })
      return result
    } catch (error) {
      await record({ startedAt, finishedAt: Date.now(), status: 'failed', created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 1,
        error: safeIndexingErrorMessage(error instanceof Error ? error.message : String(error)) }).catch(writeError => {
        this.ctx.logger.warn(`knowledge: could not record directory sync failure: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
      })
      throw error
    }
  }

  private async performDirectorySync(root: KnowledgeDocument, sourcePath: string, mode: 'created' | 'synced', items: DirectorySyncItem[]): Promise<DirectorySyncResult> {
    const store = this.requireStore()
    if (root.sourceType !== 'directory') throw new Error('directory sync requires a directory source')
    const canonicalSource = await this.canonicalDirectoryPath(sourcePath)
    try {
      await readdir(canonicalSource, { withFileTypes: true })
    } catch (error) {
      throw new Error(`source directory is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }

    const allDocuments = store.listDocuments(root.baseId)
    const childrenByParent = new Map<string, KnowledgeDocument[]>()
    for (const document of allDocuments) {
      if (document.parentDirectoryId === undefined) continue
      const children = childrenByParent.get(document.parentDirectoryId) ?? []
      children.push(document)
      childrenByParent.set(document.parentDirectoryId, children)
    }
    this.indexing.set(root.id, { baseId: root.baseId, title: root.title, phase: 'parsing', total: 0, progress: 0 })
    try {
      const boundRoot = await this.bindDocumentSourcePath(root, canonicalSource, childrenByParent.get(root.id))
      items.push({
        relativePath: '.',
        kind: 'directory',
        documentId: boundRoot.id,
        action: mode === 'created' ? 'created' : boundRoot === root ? 'unchanged' : 'updated',
      })
      await this.syncDirectoryNode({
        rootPath: canonicalSource,
        diskPath: canonicalSource,
        directory: boundRoot,
        depth: 0,
        childrenByParent,
        items,
      })
      const current = store.getDocument(root.id)
      if (current !== undefined) await store.putDocument({ ...current, updatedAt: Date.now() })
      await this.touchBase(root.baseId)
    } finally {
      this.indexing.delete(root.id)
    }
    const count = (action: DirectorySyncItem['action']): number => items.filter(item => item.action === action).length
    const failed = count('failed')
    const changed = count('created') + count('updated') + count('deleted')
    return {
      sourceId: root.id,
      status: failed > 0 ? 'partial' : changed === 0 ? 'unchanged' : 'synced',
      created: count('created'),
      updated: count('updated'),
      unchanged: count('unchanged'),
      deleted: count('deleted'),
      failed,
      items,
    }
  }

  private async bindDocumentSourcePath(
    document: KnowledgeDocument, sourcePath: string, children: readonly KnowledgeDocument[] = [],
  ): Promise<KnowledgeDocument> {
    if (document.sourcePath === sourcePath) return document
    const next = document.sourceType === 'directory'
      ? this.reboundDirectory(document, sourcePath, children)
      : { ...document, sourcePath, updatedAt: Date.now() }
    await this.requireStore().putDocument(next)
    return next
  }

  private directoryItemError(error: unknown): { code: string; message: string } {
    if (error instanceof DirectorySourceError) return { code: error.code, message: error.message }
    return {
      code: 'sync_failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  /** Resolve a direct child by its physical source path. A legacy child can be
   * adopted only when its name and kind are unique; two candidates are an
   * explicit ambiguity, never a first-match guess. */
  private resolveDirectoryChild(
    children: readonly KnowledgeDocument[],
    kind: 'file' | 'directory',
    diskPath: string,
    name: string,
    pendingPaths: ReadonlyMap<string, string>,
  ): { document?: KnowledgeDocument; ambiguous?: readonly KnowledgeDocument[] } {
    const expectedType: DocumentSourceType = kind === 'directory' ? 'directory' : 'file'
    const fullPath = join(diskPath, name)
    const exact = children.filter(child =>
      child.sourceType === expectedType
      && child.sourcePath !== undefined
      && this.sameSourcePath(pendingPaths.get(child.id) ?? child.sourcePath, fullPath),
    )
    if (exact.length > 1) return { ambiguous: exact }
    if (exact.length === 1) return { document: exact[0] }
    const legacy = children.filter(child =>
      child.sourceType === expectedType
      && child.sourcePath === undefined
      && (kind === 'directory' ? child.title : (child.fileName ?? child.title)) === name,
    )
    if (legacy.length > 1) return { ambiguous: legacy }
    return legacy.length === 1 ? { document: legacy[0] } : {}
  }

  private async syncDirectoryNode(args: {
    rootPath: string
    diskPath: string
    directory: KnowledgeDocument
    depth: number
    childrenByParent: Map<string, KnowledgeDocument[]>
    items: DirectorySyncItem[]
  }): Promise<void> {
    const { rootPath, diskPath, directory, depth, childrenByParent, items } = args
    if (this.shutdown.signal.aborted) throw new Error('knowledge service is stopping')
    this.assertIndexTargetAlive(directory.id, directory.baseId)
    if (depth > DIRECTORY_MAX_DEPTH) {
      items.push({
        relativePath: this.relativeSourcePath(rootPath, diskPath),
        kind: 'directory',
        documentId: directory.id,
        action: 'failed',
        error: { code: 'max_depth', message: `directory depth exceeds the ${DIRECTORY_MAX_DEPTH} level limit` },
      })
      return
    }
    let entries
    try {
      entries = await readdir(diskPath, { withFileTypes: true })
    } catch (error) {
      items.push({
        relativePath: this.relativeSourcePath(rootPath, diskPath),
        kind: 'directory',
        documentId: directory.id,
        action: 'failed',
        error: this.directoryItemError(error),
      })
      return
    }
    entries.sort((left, right) => left.name.localeCompare(right.name))
    const entriesByPath = new Map(entries.map(entry => [this.sourcePathKey(join(diskPath, entry.name)), entry]))
    const kindConflicts = new Set<string>()
    let children = [...(childrenByParent.get(directory.id) ?? [])]
    const pendingPaths = new Map<string, string>()
    for (const child of children) {
      if (child.sourcePath && !child.sourceDetached && directory.pendingSourceChildren?.[child.id] === child.sourcePath) {
        pendingPaths.set(child.id, join(diskPath, basename(child.sourcePath)))
      }
    }

    // Remove only direct, path-bound children whose source really disappeared.
    // User-created/legacy children with no source path are
    // retained until a unique disk match lets the sync adopt them safely.
    for (const child of [...children]) {
      const path = pendingPaths.get(child.id) ?? child.sourcePath
      if (!path) continue
      if (!this.sameSourcePath(dirname(path), diskPath)) {
        // An independently imported subtree can share a basename, but its
        // physical source is not part of this move. Never adopt or duplicate it.
        const collision = entriesByPath.get(this.sourcePathKey(join(diskPath, basename(path))))
        if (collision) {
          kindConflicts.add(collision.name)
          items.push({
            relativePath: this.relativeSourcePath(rootPath, join(diskPath, collision.name)),
            kind: collision.isDirectory() ? 'directory' : 'file', documentId: child.id, action: 'failed',
            error: { code: 'source_path_conflict', message: 'an independent source already uses this name' },
          })
        }
        continue
      }
      const entry = entriesByPath.get(this.sourcePathKey(path))
      const actualKind = entry?.isDirectory() === true ? 'directory' : entry?.isFile() === true ? 'file' : undefined
      const expectedKind = child.sourceType === 'directory' ? 'directory' : child.sourceType === 'file' ? 'file' : undefined
      if (expectedKind === undefined || (actualKind === expectedKind)
        || (actualKind === undefined && entry !== undefined && !pendingPaths.has(child.id))) continue
      if (entry !== undefined || pendingPaths.has(child.id)) {
        if (entry) kindConflicts.add(entry.name)
        items.push({
          relativePath: this.relativeSourcePath(rootPath, path), kind: expectedKind,
          documentId: child.id, action: 'failed',
          error: { code: 'source_path_conflict', message: entry
            ? 'source changed between file and directory; the previous item was retained'
            : 'source is missing in the new directory; the previous item was retained' },
        })
        continue
      }
      try {
        await this.withBaseWriteLock(child.baseId, () => this.deleteTrackedSyncSubtree(child, rootPath, items))
        children = children.filter(candidate => candidate.id !== child.id)
        childrenByParent.set(directory.id, children)
      } catch (error) {
        items.push({
          relativePath: this.relativeSourcePath(rootPath, path),
          kind: expectedKind,
          documentId: child.id,
          action: 'failed',
          error: this.directoryItemError(error),
        })
      }
    }

    for (const entry of entries) {
      if (kindConflicts.has(entry.name)) continue
      if (this.shutdown.signal.aborted) throw new Error('knowledge service is stopping')
      this.assertIndexTargetAlive(directory.id, directory.baseId)
      const fullPath = join(diskPath, entry.name)
      const relativePath = this.relativeSourcePath(rootPath, fullPath)
      if (entry.isDirectory()) {
        const resolved = this.resolveDirectoryChild(children, 'directory', diskPath, entry.name, pendingPaths)
        if (resolved.ambiguous !== undefined) {
          items.push({
            relativePath,
            kind: 'directory',
            action: 'failed',
            error: {
              code: 'ambiguous_source',
              message: `multiple stored directory items match ${relativePath}`,
            },
          })
          continue
        }
        try {
          let child = resolved.document
          let action: DirectorySyncItem['action'] = 'unchanged'
          if (child === undefined) {
            child = await this.createDirectory(directory.baseId, entry.name, directory.id)
            action = 'created'
            children.push(child)
            childrenByParent.set(directory.id, children)
          }
          const bound = await this.bindDocumentSourcePath(child, fullPath, childrenByParent.get(child.id))
          if (bound !== child && action === 'unchanged') action = 'updated'
          const childIndex = children.findIndex(candidate => candidate.id === child!.id)
          if (childIndex >= 0) children[childIndex] = bound
          items.push({ relativePath, kind: 'directory', documentId: bound.id, action })
          await this.syncDirectoryNode({ rootPath, diskPath: fullPath, directory: bound, depth: depth + 1, childrenByParent, items })
        } catch (error) {
          items.push({ relativePath, kind: 'directory', action: 'failed', error: this.directoryItemError(error) })
        }
        continue
      }
      if (!entry.isFile() || !DIRECTORY_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue
      const resolved = this.resolveDirectoryChild(children, 'file', diskPath, entry.name, pendingPaths)
      if (resolved.ambiguous !== undefined) {
        items.push({
          relativePath,
          kind: 'file',
          action: 'failed',
          error: { code: 'ambiguous_source', message: `multiple stored file items match ${relativePath}` },
        })
        continue
      }
      try {
        let document = resolved.document
        let action: DirectorySyncItem['action']
        if (document === undefined) {
          document = await this.ingestDirectoryFile(directory.baseId, directory.id, fullPath, entry.name)
          action = 'created'
          children.push(document)
          childrenByParent.set(directory.id, children)
        } else {
          action = await this.syncDirectoryFile(document, fullPath)
          const refreshed = this.requireStore().getDocument(document.id)
          if (refreshed !== undefined) {
            const documentIndex = children.findIndex(candidate => candidate.id === document!.id)
            if (documentIndex >= 0) children[documentIndex] = refreshed
            document = refreshed
          }
        }
        items.push(document.embeddingError !== undefined
          ? { relativePath, kind: 'file', documentId: document.id, action: 'failed', error: { code: document.errorCode ?? 'embedding_provider', message: safeIndexingErrorMessage(document.embeddingError) } }
          : { relativePath, kind: 'file', documentId: document.id, action })
      } catch (error) {
        items.push({ relativePath, kind: 'file', documentId: resolved.document?.id, action: 'failed', error: this.directoryItemError(error) })
      }
    }
    if (directory.pendingSourceChildren) {
      // A failed or absent candidate must still match on the next scan. A
      // successful one has switched paths and is now managed normally.
      const store = this.requireStore()
      const current = store.getDocument(directory.id)
      if (!current) return
      const { pendingSourceChildren, ...rest } = current
      const remaining = Object.entries(pendingSourceChildren ?? {}).filter(([id, oldPath]) => {
        const child = store.getDocument(id)
        return child?.parentDirectoryId === directory.id && !child.sourceDetached && child.sourcePath === oldPath
      })
      if (remaining.length !== Object.keys(pendingSourceChildren ?? {}).length) {
        await store.putDocument(remaining.length ? { ...rest, pendingSourceChildren: Object.fromEntries(remaining) } : rest)
      }
    }
  }

  private async ingestDirectoryFile(baseId: string, parentDirectoryId: string, sourcePath: string, fileName: string): Promise<KnowledgeDocument> {
    return this.ingestPathFile(baseId, sourcePath, fileName, parentDirectoryId)
  }

  /** Persist source/placeholder before parsing, so path imports recover just
   * like uploads if the host stops during a long-running processor call. */
  private async ingestPathFile(baseId: string, sourcePath: string, fileName: string, parentDirectoryId?: string): Promise<KnowledgeDocument> {
    this.shutdown.signal.throwIfAborted()
    const store = this.requireStore()
    const buffer = await readFile(sourcePath, { signal: this.shutdown.signal })
    const mimeType = mimeTypeForFileName(fileName)
    const documentId = crypto.randomUUID()
    const rawFilePath = await store.raw?.write(baseId, documentId, safeRawExtension(fileName), buffer)
    const controller = new AbortController()
    try {
      this.shutdown.signal.throwIfAborted()
      if (store.getBase(baseId) === undefined) throw new NotFoundError('knowledge base no longer exists')
      await store.putDocument({ id: documentId, baseId, title: fileName, fileName, sourceType: 'file',
        ...(mimeType !== undefined ? { mimeType } : {}),
        sourcePath, rawFilePath, parentDirectoryId, charCount: 0, chunkCount: 0, createdAt: Date.now(), incomplete: true })
      this.indexing.set(documentId, { baseId, title: fileName, phase: 'parsing', total: 0, progress: 0, controller })
      const processed = await this.extractDocumentText({ baseId, documentId, bytes: buffer, fileName, ...(mimeType !== undefined ? { mimeType } : {}), signal: controller.signal })
      return await this.ingestDocument({
        baseId,
        title: fileName,
        sourceType: 'file',
        fileName,
        ...(mimeType !== undefined ? { mimeType } : {}),
        parentDirectoryId,
        placeholderId: documentId,
        processed,
        rawFilePath,
        sourcePath,
        text: processed.text,
      }, controller.signal)
    } catch (error) {
      // A published SQLite generation is authoritative even if DomainKV needs
      // startup reconciliation. Never delete its referenced raw source.
      if (!isMetadataWriteFailure(error) && (error as { published?: boolean }).published !== true) {
        if (store.getDocument(documentId) !== undefined) await this.deleteDocumentRecursive(documentId)
        else if (rawFilePath !== undefined) await store.raw?.delete(rawFilePath)
      }
      throw error
    } finally { this.indexing.delete(documentId); this.processingProgress.delete(documentId) }
  }

  /** An upload can finish after directory enumeration, including while the
   * scan waits for the write lock. Never replace or delete a stale target. */
  private currentSyncTarget(snapshot: KnowledgeDocument): KnowledgeDocument {
    const current = this.requireStore().getDocument(snapshot.id)
    if (!current || current.sourceDetached || current.baseId !== snapshot.baseId
      || current.createdAt !== snapshot.createdAt || current.sourceType !== snapshot.sourceType
      || current.sourcePath !== snapshot.sourcePath || current.parentDirectoryId !== snapshot.parentDirectoryId
      || current.rawFilePath !== snapshot.rawFilePath || current.contentHash !== snapshot.contentHash) {
      throw new DirectorySourceError('source_path_conflict', 'a manual upload or a changed source conflicts with this disk entry')
    }
    if (this.indexing.has(current.id)) throw new Error(`"${current.title}" is still being indexed — try again when it finishes`)
    return current
  }

  /** Returns unchanged only when the live bytes exactly match the stored raw
   * snapshot. A changed source is parsed once up front so an invalid on-disk
   * replacement cannot be silently treated as a successful old-snapshot
   * rebuild. */
  private async syncDirectoryFile(document: KnowledgeDocument, sourcePath: string): Promise<'updated' | 'unchanged'> {
    this.currentSyncTarget(document)
    const store = this.requireStore()
    const buffer = await readFile(sourcePath)
    const stored = document.rawFilePath !== undefined ? await store.raw?.read(document.rawFilePath) : undefined
    const unchanged = stored !== undefined && stored !== null && stored.byteLength > 0 && Buffer.from(stored).equals(buffer)
    if (unchanged && document.embeddingError === undefined) {
      return this.withBaseWriteLock(document.baseId, async () => {
        const current = this.currentSyncTarget(document)
        const bound = await this.bindDocumentSourcePath(current, sourcePath)
        return bound === current ? 'unchanged' : 'updated'
      })
    }
    await this.rebuildLeaf(this.currentSyncTarget(document), { mode: 'reparse', strictSource: true, bindPath: sourcePath })
    return 'updated'
  }

  private async deleteTrackedSyncSubtree(document: KnowledgeDocument, rootPath: string, items: DirectorySyncItem[]): Promise<void> {
    this.currentSyncTarget(document)
    const nodes = await this.deleteDocumentRecursive(document.id, true)
    for (const node of nodes) {
      items.push({
        relativePath: node.sourcePath !== undefined ? this.relativeSourcePath(rootPath, node.sourcePath) : node.title,
        kind: node.sourceType === 'directory' ? 'directory' : 'file',
        documentId: node.id,
        action: 'deleted',
      })
    }
  }

  /** Reindex a whole base synchronously. Collects per-root failures instead of
   *  aborting the sweep: one unreadable source (a moved folder, an unmounted
   *  drive) must not stop the remaining documents, exactly as the background job
   *  and the bulk endpoint already behave. */
  async reindexBase(baseId: string): Promise<{ reindexed: number; skipped: number; failed: number; items: DirectorySyncItem[] }> {
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    const ids = store.listDocuments(baseId).map(doc => doc.id)
    // Fold to outermost roots: a directory reindexes its subtree recursively,
    // so its descendants must not be reindexed a second time as siblings.
    let reindexed = 0
    let skipped = 0
    let failed = 0
    const items: DirectorySyncItem[] = []
    for (const id of this.outermostSelectedIds(ids)) {
      this.shutdown.signal.throwIfAborted()
      // In-flight documents are skipped (Cherry's REINDEX_ALLOWED_STATUSES),
      // never failed: a base reindex triggered while an import is running must
      // not abort the whole sweep because one row is busy.
      if (this.indexing.has(id)) {
        skipped += 1
        continue
      }
      try {
        const result = await this.reindexDocument(id)
        reindexed += 1
        if (result.sync !== undefined) {
          items.push(...result.sync.items)
          failed += result.sync.failed
        }
      } catch (error) {
        this.shutdown.signal.throwIfAborted()
        failed += 1
        const document = store.getDocument(id)
        items.push({
          relativePath: document?.title ?? id,
          kind: document?.sourceType === 'directory' ? 'directory' : 'file',
          documentId: id,
          action: 'failed',
          error: this.directoryItemError(error),
        })
      }
    }
    return { reindexed, skipped, failed, items }
  }

  /** Start re-embedding a whole base as a cancellable background job.
   *
   *  `total` counts the folded SOURCE ROOTS the job walks, which is the same unit
   *  as `imported`, so `imported / total` stays meaningful. `documentTotal` is the
   *  size of the base in documents, because a client that compares the job's
   *  total with its document count would otherwise read one directory holding 200
   *  files as a single unit of work. */
  async startReindexBase(baseId: string, options: { mode?: 'reparse' | 'rechunk'; allowHostSource?: boolean } = {}): Promise<{ jobId: string; total: number; documentTotal: number }> {
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    const documents = store.listDocuments(baseId)
    const roots = this.outermostSelectedIds(documents.map(document => document.id))
    const jobId = crypto.randomUUID()
    this.pruneJobs()
    this.jobs.set(jobId, {
      baseId,
      kind: 'reindex',
      cancelled: false,
      imported: 0,
      skipped: 0,
      total: roots.length,
      current: '',
      errors: [],
      done: false,
    })
    this.background.run('reindex job', this.runReindexJob(jobId, baseId, options))
    return { jobId, total: roots.length, documentTotal: documents.length }
  }

  /** Progress snapshot of an active (or just-finished) reindex job. */
  reindexJobStatus(jobId: string): BackgroundJob | undefined {
    return this.jobs.get(jobId)
  }

  cancelReindexJob(jobId: string): void {
    const job = this.jobs.get(jobId)
    if (job !== undefined && !job.done) job.cancelled = true
  }

  private async runReindexJob(jobId: string, baseId: string, options: { mode?: 'reparse' | 'rechunk'; allowHostSource?: boolean } = {}): Promise<void> {
    const job = this.jobs.get(jobId)
    if (job === undefined) return
    const store = this.requireStore()
    const roots = this.outermostSelectedIds(store.listDocuments(baseId).map(document => document.id))
    for (const id of roots) {
      if (job.cancelled) break
      const doc = store.getDocument(id)
      if (doc === undefined) continue
      job.current = doc.title
      // Manually-created folders have no live source identity. They remain
      // organizational containers, not background-sync roots.
      if (doc.sourceType === 'directory' && doc.sourcePath === undefined) {
        job.skipped += 1
        continue
      }
      if (this.indexing.has(doc.id)) {
        job.skipped += 1
        continue
      }
      try {
        await this.reindexDocument(doc.id, options)
        job.imported += 1
      } catch (error) {
        job.errors.push({ file: doc.title, error: error instanceof Error ? error.message : String(error) })
      }
    }
    job.done = true
    job.current = ''
  }

  async reindexDocuments(ids: readonly string[], options: { mode?: 'reparse' | 'rechunk'; allowHostSource?: boolean } = {}): Promise<ReindexDocumentsResult> {
    const store = this.requireStore()
    // Fold the selection to its outermost roots first (Cherry's
    // `getOutermostSelectedItemIds`): a directory and one of its descendants
    // in the same batch must not reindex the subtree twice, and each selected
    // directory reindexes its whole subtree recursively. In-flight rows are
    // skipped and counted so the UI can tell the user (Cherry's bulk gate).
    let reindexed = 0
    let skipped = 0
    let failed = 0
    const items: DirectorySyncItem[] = []
    for (const id of this.outermostSelectedIds(ids)) {
      const document = store.getDocument(id)
      if (document === undefined) continue
      if (this.indexing.has(id)) {
        skipped += 1
        continue
      }
      try {
        const result = await this.reindexDocument(id, options)
        reindexed += 1
        if (result.sync !== undefined) {
          items.push(...result.sync.items)
          failed += result.sync.failed
        }
      } catch (error) {
        failed += 1
        items.push({
          relativePath: document.title,
          kind: document.sourceType === 'directory' ? 'directory' : 'file',
          documentId: document.id,
          action: 'failed',
          error: this.directoryItemError(error),
        })
      }
    }
    return { reindexed, skipped, failed, items }
  }

  /** Delete a selection (folded to its outermost roots).
   *
   *  `deleted` is the number of DOCUMENTS removed, including the descendants of
   *  a selected directory — the meaning it had before 4.0 folded the selection.
   *  Counting folded roots instead made the confirmation ("delete these N rows")
   *  and the result ("deleted: 1" for a directory holding 200 files) describe the
   *  same action with different numbers. `roots` carries the folded count. */
  async deleteDocuments(ids: readonly string[], options?: { recursive?: boolean }): Promise<{ deleted: number; roots: number }> {
    const store = this.requireStore()
    if (ids.length === 0) throw new Error('no documents selected')
    // Fold to outermost roots so a directory and its selected descendants are
    // not deleted twice. Preflight *all* roots before the first delete so a
    // missing recursive confirmation can never produce a partial batch write.
    const roots = this.assertDeleteImpacts(ids, options?.recursive === true)
    const touched = new Set<string>()
    let deleted = 0
    let removedRoots = 0
    for (const id of roots) {
      const document = store.getDocument(id)
      if (document === undefined) continue
      await this.withDirectorySyncLock(document.baseId, () => this.withBaseWriteLock(document.baseId, async () => {
        if (store.getDocument(id) === undefined) return
        this.assertDeleteImpacts([id], options?.recursive === true)
        const impact = this.getDeleteImpact(id)
        await this.deleteDocumentRecursive(id)
        deleted += impact.directories + impact.files
        touched.add(document.baseId)
        removedRoots += 1
      }))
    }
    // One updatedAt write per affected base, not per document.
    for (const baseId of touched) await this.touchBase(baseId)
    await this.reconcileAfterDelete()
    return { deleted, roots: removedRoots }
  }

  /**
   * Fold a set of selected document ids to its outermost roots (Cherry's
   * `getOutermostSelectedItemIds`): ids that are descendants of another
   * selected id are dropped, so a directory plus one of its children in the
   * same batch resolves to just the directory — the subtree is then handled
   * once by the recursive operations.
   */
  private outermostSelectedIds(ids: readonly string[]): string[] {
    const store = this.requireStore()
    const selected = new Set(ids.filter(id => store.getDocument(id) !== undefined))
    // Follow the selected items' parents instead of scanning every base.
    // A malformed cross-base link must never suppress a selected item.
    return [...selected].filter(id => {
      const seen = new Set([id])
      const doc = store.getDocument(id)!
      let parentId = doc.parentDirectoryId
      let inner = false
      while (parentId !== undefined) {
        if (seen.has(parentId)) throw new Error('cyclic directory hierarchy')
        seen.add(parentId)
        const parent = store.getDocument(parentId)
        if (parent?.baseId !== doc.baseId || parent.sourceType !== 'directory') break
        if (selected.has(parentId)) inner = true
        parentId = parent.parentDirectoryId
      }
      return !inner
    })
  }

  documentPage(baseId: string, request: { parent?: string; query: string; page: number; size: number }) {
    this.browsingUntil = performance.now() + 1000
    const store = this.requireStore()
    const result = store.catalog.page(baseId, request, ids => store.docChunkStatus(baseId, ids),
      this.indexing, this.directoryScans.keys(), (id, title) => this.activeDirectoryScan(id, title))
    // Match the poller's scope, even for jobs outside the visible directory.
    const failed: string[] = []
    for (const [id, entry] of this.indexingFailures) {
      if (entry.baseId === baseId && !this.indexing.has(id)) failed.push(id)
    }
    return { ...result, failed }
  }

  listDocuments(baseId: string, forTools = false): DocumentSummary[] {
    const store = this.requireStore()
    if (forTools && !this.baseVisibleToService(baseId)) return []
    const all = store.catalog.summaries(
      baseId,
      { ...store.docChunkStatus(baseId), indexing: this.indexing },
      this.directoryScans.size ? (id, title) => this.activeDirectoryScan(id, title) : undefined,
    )
    if (!forTools) return all
    const visible = all.filter(doc => this.documentVisibleToService(doc.id))
    if (this.authMode === 'none') return visible
    return visible.map(doc => {
      const safe = redactSummaryScanDetails(doc, false)
      if (safe.sourcePath === undefined) return safe
      const { sourcePath: _sp, ...rest } = safe
      return { ...rest, bound: true }
    })
  }

  /** Only an idle, durable inventory can reuse a previous revision. Live
   * progress and directory scans also change outside the storage snapshot. */
  documentListing(baseId: string, previous?: ReadonlySet<string>): { revision?: string; documents?: DocumentSummary[] } {
    const store = this.requireStore()
    if (this.indexing.size || this.directoryScans.size || !store.docChunkSnapshot) {
      return { documents: this.listDocuments(baseId) }
    }
    const { revision, coverage } = store.docChunkSnapshot(baseId, previous)
    if (!coverage) return { revision }
    return { revision, documents: store.catalog.summaries(baseId, { ...coverage, indexing: this.indexing }) }
  }

  /** Pre-order DFS outline of one base's directory tree (kb_list outline mode). */
  listBaseOutline(baseId: string): {
    baseId: string
    totalItems: number
    nodes: Array<{ depth: number; docId: string; title: string; type: DocumentSourceType; status: string }>
  } {
    const store = this.requireStore()
    return store.catalog.outline(baseId, { ...store.docChunkStatus(baseId), indexing: this.indexing })
  }

  /** Live progress plus recent terminal failures for client-side recovery. */
  indexingStatus(): Array<
    | { docId: string; baseId: string; title: string; phase: 'parsing' | 'embedding'; progress: number; status?: 'running'; processingProgress?: ProcessingProgress }
    | { docId: string; baseId: string; title: string; phase: 'parsing' | 'embedding'; progress: number; status: 'failed'; error: { code: string; message: string } }
  > {
    const now = Date.now()
    const out: Array<
      | { docId: string; baseId: string; title: string; phase: 'parsing' | 'embedding'; progress: number; status?: 'running'; processingProgress?: ProcessingProgress }
      | { docId: string; baseId: string; title: string; phase: 'parsing' | 'embedding'; progress: number; status: 'failed'; error: { code: string; message: string } }
    > = []
    for (const [docId, entry] of this.indexing) {
      out.push({ docId, baseId: entry.baseId, title: entry.title, phase: entry.phase, progress: entry.progress,
        ...(this.processingProgress.has(docId) ? { processingProgress: this.processingProgress.get(docId)! } : {}),
      })
    }
    // Linger entries (finished jobs) keep the last percentage for a short
    // window; expired ones are collected lazily.
    for (const [docId, entry] of [...this.progressLinger]) {
      if (entry.expireAt <= now) {
        this.progressLinger.delete(docId)
        continue
      }
      if (!this.indexing.has(docId) && !this.indexingFailures.has(docId)) {
        out.push({ docId, baseId: entry.baseId, title: entry.title, phase: entry.phase, progress: entry.progress })
      }
    }
    for (const [docId, failure] of [...this.indexingFailures]) {
      if (this.indexing.has(docId)) continue
      const doc = this.requireStore().getDocument(docId)
      if (!doc || (failure.expireAt <= now && doc.embeddingError === undefined)) {
        this.indexingFailures.delete(docId)
        continue
      }
      out.push({
        docId,
        baseId: failure.baseId,
        title: failure.title,
        phase: failure.phase,
        progress: failure.progress ?? 0,
        status: 'failed',
        error: { code: failure.code, message: failure.message },
      })
    }
    return out
  }

  /** Probe only the saved endpoint: never accept an arbitrary caller URL. */
  readonly mineruDeployment = new MineruDeployment(
    () => join(dirname(resolveChunkStorePath(this.baseConfig.chunkStorePath)), 'mineru-management.json'),
    {},
    () => { const config = this.getConfig(); return { hfEndpoint: config.hfEndpoint, pythonIndexUrl: config.mineruPythonIndexUrl } },
  )

  get managementBindHost(): string { return this.ctx.webServer.host }

  async checkProcessor(baseId?: string) {
    if (baseId !== undefined && this.requireStore().getBase(baseId) === undefined) throw new NotFoundError('knowledge base not found')
    const config = baseId === undefined ? this.getConfig() : this.getConfigFor(baseId)
    return probeMineruLocal({ apiUrl: config.mineruLocalUrl ?? 'http://127.0.0.1:8000', apiKey: config.mineruLocalApiKey, tier: config.mineruTier, timeoutMs: 10_000 })
  }

  cancelProcessing(id: string): { cancelled: boolean } {
    if (this.requireStore().getDocument(id) === undefined) throw new NotFoundError('document not found')
    const parsing = this.processingControllers.get(id)
    const indexing = this.indexing.get(id)?.controller
    parsing?.abort()
    indexing?.abort()
    return { cancelled: parsing !== undefined || indexing !== undefined }
  }

  async readDocumentEvidence(id: string, options: { revision?: string; pageIndex?: number; blockId?: string; blockOffset?: number; maxTokens?: number } = {}): Promise<DocumentEvidence> {
    const doc = this.requireStore().getDocument(id)
    if (doc === undefined) throw new NotFoundError('document not found')
    if (options.revision !== undefined && doc.processing?.revision !== options.revision) throw new NotFoundError('evidence revision is no longer current; search again')
    if (doc.processing === undefined) return { documentId: id, title: doc.title, blocks: [], assets: [], estimatedTokens: 0, truncated: false }
    const parsed = await this.artifacts.load(doc.baseId, id, doc.processing)
    return composeDocumentEvidence(doc, parsed, options)
  }

  async getEvidenceAsset(id: string, assetId: string, revision: string) {
    const doc = this.requireStore().getDocument(id)
    if (doc?.processing === undefined || doc.processing.revision !== revision) throw new NotFoundError('evidence revision is no longer current; refresh the document')
    const asset = await this.artifacts.readAsset(doc.baseId, id, doc.processing, assetId)
    if (asset === undefined) throw new NotFoundError('evidence asset not found')
    return { ...asset, fileName: assetId }
  }

  /** Current download/load state of an in-process embedding model. */
  async getLocalModelStatus(modelId?: string): Promise<LocalModelStatus> {
    const id = modelId?.trim() || DEFAULT_LOCAL_MODEL
    const live = getLocalModelStatus(id)
    if (live.status !== 'idle') return live
    // The in-memory map only tracks downloads/loads since this process
    // started; a model whose weights are already on disk is ready even
    // before its first lazy load (the embed worker loads it on demand).
    if (await isLocalModelDownloaded(id)) {
      return { ...live, model: id, status: 'ready', progress: 100 }
    }
    return live
  }

  /**
   * Embed one probe text through the given (or current) embedding config and
   * return the vector width — Cherry's `useEmbeddingDimensions` probe, run
   * before a config save so a wrong-dimension model is caught up front.
   * Local models answer from the catalog without loading the ~600MB pipeline.
   */
  async probeEmbeddingDimensions(options: {
    provider?: EmbeddingProvider
    baseUrl?: string
    model?: string
    apiKey?: string
  } = {}): Promise<number> {
    const config = this.getConfig()
    const provider = options.provider ?? config.embeddingProvider
    if (provider === 'none') throw new Error('no embedding provider configured')
    const model = options.model ?? config.embeddingModel
    if (provider === 'local') {
      const descriptor = LOCAL_MODELS.find(entry => entry.kind === 'embedding' && entry.id === model)
      if (descriptor?.dimensions !== undefined) return descriptor.dimensions
    }
    const targetBaseUrl = options.baseUrl ?? config.embeddingBaseUrl
    const normalizeUrl = (value: string): string => value.trim().replace(/\/+$/, '')
    const sameSavedEndpoint = provider === config.embeddingProvider
      && normalizeUrl(targetBaseUrl) === normalizeUrl(config.embeddingBaseUrl)
    const apiKey = options.apiKey !== undefined && options.apiKey !== ''
      ? options.apiKey
      : (sameSavedEndpoint ? config.embeddingApiKey : '')
    const [vector] = await embedTexts(
      provider,
      targetBaseUrl,
      model,
      apiKey,
      ['test'],
    )
    if (vector === undefined || vector.length === 0) throw new Error('embedding returned an empty vector')
    return vector.length
  }

  // ── local model manager (settings "本地模型") ──────────────────────────────

  listLocalModels(): Promise<LocalModelSummary[]> {
    return listLocalModels()
  }

  downloadLocalModel(id: string): Promise<LocalModelSummary> {
    return downloadLocalModel(id)
  }

  registerCustomLocalReranker(id: string): Promise<LocalModelSummary> {
    return registerCustomLocalReranker(id)
  }

  selfTestLocalModel(id: string): Promise<LocalModelSummary> {
    return selfTestLocalModel(id)
  }

  cancelLocalModel(id: string): Promise<LocalModelSummary> {
    return cancelLocalModelDownload(id)
  }

  deleteLocalModel(id: string): Promise<LocalModelSummary> {
    return deleteLocalModel(id)
  }

  // ── local OCR (scanned-PDF recognition, Cherry's local-document posture) ──

  getOcrStatus(): OcrModelStatus {
    return getOcrModelStatus()
  }

  downloadOcr(): Promise<OcrModelStatus> {
    // The OCR models come from a Hugging Face endpoint; honor the configured
    // hfEndpoint mirror (default hf-mirror.com) so overseas users can point
    // the download at huggingface.co.
    return downloadOcrModels(this.baseConfig.hfEndpoint)
  }

  deleteOcr(): Promise<{ deleted: true }> {
    return removeOcrModels().then(() => ({ deleted: true }))
  }

  // ── Ollama model management (pull + installed list for the settings page) ──

  listOllamaModels(baseUrl: string): Promise<Array<{ name: string; size?: number }>> {
    return listOllamaModelsHelper(baseUrl)
  }

  deleteOllamaModel(model: string, baseUrl: string): Promise<void> {
    return deleteOllamaModelHelper(model, baseUrl)
  }

  pullOllamaModel(model: string, baseUrl: string): Promise<void> {
    return pullOllamaModelHelper(model, baseUrl)
  }

  cancelOllamaPull(model: string): void {
    cancelOllamaPullHelper(model)
  }

  getOllamaPullStatus(model: string): OllamaPullStatus {
    return getOllamaPullStatusHelper(model)
  }

  /** In-flight pulls (the panel restores its progress cards from this on open). */
  activeOllamaPulls(): Array<{ model: string; status: OllamaPullStatus['status']; progress: number; message: string }> {
    return activeOllamaPullsHelper()
  }

  /** Resolve and create the directory only when the settings page opens it. */
  async prepareLocalModelCacheDirectory(path?: string): Promise<{ path: string }> {
    const requested = path?.trim()
    const target = requested ? resolve(expandHomePath(requested)) : localModelCacheDir()
    await mkdir(target, { recursive: true })
    return { path: target }
  }

  /**
   * Migrate downloaded local models (and OCR files) from the current cache
   * directory to `to`, then point the config there. Loaded models are
   * released first so file locks (Windows) cannot block the move; moves fall
   * back to copy+delete across drives. The directory may be empty — the
   * config still switches, so future downloads land in the new location.
   */
  async migrateLocalModels(to: string): Promise<{ moved: number; from: string; to: string }> {
    const store = this.requireStore()
    const target = resolve(expandHomePath(to.trim() === '' ? '~/.dsh/cache/dsh-knowledge/local-models' : to.trim()))
    const from = localModelCacheDir()
    // Windows paths are case-insensitive: `C:\Users\...` vs `c:\users\...`
    // are the same directory and must not run a migration against itself.
    const samePath = process.platform === 'win32'
      ? from.toLowerCase() === target.toLowerCase()
      : from === target
    if (samePath) return { moved: 0, from, to: target }
    const managedRoot = (await this.mineruDeployment.status()).root
    if (managedRoot) {
      const inside = (parent: string, child: string) => {
        const rel = relative(parent, child)
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      }
      if (inside(from, managedRoot) || inside(target, managedRoot) || inside(managedRoot, from) || inside(managedRoot, target)) {
        throw new Error('MinerU 托管目录与缓存迁移路径重叠；请保持 MinerU 独立目录，不随嵌入模型缓存迁移。')
      }
    }
    // A download in flight writes into the current cache directory; moving
    // its half-written files out from under the worker would corrupt the
    // model. Refuse instead of silently breaking the download.
    if (hasActiveLocalModelDownload() || hasActiveLocalRerankDownload() || getOcrModelStatus().status === 'downloading') {
      throw new Error('模型正在下载，请先等待下载完成或取消后再迁移')
    }
    // Release loaded models (up to ~600MB each) and the OCR worker BEFORE
    // touching the files, and wait for the worker threads to actually exit:
    // onnxruntime keeps model files mmap'd, and a Windows file lock makes
    // both the rename and the copy+delete fallback fail.
    await disposeLocalModelWorker()
    await disposeLocalRerankProcess()
    await disposeOcrWorker()
    const entries = await readdir(from).catch(() => [] as string[])
    let moved = 0
    await mkdir(target, { recursive: true })
    // Custom reranker registrations live beside the model directories. Keep
    // this hidden registry during migration without counting it as a model.
    await cp(join(from, '.dsh-rerank-models.json'), join(target, '.dsh-rerank-models.json'), { force: true }).catch(() => {})
    for (const entry of entries) {
      // Hidden entries (dot-prefixed) are never models: when the configured
      // cache dir is a parent of the target (e.g. from=/data/models,
      // target=/data/models/.local-models), the target itself shows up as an
      // entry — copying a directory into itself is a hard EINVAL. The same
      // guard protects unrelated dot-dirs (e.g. .ollama) from being dragged
      // into the migration.
      if (entry.startsWith('.')) continue
      const source = join(from, entry)
      const dest = join(target, entry)
      const info = await stat(source).catch(() => null)
      if (info === null || !info.isDirectory()) continue
      // Defense in depth: never move/copy a directory into itself or one of
      // its descendants, whatever the entry name looks like. The relation is
      // computed case-normalized on win32: `path.relative` is case-SENSITIVE
      // string math, so `C:\Models` vs `c:\models` (the same directory on
      // Windows) would produce a long `..\..\` detour and defeat the guard —
      // a case-mismatched config path could then copy the target into itself
      // again (the EINVAL we fixed once already).
      const src = process.platform === 'win32' ? source.toLowerCase() : source
      const dst = process.platform === 'win32' ? dest.toLowerCase() : dest
      const rel = relative(src, dst)
      if (rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))) continue
      // A destination entry that already exists is left untouched: a partial
      // previous migration (or a pre-existing model) must not be overwritten.
      if (await stat(dest).then(() => true).catch(() => false)) continue
      try {
        await rename(source, dest)
      } catch {
        // Cross-device or locked rename — copy then remove.
        await cp(source, dest, { recursive: true })
        await rm(source, { recursive: true, force: true })
      }
      moved += 1
    }
    await store.setConfigOverrides({ localModelCacheDir: target })
    setLocalModelCacheDir(target)
    return { moved, from, to: target }
  }

  listChunks(documentId: string, limit?: number, offset?: number, includeEmbeddings = true) {
    return this.documents.listChunks(documentId, limit, offset, includeEmbeddings)
  }

  /** Resolve a visible search anchor against the current invocation scope.
   * Unavailable, stale and out-of-scope chunks all yield the same result.
   * A legacy document whose literal ID is the supplied reference would
   * make this lookup ambiguous. Never silently pick either document. */
  resolveChunkDocumentId(chunkId: string, reference?: string): string | undefined {
    if (!this.isEnabled()) return
    const store = this.requireStore()
    if (reference !== undefined && store.getDocument(reference)) return
    const chunk = store.getChunk(chunkId, false)
    if (!chunk || chunk.id !== chunkId || !this.resolveInvocationScope(undefined, true).enabled.some(base => base.id === chunk.baseId)) return
    const doc = store.getDocument(chunk.docId)
    if (!doc || doc.baseId !== chunk.baseId || doc.id !== chunk.docId || !this.documentVisibleToService(doc.id)) return
    const revision = chunk.processingRevision ?? chunk.sourceSpans?.[0]?.revision
    if (revision !== doc.processing?.revision || chunk.sourceSpans?.some(span => span.revision !== revision)) return
    return doc.id
  }

  getDocumentContext(documentId: string, options: Parameters<DocumentQueries['getDocumentContext']>[1]) {
    return this.documents.getDocumentContext(documentId, options)
  }

  getDocument(id: string, opts?: { includeChunks?: boolean; rawTextLimit?: number }) {
    return this.documents.getDocument(id, opts)
  }

  getRawFile(id: string) {
    return this.documents.getRawFile(id)
  }

  readDocumentText(id: string, charStart?: number, charEnd?: number) {
    return this.documents.readDocumentText(id, charStart, charEnd)
  }

  grepDocument(id: string, pattern: string, maxMatches?: number, ignoreCase = true) {
    return this.documents.grepDocument(id, pattern, maxMatches, ignoreCase)
  }

  // ── statistics ────────────────────────────────────────────────────────────

  stats(baseId?: string, forTools = false): BaseStats {
    const store = this.requireStore()
    // An unknown base must be an explicit error: filtering would answer with a
    // plausible-looking zero summary that hides the caller's mistake.
    const selected = baseId !== undefined ? store.getBase(baseId) : undefined
    if (baseId !== undefined && (selected === undefined || (forTools && !this.baseVisibleToService(baseId)))) {
      throw new NotFoundError(`knowledge base not found: ${baseId}`)
    }
    const bases = (selected ? [selected] : store.listBases())
      .filter(base => !forTools || this.baseVisibleToService(base.id))
    if (forTools) {
      let hasWithheld = false
      const visibleByBase = new Map<string, KnowledgeDocument[]>()
      for (const base of bases) {
        const allDocs = store.listDocuments(base.id)
        const visibleDocs = allDocs.filter(doc => this.documentVisibleToService(doc.id))
        visibleByBase.set(base.id, visibleDocs)
        if (visibleDocs.length !== allDocs.length) hasWithheld = true
      }
      if (hasWithheld) {
        let documentCount = 0, storedDocCount = 0, chunkCount = 0, charCount = 0, tokenCount = 0
        let embedded = false
        for (const base of bases) {
          const docs = visibleByBase.get(base.id) ?? []
          if (docs.length === 0) continue
          for (const doc of docs) {
            documentCount += 1
            if (doc.rawFilePath !== undefined) storedDocCount += 1
            chunkCount += doc.chunkCount
            charCount += doc.charCount
            tokenCount += doc.tokenCount ?? 0
          }
          const coverage = store.docChunkStatus(base.id, docs.map(d => d.id))
          if (coverage.withChunks.size > 0 && coverage.missingEmbedding.size < coverage.withChunks.size) {
            embedded = true
          }
        }
        return {
          ...(baseId !== undefined ? { baseId } : {}),
          documentCount,
          storedDocCount,
          chunkCount,
          charCount,
          tokenCount,
          embedded,
        }
      }
    }
    let documentCount = 0, storedDocCount = 0, charCount = 0, tokenCount = 0
    for (const base of bases) {
      const totals = store.catalog.summary(base.id)
      documentCount += totals.documentCount
      storedDocCount += totals.storedDocCount
      charCount += totals.charCount
      tokenCount += totals.tokenCount
    }
    const chunkStats = store.chunkStats(bases.map(base => base.id))
    // Staleness: an embedded chunk is stale when it was produced by a different
    // embedding source than the base's currently resolved configuration.
    let staleChunkCount = 0
    if (chunkStats.embeddingModelCounts.length) {
      const configured = new Map<string, string | undefined>()
      for (const entry of chunkStats.embeddingModelCounts) {
        if (!configured.has(entry.baseId)) configured.set(entry.baseId, embeddingKey(this.getConfigFor(entry.baseId)))
        const key = configured.get(entry.baseId)
        if (key !== undefined && entry.model !== key) staleChunkCount += entry.count
      }
    }
    return {
      ...(baseId !== undefined ? { baseId } : {}),
      documentCount,
      storedDocCount,
      chunkCount: chunkStats.count,
      charCount,
      tokenCount,
      embedded: chunkStats.embedded,
      ...(chunkStats.dimensions !== undefined ? { embeddingDimensions: chunkStats.dimensions } : {}),
      ...(staleChunkCount > 0 ? { staleEmbeddings: true, staleChunkCount } : {}),
    }
  }

  // ── retrieval ─────────────────────────────────────────────────────────────

  async search(request: SearchRequest, execution: SearchExecutionOptions = {}): Promise<SearchResult> {
    const signal = execution.signal ? AbortSignal.any([this.shutdown.signal, execution.signal]) : this.shutdown.signal
    return this.searchEngine.search(request, { ...execution, signal })
  }

  // ── internal ──────────────────────────────────────────────────────────────

  /** Serialize a read-then-write section per base (dedup check + first persist). */
  private withBaseWriteLock<T>(baseId: string, fn: () => Promise<T>): Promise<T> {
    return this.baseWrites.run(baseId, fn)
  }

  private assertUniqueContent(baseId: string, hash: string, exceptId?: string): void {
    const duplicate = this.requireStore().catalog.duplicate(baseId, hash, exceptId)
    if (duplicate) throw new Error(`duplicate document: "${duplicate.title}" already contains identical content`)
  }

  /**
   * Resolve once every queued/active ingest task has settled (all bases).
   * Pipeline/test helper — the HTTP surface never needs it because the client
   * polls /indexing-status. Throws when the tasks do not drain in time.
   * Detached jobs are tracked from scheduling, including backfills that have
   * not yet populated the indexing map.
   */
  async waitForIdle(timeoutMs = 15000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    while (this.ingest.busy || this.background.busy || this.indexing.size > 0) {
      const remaining = deadline - Date.now()
      if (remaining <= 0) throw new Error('knowledge: ingest tasks did not settle in time')
      if (!this.ingest.busy && !this.background.busy) {
        await new Promise(resolve => setTimeout(resolve, Math.min(remaining, 25)))
        continue
      }
      let timer: NodeJS.Timeout | undefined
      try {
        await Promise.race([
          Promise.all([this.ingest.drain(), this.background.drain()]),
          new Promise(resolve => { timer = setTimeout(resolve, remaining) }),
        ])
      } finally { clearTimeout(timer) }
    }
  }

  private async ingestDocument(input: {
    baseId: string
    title: string
    sourceType: DocumentSourceType
    fileName?: string
    mimeType?: string
    url?: string
    urlTitleOverride?: boolean
    parentDirectoryId?: string
    text: string
    documentId?: string
    processed?: ProcessedFile
    /** Base-relative path of the persisted original source bytes (file docs). */
    rawFilePath?: string
    /** Absolute source path the item was imported from (file/path imports). */
    sourcePath?: string
    sourceHash?: string
    fileSize?: number
    importedBy?: string
    externalOriginal?: boolean
    acl?: readonly SharePointAclEntry[]
    sharePointDriveId?: string
    sharePointItemId?: string
    sharePointPath?: string
    sharePointETag?: string
    sharePointContentUpdatedAt?: number
    sharePointWithheld?: boolean
    /** Pre-created placeholder id (already stored, shown while embedding). */
    placeholderId?: string
    /** Lets a restore distinguish its own interrupted write from a user edit. */
    onInitialWrite?(doc: KnowledgeDocument): void
  }, signal?: AbortSignal): Promise<KnowledgeDocument> {
    signal = signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal
    signal.throwIfAborted()
    const store = this.requireStore()
    const contentHash = sha256(input.text)
    // Dedup check + first persist run under the per-base write lock: concurrent
    // imports of identical content must not both pass the check (Cherry guards
    // the same read-then-write with its per-base mutation lock).
    const half = await this.withBaseWriteLock(input.baseId, async () => {
      signal?.throwIfAborted()
      // Cherry's deleting-guard: a base deleted while a queued import waited
      // must not accept new rows; a placeholder row deleted by the user before
      // its queued task ran must not be recreated.
      this.assertDestination(input.baseId, input.parentDirectoryId)
      if (input.placeholderId !== undefined && store.getDocument(input.placeholderId) === undefined) {
        throw new Error('document no longer exists (deleted while indexing)')
      }
      this.assertUniqueContent(input.baseId, contentHash, input.placeholderId)
      const docId = input.placeholderId ?? input.documentId ?? crypto.randomUUID()
      const prior = input.placeholderId !== undefined ? store.getDocument(docId) : undefined
      const createdAt = prior?.createdAt ?? Date.now()
      const snapshot = input.sourceType === 'url' && input.rawFilePath === undefined && input.placeholderId === undefined
        ? await store.raw?.write(input.baseId, docId, '.md', encodeUtf8(input.text)) : undefined
      const rawFilePath = snapshot ?? input.rawFilePath
      // Persist the document (with its source text) BEFORE embedding starts and
      // mark it incomplete: a crash mid-embedding then leaves a recoverable
      // record — startup recovery re-runs the embed with hash reuse, which only
      // re-embeds the batches that never landed. Without this write a crash
      // would leave either a raw placeholder (no text to rebuild from) or an
      // old complete record, both losing the in-flight work.
      const halfDoc: KnowledgeDocument = {
        id: docId,
        baseId: input.baseId,
        title: input.title,
        sourceType: input.sourceType,
        ...(prior?.sourceDetached ? { sourceDetached: true } : {}),
        ...(input.processed !== undefined ? { processing: input.processed.processing } : {}),
        ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
        ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.urlTitleOverride ? { urlTitleOverride: true } : {}),
        ...(input.parentDirectoryId !== undefined ? { parentDirectoryId: input.parentDirectoryId } : {}),
        ...(rawFilePath !== undefined ? { rawFilePath } : {}),
        ...(input.sourcePath !== undefined ? { sourcePath: input.sourcePath } : {}),
        ...(input.sourceHash !== undefined ? { sourceHash: input.sourceHash } : {}),
        ...(input.fileSize !== undefined ? { fileSize: input.fileSize } : prior?.fileSize !== undefined ? { fileSize: prior.fileSize } : {}),
        ...(input.importedBy !== undefined ? { importedBy: input.importedBy } : prior?.importedBy !== undefined ? { importedBy: prior.importedBy } : {}),
        ...(prior?.quotaReservedBytes !== undefined ? { quotaReservedBytes: prior.quotaReservedBytes } : {}),
        ...(input.externalOriginal === true ? { externalOriginal: true } : {}),
        ...(input.acl !== undefined ? { acl: input.acl } : {}),
        ...(input.sharePointDriveId !== undefined ? { sharePointDriveId: input.sharePointDriveId } : {}),
        ...(input.sharePointItemId !== undefined ? { sharePointItemId: input.sharePointItemId } : {}),
        ...(input.sharePointPath !== undefined ? { sharePointPath: input.sharePointPath } : {}),
        ...(input.sharePointETag !== undefined ? { sharePointETag: input.sharePointETag } : {}),
        ...(input.sharePointContentUpdatedAt !== undefined ? { sharePointContentUpdatedAt: input.sharePointContentUpdatedAt } : {}),
        ...(input.sharePointWithheld !== undefined ? { sharePointWithheld: input.sharePointWithheld } : {}),
        contentHash,
        rawText: input.text,
        charCount: input.text.length,
        tokenCount: estimateTokens(input.text),
        chunkCount: 0,
        incomplete: true,
        createdAt,
        updatedAt: Date.now(),
      }
      try {
        signal?.throwIfAborted()
        await store.putDocument(halfDoc)
        input.onInitialWrite?.(halfDoc)
      } catch (error) {
        if (snapshot !== undefined && store.getDocument(docId)?.rawFilePath !== snapshot) await store.raw?.delete(snapshot)
        throw error
      }
      return halfDoc
    })
    signal.throwIfAborted()
    this.indexingFailures.delete(half.id)
    // Text imports, restores and startup resumes have no outer upload task.
    // Give those jobs a cancellable owner and release it on every exit, even
    // if SQLite publication or its metadata acknowledgement fails.
    const owner = this.indexing.has(half.id) ? undefined : new AbortController()
    if (owner) {
      this.indexing.set(half.id, { baseId: half.baseId, title: half.title, phase: 'embedding', total: 0, progress: 0, controller: owner })
      signal = signal ? AbortSignal.any([owner.signal, signal]) : owner.signal
    }
    try {
      signal?.throwIfAborted()
      // A queued import may have waited for an embedding provider update.
      // Resolve the destination only after the initial write acquired the lock.
      const config = this.getConfigFor(input.baseId)
      const pieces = this.processingChunks(input.processed, config)
      const { chunks, embeddingError, embeddingErrorCode } = await this.buildChunks(input.baseId, half.id, input.title, input.text, config, pieces, (batch, replace) => store.stageDocumentGeneration(half, batch, replace), signal, half.processing?.revision)
      signal?.throwIfAborted()
      if (store.getDocument(half.id) === undefined || store.getBase(input.baseId) === undefined) {
        await store.deleteChunks(half.id).catch(() => {})
        return half
      }
      if (embeddingError !== undefined) {
        return await this.saveEmbeddingCheckpoint(half, chunks, embeddingError, embeddingErrorCode)
      }
      // Drop the resumable marker and placeholder quota reservation when publishing a complete index.
      const { incomplete: _resumableMarker, quotaReservedBytes: _qr, ...completed } = half
      const document: KnowledgeDocument = {
        ...completed,
        ...completedChunkState(chunks.length),
        updatedAt: Date.now(),
      }
      await store.commitDocumentGeneration(document, chunks)
      await this.touchBase(input.baseId)
      return document
    } finally {
      if (owner && this.indexing.get(half.id)?.controller === owner) this.indexing.delete(half.id)
    }
  }

  private async saveEmbeddingCheckpoint(doc: KnowledgeDocument, chunks: KnowledgeChunk[], message: string, code: KnowledgeDocument['errorCode']): Promise<KnowledgeDocument> {
    const { quotaReservedBytes: _qr, ...baseDoc } = doc
    const failed: KnowledgeDocument = { ...baseDoc, incomplete: false, chunkCount: chunks.length, embeddingError: safeIndexingErrorMessage(message),
      errorCode: code ?? 'embedding_provider', updatedAt: Date.now(),
      embeddingProgress: { completed: chunks.filter(chunk => chunk.embedding !== undefined).length, total: chunks.length } }
    // The complete text remains searchable. Only staging holds partial vectors.
    const lexical = chunks.map(({ embedding: _embedding, embeddingModel: _model, ...chunk }) => chunk)
    await this.requireStore().commitDocumentGeneration(failed, lexical)
    return failed
  }

  private processingChunks(processed: ProcessedFile | undefined, config: KnowledgeConfig): readonly ChunkPiece[] | undefined {
    // Keep legacy/plain-text segmentation exactly as before. Only a structured
    // processor result introduces structural boundaries and source mapping.
    if (processed === undefined || processed.parsed.provider !== 'mineru-local' || processed.parsed.blocks.length === 0) return undefined
    return chunkParsedDocument(processed.parsed, processed.processing.revision, config.chunkSize, config.chunkOverlap, {
      structured: config.structuredChunking !== false, smartChunk: config.smartChunk,
      separator: config.chunkSeparator, tokenLimit: config.chunkTokenLimit,
    })
  }

  private async buildChunks(
    baseId: string,
    docId: string,
    title: string,
    text: string,
    config: KnowledgeConfig,
    pieces?: readonly ChunkPiece[],
    onBatch?: (chunks: KnowledgeChunk[], replace?: boolean) => Promise<void>,
    signal?: AbortSignal,
    processingRevision?: string,
  ): Promise<{ chunks: KnowledgeChunk[]; embeddingError?: string; embeddingErrorCode?: 'dimension_mismatch' | 'embedding_provider' }> {
    let slices: ReadonlyArray<ChunkPiece & { embedding?: number[] }>
    if (pieces !== undefined) {
      slices = pieces
    } else if (config.semanticChunk) {
      // Semantic chunking: embed paragraph-level segments, merge adjacent
      // similar ones (length-weighted mean vector — no extra embedding pass).
      // Segment embedding is best-effort: any failure falls back to the
      // regular chunker and the normal embedding flow below still runs.
      const segments = splitSemanticSegments(text, { separator: config.chunkSeparator })
      // A regular fallback may ignore the semantic separator and resurrect
      // candidates that were deliberately filtered before embedding.
      if (segments.length === 0) return { chunks: [] }
      let merged: Array<ChunkPiece & { embedding?: number[] }> | null = null
      if (config.embeddingProvider !== 'none') {
        try {
          const vectors: Array<number[] | undefined> = []
          let batchSize = embeddingBatchSize(config.embeddingProvider, config.embeddingBatchSize)
          for (let i = 0; i < segments.length;) {
            const batch = segments.slice(i, i + batchSize)
            let embedded: number[][]
            try {
              embedded = await this.embedWithRetry(config, batch.map(segment => segment.text), signal)
            } catch (error) {
              batchSize = this.reduceEmbeddingBatchSize(error, batch.length, signal)
              continue
            }
            for (const vector of embedded) vectors.push(vector)
            i += batch.length
          }
          merged = mergeSemanticSegments(segments, vectors, config.chunkSize, config.semanticChunkThreshold)
        } catch (error) {
          signal?.throwIfAborted()
          this.ctx.logger.warn(`knowledge: semantic chunking embedding failed, using regular chunker: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
      slices = merged !== null && merged.length > 0 ? merged : chunkText(text, config.chunkSize, config.chunkOverlap, {
        smartChunk: config.smartChunk,
        separator: config.chunkSeparator,
      })
    } else {
      slices = chunkText(text, config.chunkSize, config.chunkOverlap, {
        smartChunk: config.smartChunk,
        separator: config.chunkSeparator,
      })
    }
    // Token budget: oversized chunks split at preferred boundaries (Cherry's
    // refineChunksByTokenLimit) so local models never see inputs past their
    // context window.
    if (config.chunkTokenLimit > 0) {
      slices = refineChunksByTokenLimit(slices, config.chunkTokenLimit, estimateTokens)
    }
    // Cherry's deleting-guard on every persisted batch: a delete that lands
    // mid-embedding aborts the remaining batches instead of writing chunks
    // under a vanished document/base. The caller's finishing write re-checks
    // too (buildChunks reports the abort as an embeddingError).
    const guardedOnBatch = onBatch !== undefined
      ? (batch: KnowledgeChunk[], replace = false): Promise<void> => {
          this.assertIndexTargetAlive(docId, baseId)
          return onBatch(batch, replace)
        }
      : undefined
    const chunks: KnowledgeChunk[] = slices.map((piece, index) => ({
      id: crypto.randomUUID(),
      docId,
      baseId,
      index,
      text: piece.text,
      ...(piece.sourceSpans !== undefined ? { sourceSpans: piece.sourceSpans } : {}),
      ...(processingRevision !== undefined ? { processingRevision } : {}),
      ...(piece.heading !== undefined ? { heading: piece.heading } : {}),
      ...(piece.embedding !== undefined ? { embedding: piece.embedding } : {}),
      context: piece.heading !== undefined ? `${title} > ${piece.heading}` : title,
    }))
    let embeddingError: string | undefined
    let embeddingErrorCode: 'dimension_mismatch' | 'embedding_provider' | undefined
    if (config.embeddingProvider === 'none' || chunks.length === 0) {
      await guardedOnBatch?.([], true)
    } else {
      const key = embeddingKey(config)
      const taskController = this.indexing.get(docId)?.controller
      this.indexing.set(docId, { baseId, title, phase: 'embedding', total: chunks.length, progress: 0, controller: taskController })
      try {
        // Library-wide vector reuse (Cherry's decision A4): chunks whose search
        // text is byte-identical to a chunk already stored under the SAME
        // embedding model get that stored vector; only the missing hashes hit
        // the embedding API. This covers re-chunking after a chunk-size change,
        // reindexing, and re-importing text already indexed elsewhere — the
        // reuse key is the hash of the exact text the model sees, so an equal
        // hash guarantees an equal vector.
        const hashes = chunks.map(chunk => hashEmbeddingText(searchTextOf(chunk)))
        const stored = key !== undefined
          ? this.requireStore().listEmbeddingVectorsByHashes(hashes, key)
          : new Map<string, number[]>()
        // Cherry's `assertEmbeddingVectors`: one consistent width per batch and
        // it must match the width already stored under this model — a switched
        // model/维度 would silently corrupt every downstream cosine search.
        let storedDimension = stored.values().next().value?.length
        const need: number[] = []
        const needTexts: string[] = []
        for (let i = 0; i < chunks.length; i += 1) {
          // Semantic merging already produced this chunk's vector (mean of its
          // segments) — tag the model and skip the API call.
          if (chunks[i].embedding !== undefined && key !== undefined) {
            chunks[i] = { ...chunks[i], embeddingModel: key }
            continue
          }
          const cached = stored.get(hashes[i])
          if (cached !== undefined) {
            chunks[i] = { ...chunks[i], embedding: cached, ...(key !== undefined ? { embeddingModel: key } : {}) }
          } else {
            need.push(i)
            needTexts.push(searchTextOf(chunks[i]))
          }
        }
        // Carry reused vectors into this attempt before adding new batches.
        await guardedOnBatch?.(chunks.filter(chunk => chunk.embedding !== undefined), true)
        // Embed in batches and persist every finished batch as it lands: a
        // crash mid-embedding then leaves each completed batch in the store
        // (onBatch → putChunkBatch), so startup recovery resumes from the
        // persisted state — hash reuse re-embeds only the missing batches.
        // Bound the isolated local process's forward-pass memory as well as
        // honoring smaller user-configured batches.
        let batchSize = embeddingBatchSize(config.embeddingProvider, config.embeddingBatchSize)
        for (let i = 0; i < need.length;) {
          const batch = need.slice(i, i + batchSize)
          const batchTexts = needTexts.slice(i, i + batchSize)
          // Cherry's job retry policy (3 attempts, exponential backoff): a
          // transient provider/network failure retries the batch before the
          // import degrades to lexical-only.
          let vectors: number[][]
          try {
            vectors = await this.embedWithRetry(config, batchTexts, signal)
          } catch (error) {
            batchSize = this.reduceEmbeddingBatchSize(error, batch.length, signal)
            continue
          }
          // Same-width guarantee across the whole batch (a provider mixing
          // widths would poison every vector comparison in the store).
          if (vectors.length !== batch.length) throw new Error('embedding provider returned an incomplete batch')
          const widths = new Set(vectors.map(vector => vector.length))
          if (widths.size > 1) {
            throw new Error(`embedding returned mixed vector dimensions: ${[...widths].join(', ')}`)
          }
          const width = vectors[0]?.length ?? 0
          if (width === 0) throw new Error('embedding returned empty vectors')
          if (storedDimension !== undefined && storedDimension !== width) {
            embeddingErrorCode = 'dimension_mismatch'
            throw new Error(`embedding vector dimension ${width} does not match the ${storedDimension} already stored for model "${key}" — switch back or reindex the base`)
          }
          storedDimension = width
          const done: KnowledgeChunk[] = []
          for (let j = 0; j < batch.length; j += 1) {
            const index = batch[j]
            chunks[index] = { ...chunks[index], embedding: vectors[j], ...(key !== undefined ? { embeddingModel: key } : {}) }
            done.push(chunks[index])
          }
          if (guardedOnBatch !== undefined) await guardedOnBatch(done)
          this.indexing.set(docId, { baseId, title, phase: 'embedding', total: chunks.length, progress: Math.round((chunks.length - need.length + i + batch.length) / chunks.length * 100), controller: taskController })
          i += batch.length
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (isMetadataWriteFailure(error)) throw error
        embeddingError = error instanceof Error ? error.message : String(error)
        embeddingErrorCode ??= 'embedding_provider'
        // Record it where /indexing-status can see it, with the REAL phase and
        // code. Only the parse path used to write this map (and it hardcoded
        // phase 'parsing'), so an embedding failure was visible as
        // `phase: "embedding", progress: 0` and then vanished with no error.
        // buildChunks serves both import and reindex, so this covers both.
        this.indexingFailures.set(docId, {
          baseId,
          title,
          phase: 'embedding',
          code: embeddingErrorCode,
          progress: Math.round(100 * chunks.filter(chunk => chunk.embedding !== undefined).length / chunks.length),
          message: safeIndexingErrorMessage(embeddingError),
          expireAt: Date.now() + FAILURE_LINGER_TTL_MS,
        })
        this.ctx.logger.warn(`knowledge: embedding stopped; completed batches retained: ${safeIndexingErrorMessage(embeddingError)}`)
      } finally {
        const active = this.indexing.get(docId)
        // Cherry's linger: keep the final percentage visible for ~60s so the
        // UI does not blank it while the row still reads processing.
        if (active !== undefined) {
          this.progressLinger.set(docId, {
            baseId,
            title,
            phase: active.phase,
            progress: active.progress,
            expireAt: Date.now() + PROGRESS_LINGER_TTL_MS,
          })
        }
      }
    }
    return { chunks, embeddingError, embeddingErrorCode }
  }

  /** Halve a rejected input-count batch; propagate cancellation and unsplittable errors. */
  private reduceEmbeddingBatchSize(error: unknown, failedSize: number, signal?: AbortSignal): number {
    signal?.throwIfAborted()
    if (failedSize <= 1 || !isEmbeddingBatchLimitError(error)) throw error
    const reduced = Math.max(1, Math.floor(failedSize / 2))
    this.ctx.logger.warn(`knowledge: embedding provider rejected batch size ${failedSize}, retrying with ${reduced}: ${error instanceof Error ? error.message : String(error)}`)
    return reduced
  }

  /** Embed one batch through the configured provider (empty input → empty output). */
  private async embedTextsOnce(config: KnowledgeConfig, texts: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    if (texts.length === 0) return []
    const embed = (batch: readonly string[]): Promise<number[][]> => embedTexts(
      config.embeddingProvider,
      config.embeddingBaseUrl,
      config.embeddingModel,
      config.embeddingApiKey,
      batch,
      signal,
    )
    if (config.embeddingProvider !== 'local') return embed(texts)
    const model = config.embeddingModel.trim() || DEFAULT_LOCAL_MODEL
    const size = Math.min(embeddingBatchSize('local', config.embeddingBatchSize), this.localEmbeddingBatchLimits.get(model) ?? 8)
    return embedWithMemoryFallback(texts, size, embed, reduced => {
      const previous = this.localEmbeddingBatchLimits.get(model) ?? 8
      this.localEmbeddingBatchLimits.set(model, Math.min(previous, reduced))
      if (reduced < previous) this.ctx.logger.warn(`knowledge: local embedding memory pressure; reduced batch size to ${reduced}`)
    }, signal)
  }

  /**
   * Embed with Cherry's job retry policy: 3 attempts, exponential backoff
   * (1s → 30s), so a transient provider/network failure self-heals instead of
   * degrading a whole import to lexical-only. An external abort (delete)
   * interrupts the request chain immediately.
   */
  private async embedWithRetry(config: KnowledgeConfig, texts: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    let attempt = 1
    for (;;) {
      if (signal?.aborted === true) throw new Error('embedding aborted (document was deleted)')
      try {
        return await this.embedTextsOnce(config, texts, signal)
      } catch (error) {
        signal?.throwIfAborted()
        // A provider input-count cap is handled by the caller, which retries
        // the same slice with a smaller batch; OOM is handled inside the local
        // batch fallback. Retrying either unchanged would only repeat it.
        if (isEmbeddingOutOfMemory(error) || isEmbeddingBatchLimitError(error)) throw error
        if (attempt >= EMBED_MAX_ATTEMPTS) throw error
        const delay = Math.min(EMBED_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), EMBED_RETRY_MAX_DELAY_MS)
        attempt += 1
        this.ctx.logger.warn(`knowledge: embedding attempt ${attempt - 1}/${EMBED_MAX_ATTEMPTS} failed, retrying in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`)
        await sleep(delay, undefined, { signal })
      }
    }
  }

  /** Bump the base's updatedAt so the data view's "更新于" stays meaningful. */
  private touchBase(baseId: string): Promise<void> {
    return this.withBaseWriteLock(baseId, () => this.touchBaseUnlocked(baseId))
  }

  private async touchBaseUnlocked(baseId: string): Promise<void> {
    const store = this.requireStore()
    const base = store.getBase(baseId)
    if (base !== undefined) await store.putBase({ ...base, updatedAt: Date.now() })
  }

  private requireStore(): Store {
    if (this.store === undefined) {
      // A durable backend that failed to open is NOT an empty library: report
      // the real cause so the panel and the model both see "storage
      // unavailable" instead of zero bases.
      if (this.storageError !== undefined) {
        throw new StorageUnavailableError(`knowledge storage is unavailable: ${this.storageError.message}`)
      }
      throw new Error('knowledge store is not ready')
    }
    return this.store
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

/** Drop empty-string config fields so a base only stores real overrides. */
function compactBaseConfig(config: BaseConfig): BaseConfig {
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string') {
      if (value.trim().length > 0) next[key] = value
    } else if (typeof value === 'boolean') {
      next[key] = value
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      next[key] = value
    } else if (value !== null && typeof value === 'object') {
      next[key] = value
    }
  }
  return next as BaseConfig
}

/** Merge a per-base config patch; an empty string or null clears the override (inherit global). */
function mergeBaseConfig(existing: BaseConfig | undefined, patch: BaseConfig): BaseConfig | undefined {
  const merged: Record<string, unknown> = { ...(existing ?? {}) }
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === undefined || (typeof value === 'string' && value.trim() === '')) {
      delete merged[key]
    } else {
      merged[key] = value
    }
  }
  return merged as BaseConfig
}

function decodeBase64(value: string): Uint8Array {
  if (typeof Buffer !== 'undefined') return Buffer.from(value, 'base64')
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function encodeUtf8(text: string): Uint8Array {
  return new TextEncoder().encode(text)
}

/** A safe file extension (leading dot, alphanumeric) for the raw store, from an upload name. */
function safeRawExtension(fileName: string): string {
  const ext = extname(fileName).toLowerCase()
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin'
}

/** The extension of a stored raw file path (`.../<docId><ext>`). */
function rawExtensionOf(relativePath: string): string {
  const ext = extname(relativePath).toLowerCase()
  return /^\.[a-z0-9]{1,10}$/.test(ext) ? ext : '.bin'
}

/** Lowercased extensions accepted by addFileDocument (defensive gate; the UI filters first). */
const SUPPORTED_DOCUMENT_EXTENSION_SET = new Set<string>(SUPPORTED_DOCUMENT_EXTENSIONS)

/** Dot-prefixed forms for the host-side directory scan (Cherry's directory import has no cap). */
const DIRECTORY_EXTENSIONS = new Set(SUPPORTED_DOCUMENT_EXTENSIONS.map(ext => `.${ext}`))

const DIRECTORY_MAX_FILES = 500
const DIRECTORY_MAX_DEPTH = 8

/** Recursively collect supported files under a directory (bounded). */
async function scanDirectory(root: string): Promise<string[]> {
  const found: string[] = []
  async function walk(dir: string, depth: number): Promise<void> {
    if (depth > DIRECTORY_MAX_DEPTH || found.length >= DIRECTORY_MAX_FILES) return
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      throw new Error(`cannot read directory ${root}: ${error instanceof Error ? error.message : String(error)}`)
    }
    for (const entry of entries) {
      if (found.length >= DIRECTORY_MAX_FILES) return
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        await walk(full, depth + 1)
      } else if (entry.isFile() && DIRECTORY_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        found.push(full)
      }
    }
  }
  await walk(root, 0)
  return found
}

function redactSourceInfoItem(item: BaseSourceInfo, stripPath: boolean, stripError: boolean): BaseSourceInfo {
  let next: BaseSourceInfo = item
  if (stripError && next.lastDirectorySync?.error !== undefined) {
    const { error: _err, ...safeRun } = next.lastDirectorySync
    next = { ...next, lastDirectorySync: safeRun }
  }
  if (stripPath && next.sourcePath !== undefined) {
    const { sourcePath, ...rest } = next
    const safeText = sourcePath.split(/[\\/]/).filter(Boolean).pop() || rest.kind
    next = { ...rest, bound: true, text: safeText }
  }
  return next
}

function redactSummaryScanDetails(doc: DocumentSummary, fullDetails: boolean): DocumentSummary {
  if (fullDetails) return doc
  let next: DocumentSummary = doc
  if (next.directoryScan?.lastPath !== undefined) {
    const { lastPath: _lp, ...safeScan } = next.directoryScan
    next = { ...next, directoryScan: safeScan }
  }
  if (next.lastDirectorySync?.error !== undefined) {
    const { error: _err, ...safeRun } = next.lastDirectorySync
    next = { ...next, lastDirectorySync: safeRun }
  }
  return next
}

export default KnowledgeService
