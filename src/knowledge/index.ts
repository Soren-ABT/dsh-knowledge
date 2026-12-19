import { OriginalCache } from './original-cache.js'
import { namedSourceGrant, type SourceEvidence, type SourceGrant } from './source-grant.js'
import { passageText, type PassageText } from './passage-text.js'
import { providerEndpoint, withSourceRequestGuard } from './net.js'
/**
 * The host knowledge service (`ctx.knowledge`): durable bases/documents/chunks
 * over `ctx.storageDomain`, heading-aware chunking with context injection,
 * batched embeddings, hybrid retrieval (BM25 + vector + MMR), deduplication,
 * reindexing, URL import, and statistics — plus a JSON HTTP surface.
 * @module dsh-knowledge/knowledge
 */

import { resolveModelCacheDir } from './model-cache.js'
import { EmbeddingChangedError, cpuModelLocation, effectiveEmbeddingModel, embeddingKey, encoderEndpoint, fingerprintRuntime, hasValidEmbeddingNorm, runtimeSettings, type EmbeddingRuntime } from './embedding-runtime.js'
import { Context, Service } from '@deepseek-ai/cordis'
import { accessPolicy, currentGrantedRows, documentRevision, nextPublicationTime, sameAcl, samePublication, sha256, sha256Bytes } from './publication.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { documentGrep } from './document-grep.js'
import { ChatPresence } from './chat-presence.js'
import { MaintenanceReceipts } from './maintenance-receipts.js'
import { migrateModelFiles } from './model-migration.js'
import { lstat, mkdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { DirectoryBinding, DirectoryChangedError, sourceDirectory, sourceDirectoryIdentity, sourceFileStat, readPathSnapshot, readPathDigest, sourceBufferBudget } from './source-files.js'
import { chunkText, mergeSemanticSegments, refineChunksByTokenLimit, splitSemanticSegments } from './chunk.js'
import type { ChunkPiece } from './chunk.js'
import { chunkParsedDocument } from './structured-chunk.js'
import { ArtifactRepository } from './artifacts.js'
import { processDocumentFile, processorFingerprint, processorErrorCode, processorErrorMessage, type ProcessedFile } from './document-processing.js'
import { probeMineruLocal } from './mineru-local.js'
import { MineruDeployment } from './mineru-deployment.js'
import type { DocumentEvidence, ProcessingProgress, ProcessingState, ProcessingStatus } from './processing-types.js'
import { composeDocumentEvidence } from './evidence.js'
import { ProcessingQueue } from './processing-queue.js'
import { nativeOwner, scopeNativeMethods, withNativeOwner, type NativeOwner } from './native-scope.js'
import { setOnnxCpuReserve } from './onnx-budget.js'
import { ProcessingGate, ProcessingPausedError } from './processing-gate.js'
export { ProcessingPausedError } from './processing-gate.js'
import { processingBudget } from './processor-transport.js'
import { composeContextWindow } from './context.js'
import { clampInt, storageLimitBytes } from './bounds.js'
import { assertSearchScope } from './search-scope.js'
import { combineRetrievalStatus, KnowledgeSearch, type SearchExecutionOptions } from './search.js'
import { snapSliceEnd, snapSliceStart } from './text-safety.js'
import { Config, resolveConfig, resolveConfigFor } from './config.js'
import { failedItems, DirectoryImportResumeStore, MAX_RESUME_ATTEMPTS, type ResumeLock, type ReindexPlan, type ResumeRecord, type ResumeRecordInput } from './import-resume.js'
import { dshHome } from './ocr3-release.js'
import { deepResearchQueries, followUpQueries, mergeDeepHits } from './deep-research.js'
import { webhookSinks, type NotificationSink } from './notify.js'
import { embeddingBatchSize, embedWithMemoryFallback, isEmbeddingBatchLimitError, isEmbeddingOutOfMemory } from './embedding-batch.js'
import { IntegrityWorker, type FileCheck } from './integrity-worker.js'
import { DirectorySyncScheduler } from './directory-sync-scheduler.js'
import { clearsBaseSetting, type ConfigOverrides } from './domain.js'
import {
  DEFAULT_LOCAL_MODEL,
  disposeLocalModelWorker,
  embedLocal,
  embedQueryTexts,
  loadLocalModel,
  embedTexts,
  expandHomePath,
  getLocalModelStatus,
  hasActiveLocalModelDownload,
  getLocalEmbeddingReadiness,
  isLocalModelDownloaded,
  localModelCacheDir,
  markLocalModelError,
  setHfEndpoint,
  setLocalModelCacheDir,
  setLocalWorkerIdleTimeoutMs,
} from './embed.js'
import { IgpuEmbedder, defaultIgpuWorkerPath, resolveIgpuModelDir, resolveIgpuPython } from './igpu-embed.js'
import { CPU_LANE_COUNT_MAX, cudaRuntime, MultiLaneEmbedder, shouldPreemptForProvider, type MultiLaneLaneStatus } from './multilane-embed.js'
import type { LocalModelStatus } from './embed.js'
import { cancelLocalModelDownload, deleteLocalModel, downloadLocalModel, hasActiveLocalRerankDownload, resetRerankCacheStatus, listLocalModels, LOCAL_MODELS, registerCustomLocalReranker, selfTestLocalModel } from './localModels.js'
import type { LocalModelSummary } from './localModels.js'
import { disposeLocalRerankProcess, loadLocalReranker, setLocalRerankIdleTimeoutMs } from './local-rerank.js'
import { disposeOcrWorker, type OcrModelStatus } from './ocr.js'
import { Ocr3Installer, type OcrInstallStatus, type OcrRemovalTarget } from './ocr3-installer.js'
import { OcrInstallError, resolveOcr3Root, setConfiguredOcr3Root } from './ocr3-release.js'
import { webReadingCopy } from './html-dom.js'
import { fetchUrlDocument, fetchUrlSource } from './url-document.js'
import { knowledgeRoute } from './http.js'
import { ConflictError, DirectorySourceError, DocumentChangedError, ExportCancelledError, EmbeddingDimensionError, InvalidRequestError, NotFoundError } from './service-errors.js'
import { exportSnapshot } from './base-export.js'
import { recoverExports } from './export-recovery.js'
import { exportDirectory } from './tar-7z.js'
import { summarizeBase, visibleDrive } from './base-summary.js'
import { graphPublicationPending, inheritedSmbGuard, AccessController, SOURCE_GRANT_MS } from './acl.js'
import { AuthError, AuthService } from './auth/service.js'
import type { AuthStatus, Permission, SessionUser } from './auth/session.js'
import * as authSession from './auth/session.js'
import { citationReasons, MAX_CITATION_PAGE_INDEX, originalCitationFor, originalCitationPathFor, type OriginalSourceCitation } from './citations.js'
import { downloadStreamCost } from './original-stream.js'
import { Capacity, SharedResources, untilAbort } from './shared-work.js'
import { CitationBackfill } from './citation-backfill.js'
import { PdfViewBusyError, PdfViewWorkers, sharePdfBytes } from './pdf-view-workers.js'
import { pruneBoundedCache } from './bounded-cache.js'
import { readReferences, type ReadReference } from './read-references.js'
import { locateTextTarget } from './citation-position.js'
import { CitationLineIndex, citationQuote, citationSliceEnd, citationFormat, citationTextWindow, locateCitationText, type CitationOriginal, type CitationTextWindow } from './citation-text.js'
import type { CitationEvidence } from './citation-occurrence.js'
import { CitationOcrRuntime, matchOcrCitation, OcrCapacityError, ocrPageWords, resetTesseractCaches, selectedTesseractLanguages, type OcrPage } from './citation-ocr.js'
import {
  isPdfBytes,
  legacyCitationPage, matchCitation,
  pdfPageCount,
  readPdfPagesText,
  renderPdfPage,
  validPageIndex,
  type CitationRect,
  type PdfPageImage,
  type PdfPageText,
} from './citation-pdf.js'
import { DIRECTORY_MAX_DEPTH, DIRECTORY_MAX_FILES, DirectoryFileLimitError, ManualRebuildPlan, directoryCounts, scanDirectory, treeJobCounts } from './directory-scan.js'
import { decodeBase64, encodeUtf8, safeRawExtension, validateUploadBatch } from './upload.js'
import { disposePdfParseWorker, extensionOf, mimeTypeForFileName, supportsDocument } from './parse.js'
import { beginOvisChange, disposeOvis, ocrIdleMs, releaseIdleOvisForEmbedding, resetOvisInstallCache, setOcrActivityListener, type OcrAllocation } from './ovis.js'
import {
  GraphClient,
  sharePointItemDigest,
  syncSharePoint, GraphDeltaExpired,
  type GraphAuthConfig,
  type SharePointIngestInput,
  type SharePointSyncHost,
} from './sharepoint.js'
import { delegatedSourceId, OneDriveConnector } from './onedrive.js'
import { searchTextOf } from './retrieval.js'
import { hashEmbeddingText, resolveChunkStorePath } from './chunkdb.js'
import type { UsageTimeseriesPoint } from './chunkdb.js'
import { planDeletion, checkDeletion, type DeleteOptions } from './delete-plan.js'
import { documentHeader, documentHeaderById, documentHeaders, documentHeadersByIds, type DocumentHeader } from './document-header.js'
import { completedChunkState, DocumentGenerationCommitError, hasCompleteIndex, hasCompletedEmptyIndex, openStore, resumableGeneration, StorageUnavailableError } from './store.js'
import type { StorageDomainFacility, Store } from './store.js'
import { isMetadataWriteFailure, MetadataWriteError } from './metadata-write.js'
import { runEmbeddingWindow } from './embedding-window.js'
import { DOCUMENT_ROW_BYTES, estimateFileStorageBytes, storedDocumentBytes } from './storage-estimate.js'
import {
  activeOllamaPulls as activeOllamaPullsHelper,
  cancelOllamaPull as cancelOllamaPullHelper,
  deleteOllamaModel as deleteOllamaModelHelper,
  getOllamaPullStatus as getOllamaPullStatusHelper,
  listOllamaModels as listOllamaModelsHelper,
  startOllamaPull as startOllamaPullHelper,
  type OllamaPullStatus,
} from './ollama.js'
import type {
  AddFileDocumentRequest,
  AddFilesRequest,
  AddFilesResult,
  AddTextDocumentRequest,
  AuthMode,
  BaseConfig,
  BaseStats,
  BaseSummary,
  CreateBaseRequest,
  DefaultImportRequest,
  DefaultImportResult,
  ContextWindow,
  DeleteImpact,
  DocumentDetail,
  DocumentSourceType,
  DocumentSummary,
  DirectoryImportResult,
  DirectorySyncItem,
  DirectoryScanProgress,
  DirectoryScanSnapshot,
  IndexingPhase,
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
  SearchHit,
  SearchFilter,
  SearchRequest,
  SearchResult,
  DeepResearchReport,
  PathImportResult,
  ReindexDocumentResult,
  ReindexDocumentsResult,
  SharePointAclEntry,
  SharePointResolvedDrive,
  SharePointSource,
  SharePointStatus,
  SharePointSyncItem,
  SharePointSyncResult,
  UpdateBaseRequest,
} from './types.js'

export type * from './types.js'
export { ConflictError, DirectorySourceError, NotFoundError } from './service-errors.js'
export { displayUrl, redactBaseConfig } from './base-summary.js'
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

/** Max characters one deep-read slice returns (Cherry's CONCEPT_READ_MAX_CHARS). */
const CONCEPT_READ_MAX_CHARS = 20_000
/**
 * Hard cap for a caller-supplied `rawTextLimit`. The limit exists to bound a
 * document payload; without an upper bound a single request could ask for the
 * whole (arbitrarily large) text, and without a lower bound a negative value
 * slices from the end instead of capping. Clamping lives in the service so
 * every caller (HTTP, tools, tests) shares the same contract.
 */
export const MAX_RAW_TEXT_LIMIT = 5_000_000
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
/**
 * Parse/OCR retry policy: bounded retries for transient processor failures
 * (local OCR worker crash/timeout/queue pressure, generic parser I/O). Two
 * retries keep a flaky extraction from permanently failing an import without
 * multiplying a paid/remote request: deterministic failures and the remote
 * processor's combined `parse_failed` terminal are never retried.
 */
const PROCESS_MAX_ATTEMPTS = 3
const PROCESS_RETRY_BASE_DELAY_MS = 200
const PROCESS_RETRY_MAX_DELAY_MS = 2_000
/** Failures that are deterministic or cost-sensitive; retrying cannot help. */
const TERMINAL_PROCESSING_CODES = new Set([
  'canceled',
  'empty_result',
  'configuration_missing',
  'submission_unknown',
  'result_not_saved',
  'poll_interrupted',
  'recovery_limit_reached',
  'job_lost',
  // Remote+local both failed: a repeat would re-issue a potentially paid call.
  'parse_failed',
  'unsupported_document',
])
/** Transient local processor/work-queue failures worth a bounded retry. */
const TRANSIENT_PROCESSING_CODES = new Set([
  'busy',
  'ocr_gpu_busy',
  'ocr_busy',
  'ocr_timeout',
  'ocr_process_crash',
  'ocr_failed',
  'processing_failed',
  'provider_unavailable',
  'rate_limited',
  'timeout',
  'network_error',
])
/** Fallback auto-base name; a file hint gives a friendlier name. */
const AUTO_BASE_NAME = 'Knowledge'
/** Profile-wide imports never adopt a private library or a drive mirror. */
function eligibleUploadDefault(base: KnowledgeBase): boolean {
  return !base.config?.sharepoint && (!base.config?.ownerId || base.config.shared === true)
}

/** Sentinel key serializing concurrent first-drop default-base creation. */
const DEFAULT_BASE_LOCK_KEY = '\u0000default-base'
/** Startup artifact GC is I/O-bound; a few workers finish it faster without
 *  letting a huge library monopolize the disk while the app becomes usable. */
const ARTIFACT_CLEANUP_CONCURRENCY = 4

type PathIngest = {
  document: KnowledgeDocument
  action: 'created' | 'updated' | 'unchanged'
  /** Reparenting changed the row but did not refresh its chunks. */
  needsRechunk?: boolean
}
type PathSnapshot = Awaited<ReturnType<typeof readPathSnapshot>>

interface DocumentReindexOptions {
  integritySignal?: AbortSignal
  mode?: 'reparse' | 'rechunk'
  retrySubmission?: boolean
  strictSource?: boolean
  repairSourceHash?: string
  snapshot?: PathSnapshot
  quota?: ImportQuota
  replacementPath?: string
  rebuildTree?: boolean
  selection?: { manual: ManualRebuildPlan; adopted(items: readonly DirectorySyncItem[]): string[] }
  scheduleCurrent?: () => boolean
}

interface RebuiltSource {
  grant?: SourceGrant
  replacementPath?: string
  fileSize?: number
  fileMtime?: number
  text: string
  processed?: ProcessedFile
  title?: string
  urlCheckedAt?: number
  rawFilePath?: string
  candidateRawFilePath?: string
  previousRawFilePath?: string
}

interface UrlTaskResult {
  document: KnowledgeDocument
  changed: boolean
}

/**
 * Per-user actual-storage reservation shared by every import job for one
 * account. The first check in a request is an estimate over the incoming
 * payload/tree; this object is the enforcement handle for the service-level
 * ledger that is seeded from `usageOverview(importedBy)` once per account and
 * updated with each document's ACTUAL stored bytes just before commit. Every
 * job for the same user resolves to the same ledger entry, so concurrent jobs
 * cannot each spend the same remaining bytes.
 */
export interface ImportQuota {
  readonly userId: string
  readonly limit: number
  /** Live total from the service ledger (shared by concurrent jobs). */
  readonly usedBytes: number
}

/** One account's actual-storage ledger plus its commit lock. */
interface StorageQuotaLedger {
  /** Running total of actual committed bytes, seeded once from `usageOverview`. */
  usedBytes: number
  seeded: boolean
  revision: number
  scanned: number
  /** Exact snapshot contribution for rows with absent or stale charge markers. */
  readonly baseline: Map<string, number>
  /** Committed exempt rows whose new size could not be measured. */
  readonly deferred: Set<string>
  /** Tail of the per-account commit chain; reservations run under it. */
  chain: Promise<void>
  publication?: Promise<void>
}

/** One removal's exact ledger credit, captured before the document row goes. */
interface PendingQuotaCredit {
  readonly userId: string
  readonly bytes: number
  quota?: ImportQuota
  baselineIds?: string[]
}

// Preserve the distinction between an operator cancellation and the aborts
// used for shutdown, deletion and temporary worker preemption.
const userCancellation = new DOMException('Processing aborted by user', 'AbortError')

function reindexNeedsSync(doc: KnowledgeDocument | DocumentHeader): boolean {
  return !!doc.sourcePath && !doc.processingRechunk
}

interface BackgroundJob {
  /** Flat files can settle before their ordered error details are ready. */
  failed?: number
  /** Files and directories are discovered while processing the tree. */
  readonly recursiveTree?: boolean
  readonly baseId: string
  readonly sourceId?: string
  /** Human label for the unit of work (file name or document title). */
  kind: 'directory' | 'reindex'
  /** Job initiator. Only directory imports stamp this identity on new files. */
  readonly importedBy?: string
  /** Actual-storage reservation shared by every file in this job. */
  readonly quota?: ImportQuota
  /** A bounded scan omitted at least one supported file or subtree. */
  partial?: boolean
  suspended?: boolean
  unprocessed?: number
  /** The job hit its actual-storage ceiling: stop claiming new files instead
   *  of parsing every remaining file just to reject it. */
  quotaExhausted?: boolean
  cancelled: boolean
  /** Cancellation while parked must survive an immediately following resume. */
  stopInFlight?: boolean
  imported: number
  skipped: number
  total: number
  current: string
  errors: Array<{ file: string; error: string }>
  warnings?: string[]
  authModeChanged?: boolean
  done: boolean
  startedAt: number
  /** Counters start over on each recovered attempt. */
  attemptStartedAt?: number
  pausedMs?: number
  /** An operator cancelled this job through {@link cancelDirectoryImport};
   *  unlike a shutdown or base-delete cancellation, that is explicit intent to
   *  abandon the durable resume record too. */
  explicitCancel?: boolean
  cancelCleanupPending?: boolean
  /** A resumed file could not be repaired (for example an incomplete document
   *  whose source cannot be re-read). Keep the record so the next boot can
   *  retry it instead of silently finishing the job. */
  retainResumeRecord?: boolean
  /** Rebuild only documents whose chunk rows are missing. */
  readonly damagedOnly?: boolean
}

type DirectoryScanPurpose = 'manual' | 'scheduled' | 'rebuild'

interface DirectoryScan {
  readonly runId: string
  readonly items: DirectorySyncItem[]
  readonly result: Promise<ReindexDocumentResult>
}

/** One tree-sync pass's shared file budget. `scanDirectory` and
 *  `estimatePathImport` stop at DIRECTORY_MAX_FILES; the tree walk must use
 *  the same ceiling or it can create more rows than the pre-scan charged. */
interface DirectorySyncBudget {
  readonly slots: Capacity
  files: number
  pendingFiles: number
  quotaExhausted?: boolean
  capReached: boolean
}

type IndexingStatus = {
  docId: string
  baseId: string
  title: string
  phase: IndexingPhase
  progress: number
} & (
  | { status: 'running' | 'completed'; processingProgress?: ProcessingProgress }
  | { status: 'failed'; error: { code: string; message: string } }
)

interface IndexingTask {
  baseId: string
  title: string
  phase: IndexingPhase
  total: number
  progress: number
  controller?: AbortController
  queued?: () => Promise<void>
  cancelling?: Promise<void>
  cpu?: { model: string; cache: string; identity: string }
}

interface IndexingFailure {
  readonly baseId: string
  readonly title: string
  readonly phase: IndexingPhase
  readonly code: string
  readonly message: string
  readonly expireAt: number
}

/** One row of the first-run setup checklist returned by `setupStatus()`. */
export interface SetupStep {
  readonly id: string
  readonly label: string
  readonly state: 'ready' | 'downloading' | 'error' | 'pending'
  /** 0–100 download/validation progress. */
  readonly progress: number
  readonly detail: string
  /** Optional steps are reported but never keep `ready` false. */
  readonly optional?: boolean
  readonly unregistered?: boolean
  readonly manualRepair?: boolean
}

function setupModels(config: KnowledgeConfig, accelerator?: EmbeddingRuntime) {
  const wanted: { id: 'embedding' | 'rerank'; label: string; modelId: string; kind: LocalModelSummary['kind'] }[] = []
  if (config.embeddingProvider === 'local' && !accelerator) {
    wanted.push({ id: 'embedding', label: 'Embedding model', modelId: config.embeddingModel.trim() || DEFAULT_LOCAL_MODEL, kind: 'embedding' })
  }
  if (config.rerankModel.startsWith('local:')) {
    wanted.push({ id: 'rerank', label: 'Reranker', modelId: config.rerankModel.slice('local:'.length).trim(), kind: 'reranking' })
  }
  return wanted
}

// Startup tolerates older profiles. Reject invalid new layouts before
// committing settings or replacing the currently working encoder.
function checkLayout(config: KnowledgeConfig, patch?: ConfigOverrides | BaseConfig): void {
  const changingEncoder = patch?.embeddingProvider !== undefined || patch?.embeddingBaseUrl !== undefined || patch?.embeddingModel !== undefined
  if (changingEncoder && (config.embeddingProvider === 'openai' || config.embeddingProvider === 'ollama')) {
    if (config.embeddingProvider === 'openai' && !config.embeddingBaseUrl.trim()) throw new InvalidRequestError('An embedding base URL is required')
    // Base overrides have already been resolved. A cleared field may inherit
    // a model, but a remote encoder has no implicit local model to fall back to.
    if (!config.embeddingModel.trim()) throw new InvalidRequestError('An embedding model is required')
  }
  if (!patch || !('localEmbeddingLanes' in patch || 'localEmbeddingMainGpu' in patch || 'localEmbeddingDevice' in patch)) return
  validateLaneSelection(config)
}

function validateLaneSelection(config: KnowledgeConfig): void {
  const layout = (config.localEmbeddingLanes ?? 'auto').trim().toLowerCase()
  if (!layout || layout === 'auto') return
  let enabled = false
  for (const raw of layout.split(',')) {
    const lane = raw.trim()
    if (['main', 'gpu1', 'gpu.1'].includes(lane)) {
      enabled ||= config.localEmbeddingMainGpu !== false
      continue
    }
    const cpu = /^cpu(?::([1-9][0-9]*))?$/.exec(lane)
    if (lane !== 'igpu' && lane !== 'npu' && (!cpu || Number(cpu[1] ?? 1) > CPU_LANE_COUNT_MAX)) {
      throw new ConflictError(`Invalid localEmbeddingLanes. Choose auto or a list of igpu, npu, main, cpu or cpu:1 through cpu:${CPU_LANE_COUNT_MAX}.`)
    }
    enabled = true
  }
  if (!enabled && config.localEmbeddingDevice === 'auto') throw new ConflictError('The selected embedding layout requires the main GPU to be enabled')
}

// The raw URL (including its query) stays on the indexer. Do not
// manufacture a different live destination by dropping required parameters.
function publicWebLink(doc: DocumentHeader): string | undefined {
  if (doc.sourceType !== 'url' || !doc.url) return undefined
  try {
    const url = new URL(doc.url)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    if (url.username || url.password || url.search) return undefined
    return url.origin + url.pathname
  } catch { return undefined }
}

function downloadMetadata(doc: DocumentHeader) {
  const fileName = doc.fileName ?? doc.title
  if (doc.sourceType === 'url') return {
    fileName: /\.md$/i.test(fileName) ? fileName : fileName + '.md',
    mimeType: 'text/markdown; charset=utf-8',
  }
  return { fileName, mimeType: mimeTypeForFileName(fileName, doc.mimeType) }
}

function sameEncoder(before: KnowledgeConfig, after: KnowledgeConfig): boolean {
  if (!hasEncoder(before) && !hasEncoder(after)) return true
  return before.embeddingProvider === after.embeddingProvider && effectiveEmbeddingModel(before) === effectiveEmbeddingModel(after)
    && (before.embeddingProvider === 'local' || encoderEndpoint(before) === encoderEndpoint(after))
}

function hasEncoder(config: KnowledgeConfig): boolean {
  return config.embeddingProvider === 'local' || (config.embeddingProvider !== 'none' && config.embeddingModel.trim() !== '')
}

function needsDownload(model: LocalModelSummary): boolean {
  return model.status !== 'ready' && model.status !== 'downloading' && model.status !== 'validating'
}

function hasPublishedContent(doc: KnowledgeDocument): boolean {
  return doc.chunkCount > 0 || doc.reindexPrior === 'empty' || hasCompletedEmptyIndex(doc)
}

class ReplacementEmbeddingError extends Error {}

/** A chunkless document worth reindexing: interrupted work, not a completed empty index or a terminal parse failure. */
export function isDamageCandidate(document: KnowledgeDocument | DocumentHeader): boolean {
  if (document.sourceType === 'directory' || document.errorCode === 'parse_failed') return false
  if (document.incomplete === true) return true
  if (document.chunkCount > 0) return false
  // Completed-empty documents are marked incomplete:false; terminal embedding
  // failures carry an error. Legacy chunkless documents with surviving text
  // have neither and still need one rebuild.
  return document.incomplete !== false
    && document.embeddingError === undefined
    && document.errorCode === undefined
    && ('hasNonemptyText' in document ? document.hasNonemptyText : (document.rawText ?? '').trim() !== '')
}

export class KnowledgeService extends Service {
  readonly [nativeOwner]: NativeOwner = new Map()
  static inject = ['webServer']
  readonly chatPresence = new ChatPresence()
  static Config = Config

  private readonly baseConfig: Config
  private store: Store | undefined
  /** Set when the durable backend exists but could not be opened, so every
   *  store-backed call can report the real reason instead of an empty library. */
  private storageError: Error | undefined
  private readonly storeReady: Promise<void>
  private resolveStore: () => void = () => {}
  private readonly jobs = new Map<string, BackgroundJob>()
  /** Bases whose delete has begun. A boot-resumed import must not start (or
   *  queue) after this is set; the eventual delete would otherwise wait behind
   *  hours of work it is about to discard. */
  private readonly deletingBases = new Set<string>()
  /** One durable intent file per in-flight directory import (flat or tree). */
  /** Keep live Kerberos credentials out of durable jobs and public progress. */
  private readonly directoryBinding = new AsyncLocalStorage<DirectoryBinding>()
  private readonly sourceAdmin = new AsyncLocalStorage<SessionUser>()
  private readonly sourceActor = new AsyncLocalStorage<SessionUser>()
  private readonly delegatedEpochs = new Map<string, AbortController>()
  private readonly snapshotEvidence = new WeakMap<PathSnapshot, SourceEvidence & { actor: SessionUser; baseId: string; path: string; hash: string }>()
  private readonly snapshotLifetime = new WeakMap<PathSnapshot, AbortSignal>()
  private readonly deferredDocuments = new Map<string, string>()
  // A sign-in may arrive during the document pass, before the saved plans
  // have even been listed. Both phases share revisions until boot settles.
  private startupRevisions?: Map<string, string>
  // The folder job is admitted only after interrupted documents recover.
  private recoveringBaseId?: string
  private readonly waitingForSignIn = new Map<string, { account: string; status: BackgroundJob }>()
  private resumePass: Promise<void> = Promise.resolve()
  private readonly resumeStore: DirectoryImportResumeStore
  /** Startup recovery may still be listing records when the first HTTP
   * import starts. Never adopt a live job as a crashed one on this boot. */
  private newJobsDuringRecovery: Set<string> | undefined = new Set()
  private readonly rebuildingBases = new Set<KnowledgeBase>()
  private readonly replacing = new Map<string, string>()
  private readonly indexing = new Map<string, IndexingTask>()
  private startIndexingTask(id: string, task: IndexingTask) {
    this.citationBackfill.foreground()
    this.indexing.set(id, task)
  }
  /**
   * Progress values that linger after a job exits (Cherry's 60s TTL), so the
   * list keeps showing the final percentage until the poll observes the
   * terminal status instead of blanking mid-frame. Purely a display aid —
   * every guard still consults {@link indexing}, never this map.
   */
  private readonly progressLinger = new Map<string, { baseId: string; title: string; phase: IndexingPhase; progress: number; expireAt: number }>()
  private readonly indexingFailures = new Map<string, IndexingFailure>()
  // Cherry Studio parity: per-base worker pool (Cherry's knowledge jobs run at
  // defaultConcurrency 5 on a per-base queue). Rows are created up front and
  // flip status as the queued parse+ingest tasks run in the background.
  private readonly activeSearches = new Set<Promise<unknown>>()
  private readonly storageTasks = new Set<Promise<unknown>>()
  private readonly ingestQueues = new Map<string, { pending: Array<() => Promise<void>>; running: number }>()
  // Per-base write chain guarding dedup-check + first persist (read-then-write),
  // so two concurrent imports of identical content cannot both pass the check.
  private readonly baseWriteChains = new Map<string, Promise<unknown>>()
  /**
   * Service-level actual-storage ledger per account. A per-job reservation is
   * only a view over this entry, so two directory jobs (or an upload racing a
   * path import) share one running total and one commit lock instead of each
   * seeding from the same `usageOverview` snapshot.
   */
  private readonly storageQuotaLedgers = new Map<string, StorageQuotaLedger>()
  /** Resolve a reservation handle back to its ledger (including callers that
   *  hand-build an {@link ImportQuota}); WeakMap keeps handles off the entry. */
  private readonly storageQuotaHandles = new WeakMap<ImportQuota, StorageQuotaLedger>()
  // Each scan has one retry checkpoint, even when a changed document
  // belongs to a different storage account from the operator.
  private readonly quotaRecovery = new AsyncLocalStorage<{ block?: ResumeRecord['quotaBlock'] }>()
  private readonly localEmbeddingBatchLimits = new Map<string, number>()
  private readonly directorySyncChains = new Map<string, Promise<unknown>>()
  /** Serialize manual/scheduled SharePoint delta runs per base. */
  private readonly sharePointSyncChains = new Map<string, Promise<unknown>>()
  private readonly directoryScans = new Map<string, DirectoryScan>()
  /**
   * File-row ceiling for one tree sync and its pre-scan. Instance state (not a
   * module constant read at the call site) so a test can lower it instead of
   * materialising 60,000 files; production keeps {@link DIRECTORY_MAX_FILES}.
   */
  private directoryMaxFiles = DIRECTORY_MAX_FILES
  private readonly shutdown = new AbortController()
  /** Preserve processor checkpoints through nested reparses and queued file
   * work on every automatic recovery path, including renewed AD sessions. */
  private readonly reindexContext = new AsyncLocalStorage<{
    slots?: Capacity
    started?: (id: string) => void
    recovered?: ReadonlyMap<string, string>
  }>()
  private readonly recovery = new AsyncLocalStorage<true>()
  get serviceSignal(): AbortSignal { return this.shutdown.signal }
  /** Manual and scheduled refreshes of the same snapshot share one writer. */
  private readonly urlTasks = new Map<string, Promise<UrlTaskResult>>()
  private readonly directorySyncScheduler = new DirectorySyncScheduler(
    (id, current) => this.recovery.run(true, async () => {
      while (this.processingGate.paused && current()) await this.processingGate.wait(this.requireStore().getDocument(id)?.baseId)
      if (current()) await this.reindexDocument(id, { scheduleCurrent: current })
    }),
    (id, error) => this.ctx.logger.warn(`knowledge: scheduled directory sync ${id} failed: ${error instanceof Error ? error.message : String(error)}`),
  )
  /** Chunk ids a model explicitly dropped from its retrieval context, per agent. */
  private readonly omittedChunks = new Map<string, Set<string>>()
  /** View-time PDF page caches; ingestion never touches these. */
  private readonly citationTextSources = new Map<string, { at: number; header: DocumentHeader; text: string; approximate?: true; revision: string }>()
  private readonly citationLines = new Map<string, CitationLineIndex>()
  private readonly citationPageTexts = new Map<string, { at: number; page: PdfPageText & { pageCount: number } }>()
  private readonly citationPageImages = new Map<string, { at: number; image: PdfPageImage }>()
  private readonly pdfViewWorkers = new PdfViewWorkers()
  private readonly citationTextBatches = new SharedResources<Array<(PdfPageText & { pageCount: number }) | undefined>>()
  private readonly citationImagePending = new SharedResources<PdfPageImage | undefined>()
  // Cache the recognized page, not a chunk-specific highlight: two chunks on
  // the same scanned page must not inherit each other's boxes.
  private readonly citationOcr = new Map<string, { at: number; page: OcrPage }>()
  private readonly citationRuntime = new CitationOcrRuntime()
  private readonly citationOcrPending = new SharedResources<OcrPage | undefined>()
  private readonly citationBackfill = new CitationBackfill()
  private readonly citationScans = new Capacity(2, 8, () => new PdfViewBusyError())
  private readonly downloadSlots = new Capacity(4, 24, () => new AuthError(503, 'busy', 'All original downloads are busy. Retry shortly.'))
  private readonly downloadBytes = new Capacity(128 * 1024 * 1024)
  private readonly rawReadSlots = new Capacity(2, 32)
  // A parked background parse may still own its input. Opening an already
  // published PDF has its own bounded byte admission and never needs Resume.
  private readonly citationReadBytes = new Capacity(sourceBufferBudget.limit)
  private readonly citationSources = new SharedResources<{ bytes: Uint8Array; pageCount: number } | 'count_failed' | undefined>()
  private readonly recentCitationSources = new Map<string, { at: number; bytes: Uint8Array; pageCount: number }>()

  private readonly searchEngine = new KnowledgeSearch(
    () => this.requireStore(),
    baseId => this.getConfigFor(baseId),
    message => this.warn(message),
    config => this.runtimeFor(config),
    active => this.setEmbeddingSearchActive(active),
    (config, signal) => this.prepareEncoder(config, false, signal),
  )
  private artifacts = new ArtifactRepository()
  private readonly processingQueue = new ProcessingQueue()
  private readonly processingProgress = new Map<string, ProcessingProgress>()
  private readonly processingControllers = new Map<string, AbortController>()
  private readonly processingGate = new ProcessingGate(this.shutdown.signal, this.deletingBases)
  private mainGpuAllowed = true
  /** The teardown effect is registered once; resumed pools reuse it. */
  private localEmbeddingEffectRegistered = false
  /** Authentication/session authority for the HTTP panel. */
  private readonly authService: AuthService
  /** Per-user document permission decisions for AD retrieval. */
  private readonly access: AccessController
  readonly oneDrive: OneDriveConnector
  /** Managed OvisOCR3 installer (single-flight, cancellable background task). */
  private readonly ocr3Installer: Ocr3Installer
  private readonly originalCache = new OriginalCache(join(dshHome(), 'cache', 'kb-originals'))

  constructor(ctx: Context, config: Config) {
    super(ctx, 'knowledge')
    this.baseConfig = config
    this.resumeStore = new DirectoryImportResumeStore({
      home: dshHome(),
      chunkStorePath: resolveChunkStorePath(config.chunkStorePath),
    }, message => ctx.logger.warn(`knowledge: ${message}`))
    this.authService = new AuthService({
      store: () => this.store,
      config: () => this.baseConfig,
      logger: ctx.logger,
    })
    this.oneDrive = new OneDriveConnector({
      bind: async (user, fingerprint, name, signal) => {
        const store = this.requireStore()
        const existing = store.listBases().find(base => base.config?.ownerId === user.id && base.config.sharepoint?.delegated === fingerprint)
        signal.throwIfAborted()
        if (existing) return { baseId: existing.id, sourceId: existing.config!.sharepoint!.driveId }
        if (!store.raw) throw new ConflictError('OneDrive import requires a persistent original store.')
        const sourceId = delegatedSourceId()
        const base = await this.createBase({ name, config: { ownerId: user.id, shared: false,
          sharepoint: { target: 'Private OneDrive folder', oneDrive: true, driveId: sourceId, delegated: fingerprint } } })
        return { baseId: base.id, sourceId }
      },
      open: (baseId, sourceId) => {
        const store = this.requireStore()
        if (store.getBase(baseId)?.config?.sharepoint?.delegated === undefined) throw new NotFoundError('OneDrive base not found')
        const host = this.sharePointHost(baseId, sourceId)
        return { rows: documentHeaders(store, baseId).filter(row => row.sharePointDriveId === sourceId),
          healthy: async (doc, signal) => !!doc.rawFilePath && !!doc.sourceHash && !doc.sharePointWithheld
            && this.hasCurrentIndex(doc) && await this.savedSourceDigest(doc, signal) === doc.sourceHash,
          ingest: host.ingest, remove: host.remove, restrict: host.restrict! }
      },
    }, this.shutdown.signal)
    this.access = new AccessController({
      store: () => this.requireStore(),
      authMode: () => this.authMode,
      ad: () => this.authService.backend,
      delegatedFile: (user, row, signal) => this.oneDrive.allowsFile(user, row, signal),
    })
    withNativeOwner(this[nativeOwner], () => setConfiguredOcr3Root(config.ocrInstallDir))
    this.ocr3Installer = new Ocr3Installer({
      root: () => this.ocrInstallRoot(),
      beginChange: () => withNativeOwner(this[nativeOwner], beginOvisChange),
      onInstalled: () => {
        withNativeOwner(this[nativeOwner], resetOvisInstallCache)
        // Installing or removing the managed OCR pipeline can change which
        // native OCR tools are usable (the installer owns a private Python
        // environment; an operator may also provision system tesseract next to
        // it). Drop both short-lived tesseract probes instead of letting the
        // 60-second cache keep reporting the pre-install state.
        resetTesseractCaches()
      },
    })
    this.storeReady = new Promise<void>(resolve => { this.resolveStore = resolve })
    ctx.effect(() => ctx.webServer.register(knowledgeRoute(this)), 'knowledge: /knowledge route')
  }

  get auth(): AuthService { return this.authService }

  isDelegatedOneDriveBase(baseId: string): boolean {
    return this.requireStore().getBase(baseId)?.config?.sharepoint?.delegated !== undefined
  }

  syncOneDrive(user: SessionUser, signal: AbortSignal) {
    this.assertProcessingActive()
    return this.trackStorage(() => this.oneDrive.sync(user, signal))
  }

  /** Deployment authentication mode; never changed by browser settings. */
  get authMode(): AuthMode { return this.baseConfig.authMode ?? 'none' }

  /** Per-user ACL ordering (`postfilter` by default). */

  /** Run the AD backend/policy bootstrap once the store is available. */
  private async initializeAuth(): Promise<void> {
    try {
      await this.authService.initialize()
    } catch (error) {
      this.ctx.logger.error(`knowledge: authentication initialization failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  authStatus(req: { headers: { cookie?: string } }): AuthStatus {
    return this.authService.authStatus(req)
  }

  requirePermission(req: { headers: { cookie?: string } }, permission: Permission): SessionUser {
    return this.authService.requirePermission(req, permission)
  }

  async login(username: string, password: string, peer?: string) {
    const result = await this.authService.login(username, password, peer)
    if ([...this.waitingForSignIn.values()].some(job => job.account === result.user.id)
      || [...this.deferredDocuments.values()].includes(result.user.id)) {
      this.runBackground('authenticated import recovery', this.queueResumePass(result.user.id))
    }
    return result
  }

  logout(token: string | undefined) {
    return this.authService.logout(token)
  }

  bootstrapSetupToken(): string | undefined {
    return this.authService.bootstrapToken()
  }

  setAdminPassword(password: string, actor?: SessionUser, setupToken?: string) {
    return this.authService.setAdminPassword(password, actor, setupToken)
  }

  createSessionFor(user: SessionUser, maxAgeSeconds: number) {
    return this.authService.createSession(user, maxAgeSeconds)
  }

  userForToken(token: string | undefined): SessionUser | undefined {
    return this.authService.userForToken(token)
  }

  sessionTokenFromRequest(req: { headers: { cookie?: string } }): string | undefined {
    return authSession.tokenFromCookie(req.headers.cookie)
  }

  /** Route local embeddings through the Intel iGPU (or the multi-lane pool). */
  private localEmbedder: IgpuEmbedder | MultiLaneEmbedder | undefined
  private hardwareOcrActive = false
  private hardwareOcrAllocation: OcrAllocation = 'cold'
  private benchmarkProof?: string

  benchmarkIdentity() {
    if (!this.benchmarkProof || this.authMode !== 'none') return undefined
    const runtime = this.runtimeFor(this.getConfig())
    return { proof: this.benchmarkProof, commonModelDigest: runtime?.sharedIdentity,
      encoder: embeddingKey(this.getConfig(), runtime), node: process.versions.node }
  }

  private binding?: EmbeddingRuntime
  // The expected encoder survives failed stops and retries. No identity
  // means the paused service was already on its CPU fallback.
  private pausedAcceleration?: { identity?: string }
  private readonly encoderClaims = new Map<string, { width: number; users: number }>()

  private readonly cpuBindings = new Map<string, EmbeddingRuntime>()
  private readonly openingCpu = new SharedResources<EmbeddingRuntime | undefined>()

  private acceleratorFor(config: KnowledgeConfig): EmbeddingRuntime | undefined {
    if (config.embeddingProvider !== 'local' || (config.embeddingModel.trim() || DEFAULT_LOCAL_MODEL) !== DEFAULT_LOCAL_MODEL) return undefined
    return this.binding?.settings === runtimeSettings(config) ? this.binding : undefined
  }

  private runtimeFor(config: KnowledgeConfig): EmbeddingRuntime | undefined {
    if (config.embeddingProvider !== 'local') return undefined
    return this.acceleratorFor(config) ?? this.cpuBindings.get(cpuModelLocation(config).root)
  }

  private async prepareCpu(config: KnowledgeConfig, install: boolean, signal?: AbortSignal): Promise<EmbeddingRuntime | undefined> {
    const { root, model, cache } = cpuModelLocation(config)
    const cached = this.cpuBindings.get(root)
    if (cached?.unchanged()) return cached
    return this.openingCpu.run(root + (install ? ':install' : ':inspect'), signal, async owner => {
      let identity = await fingerprintRuntime(config, [root, join(root, 'onnx')], true, owner)
      if (!identity && install) {
        owner.throwIfAborted()
        this.assertCacheAvailable()
        await loadLocalModel(model)
        owner.throwIfAborted()
        identity = await fingerprintRuntime(config, [root, join(root, 'onnx')], true, owner)
      }
      if (!identity) { this.cpuBindings.delete(root); return undefined }
      const source = { cacheDir: cache, revision: identity.identity }
      const runtime: EmbeddingRuntime = { ...identity, embed: (texts, priority, cancel) => priority === 'query'
        ? embedQueryTexts(model, texts, source, cancel) : embedLocal(model, texts, cancel, source) }
      this.cpuBindings.set(root, runtime)
      return runtime
    })
  }

  private async prepareEncoder(config: KnowledgeConfig, install: boolean, signal?: AbortSignal) {
    if (config.embeddingProvider !== 'local') return
    return this.acceleratorFor(config) ?? this.prepareCpu(config, install, signal)
  }

  embeddingStatus(): {
    configured: string
    layout: string
    backend: string
    modelDir?: string
    device?: string
    lastDevice?: string
    lanes?: readonly MultiLaneLaneStatus[]
    mainGpuAllowed?: boolean
    texts?: number
    throughput?: number
  } {
    const config = this.getConfig()
    const configured = config.localEmbeddingDevice ?? 'auto'
    const layout = config.localEmbeddingLanes ?? 'auto'
    const backend = this.processingGate.paused ? 'paused'
      : config.embeddingProvider !== 'local' ? config.embeddingProvider
        : this.localEmbedder instanceof MultiLaneEmbedder ? 'pool' : this.localEmbedder ? 'openvino' : 'onnx'
    return { ...this.localEmbedder?.status(), configured, layout, backend }
  }

  /** Operator-visible state for the global processing pause. Reads/searches
   *  stay available while paused; this describes what is stopped. */
  get processingSignal(): AbortSignal { return this.processingGate.signal }

  private processingPhase: ProcessingState['phase'] = 'running'

  private processingState(): ProcessingState {
    return { paused: this.processingGate.paused, phase: this.processingPhase }
  }

  processingStatus(): ProcessingStatus {
    const jobs = [...this.jobs.values()]
    return {
      ...this.processingState(),
      ...(this.exporting && { exporting: { ...this.exporting.progress } }),
      ...(this.processingGate.pausedAt !== undefined ? { pausedAt: this.processingGate.pausedAt } : {}),
      waitingForSignIn: { jobs: this.waitingForSignIn.size, documents: this.deferredDocuments.size },
      active: {
        imports: jobs.filter(job => job.kind === 'directory' && !job.done && !job.cancelled).length,
        reindexes: jobs.filter(job => job.kind === 'reindex' && !job.done && !job.cancelled).length,
        documents: this.indexing.size,
      },
      embedding: {
        configured: this.getConfig().localEmbeddingDevice ?? 'auto',
        workers: this.localEmbedder !== undefined,
        lanes: this.embeddingStatus().lanes?.map(lane => ({
          device: lane.device, backend: lane.backend, enabled: lane.enabled,
          completed: lane.completed, pending: lane.pending, paused: lane.blockedReason !== undefined, qualified: lane.qualified,
          ...(lane.blockedReason !== undefined ? { reason: lane.blockedReason }
            : lane.lastError !== undefined ? { reason: safeIndexingErrorMessage(lane.lastError).slice(0, 320) } : {}),
        })),
      },
    }
  }

  private async releaseProcessing(): Promise<boolean> {
    this.processingPhase = 'draining'
    try {
      const disposed = await this.drainProcessing()
      this.processingPhase = 'released'
      return disposed
    } catch (error) {
      this.processingPhase = 'stop_failed'
      throw error
    }
  }

  private async drainProcessing(): Promise<boolean> {
    await this.citationBackfill.stop()
    for (const { model, jobId } of this.activeOllamaPulls()) this.cancelOllamaPull(model, jobId)
    // Admission is already closed. A transaction validating its stored vectors
    // must finish before its encoder is retired.
    await Promise.allSettled([...this.activePublications])
    const results = await Promise.allSettled([
      this.disposeLocalEmbeddingWorkers(),
      disposeLocalModelWorker(), disposeLocalRerankProcess(), disposeOcrWorker(), disposeOvis(),
      disposePdfParseWorker(), this.mineruDeployment.pause(), this.ocr3Installer.dispose(),
      this.citationRuntime.drain(), Promise.allSettled([...this.pullTasks]), this.processingGate.drainParsers(), this.store?.drainCheckpoint?.(),
    ] as const)
    for (const result of results) if (result.status === 'rejected') throw result.reason
    return results[0].status === 'fulfilled' && results[0].value
  }

  /** A failed shutdown blocks admission, but must remain retryable. */
  pauseAllProcessing() {
    if (this.exporting) return Promise.reject(new ConflictError('Wait for the knowledge base export to finish.'))
    return this.processingGate.change(() => this.pauseLocked())
  }

  private async pauseLocked() {
    if (!this.processingGate.paused) {
      this.pausedAcceleration = { identity: this.binding?.identity }
      this.processingGate.pause()
    }
    const disposedEmbedder = this.processingPhase === 'released' ? false : await this.releaseProcessing()
    this.ctx.logger.info('knowledge: processing paused and inference workers released')
    return { paused: true, disposedEmbedder }
  }

  resumeAllProcessing() {
    if (this.exporting) return Promise.reject(new ConflictError('Wait for the knowledge base export to finish.'))
    return this.processingGate.change(() => this.resumeLocked())
  }

  private async resumeLocked() {
    if (this.processingGate.paused) {
      this.shutdown.signal.throwIfAborted()
      if (this.processingPhase !== 'released') await this.releaseProcessing()
      this.processingPhase = 'resuming'
      try {
        await this.restoreCpuBindings()
        await this.mineruDeployment.resume()
        this.shutdown.signal.throwIfAborted()
        await this.configureLocalEmbedding()
        this.shutdown.signal.throwIfAborted()
      } catch (error) {
        await this.releaseProcessing()
        throw error
      }
      const now = Date.now()
      const since = this.processingGate.pausedAt ?? now
      for (const job of this.jobs.values()) {
        if (!job.done) job.pausedMs = (job.pausedMs ?? 0) + Math.max(0, now - Math.max(job.attemptStartedAt ?? job.startedAt, since))
      }
      this.processingPhase = 'running'
      this.pausedAcceleration = undefined
      this.processingGate.resume()
      this.ctx.logger.info('knowledge: processing resumed')
    }
    return { paused: false, embedderRestored: this.localEmbedder !== undefined }
  }

  private exporting?: { exportId: string; baseId: string; controller: AbortController; progress: { done: number; total: number; cancellable: boolean } }

  private async authorizeExport(baseId: string, actor: SessionUser | undefined, signal: AbortSignal, headers: readonly DocumentHeader[]) {
    signal.throwIfAborted()
    if (this.requireStore().getBase(baseId)?.config?.sharepoint?.delegated) {
      throw new AuthError(403, 'forbidden', 'Export is unavailable for delegated OneDrive bases.')
    }
    if ((this.authMode !== 'none' && (!actor || !actor.permissions.includes('settings') || !actor.permissions.includes('read')
      || !this.authService.sessionActive(actor))) || !await this.canAccessBase(actor, baseId, signal, true)
      || (await this.access.allowedRows(actor, headers, signal, true)).size !== headers.length) {
      throw new AuthError(403, 'forbidden', 'Export requires administrator access and permission to read every document.')
    }
  }

  async estimateBaseExport(baseId: string, actor: SessionUser, signal: AbortSignal) {
    const store = this.requireStore()
    const headers = documentHeaders(store, baseId)
    await this.authorizeExport(baseId, actor, signal, headers)
    const stats = store.chunkStats([baseId])
    let bytes = 2048 + stats.count * (384 + 4 * (stats.dimensions ?? 0))
    for (let i = 0; i < headers.length; i += 16) {
      signal.throwIfAborted()
      const batch = await Promise.all(headers.slice(i, i + 16).map(async row => {
        const raw = row.rawFilePath && !row.externalOriginal ? row.fileSize ?? await store.raw?.size(row.rawFilePath) ?? 0 : 0
        return raw + 2048 + row.charCount * (row.processing ? 4 : 2)
      }))
      for (const size of batch) bytes += size
    }
    return { bytes, external: headers.filter(row => row.externalOriginal).length }
  }

  cancelBaseExport(baseId: string, exportId: unknown) {
    const job = this.exporting
    if (!job || job.baseId !== baseId || exportId !== job.exportId || !job.progress.cancellable) return { cancelled: false }
    job.progress.cancellable = false
    job.controller.abort(new ExportCancelledError())
    return { cancelled: true }
  }

  async exportBase(baseId: string, destination: string, actor?: SessionUser, request?: AbortSignal, exportId: string = crypto.randomUUID()) {
    const store = this.requireStore()
    if (!store.getBase(baseId)) throw new NotFoundError('knowledge base not found')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.shutdown.signal, ...(request ? [request] : [])])
    const progress = { done: 0, total: 0, cancellable: true }
    if (this.exporting) throw new ConflictError('Another knowledge base is already being exported.')
    if (!/^[a-zA-Z0-9_-]{16,80}$/.test(exportId)) throw new InvalidRequestError('Invalid export ID')
    this.exporting = { baseId, controller, progress, exportId }
    let resumeFailed = false
    try {
      return await this.trackStorage(async () => {
        await this.authorizeExport(baseId, actor, signal, documentHeaders(store, baseId))
        const directory = await exportDirectory(destination)
        return this.processingGate.change(async () => {
          signal.throwIfAborted()
          const resume = !this.processingGate.paused
          let result: Awaited<ReturnType<typeof exportSnapshot>> | undefined
          try {
            await this.pauseLocked()
            result = await this.withBaseWriteLock(baseId, async () => {
              const base = store.getBase(baseId)
              if (!base) throw new NotFoundError('knowledge base not found')
              return exportSnapshot(store, this.artifacts, base, directory, signal,
                headers => this.authorizeExport(baseId, actor, signal, headers), progress)
            })
          } finally {
            progress.cancellable = false
            if (resume && this.processingGate.paused && !this.shutdown.signal.aborted) {
              try { await this.resumeLocked() } catch (error) {
                this.ctx.logger.warn('knowledge: automatic resume after export failed')
                resumeFailed = true
                if (!result) throw error
              }
            }
          }
          if (result.cleanupPending) this.ctx.logger.warn('knowledge: export saved but temporary file cleanup is pending')
          return { ...result, resumeFailed }
        })
      })
    } catch (error) {
      if (controller.signal.aborted && !resumeFailed && this.processingPhase !== 'stop_failed') throw controller.signal.reason
      throw error
    } finally { this.exporting = undefined }
  }

  assertProcessingActive(): void {
    if (this.processingGate.paused) throw new ProcessingPausedError()
  }

  /**
   * Park or resume the discrete-GPU (GPU.1) embedding lane. OCR and
   * interactive models can call this around their own GPU work. Parking
   * interrupts a running batch and requeues its texts for available lanes.
   * Returns `supported: false` when the pool is disabled or a single explicit
   * device mode is active.
   */
  setEmbeddingMainGpuAllowed(allowed: boolean): { allowed: boolean; supported: boolean } {
    if (!(this.localEmbedder instanceof MultiLaneEmbedder) || !this.localEmbedder.hasMainGpu) return { allowed: false, supported: false }
    this.mainGpuAllowed = allowed
    this.localEmbedder.setMainGpuAllowed(allowed)
    return { allowed, supported: true }
  }

  /** A cold OCR engine has priority when allocating its weights and cache. */
  setEmbeddingOcrActive(active: boolean, allocation: OcrAllocation = 'cold') {
    if (this.localEmbedder instanceof MultiLaneEmbedder) return this.localEmbedder.setOcrActive(active, allocation)
  }

  // Local query encoding and reranking can outlive a pool. Hold one
  // CPU reservation on the current pool until the last search leaves.
  private activeLocalSearches = 0
  private setEmbeddingSearchActive(active: boolean): void {
    const wasActive = this.activeLocalSearches > 0
    this.activeLocalSearches = Math.max(0, this.activeLocalSearches + (active ? 1 : -1))
    if (wasActive !== (this.activeLocalSearches > 0) && this.localEmbedder instanceof MultiLaneEmbedder) {
      this.localEmbedder.setSearchActive(active)
    }
  }

  // The host reports idle once per agent turn, including turns that dispatch
  // several model requests. The HTTP active flag has the same level semantics.
  private readonly activeInteractiveAgents = new Set<string>()
  private activeToolWrites = 0

  async withToolWrite<T>(work: () => Promise<T>): Promise<T> {
    this.activeToolWrites++
    try {
      if (this.localEmbedder instanceof MultiLaneEmbedder) this.localEmbedder.setToolWriteActive(true)
      return await work()
    } finally {
      if (--this.activeToolWrites === 0 && this.localEmbedder instanceof MultiLaneEmbedder) {
        this.localEmbedder.setToolWriteActive(false)
      }
    }
  }

  // Provider selection can resolve after idle, disposal or reuse of an
  // agent ID. Only callbacks from the current turn may park new workers.
  private readonly providerTurns = new Map<string, { pending: number }>()

  private async selectInteractiveProvider<T extends { provider?: string } | undefined>(id: string, next: () => Promise<T>): Promise<T> {
    const turn = this.providerTurns.get(id) ?? { pending: 0 }
    this.providerTurns.set(id, turn)
    turn.pending++
    try {
      const selected = await next()
      if (this.providerTurns.get(id) === turn && !this.shutdown.signal.aborted && shouldPreemptForProvider(selected?.provider)) {
        this.beginInteractiveEmbedding(id)
      }
      return selected
    } finally {
      if (--turn.pending === 0 && this.providerTurns.get(id) === turn) this.providerTurns.delete(id)
    }
  }

  beginInteractiveEmbedding(agentId = 'service'): { paused: boolean } {
    this.citationBackfill.foreground()
    // Remember turns already in progress when a pool binds or is replaced.
    if (!this.activeInteractiveAgents.size && this.localEmbedder instanceof MultiLaneEmbedder) this.localEmbedder.preemptForInteractive()
    this.activeInteractiveAgents.add(agentId)
    return { paused: this.processingGate.paused || this.localEmbedder instanceof MultiLaneEmbedder }
  }

  endInteractiveEmbedding(agentId = 'service'): { resumed: boolean } {
    this.providerTurns.delete(agentId)
    if (!this.activeInteractiveAgents.delete(agentId)) return { resumed: false }
    if (this.activeInteractiveAgents.size > 0 || !(this.localEmbedder instanceof MultiLaneEmbedder)) return { resumed: false }
    this.localEmbedder.resumeAfterInteractive()
    return { resumed: true }
  }

  /** Release the current accelerator pool (if any); safe to call repeatedly. */
  private async disposeLocalEmbeddingWorkers(): Promise<boolean> {
    const embedder = this.localEmbedder
    if (embedder === undefined) return false
    try {
      await embedder.dispose()
      if (this.localEmbedder === embedder) this.localEmbedder = undefined
    } catch (error) {
      this.ctx.logger.warn(`knowledge: could not dispose the local embedding pool: ${error instanceof Error ? error.message : String(error)}`)
      throw error
    }
    return true
  }

  /** Pin only active batches. Idle models and completed probes can be
   * removed without blocking unrelated work. Reopen without downloading. */
  private async restoreCpuBindings(): Promise<void> {
    const checked = new Set<string>()
    for (const task of this.indexing.values()) {
      const pin = task.cpu
      if (!pin || task.controller?.signal.aborted) continue
      const key = JSON.stringify([pin.cache, pin.model, pin.identity])
      if (checked.has(key)) continue
      const runtime = await this.prepareCpu({ ...this.getConfig(), embeddingProvider: 'local',
        localModelCacheDir: pin.cache, embeddingModel: pin.model }, false, this.shutdown.signal)
      if (runtime?.identity !== pin.identity) {
        throw new ConflictError('The paused embedding encoder is missing or changed. Restore the original CPU model and tokenizer before resuming.')
      }
      checked.add(key)
    }
  }

  private async configureLocalEmbedding(): Promise<void> {
    const config = this.getConfig()
    const expected = this.pausedAcceleration
    // Do not switch from CPU to a newly installed accelerator underneath
    // a paused batch, or clear a binding when its managed files vanish.
    const prepared = expected && !expected.identity ? undefined : await this.prepareAcceleration(config)
    if (expected && expected.identity !== prepared?.identity.identity) {
      throw new ConflictError('The paused embedding encoder is missing or changed. Restore the original model, tokenizer and interpreter before resuming.')
    }
    await this.bindAcceleration(prepared)
  }

  /** No workers are started during validation. Keep the live pool intact if
   * any model artifact is unreadable or changes during the inventory. */
  private async prepareAcceleration(config: KnowledgeConfig) {
    if (config.embeddingProvider !== 'local' || (config.embeddingModel.trim() || DEFAULT_LOCAL_MODEL) !== DEFAULT_LOCAL_MODEL || config.localEmbeddingDevice === 'cpu' || config.localEmbeddingDevice === undefined) {
      return
    }
    // Host profiles and old persisted settings can bypass the edit path.
    // Reject an empty pool before it can suppress startup CPU provisioning.
    if (config.localEmbeddingDevice === 'auto') validateLaneSelection(config)
    const modelDir = resolveIgpuModelDir(config.ovModelDir ?? '')
    if (modelDir === undefined) {
      this.ctx.logger.warn('knowledge: local OpenVINO embeddings requested but no model was found (set ovModelDir or place one under <DSH_HOME>/storages/knowledge-igpu/model); using CPU')
      return
    }
    if (config.ovPython && config.ovPython !== this.baseConfig.ovPython) throw new Error('Configure ovPython in the host profile')
    const python = resolveIgpuPython(config.ovPython ?? '')
    if (python === '') {
      this.ctx.logger.warn('knowledge: local OpenVINO embeddings requested but no trusted Python interpreter was found (set ovPython or run scripts/setup-local-embeddings.sh); using CPU')
      return
    }
    const workerPath = defaultIgpuWorkerPath()
    const lanes = (config.localEmbeddingLanes ?? 'auto').trim()
    const multi = config.localEmbeddingDevice === 'auto' && lanes !== ''
    const cuda = multi && config.localEmbeddingMainGpu !== false ? cudaRuntime(workerPath) : undefined
    const embedder = multi
      ? new MultiLaneEmbedder({
          python,
          modelDir,
          workerPath,
          lanes,
          cpuInstances: config.localEmbeddingCpuInstances,
          cpuThreads: config.localEmbeddingCpuThreads ?? 4,
          cpuReserve: config.localEmbeddingCpuReserve ?? 4,
          mainGpu: config.localEmbeddingMainGpu !== false,
          cuda,
          mainGpuMinFreeMiB: config.localEmbeddingMainGpuMinFreeMiB ?? 2048,
          releaseIdleOcr: ocrIdleMs() === 0 ? undefined
            : needed => withNativeOwner(this[nativeOwner], () => releaseIdleOvisForEmbedding(needed)),
          device: 'auto',
          logger: this.ctx.logger,
        })
      : new IgpuEmbedder({
          python,
          modelDir,
          workerPath,
          device: config.localEmbeddingDevice,
        })
    // The pool resolves the layout once. Only a configured main lane can
    // load CUDA weights or an alternative INT8 IR, including after standby.
    const roots = new Set([modelDir])
    const main = embedder instanceof MultiLaneEmbedder && embedder.hasMainGpu
    if (main) {
      roots.add(modelDir + '-int8').add(join(dirname(modelDir), 'model-int8'))
      if (cuda) roots.add(cuda.modelDir)
    }
    const identity = await fingerprintRuntime(config, [...roots], false, this.shutdown.signal, main ? cuda?.modelDir : undefined)
    if (!identity) throw new Error('Missing local accelerator model')
    this.shutdown.signal.throwIfAborted()
    return { embedder, identity, multi, lanes, device: config.localEmbeddingDevice }
  }

  private async bindAcceleration(
    prepared: Awaited<ReturnType<KnowledgeService['prepareAcceleration']>>,
    commit?: () => Promise<void>,
  ): Promise<void> {
    if (prepared?.identity.legacyIdentity && this.store) {
      const { identity } = prepared
      const prefix = `local:${DEFAULT_LOCAL_MODEL}@`
      await this.store.migrateEncoderTag(prefix + identity.legacyIdentity, prefix + identity.identity)
    }
    // Resume can construct a fresh pool after a pause disposed the previous
    // one, so replace any surviving pool instead of leaking its children.
    const previous = this.localEmbedder
    // Keep the old settings durable until migration and shutdown succeed.
    // If the write fails, recreate the old pool. A disposed pool cannot be reused.
    try {
      if (previous && previous !== prepared?.embedder) await this.disposeLocalEmbeddingWorkers()
      await commit?.()
    } catch (error) {
      if (commit && previous && this.binding) {
        const restore = await this.prepareAcceleration(this.getConfig())
        if (restore?.identity.identity === this.binding.identity) await this.bindAcceleration(restore)
      }
      throw error
    }
    if (!prepared) {
      this.binding = undefined
      return
    }
    const { embedder, identity, multi, lanes, device } = prepared
    this.localEmbedder = embedder
    if (embedder instanceof MultiLaneEmbedder) {
      embedder.setMainGpuAllowed(this.mainGpuAllowed)
      if (previous !== embedder && this.activeLocalSearches > 0) embedder.setSearchActive(true)
      embedder.setOcrActive(this.hardwareOcrActive, this.hardwareOcrAllocation)
      if (this.activeToolWrites > 0) embedder.setToolWriteActive(true)
      if (this.activeInteractiveAgents.size > 0) embedder.preemptForInteractive()
    }
    this.binding = {
      ...identity,
      embed: (texts, priority, signal) => embedder instanceof MultiLaneEmbedder
        ? embedder.embed(texts, priority, signal) : embedder.embed(texts, signal),
    }
    if (!this.localEmbeddingEffectRegistered) {
      this.localEmbeddingEffectRegistered = true
      this.ctx.effect(() => async () => {
        // Dispose whatever pool is current at teardown, not the instance
        // captured here: a paused/resumed service can have replaced it.
        await this.disposeLocalEmbeddingWorkers()
      }, 'knowledge: local embedding workers')
    }
    this.ctx.logger.info(multi
      ? `knowledge: local embeddings accelerated by the multi-lane OpenVINO pool (${lanes})`
      : `knowledge: local embeddings accelerated on OpenVINO (${device})`)
  }

  /**
   * Automatic chunk repair is bounded: a very large damaged set means the
   * operator should run a deliberate reindex rather than compete with an
   * import at startup. A zero or negative limit disables the ceiling.
   */
  static shouldAutoRepairChunkless(count: number, limit: number): boolean {
    return limit <= 0 || count <= limit
  }

  /**
   * The store has already reconciled the journal and counted real chunks.
   * Use that single list for legacy source-only rows as well as interrupted
   * generations. A second base reindex would also process healthy siblings.
   */
  private async recoverStartupDocuments(ids: readonly string[]): Promise<void> {
    if (ids.length === 0) return
    this.startupRevisions ??= new Map()
    const store = this.requireStore()
    const groups = new Map<string, string[]>()
    for (const id of ids) {
      if (this.shutdown.signal.aborted) return
      try {
        const doc = store.getDocument(id)
        if (doc === undefined || store.getBase(doc.baseId) === undefined) continue
        const group = groups.get(doc.baseId)
        if (group === undefined) groups.set(doc.baseId, [id])
        else group.push(id)
      } catch (error) {
        this.ctx.logger.warn(`knowledge: could not record failed recovery for ${id} because its metadata is unavailable: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    const eligible: Array<{ baseId: string; ids: string[]; concurrency: number }> = []
    let count = 0
    for (const [baseId, documents] of groups) {
      if (this.shutdown.signal.aborted) return
      const config = this.getConfigFor(baseId)
      if (!config.resumeInterruptedOnStartup) {
        let marked = 0
        for (const id of documents) {
          if (this.shutdown.signal.aborted) return
          try {
            const doc = store.getDocument(id)
            if (doc === undefined || doc.baseId !== baseId || this.documentTask(id) || !this.needsRecovery(store, doc)) continue
            const account = this.interruptedAccount(doc)
            const { incomplete: _resumableMarker, ...rest } = doc
            await store.putDocument({
              ...rest,
              ...(account ? { processingAccountId: account, incomplete: true } : {}),
              embeddingError: account
                ? 'Import interrupted. Enable startup recovery, restart and sign in as the original importer.'
                : 'import was interrupted by a shutdown; reindex to resume',
              errorCode: 'interrupted', updatedAt: nextPublicationTime(doc.updatedAt),
            })
            marked++
          } catch (error) {
            this.ctx.logger.warn(`knowledge: could not mark interrupted import ${id} failed; previous metadata retained: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        this.ctx.logger.info(`knowledge: marked ${marked} interrupted import(s) failed (auto-resume disabled)`)
        continue
      }
      const limit = config.autoRepairMaxDocuments ?? 2000
      if (!KnowledgeService.shouldAutoRepairChunkless(documents.length, limit)) {
        this.deferRepairs(documents)
        this.ctx.logger.warn(`knowledge: ${documents.length} interrupted documents exceed autoRepairMaxDocuments=${limit} for base ${baseId}; skipping automatic resume`)
        continue
      }
      eligible.push({ baseId, ids: documents, concurrency: config.importConcurrency })
      count += documents.length
    }
    // Preserve the aggregate safety ceiling across bases. Disabled or
    // individually deferred bases must not consume another base's budget.
    const limit = this.getConfig().autoRepairMaxDocuments ?? 2000
    if (!KnowledgeService.shouldAutoRepairChunkless(count, limit)) {
      for (const group of eligible) this.deferRepairs(group.ids)
      this.ctx.logger.warn(`knowledge: ${count} interrupted documents exceed autoRepairMaxDocuments=${limit}; skipping automatic resume (run a manual reindex when convenient)`)
      return
    }
    if (count > 0) this.ctx.logger.info(`knowledge: resuming ${count} interrupted import(s)`)
    for (const group of eligible) {
      if (this.shutdown.signal.aborted) return
      this.recoveringBaseId = group.baseId
      try { await this.resumeInterruptedDocuments(group.ids, group.concurrency) }
      finally { this.recoveringBaseId = undefined }
    }
  }

  // Keep onboarding available even when the durable store failed to open.
  private setupRequirements() {
    const config = this.getConfig()
    const accelerator = this.acceleratorFor(config)
    return { accelerator, wanted: setupModels(config, accelerator) }
  }

  /** Fresh installs should vectorize without a trip to Local Models. */
  private async autoProvisionLocalModels(): Promise<void> {
    try {
      const { wanted } = this.setupRequirements()
      if (!wanted.length) return
      const models = await listLocalModels()
      for (const { modelId: id, kind } of wanted) {
        const entry = models.find(model => model.id === id && model.kind === kind)
        if (entry === undefined || !needsDownload(entry)) continue
        this.ctx.logger.info(`knowledge: provisioning local model ${id}`)
        try {
          await this.processingGate.run(undefined, this.shutdown.signal, signal => this.useModelCache(() => downloadLocalModel(id, signal)))
        } catch (error) {
          if (this.shutdown.signal.aborted || this.processingGate.paused) return
          this.ctx.logger.warn(`knowledge: could not provision ${id}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    } catch (error) {
      this.ctx.logger.warn(`knowledge: local model provisioning failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  protected async [Service.init](): Promise<void> {
    const facility = this.ctx.get('storageDomain') as StorageDomainFacility | undefined
    // The memory fallback is an explicit opt-in, never an implicit production
    // behavior: a host without storageDomain must surface 503, not an empty
    // library that discards writes on the next restart.
    const allowMemory = process.env.DSH_KNOWLEDGE_ALLOW_MEMORY === '1'
    try {
      const opened = await openStore(facility, { originalCache: this.originalCache, chunkStorePath: this.baseConfig.chunkStorePath, allowMemory })
      if (opened.startupGuard) {
        await opened.close()
        throw new Error(opened.startupGuard)
      }
      if (opened.artifactRepository) {
        await this.originalCache.reconcile((this.baseConfig.originalCacheMiB ?? 0) * 1024 * 1024).catch(() => {
          this.ctx.logger.warn('knowledge: original cache could not be trimmed at startup')
        })
      }
      this.store = opened
    } catch (error) {
      // The durable backend exists but could not be opened or healed. Keep the
      // plugin alive so the failure is visible and diagnosable, but never
      // substitute an in-memory store: that would present an empty library
      // while the data sits intact on disk, and discard every later write.
      this.storageError = error instanceof Error ? error : new Error(String(error))
      this.ctx.logger.error(`knowledge: ${this.storageError.message}`)
    }
    this.ctx.effect(() => () => this.pdfViewWorkers.close(), 'knowledge: stop PDF viewer workers')
    const store = this.store
    const nonce = process.env.DSH_KNOWLEDGE_BENCHMARK_NONCE
    if (store?.raw && nonce && /^[0-9a-f]{64}$/.test(nonce)) {
      const database = await realpath(resolveChunkStorePath(this.baseConfig.chunkStorePath))
      const info = await stat(database, { bigint: true })
      this.benchmarkProof = sha256(JSON.stringify([nonce, database, String(info.dev), String(info.ino)]))
    }
    // Teardown is registered unconditionally: without a store the plugin still
    // answers status/model calls, so a local model worker it started must not
    // outlive it.
    const checkpointTimer = setInterval(() => {
      this.expireIndexingHistory()
      if (!this.processingGate.paused) store?.checkpoint()
    }, 30_000)
    checkpointTimer.unref()
    this.ctx.effect(() => () => clearInterval(checkpointTimer), 'knowledge: checkpoint timer')
    if (store?.citationWords && process.env.DSH_KNOWLEDGE_IDLE_OCR !== '0') {
      const timer = setInterval(() => {
        try { this.backfillCitationPage() }
        catch { this.ctx.logger.warn('knowledge: idle citation scan deferred') }
      }, 1500)
      timer.unref()
      this.ctx.effect(() => () => clearInterval(timer), 'knowledge: idle citation OCR')
    }
    this.ctx.effect(() => async () => {
      this.shutdown.abort()
      await this.citationBackfill.stop()
      this.chatPresence.dispose()
      for (const controller of this.processingControllers.values()) controller.abort()
      for (const active of this.indexing.values()) active.controller?.abort()
      // A completed admission or upload can schedule another writer. Recheck
      // the same set of queues after each drain, including in-flight rollback.
      for (;;) {
        const pending = [
          ...this.storageTasks, ...this.activePublications, ...this.baseWriteChains.values(),
          ...this.urlTasks.values(), ...this.sharePointSyncChains.values(), ...this.directorySyncChains.values(),
        ]
        if (!pending.length) break
        await Promise.allSettled(pending)
      }
      await Promise.allSettled([...this.activeSearches, this.citationRuntime.drain()])
      await store?.close()
    }, 'knowledge: close store')
    // Terminate the local-model inference worker on teardown so a loaded
    // ~600MB model can never outlive the plugin (Cherry: lifecycle-managed worker).
    this.ctx.effect(() => () => withNativeOwner(this[nativeOwner], disposeLocalModelWorker), 'knowledge: dispose local model worker')
    const resolved = this.getConfig()
    this.applyModelSettings(resolved)
    if (store) {
      try { await this.configureLocalEmbedding() } catch (error) {
        this.ctx.logger.warn(`knowledge: accelerator inventory unavailable, local CPU fallback enabled: ${error instanceof Error ? error.message : String(error)}`)
      }
      // Status and retrieval both use persisted CPU fingerprints immediately
      // after restart, including bases with their own local model selection.
      const selections = new Set<string>()
      for (const base of store.listBases()) {
        const cfg = this.getConfigFor(base.id)
        if (cfg.embeddingProvider !== 'local' || this.acceleratorFor(cfg)) continue
        try {
          const { root } = cpuModelLocation(cfg)
          if (selections.has(root)) continue
          selections.add(root)
          await this.prepareCpu(cfg, false, this.shutdown.signal)
        } catch (error) { this.ctx.logger.warn(`knowledge: could not read local encoder inventory: ${error instanceof Error ? error.message : String(error)}`) }
      }
      if (process.env.DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS !== '1') {
        this.runBackground('local model provisioning', this.autoProvisionLocalModels(), false)
      }
    }
    const stopOcrListener = setOcrActivityListener((active, allocation) => {
      this.hardwareOcrActive = active
      this.hardwareOcrAllocation = allocation
      return this.setEmbeddingOcrActive(active, allocation)
    })
    this.ctx.effect(() => stopOcrListener, 'knowledge: detach OCR activity listener')
    // A model request needs the discrete GPU and CPU cores immediately. Park
    // bulk lanes for the request and resume when the turn goes idle.
    const events = this.ctx as unknown as { on(name: string, listener: (...args: never[]) => unknown): unknown }
    events.on('agent/request', (async (payload: { agent?: { id?: string } }, next: () => Promise<{ provider?: string } | undefined>) => {
      return this.selectInteractiveProvider(payload.agent?.id ?? 'service', next)
    }) as never)
    events.on('agent/status', ((payload: { agent?: { id?: string }; status?: string }) => {
      if (payload.status === 'idle') this.endInteractiveEmbedding(payload.agent?.id ?? 'service')
    }) as never)
    this.ctx.on('agent/disposed', ({ agent }) => {
      this.omittedChunks.delete(agent.id)
      this.endInteractiveEmbedding(agent.id)
    })
    this.ctx.effect(() => () => withNativeOwner(this[nativeOwner], disposeLocalRerankProcess), 'knowledge: dispose local rerank process')
    this.ctx.effect(() => () => withNativeOwner(this[nativeOwner], disposeOcrWorker), 'knowledge: dispose OCR worker')
    // OvisOCR3 runs as a managed Python worker and pdf-parse as a Worker
    // thread; both are lazy, so they only exist after the first scanned/PDF
    // import. Release them explicitly or a plugin reload leaks the process and
    // its model memory.
    this.ctx.effect(() => () => withNativeOwner(this[nativeOwner], disposeOvis), 'knowledge: dispose Ovis OCR worker')
    this.ctx.effect(() => () => this.ocr3Installer.dispose(), 'knowledge: dispose OvisOCR3 installer')
    // An explicit removal or cancellation must survive restarts. Retry from the
    // banner after a failed or interrupted install, never from a status poll.
    if (store?.firstOpen && this.baseConfig.autoInstallOcr && process.env.DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS !== '1') {
      this.runBackground('first-run OCR setup', this.ensureOcrSetup(), false)
    }
    this.ctx.effect(() => () => withNativeOwner(this[nativeOwner], disposePdfParseWorker), 'knowledge: dispose PDF parse worker')
    this.ctx.effect(() => () => this.mineruDeployment.dispose(), 'knowledge: dispose MinerU deployment')
    // Sessions/tickets are process-local; disposing them removes every
    // Kerberos ticket cache this process created.
    await this.initializeAuth()
    this.ctx.effect(() => () => this.authService.dispose(), 'knowledge: dispose auth sessions')
    if (store === undefined) { this.resolveStore(); return }
    if (store.materialDirectory) await recoverExports(store.materialDirectory, message => this.ctx.logger.warn('knowledge: ' + message))
    this.artifacts = store.artifactRepository ?? new ArtifactRepository(store.raw !== undefined
      ? join(store.materialDirectory ?? dirname(resolveChunkStorePath(this.baseConfig.chunkStorePath)), 'knowledge-artifacts')
      : undefined)
    // Legacy libraries predate the default-import flag. Adopt the only local base so
    // a base-less drop keeps working after an upgrade; a stale default (base
    // deleted outside the service) is cleared instead of silently targeting a
    // nonexistent library.
    try {
      const configuredDefault = store.getDefaultBaseId()
      if (configuredDefault !== undefined && this.getDefaultBaseId() === undefined) {
        await store.setDefaultBaseId(undefined)
      } else if (configuredDefault === undefined && !store.defaultBaseCleared?.()) {
        const bases = store.listBases().filter(eligibleUploadDefault)
        if (bases.length === 1 && bases[0] !== undefined) await store.setDefaultBaseId(bases[0].id)
      }
    } catch (error) {
      this.ctx.logger.warn(`knowledge: could not initialize the default import base: ${error instanceof Error ? error.message : String(error)}`)
    }
    this.resolveStore()
    this.ctx.effect(() => () => {
      this.shutdown.abort()
      this.directorySyncScheduler.dispose()
      // Stop claiming new files in every flat import, then abort the parse and
      // embed work already in flight. Without this a teardown could leave a
      // worker running against a closed store.
      for (const job of this.jobs.values()) {
        if (job.kind === 'directory' && !job.done) job.cancelled = true
      }
      for (const controller of this.processingControllers.values()) controller.abort()
      for (const active of this.indexing.values()) active.controller?.abort()
    }, 'knowledge: cancel document processors')
    // Artifact GC deletes revision directories older than seven days; it is not
    // needed for readiness. Scanning every document here used to put two
    // filesystem calls per document on the startup path — on a large library
    // (7k+ documents) that could exceed the host's 60s startup budget. Run it
    // detached so the panel and tools become available immediately.
    this.runBackground('artifact cleanup', this.collectStaleArtifacts(), false)
    for (const source of documentHeaders(store)) {
      if (source.sourceType === 'directory' && source.sourcePath !== undefined && source.parentDirectoryId === undefined
          && store.getBase(source.baseId) !== undefined) {
        // Older delegated schedules did not retain the approving principal.
        // Do not run them under a privileged service account on upgrade.
        if (this.authMode !== 'none' && source.syncIntervalMinutes && !source.syncApproved) {
          const current = store.getDocument(source.id)
          if (current) await store.putDocument({ ...current, syncIntervalMinutes: 0 })
          this.ctx.logger.warn(`knowledge: schedule for ${source.id} needs administrator approval after upgrade`)
          continue
        }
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
          if (this.shutdown.signal.aborted || this.processingGate.paused) return
          if (model.status === 'unhealthy' && model.health === 'unchecked') {
            this.runBackground('local reranker validation', this.selfTestLocalModel(model.id))
          }
          if (model.status === 'ready' && model.health === 'healthy') {
            // Warm the child at startup so the first search does not pay the
            // model load inside its rerank deadline.
            void loadLocalReranker(model.id, localModelCacheDir()).catch(error => {
              this.ctx.logger.warn(`knowledge: local reranker warm-up failed: ${error instanceof Error ? error.message : String(error)}`)
            })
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
    const recoveryDone = Promise.resolve(recovery)
      .then(({ resume }) => this.recoverStartupDocuments(resume))
      .catch(error => {
        this.ctx.logger.warn(`knowledge: interrupted-import recovery failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    this.armUrlRefreshTimer()
    this.armIntegrityWorker()
    // Recover directory imports a hard kill interrupted. Wait for the document
    // recovery pass above to settle first: both paths parse and ingest files,
    // and a resumed tree sync must not race a per-document re-parse. Scheduled
    // after init so the server can answer status calls while the scan runs.
    this.runBackground('startup recovery', recoveryDone.then(() => this.queueResumePass()).catch(error => {
      this.ctx.logger.warn(`knowledge: interrupted-import resume failed: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => { this.newJobsDuringRecovery = undefined }))
  }

  private readonly deferredRepairs = new Map<string, number>()
  private deferRepairs(ids: readonly string[]): void {
    for (const id of ids) {
      const row = documentHeaderById(this.requireStore(), id)
      if (row) this.deferredRepairs.set(id, row.updatedAt ?? row.createdAt)
    }
  }

  private integrity?: IntegrityWorker
  private integrityCheck?: { base: string; id: string; controller: AbortController }

  /** One sweep owns at most one directory lock. Only a validated removal
   * of this file or an ancestor may preempt its repair before taking it. */
  private interruptIntegrityCheck(base: string, group: readonly DeleteImpact[]): void {
    const check = this.integrityCheck
    if (!check || check.base !== base) return
    const roots = new Set(group.map(item => item.documentId))
    const seen = new Set<string>()
    let id: string | undefined = check.id
    while (id && !seen.has(id)) {
      if (roots.has(id)) return check.controller.abort()
      seen.add(id)
      id = documentHeaderById(this.requireStore(), id)?.parentDirectoryId
    }
  }

  integrityStatus() { return this.integrity?.status() }

  private armIntegrityWorker(): void {
    const minutes = this.baseConfig.integrityScanMinutes
    if (!minutes) return
    const store = this.requireStore()
    const worker = new IntegrityWorker(minutes, {
      signal: this.shutdown.signal,
      ready: () => this.processingGate.wait(),
      bases: () => store.listBases().filter(base => !base.config?.sharepoint?.delegated)
        .map(base => ({ id: base.id, drive: base.config?.sharepoint?.driveId })),
      files: base => documentHeaders(store, base).filter(row => row.sourceType === 'file').map(row => row.id),
      check: (base, id) => this.withDirectorySyncLock(base, async () => {
        const controller = new AbortController()
        this.integrityCheck = { base, id, controller }
        try { return await this.checkFileIntegrity(base, id, controller.signal) }
        catch (error) {
          if (controller.signal.aborted) return 'deferred' as const
          throw error
        } finally { this.integrityCheck = undefined }
      }),
      sync: async (base, drive, repair) => {
        if (!this.sharePointConfigured() || this.sharePointSyncChains.has(base)) return false
        const result = await this.syncSharePointBase(base, { drive, repair })
        return result.deltaCommitted && !result.failed
      },
      report: (base, id, result) => this.ctx.logger.warn('knowledge: file integrity ' + JSON.stringify({ base, id, result })),
    })
    this.integrity = worker
    const stop = worker.start(task => this.runBackground('file integrity', task))
    this.ctx.effect(() => stop, 'knowledge: file integrity timer')
  }

  private approvedIntegrityPath(doc: KnowledgeDocument): boolean {
    const needsSchedule = this.authMode !== 'none' && !!doc.sourcePath && !doc.sharePointItemId
    if (!doc.parentDirectoryId) return !needsSchedule
    // An operator interval does not grant access to paths opened with a
    // user's identity. Only a current, approved root schedule permits this.
    let parent = doc.parentDirectoryId
    const seen = new Set<string>()
    while (parent && !seen.has(parent)) {
      seen.add(parent)
      const row = documentHeaderById(this.requireStore(), parent)
      if (row?.sourceType !== 'directory' || row.baseId !== doc.baseId) return false
      // A partial move can retain children pointing at the old volume.
      if (row.relocatingSource) return false
      if (!row.parentDirectoryId) return !needsSchedule || !!(row.syncApproved && row.syncIntervalMinutes && row.sourcePath
        && withinLocalRoot(row.sourcePath, doc.sourcePath!))
      parent = row.parentDirectoryId
    }
    return false
  }

  private async checkFileIntegrity(base: string, id: string, integritySignal: AbortSignal): Promise<FileCheck> {
    await this.processingGate.nextItem(base)
    const store = this.requireStore()
    const doc = documentHeaderById(store, id)
    if (!doc || doc.baseId !== base || doc.sourceType !== 'file' || this.documentTask(id)
      || doc.processingAccountId || doc.incomplete || doc.errorCode === 'interrupted' || this.deletingBases.has(base)
      || this.deferredRepairs.get(id) === (doc.updatedAt ?? doc.createdAt) || !this.approvedIntegrityPath(doc)) return 'deferred'
    this.deferredRepairs.delete(id)
    const counts = store.vectorProgress(base, [id])
    const missing = counts.chunks !== doc.chunkCount || !this.hasCurrentIndex(doc, counts.vectors !== counts.chunks)
    if (doc.sourcePath && !doc.sharePointItemId) {
      const result = await this.syncDirectoryFile(doc, doc.sourcePath, { missingVectors: missing, integritySignal })
      return result === 'updated' ? 'repaired' : 'verified'
    }
    const expected = doc.sourceHash ?? doc.processing?.sourceHash
    const graph = !!doc.sharePointItemId && !!doc.sharePointDriveId
    if (doc.externalOriginal && !graph) return 'attention'
    if (!store.raw && !doc.externalOriginal) return 'deferred'
    const valid = !!expected && (doc.externalOriginal || await this.savedSourceDigest(doc, integritySignal) === expected)
    const live = documentHeaderById(store, id)
    if (!live || live.updatedAt !== doc.updatedAt || live.sourceHash !== doc.sourceHash || this.documentTask(id)) return 'deferred'
    if (graph) {
      if (!valid || missing) return 'driveRepair'
      return doc.externalOriginal ? 'driveTracked' : 'verified'
    }
    // An upload has no independently trusted second copy. Never publish
    // replacement bytes from a damaged cache as if they were a new file.
    if (!valid) return 'attention'
    if (!missing) return 'verified'
    const payer = this.storagePayer(doc)
    const quota = payer ? await this.beginStorageQuota(payer) : undefined
    const result = await this.continueReindex(id, { mode: 'reparse', strictSource: true, quota, integritySignal })
    return result.embeddingError ? 'attention' : 'repaired'
  }

  // ── scheduled URL refresh (Cherry's snapshot + manual refresh, automated) ──

  /** Read settings at sweep time so changes in the panel apply to a running service. */
  private armUrlRefreshTimer(): void {
    let timer: ReturnType<typeof setTimeout>
    const arm = (delay: number): void => {
      if (this.shutdown.signal.aborted) return
      timer = setTimeout(() => {
        this.runBackground('URL refresh sweep', this.refreshStaleUrls().finally(() => arm(60 * 60_000)))
      }, delay)
      timer.unref?.()
    }
    arm(5 * 60_000)
    this.ctx.effect(() => () => clearTimeout(timer), 'knowledge: URL refresh timer')
  }

  private async refreshStaleUrls(): Promise<void> {
    await this.processingGate.wait()
    const store = this.requireStore()
    const cutoffs = new Map<string, number>()
    const now = Date.now()
    for (const base of store.listBases()) {
      const hours = this.getConfigFor(base.id).urlRefreshHours
      if (hours > 0) cutoffs.set(base.id, now - hours * 3600_000)
    }
    if (cutoffs.size === 0) return
    const stale: string[] = []
    for (const doc of documentHeaders(store)) {
      const cutoff = cutoffs.get(doc.baseId)
      if (doc.sourceType === 'url' && doc.url && cutoff !== undefined && (doc.urlCheckedAt ?? doc.createdAt) < cutoff) stale.push(doc.id)
    }
    for (const id of stale) {
      if (this.shutdown.signal.aborted) return
      try {
        // Another refresh, a deletion or a policy change can supersede the
        // snapshot while an earlier URL is running or the sweep is paused.
        do { await this.processingGate.wait() } while (this.processingGate.paused)
        const current = documentHeaderById(store, id)
        if (current?.sourceType !== 'url' || !current.url || !store.getBase(current.baseId)) continue
        const hours = this.getConfigFor(current.baseId).urlRefreshHours
        if (!(hours > 0) || (current.urlCheckedAt ?? current.createdAt) >= Date.now() - hours * 3600_000) continue
        const result = await this.refreshUrlDocument(id)
        if (result.changed) this.ctx.logger.info(`knowledge: URL auto-refreshed: ${result.title}`)
      } catch (error) {
        if (this.shutdown.signal.aborted) return
        this.ctx.logger.warn(`knowledge: URL auto-refresh failed for ${id}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
  }

  private readonly flatCompletions = new Map<string, Promise<void>>()

  private readonly recoveringJobs = new Set<string>()
  private readonly resumeWrites = new Map<string, Promise<unknown>>()

  /** Cancellation drains every queued journal write, including a boot claim
   * or failure update that could otherwise recreate the removed intent. */
  private async updateResume<T>(jobId: string, update: () => Promise<T>, cancellation = false): Promise<T | undefined> {
    const previous = this.resumeWrites.get(jobId)
    const ready = (cancellation ? previous?.catch(() => {}) : previous) ?? Promise.resolve()
    const write = ready.then(() => !cancellation && this.jobs.get(jobId)?.explicitCancel ? undefined : update())
    this.resumeWrites.set(jobId, write)
    try { return await write } finally {
      if (this.resumeWrites.get(jobId) === write) this.resumeWrites.delete(jobId)
    }
  }

  private async rememberResumeJob(input: ResumeRecordInput): Promise<void> {
    // An in-memory store cannot survive the process that would resume it, and
    // a test using it must not write records into the operator's DSH_HOME.
    if (this.store?.raw === undefined) return
    // Every checkpoint uses the same sign-in family. A saved job cannot
    // run under another family and therefore cannot overwrite its origin.
    if (input.importedBy && input.plan?.mode !== 'backfill') {
      input = { ...input, requiresAD: this.authMode === 'ad' }
    }
    this.newJobsDuringRecovery?.add(input.jobId)
    try {
      await this.updateResume(input.jobId, () => this.resumeStore.remember(input))
    } catch (error) {
      // A failed checkpoint can leave an older record on disk. The job
      // still belongs to this boot until the initial inventory settles.
      this.ctx.logger.warn(`knowledge: could not persist job ${input.jobId}: ${error instanceof Error ? error.message : String(error)}`)
      throw new Error('Could not save the processing job. Check free space and permissions in the profile storage.', { cause: error })
    }
  }

  /** Remove only this job's record; another store's record is never touched. */
  private async forgetResumeJob(jobId: string): Promise<void> {
    try {
      await this.resumeStore.forget(jobId)
    } catch (error) {
      this.ctx.logger.warn(`knowledge: could not remove the import resume record ${jobId}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Keep removal and its fallback in the same per-job write queue. No
   * concurrent retry may remove a journal before the terminal write lands. */
  private async retireCheckpoint(jobId: string, cancellation = false): Promise<void> {
    if (!this.store?.raw) return
    await this.updateResume(jobId, async () => {
      try {
        await this.resumeStore.forget(jobId, true)
      } catch (error) {
        try {
          await this.resumeStore.markFailed(jobId, 'Stopped. Cancel the saved job to remove its checkpoint.', 'terminal')
        } catch {
          this.ctx.logger.warn(`knowledge: saved job ${jobId} may replay on restart`)
        }
        throw error
      }
    }, cancellation)
  }

  /** A completed job must not silently authorize new work on reboot.
   * If unlink fails, try to disable replay and keep cleanup visible. */
  private async retireCompletedJob(jobId: string, job: BackgroundJob): Promise<boolean> {
    if (!this.store?.raw || job.explicitCancel) return true
    try {
      await this.retireCheckpoint(jobId)
      return true
    } catch {
      const error = 'Could not remove the saved checkpoint. Check profile storage and cancel the saved job before restarting.'
      job.partial = true
      job.retainResumeRecord = true
      if (job.kind === 'reindex') job.warnings = [...job.warnings ?? [], error]
      else job.errors.push({ file: '.', error })
      this.jobs.set(jobId, job)
      return false
    }
  }

  private async markResumeFailure(jobId: string, error: unknown, reason: 'retry' | 'quota' = 'retry', block?: ResumeRecord['quotaBlock']): Promise<void> {
    try {
      await this.updateResume(jobId, () => this.resumeStore.markFailed(jobId, error instanceof Error ? error.message : String(error), reason, block))
    } catch (writeError) {
      this.ctx.logger.warn(`knowledge: could not update the import resume record ${jobId}: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
    }
  }

  /** A source error after sign-in is not a request for a new session.
   * Keep the saved job visible and cancellable, including after restart. */
  private showRecoveryFailure(record: ResumeRecord, exhausted: boolean, detail?: string): void {
    const { jobId, baseId, sourceId, startedAt, importedBy } = record
    const existing = this.jobs.get(jobId)
    if (existing?.explicitCancel || existing?.done === false) return
    this.waitingForSignIn.delete(jobId)
    const total = record.plan?.roots.length ?? 0
    const error = detail ?? (exhausted
      ? `Recovery failed. Automatic retries exhausted. Check the source, cancel saved job ${jobId} and start a new job.`
      : `Recovery failed. Check the source path and permissions before the next restart or cancel saved job ${jobId}.`)
    this.jobs.set(jobId, {
      baseId, sourceId, startedAt, importedBy, recursiveTree: record.kind === 'tree',
      kind: record.kind === 'reindex' ? 'reindex' : 'directory',
      done: true, cancelled: false, suspended: false, partial: true, retainResumeRecord: true,
      current: '', total, unprocessed: total, imported: 0, skipped: 0,
      ...(record.kind === 'reindex' ? { errors: [], warnings: [error] } : { errors: [{ file: '.', error }] }),
    })
  }

  /**
   * A retained path/IO failure consumes one attempt too. Without this an
   * unmounted drive would retry on every boot forever instead of stopping at
   * MAX_RESUME_ATTEMPTS.
   */
  private async recordResumeFailure(record: ResumeRecord, error: unknown): Promise<void> {
    let attempts = record.attempts
    try {
      const next = await this.updateResume(record.jobId, () => this.resumeStore.incrementAttempt(record))
      if (!next) return
      attempts = next.attempts
    } catch (writeError) {
      this.ctx.logger.warn(`knowledge: could not count an import resume attempt for ${record.jobId}: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
    }
    await this.markResumeFailure(record.jobId, error)
    this.showRecoveryFailure(record, attempts >= MAX_RESUME_ATTEMPTS)
  }

  /**
   * Resume every directory import a previous process left behind. Runs after
   * interrupted-document recovery has settled so a file cannot be parsed by
   * both passes, and holds the per-store resume lock so two processes sharing
   * a DSH_HOME cannot start the same job.
   */
  private queueResumePass(account?: string): Promise<void> {
    const run = async () => {
      // Later sign-ins use a fresh map. A changed publication never matches.
      const recovered = this.startupRevisions ?? new Map<string, string>()
      if (account) {
        for (const [id, owner] of [...this.deferredDocuments]) {
          if (owner === account) await this.resumeInterruptedDocument(id, recovered)
        }
      }
      try {
        await this.resumePersistedDirectoryImports(account, recovered)
      } finally {
        if (!account && this.startupRevisions === recovered) this.startupRevisions = undefined
      }
    }
    this.resumePass = this.resumePass.then(run, run)
    return this.resumePass
  }

  private async resumePersistedDirectoryImports(account?: string, recovered?: ReadonlyMap<string, string>): Promise<void> {
    // Resume is meaningful only for the durable store; an in-memory library
    // disappears with the process and must not scan the operator's home.
    if (this.store?.raw === undefined || this.shutdown.signal.aborted) return
    let lock: ResumeLock | undefined
    try {
      lock = await this.resumeStore.acquireLock()
    } catch (error) {
      this.ctx.logger.warn(`knowledge: could not acquire the import resume lock: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (lock === undefined) {
      this.ctx.logger.info('knowledge: another process is resuming interrupted imports; this boot will not retry them')
      return
    }
    try {
      // An early sign-in can run before boot lists the journal. Keep tracking
      // new intent until startup finishes. Only a matching, explicit sign-in
      // wait (checked below) can readmit a job created by this process.
      if (!account) {
        const store = this.requireStore()
        await this.resumeStore.migrateLegacy(store.materialDirectory, id => this.authMode !== 'ad' && !!store.getBase(id))
      }
      const records = (await this.resumeStore.list()).filter(record =>
        account ? record.importedBy === account : !this.newJobsDuringRecovery?.has(record.jobId))
      if (records.length === 0) return
      this.ctx.logger.info(`knowledge: found ${records.length} interrupted directory import record(s)`)
      for (const record of records) {
        if (this.shutdown.signal.aborted) return
        if (account && this.waitingForSignIn.get(record.jobId)?.account !== account) continue
        try {
          this.recoveringJobs.add(record.jobId)
          if (!await this.eligibleResume(record, account ? 'sign-in' : 'startup')) {
            this.waitingForSignIn.delete(record.jobId)
            continue
          }
          await this.processingGate.wait(record.baseId)
          if (this.jobs.get(record.jobId)?.explicitCancel) continue
          const requiresAD = record.requiresAD ?? (record.processingAsAdmin !== undefined ? true : undefined)
          if (requiresAD !== undefined && requiresAD !== (this.authMode === 'ad')) {
            const total = record.plan?.roots.length ?? 0
            this.jobs.set(record.jobId, {
              baseId: record.baseId, kind: record.kind === 'reindex' ? 'reindex' : 'directory',
              startedAt: record.startedAt, current: '', total, unprocessed: total, imported: 0, skipped: 0,
              done: true, suspended: true, partial: true, cancelled: false, retainResumeRecord: true,
              authModeChanged: true, errors: [], warnings: [
                `Sign-in mode changed. Restore the original mode or cancel job ${record.jobId} and start it again.`,
              ],
            })
            continue
          }
          if (this.authMode === 'ad' && record.importedBy && record.kind === 'reindex' && record.plan && record.plan.mode !== 'backfill') {
            const pathRoots = record.plan.roots.filter(id => documentHeaderById(this.requireStore(), id)?.sourcePath)
            this.rememberSignInWait(record.jobId, record.importedBy, record.baseId, record)
            const actor = this.authService.activeUser(record.importedBy)
            if (!actor?.permissions.includes('settings') || !await this.canAccessBase(actor, record.baseId)) continue
            if (pathRoots.some(id => this.deferredDocuments.has(id))) continue
            if (!actor.permissions.includes('sync') && pathRoots.some(id => {
              const current = this.requireStore().getDocument(id)
              return current && !current.processingRechunk && recovered?.get(id) !== documentRevision(current)
            })) continue
            if (!this.authService.sessionActive(actor)) continue
            this.waitingForSignIn.delete(record.jobId)
            await this.withSourceAccess(actor, () => this.resumeDirectoryImport(record, recovered))
            continue
          }
          if (this.authMode === 'ad' && record.importedBy && record.kind !== 'reindex') {
            const actor = this.authService.activeUser(record.importedBy)
            this.rememberSignInWait(record.jobId, record.importedBy, record.baseId, record)
            if (!actor || !actor.permissions.includes('sync') || (record.processingAsAdmin && !actor.permissions.includes('settings'))
              || !await this.canAccessBase(actor, record.baseId)) continue
            // Only legacy records lack the original admission mode.
            const admission = (record.processingAsAdmin ?? actor.permissions.includes('settings')) ? this.sourceAdmin : this.sourceActor
            await admission.run(actor, async () => {
              try {
                await this.authorizedImportPath(actor, record.baseId, record.path)
              } catch (error) {
                if (this.authService.sessionActive(actor) && !this.shutdown.signal.aborted) {
                  await this.recordResumeFailure(record, error)
                }
                throw error
              }
              this.waitingForSignIn.delete(record.jobId)
              try {
                await this.resumeDirectoryImport(record)
              } finally {
                if (!this.authService.sessionActive(actor) && !this.waitingForSignIn.has(record.jobId)
                  && (await this.resumeStore.list()).some(row => row.jobId === record.jobId)) {
                  await this.deferSourceJob(record.jobId, actor, record.baseId)
                }
              }
            })
          } else {
            await this.resumeDirectoryImport(record, recovered)
          }
        } catch (error) {
          // One malformed target must not stop the other records on boot.
          this.ctx.logger.warn(`knowledge: interrupted-import resume failed for ${record.jobId}: ${error instanceof Error ? error.message : String(error)}`)
        } finally {
          this.recoveringJobs.delete(record.jobId)
        }
      }
    } finally {
      await lock.release()
    }
  }

  /** Apply the journal policy before checking a directory identity or probing a mount. */
  private async eligibleResume(record: ResumeRecord, trigger: 'startup' | 'sign-in'): Promise<boolean> {
    if (this.jobs.get(record.jobId)?.explicitCancel) return false
    if (!this.resumeStore.matchesIdentity(record)) {
      this.ctx.logger.info(`knowledge: leaving import resume record ${record.jobId} for another store/profile`)
      return false
    }
    const store = this.requireStore()
    if (store.getBase(record.baseId) === undefined) {
      // A missing base is the one permanent condition: never restart a dead
      // import, and never delete another store's record (checked above).
      this.ctx.logger.warn(`knowledge: dropping a persisted import for a base that no longer exists: ${record.baseId}`)
      await this.forgetResumeJob(record.jobId)
      return false
    }
    if (record.retired) {
      this.showRecoveryFailure(record, false, 'Processing stopped. Cancel this saved job to remove its leftover checkpoint.')
      return false
    }
    const config = this.getConfigFor(record.baseId)
    // A write-ahead plan may have survived a crash before its settings did.
    if (record.plan?.mode === 'backfill' && (!hasEncoder(config) || this.isDelegatedOneDriveBase(record.baseId))) {
      await this.forgetResumeJob(record.jobId)
      return false
    }
    // A sign-in can only continue a job already admitted to waitingForSignIn.
    // The boot policy applies when discovering saved work, not on renewal.
    if (trigger === 'startup' && !config.resumeInterruptedOnStartup) {
      this.ctx.logger.info(`knowledge: skipping interrupted import resume for ${record.path}: auto-resume is disabled for this base (record retained)`)
      return false
    }
    if (record.attempts >= MAX_RESUME_ATTEMPTS) {
      this.showRecoveryFailure(record, true)
      this.ctx.logger.warn(`knowledge: interrupted import resume for ${record.path} has used ${record.attempts} attempt(s); not retrying automatically (record retained for manual action)`)
      return false
    }

    return true
  }

  private resumeDirectoryImport(record: ResumeRecord, recovered?: ReadonlyMap<string, string>): Promise<void> {
    return this.recovery.run(true, () => this.recoverDirectoryJob(record, recovered))
  }

  private async claimResume(record: ResumeRecord): Promise<ResumeRecord | undefined> {
    try {
      return await this.updateResume(record.jobId, () => this.resumeStore.incrementAttempt(record))
    } catch (error) {
      // Only a failed journal claim should renew the sign-in wait. A missing
      // source has separate recovery instructions and a bounded retry count.
      if (!this.shutdown.signal.aborted && !this.jobs.get(record.jobId)?.explicitCancel) {
        const account = this.authMode === 'ad' && record.plan?.mode !== 'backfill' ? record.importedBy : undefined
        const retry = account ? 'sign in again' : 'restart to retry'
        this.showRecoveryFailure(record, false, `Recovery failed. Check job storage and ${retry}, or cancel saved job ${record.jobId}.`)
        if (account && this.jobs.get(record.jobId)?.retainResumeRecord) {
          this.rememberSignInWait(record.jobId, account, record.baseId, record)
        }
      }
      throw error
    }
  }

  // Keep the claim durable until workers have drained and any remaining
  // roots are checkpointed. A crash before this point still costs a retry.
  private async suspendShutdownRecovery(claim: ResumeRecord): Promise<void> {
    if (!this.shutdown.signal.aborted) return
    const { jobId, attempts, startedAt, baseId } = claim
    const job = this.jobs.get(jobId)
    if (job?.explicitCancel || job?.partial || job?.errors.length || this.deletingBases.has(baseId) || !this.store?.getBase(baseId)) return
    await this.updateResume(jobId, () => this.resumeStore.suspend(jobId, attempts, startedAt))
  }

  // A stop can interrupt enumeration before a worker exists. An unrelated
  // source error racing shutdown must still consume the claimed attempt.
  private async suspendInterruptedRecovery(claim: ResumeRecord, error: unknown): Promise<boolean> {
    if (this.shutdown.signal.aborted && error === this.shutdown.signal.reason) {
      await this.suspendShutdownRecovery(claim)
      return true
    }
    const actor = this.sourceActor.getStore() ?? this.sourceAdmin.getStore()
    if (!actor || this.authService.sessionActive(actor)) return false
    await this.deferSourceJob(claim.jobId, actor, claim.baseId, claim.attempts)
    return true
  }

  private async recoverDirectoryJob(record: ResumeRecord, recovered?: ReadonlyMap<string, string>): Promise<void> {
    if (this.jobs.get(record.jobId)?.explicitCancel) return
    const store = this.requireStore()
    if (record.kind === 'reindex' && record.plan) {
      if (this.jobs.get(record.jobId)?.done === false) return
      const next = await this.claimResume(record)
      if (next && !this.jobs.get(record.jobId)?.explicitCancel) {
        await this.launchReindex(record.baseId, record.plan, next, recovered)
        await this.suspendShutdownRecovery(next)
      }
      return
    }
    if (this.jobs.get(record.jobId)?.done === false) return
    const active = [...this.flatCompletions].filter(([id]) => this.jobs.get(id)?.baseId === record.baseId)
    await Promise.allSettled(active.map(([, done]) => done))
    if (this.shutdown.signal.aborted) return
    if (!isAbsolute(record.path)) {
      this.ctx.logger.warn(`knowledge: dropping an invalid import resume record ${record.jobId}: path is not absolute: ${record.path}`)
      await this.forgetResumeJob(record.jobId)
      return
    }
    // Recovery is bound to a specific container, including its parent.
    // Check before probing an offline path and again when the queue grants
    // exclusive ownership. A previous delete or repoint may have won.
    const matchesTree = () => {
      const root = record.sourceId && store.getDocument(record.sourceId)
      return !!root && root.baseId === record.baseId && root.sourceType === 'directory'
        && root.parentDirectoryId === record.parentDirectoryId && !!root.sourcePath
        && this.sameSourcePath(root.sourcePath, record.path)
    }
    if (record.kind === 'tree' && !matchesTree()) {
      this.ctx.logger.warn(`knowledge: dropping stale tree resume record ${record.jobId}`)
      await this.forgetResumeJob(record.jobId)
      return
    }
    let recordStat
    try {
      recordStat = await stat(record.path)
    } catch (error) {
      // An unmounted drive or a transient EACCES is not proof the record is
      // invalid. Keep it (up to the attempt cap) and log how to retry.
      this.ctx.logger.warn(`knowledge: cannot validate the interrupted import source ${record.path}: ${error instanceof Error ? error.message : String(error)}; attempt recorded for the next boot`)
      await this.recordResumeFailure(record, error)
      return
    }
    if (!recordStat.isDirectory()) {
      this.ctx.logger.warn(`knowledge: dropping an invalid import resume record ${record.jobId}: not a directory: ${record.path}`)
      await this.forgetResumeJob(record.jobId)
      return
    }
    let canonical: string
    try {
      canonical = await realpath(record.path)
    } catch (error) {
      this.ctx.logger.warn(`knowledge: cannot resolve the interrupted import source ${record.path}: ${error instanceof Error ? error.message : String(error)}; attempt recorded for the next boot`)
      await this.recordResumeFailure(record, error)
      return
    }
    if (!this.sameSourcePath(record.path, canonical)) {
      this.ctx.logger.warn(`knowledge: interrupted job ${record.jobId} no longer matches the approved source`)
      await this.forgetResumeJob(record.jobId)
      return
    }
    try {
      this.checkSourceMount(record.baseId, canonical)
    } catch (error) {
      await this.recordResumeFailure(record, error)
      return
    }
    // Check a rejected extraction after authorization and root validation,
    // before claiming a retry or sending unchanged bytes to a provider.
    const block = record.quotaBlock
    if (block && withinLocalRoot(canonical, block.path)) {
      const prior = block.documentId ? documentHeaderById(store, block.documentId) : undefined
      const payer = !block.documentId ? record.importedBy : prior?.baseId === record.baseId &&
        prior.sourceHash !== block.sourceHash ? this.storagePayer(prior) : undefined
      const quota = await this.beginStorageQuota(payer)
      if (quota && quota.limit - quota.usedBytes < block.requiredBytes) {
        const path = await realpath(block.path).catch(() => undefined)
        const identity = record.directoryIdentity ?? (record.sourceId
          ? documentHeaderById(store, record.sourceId)?.directoryIdentity : undefined)
        const digest = path && this.sameSourcePath(path, block.path) && identity
          ? await this.directoryBinding.run(new DirectoryBinding(canonical, identity),
            () => this.importDigest(record.baseId, path)).catch(() => undefined)
          : undefined
        if (digest?.sourceHash === block.sourceHash) {
          this.showRecoveryFailure(record, false, 'Storage quota still blocks this file. Free space or raise the limit, then retry the import.')
          return
        }
      }
    }
    const next = await this.claimResume(record)
    if (this.jobs.get(record.jobId)?.explicitCancel) return
    if (next === undefined) {
      this.ctx.logger.warn(`knowledge: could not claim the interrupted import record ${record.jobId}; leaving it for the next boot`)
      return
    }
    this.ctx.logger.info(`knowledge: resuming the interrupted ${record.kind} import of ${canonical} (attempt ${next.attempts}/${MAX_RESUME_ATTEMPTS})`)
    if (record.kind === 'flat') {
      try {
        // The per-base directory lock keeps this resume from racing a tree
        // sync, a delete, or a source repoint on the same base.
        await this.withDirectorySyncLock(record.baseId, async () => {
          const started = await this.startFlatDirectoryImport(
            { baseId: record.baseId, path: canonical, ...(record.importedBy !== undefined ? { importedBy: record.importedBy } : {}) },
            { jobId: record.jobId, attempts: next.attempts, startedAt: record.startedAt, directoryIdentity: record.directoryIdentity },
          )
          try {
            await started.done
            await this.suspendShutdownRecovery(next)
          } catch (error) {
            // The partial job retains its durable intent until recovery or cancellation.
            this.ctx.logger.warn(`knowledge: the resumed flat import of ${canonical} failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        })
      } catch (error) {
        if (this.store?.getBase(record.baseId) === undefined) {
          await this.forgetResumeJob(record.jobId)
          return
        }
        if (await this.suspendInterruptedRecovery(next, error)) return
        await this.markResumeFailure(record.jobId, error)
        if (!this.shutdown.signal.aborted) {
          this.showRecoveryFailure(next, next.attempts >= MAX_RESUME_ATTEMPTS)
        }
        this.ctx.logger.warn(`knowledge: could not start the resumed flat import of ${canonical}: ${error instanceof Error ? error.message : String(error)} (record retained)`)
      }
      return
    }
    const treeJob: BackgroundJob = { recursiveTree: true, baseId: record.baseId, sourceId: record.sourceId, importedBy: record.importedBy, kind: 'directory', startedAt: record.startedAt, attemptStartedAt: Date.now(),
      done: false, cancelled: false, current: '', total: 0, errors: [], skipped: 0, imported: 0 }
    this.jobs.set(record.jobId, treeJob)
    try {
      const result = await this.processingGate.withJob(treeJob, () => this.withDirectorySyncLock(record.baseId, async () => {
        if (treeJob.explicitCancel) return
        if (!matchesTree()) {
          treeJob.cancelled = true
          treeJob.warnings = ['The original directory was removed or changed before recovery.']
          await this.forgetResumeJob(record.jobId)
          return
        }
        return this.importDirectoryTreeUnlocked(record.baseId, canonical, record.parentDirectoryId,
          { jobId: record.jobId, attempts: next.attempts, startedAt: record.startedAt }, record.importedBy)
      }))
      if (!result) return
      Object.assign(treeJob, treeJobCounts(result.sync))
      treeJob.errors = [...result.errors]
      if (result.sync.failed && !treeJob.explicitCancel) {
        treeJob.partial = true
        treeJob.retainResumeRecord = true
      }
    } catch (error) {
      if (treeJob.explicitCancel || this.waitingForSignIn.has(record.jobId) || await this.suspendInterruptedRecovery(next, error)) return
      treeJob.retainResumeRecord = true
      treeJob.partial = true
      treeJob.errors.push({ file: '.', error: 'Directory recovery stopped before completion.' })
      if (this.store?.getBase(record.baseId) === undefined) {
        await this.forgetResumeJob(record.jobId)
        return
      }
      await this.markResumeFailure(record.jobId, error)
      this.ctx.logger.warn(`knowledge: could not resume the interrupted tree import of ${canonical}: ${error instanceof Error ? error.message : String(error)} (record retained)`)
    } finally {
      treeJob.done = true
      this.notifyJobCompletion(this.waitingForSignIn.get(record.jobId)?.status ?? treeJob)
    }
  }

  /**
   * Re-index documents a crash left mid-import. Each document holds rawText
   * or a persisted raw source file. Hash reuse skips completed batches.
   * A placeholder that only has the
   * raw file (crash before/during parse) is re-parsed from source. Runs in
   * the background so startup is not blocked.
   */
  private async resumeInterruptedDocuments(ids: readonly string[], concurrency = 1): Promise<void> {
    let cursor = 0
    const recover = async (): Promise<void> => {
      for (;;) {
        if (this.shutdown.signal.aborted) return
        const id = ids[cursor++]
        if (id === undefined) return
        await this.resumeInterruptedDocument(id, this.startupRevisions)
      }
    }
    await Promise.all(Array.from({ length: Math.min(ids.length, clampInt(concurrency, 1, 8, 1)) }, recover))
  }

  private needsRecovery(store: Store, doc: KnowledgeDocument): boolean {
    if (doc.sourceType === 'directory' || (doc.rawText === undefined && doc.rawFilePath === undefined)) return false
    if (doc.errorCode === 'parse_failed') return !!doc.incomplete && !!store.getStagedHeader(doc.id)?.revision
    if (resumableGeneration(doc)) return true
    if (doc.errorCode !== undefined || doc.embeddingError !== undefined || hasCompletedEmptyIndex(doc)) return false
    // Counts normally reconcile at open. Also support a retry after that
    // pass was interrupted, without loading all the embedding vectors.
    return doc.chunkCount === 0 || !store.listChunksByDoc(doc.id, 1, doc.chunkCount - 1, false).length
  }

  private resumeInterruptedDocument(id: string, recovered?: Map<string, string>): Promise<void> {
    return this.recovery.run(true, () => this.recoverDocumentJob(id, recovered))
  }

  private recoveryEnforcesQuota(doc: KnowledgeDocument): boolean {
    // Legacy administrator uploads have no payer. A base owner identifies
    // where usage belongs but cannot establish the original admission policy.
    return doc.processingQuotaEnforced ?? (doc.sourceType === 'file' && !doc.sharePointItemId
      && !doc.processingAsAdmin && !!(doc.quotaUserId || doc.importedBy))
  }

  private async recoverDocumentJob(id: string, recovered?: Map<string, string>): Promise<void> {
    let claimed: KnowledgeDocument | undefined
    let stagedRaw: string | undefined
    let restoredRaw: string | undefined
    let reserved = false
    try {
      const store = this.requireStore()
      await this.processingGate.wait()
      const doc = store.getDocument(id)
      if (!doc || !this.needsRecovery(store, doc)) { this.deferredDocuments.delete(id); return }
      claimed = doc
      stagedRaw = store.getStagedHeader(id)?.rawFilePath
      // A live reindex/import already owns this document; recovery must not
      // start a second generation for it.
      if (this.documentTask(id)) return
      const account = this.interruptedAccount(doc)
      if (account) {
        this.deferredDocuments.set(id, account)
        const actor = this.authMode === 'ad' ? this.authService.activeUser(account) : undefined
        const storedOnly = doc.processingRechunk === true
        if (!actor || (!(storedOnly && doc.processingAsAdmin) && !actor.permissions.includes('sync'))) return
        if (storedOnly && !await this.canAccessDocument(actor, doc.id)) return
        // Re-read and verify the live object with this sign-in. A staged copy
        // is never proof of current permission to send its bytes to a model.
        if (doc.processingAsAdmin && (!actor.permissions.includes('settings') || !await this.canAccessBase(actor, doc.baseId))) return
        const admission = doc.processingAsAdmin ? this.sourceAdmin : this.sourceActor
        await admission.run(actor, async () => {
          const candidate = store.getStagedDocument(id)
          const path = candidate?.sourcePath ?? doc.sourcePath
          const quota = this.recoveryEnforcesQuota(doc)
            ? await this.beginStorageQuota(doc.quotaUserId ?? doc.importedBy ?? account) : undefined
          const result = await this.continueReindex(id, storedOnly ? { mode: 'rechunk', quota } : {
            mode: 'reparse', strictSource: true, ...(path && path !== doc.sourcePath ? { replacementPath: path } : {}), quota,
          })
          if (!result.incomplete) {
            recovered?.set(id, documentRevision(result))
            this.deferredDocuments.delete(id)
            if (candidate?.rawFilePath && candidate.rawFilePath !== result.rawFilePath && candidate.rawFilePath !== doc.rawFilePath) {
              await store.raw?.delete(candidate.rawFilePath)
            }
          }
        }).catch(error => {
          // Keep sign-in deferral only for an unavailable grant or session.
          // A terminal parse failure or quota rejection must settle once.
          if (!(error instanceof NotFoundError) && (!(error instanceof AuthError) || error.code === 'storage_quota_exceeded')
            && this.authService.sessionActive(actor)) this.deferredDocuments.delete(id)
          throw error
        })
        return
      }
      this.deferredDocuments.delete(id)
      const controller = new AbortController()
      this.startIndexingTask(id, { baseId: doc.baseId, title: doc.title, phase: 'parsing', total: 0, progress: 0, controller })
      reserved = true
      const staged = store.getStagedDocument(id)
      let candidate = staged ?? doc
      const quota = await this.beginStorageQuota(this.storagePayer(doc))
      const admission = this.recoveryEnforcesQuota(doc) ? quota : undefined
      if (doc.processingRechunk || (!staged && !doc.processing && (doc.rawFilePath === undefined || doc.rawText !== undefined))) {
        // Reuse the original stored-text path even if the configured processor
        // changed while offline. Staging alone cannot authorize a new parse.
        await this.processingGate.wait(doc.baseId, controller.signal)
        controller.signal.throwIfAborted()
        this.indexing.delete(id)
        reserved = false
        const result = await this.continueReindex(id, { mode: 'rechunk', quota: admission })
        if (!result.incomplete) recovered?.set(id, documentRevision(result))
        return
      }
      // Restore an interrupted path snapshot before choosing between a
      // saved parse and a new one. Keep the old generation until publication.
      if (store.raw && candidate.sourceType === 'file' && candidate.rawFilePath
        && !await store.raw.size(candidate.rawFilePath)) {
        const expected = candidate.sourceHash ?? candidate.processing?.sourceHash
        let source: PathSnapshot | undefined
        if (candidate.sourcePath && expected && /^[a-f0-9]{64}$/.test(expected)) {
          try { source = await this.importSnapshot(doc.baseId, candidate.sourcePath, controller.signal, candidate) }
          catch (error) {
            controller.signal.throwIfAborted()
            this.shutdown.signal.throwIfAborted()
            if (isMetadataWriteFailure(error)) throw error
          }
        }
        try {
          if (!source || source.sourceHash !== expected) {
            const current = store.getDocument(id)
            if (current && samePublication(doc, current)) await store.putDocument({ ...current, incomplete: true,
              embeddingError: 'Original bytes unavailable. Restore the saved file or verify the source and reindex.',
              errorCode: 'parse_failed', updatedAt: nextPublicationTime(current.updatedAt) })
            return
          }
          restoredRaw = await store.raw.write(doc.baseId, crypto.randomUUID(), safeRawExtension(candidate.fileName ?? candidate.title), source.bytes)
          candidate = { ...candidate, rawFilePath: restoredRaw }
        } finally { source?.release() }
      }
      let processed: ProcessedFile | undefined
      if (candidate.sourceType === 'url') {
        if (candidate.url !== doc.url || !candidate.rawText || (store.raw &&
          await this.savedSourceDigest(candidate, controller.signal) !== sha256(candidate.rawText))) {
          throw new Error('invalid_staged_url_snapshot')
        }
      } else if (candidate.processing) {
        const info = candidate.processing
        const expected = candidate.sourceHash ?? info.sourceHash
        if (store.raw && await this.savedSourceDigest(candidate, controller.signal) !== expected) throw new Error('invalid_staged_source_digest')
        if (info.sourceHash === expected && info.optionsFingerprint === processorFingerprint(this.getConfigFor(doc.baseId))) {
          const parsed = await this.artifacts.load(doc.baseId, id, info).catch(() => undefined)
          if (parsed?.optionsFingerprint === info.optionsFingerprint) processed = { text: parsed.text, parsed, processing: info }
        }
        if (!processed) {
          const parse = (bytes: Uint8Array) => this.extractDocumentText({ baseId: doc.baseId, documentId: id,
            fileName: candidate.fileName ?? candidate.title, mimeType: candidate.mimeType, bytes, resume: true, signal: controller.signal })
          processed = candidate.externalOriginal && !candidate.rawFilePath
            ? await this.withTrackedSource(candidate, controller.signal, parse)
            : await this.withStoredSource(doc.baseId, candidate.rawFilePath, undefined, controller.signal, parse, expected)
        }
      } else if (doc.rawFilePath !== undefined && doc.rawText === undefined) {
        processed = await this.withStoredSource(doc.baseId, candidate.rawFilePath, undefined, controller.signal,
          bytes => this.extractDocumentText({ baseId: doc.baseId, documentId: doc.id, fileName: doc.fileName ?? doc.title,
            mimeType: doc.mimeType, bytes, resume: true, signal: controller.signal }), doc.sourceHash)
      }
      controller.signal.throwIfAborted()
      const revision = await this.finishRecoveredGeneration(doc, candidate, processed, controller, quota)
      if (restoredRaw && candidate.externalOriginal) await store.raw?.delete(restoredRaw).catch(() => {})
      restoredRaw = undefined
      recovered?.set(id, revision)
    } catch (error) {
      if (restoredRaw && this.store && !(error as { published?: boolean } | null)?.published) {
        // A successful batch checkpoint can already own the restored file
        // even if a subsequent batch or the final publication failed.
        try {
          if (this.store.getStagedHeader(id)?.rawFilePath === restoredRaw) stagedRaw = restoredRaw
          else if (documentHeaderById(this.store, id)?.rawFilePath !== restoredRaw) await this.store.raw?.delete(restoredRaw)
        } catch { /* Keep uncertain ownership for the next recovery pass. */ }
      }
      const code = processorErrorCode(error)
      const rejectedReplacement = claimed?.reindexPrior && (error instanceof ReplacementEmbeddingError || code === 'duplicate_document' || code === 'source_path_conflict')
      if (claimed && (rejectedReplacement || (error instanceof AuthError && error.code === 'storage_quota_exceeded'))) {
        this.deferredDocuments.delete(id)
        if (rejectedReplacement) this.ctx.logger.warn(`knowledge: rejected replacement for ${id} (${code})`)
        await this.settleRejectedRecovery(claimed, stagedRaw, reserved)
        return
      }
      if (reserved && claimed && this.indexing.get(id)?.controller?.signal.reason === userCancellation) {
        await this.settleCancellation(claimed)
        return
      }
      // A shutdown or delete can interrupt the wait itself. Never stamp a
      // terminal provider error over a recoverable generation in that case.
      if (this.deferredDocuments.has(id) || this.shutdown.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) return
      // A storage failure says nothing about parsing/embedding. Preserve the
      // resumable row and any published-generation journal for the next boot.
      if (isMetadataWriteFailure(error) || (error as { published?: boolean } | null)?.published === true) {
        this.ctx.logger.warn(`knowledge: interrupted import recovery deferred for ${id}; previous metadata retained: ${error instanceof Error ? error.message : String(error)}`)
        return
      }
      this.ctx.logger.warn(`knowledge: interrupted import recovery failed (${processorErrorCode(error)})`)
      // A settled recovery failure must not be selected again on every boot.
      // Keep raw sources/chunks for a manual rebuild, but leave the row failed.
      // Best-effort: the marker writes the same metadata unit that may have
      // caused the recovery failure. Guard both lookup and write so another
      // failure cannot escape the per-document recovery loop.
      try {
        const store = this.requireStore()
        const owner = claimed
        if (owner) await this.withBaseWriteLock(owner.baseId, async () => {
          const current = store.getDocument(id)
          if (!current || !samePublication(owner, current) || !this.needsRecovery(store, current)
            || (!reserved && this.documentTask(id))) return
          await store.putDocument({ ...current, incomplete: false, embeddingError: processorErrorMessage(error),
            errorCode: current.rawText === undefined ? 'parse_failed' : 'embedding_provider', updatedAt: nextPublicationTime(current.updatedAt) })
        })
      } catch (writeError) {
        this.ctx.logger.warn(`knowledge: could not record failed recovery for ${id}; previous metadata retained: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
      }
    } finally {
      if (reserved) {
        this.indexing.delete(id)
        this.processingProgress.delete(id)
      }
    }
  }

  private async settleRejectedRecovery(doc: KnowledgeDocument, stagedRaw: string | undefined, reserved: boolean): Promise<void> {
    const store = this.requireStore()
    const { id } = doc
    await this.withBaseWriteLock(doc.baseId, async () => {
      const live = store.getDocument(id)
      if (!live || !samePublication(doc, live) || (!reserved && this.documentTask(id))) return
      if (!doc.reindexPrior && doc.errorCode !== 'parse_failed' && doc.chunkCount === 0) {
        await this.discardQuotaRejectedImport(doc)
      } else {
        const { incomplete: _interrupted, reindexPrior, processingAccountId: _actor, processingAsAdmin: _admin,
          processingRechunk: _mode, processingQuotaEnforced: _enforced, ...prior } = live
        await store.putDocument({ ...prior, ...(reindexPrior === 'empty' ? { incomplete: false } : {}),
          ...(reindexPrior === 'failed' ? { incomplete: false, errorCode: 'parse_failed' as const } : {}) }, null)
      }
      if (stagedRaw && stagedRaw !== doc.rawFilePath) await store.raw?.delete(stagedRaw)
    })
  }

  /** Resume the persisted candidate without paying for a second parse. */
  private async finishRecoveredGeneration(previous: KnowledgeDocument, candidate: KnowledgeDocument,
    processed: ProcessedFile | undefined, controller: AbortController, quota?: ImportQuota): Promise<string> {
    const store = this.requireStore()
    const text = processed?.text ?? candidate.rawText
    if (!text?.trim()) throw new Error('parsed document is empty')
    const { id, baseId } = previous
    if (candidate.id !== id || candidate.baseId !== baseId || candidate.sourceType !== previous.sourceType
      || candidate.createdAt !== previous.createdAt || candidate.parentDirectoryId !== previous.parentDirectoryId
      || (candidate.sourcePath !== previous.sourcePath && (candidate.sourceType !== 'file' || !candidate.sourcePath
        || !isAbsolute(candidate.sourcePath) || candidate.fileName !== basename(candidate.sourcePath)))) {
      throw new Error('invalid_staged_source_identity')
    }
    const config = this.getConfigFor(baseId)
    const processing = processed?.processing
    const staged = { ...candidate, rawText: text, processing }
    const result = await this.buildChunks(baseId, id, candidate.title, text, config,
      this.processingChunks(processed, config, candidate.fileName), batch => this.checkpoint(baseId, controller.signal, () => store.stageDocumentGeneration(staged, batch)), controller.signal, processing?.revision)
    controller.signal.throwIfAborted()
    if (result.embeddingError !== undefined && hasPublishedContent(previous)) throw new ReplacementEmbeddingError('embedding recovery failed; previous generation preserved')
    const current = store.getDocument(id)
    if (!current || current.baseId !== baseId || current.createdAt !== previous.createdAt
      || current.sourcePath !== previous.sourcePath || current.fileName !== previous.fileName
      || current.parentDirectoryId !== previous.parentDirectoryId || current.mimeType !== previous.mimeType
      || current.rawFilePath !== previous.rawFilePath || current.processing?.revision !== previous.processing?.revision) {
      throw new Error('document_changed_during_generation')
    }
    const { incomplete: _incomplete, reindexPrior: _prior, processingAccountId: _actor, processingAsAdmin: _admin, processingRechunk: _mode, processingQuotaEnforced: _enforced, embeddingError: _error, errorCode: _code, ...rest } = current
    const title = current.title === previous.title && (candidate.sourceType === 'url' && !current.urlTitleOverride)
      ? candidate.title : current.title
    const publishedChunks = title === candidate.title ? result.chunks
      : await this.retitleChunks({ ...candidate, title }, result.chunks, config, controller.signal)
    const rawFilePath = candidate.externalOriginal ? undefined : candidate.rawFilePath ?? current.rawFilePath
    const sourceHash = candidate.sourceType === 'url' ? sha256(text) : processing?.sourceHash ?? candidate.sourceHash ?? current.sourceHash
    const urlCheckedAt = current.urlCheckedAt === previous.urlCheckedAt ? candidate.urlCheckedAt ?? current.urlCheckedAt : current.urlCheckedAt
    const next: KnowledgeDocument = {
      ...rest, title, rawFilePath, externalOriginal: candidate.externalOriginal, sourceHash, urlCheckedAt, processing, rawText: text,
      sourcePath: candidate.sourcePath, fileName: candidate.fileName, mimeType: candidate.mimeType,
      fileSize: candidate.fileSize, fileMtime: candidate.fileMtime,
      contentHash: sha256(text), charCount: text.length, tokenCount: estimateTokens(text),
      ...completedChunkState(result.chunks.length), updatedAt: nextPublicationTime(current.updatedAt),
      ...(result.embeddingError !== undefined ? { embeddingError: result.embeddingError, errorCode: result.embeddingErrorCode } : {}),
    }
    // The newly seeded account ledger already contains the interrupted row
    // including its persisted raw copy. Only reserve the increase on recovery.
    let delta = 0
    let validateQuota: (() => void) | undefined
    if (quota) {
      const oldBytes = this.chargedBytesFor(quota, current)
      const actual = storedDocumentBytes(await this.rawBytesOf(rawFilePath), next.charCount, next.chunkCount)
      delta = actual - oldBytes
      validateQuota = await this.chargeStorageQuota(quota, delta, this.recoveryEnforcesQuota(previous))
      // A replacement that holds or reduces storage remains admissible after a ceiling reduction.
      Object.assign(next, { quotaUserId: quota.userId, quotaChargedBytes: actual })
    }
    try {
      controller.signal.throwIfAborted()
      await this.withProcessingPublication(baseId, controller.signal, () => undefined, () => {
        this.validateRebuiltContent(previous, next)
        return this.publishGeneration(store, next, publishedChunks, { expectedUpdatedAt: current.updatedAt, validate: () => { controller.signal.throwIfAborted(); validateQuota?.() } })
      })
    } catch (error) {
      if (quota && delta > 0 && !(error as { published?: boolean })?.published) await this.creditStorageQuota(quota, delta)
      throw error
    }
    if (quota) this.quotaLedgerOf(quota).baseline.delete(id)
    if (quota && delta < 0) await this.creditStorageQuota(quota, -delta)
    if (previous.rawFilePath && previous.rawFilePath !== rawFilePath) await store.raw?.delete(previous.rawFilePath).catch(() => {})
    return documentRevision(next)
  }

  /** Wait until the durable store is ready; the HTTP route awaits this. */
  async whenReady(): Promise<void> {
    await this.storeReady
  }

  // ── configuration ─────────────────────────────────────────────────────────

  getConfig(): KnowledgeConfig {
    // Read-only callers (setup status, early init wiring) must stay answerable
    // when the durable store failed to open; deployment defaults are exactly
    // what the panel needs to explain the failure. Store-backed mutations
    // still go through requireStore and surface StorageUnavailableError.
    if (this.store === undefined) return resolveConfig(this.baseConfig, {})
    return resolveConfig(this.baseConfig, this.store.getConfigOverrides())
  }

  /**
   * Effective managed OCR root. Falls back to the deployment default when the
   * durable store failed to open (status must still be answerable) and throws
   * only when the operator configured an unsafe directory.
   */
  private ocrInstallRoot(): string {
    const configured = this.store === undefined ? this.baseConfig.ocrInstallDir : this.getConfig().ocrInstallDir
    return resolveOcr3Root(configured)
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

  /**
   * Detach a background task so its rejection can never surface as an
   * unhandledRejection — the host treats one as a fatal load failure and the
   * desktop app exits with it. Metadata persistence goes through an atomic
   * `tmp + rename` unit, which can fail transiently on Windows (`EPERM` while
   * another handle holds the file); such a failure must degrade to a warning.
   */
  private runBackground(label: string, task: Promise<unknown>, drain = true): void {
    if (drain) this.storageTasks.add(task)
    void task.catch(error => {
      if (!this.shutdown.signal.aborted) this.ctx.logger.warn(`knowledge: ${label} failed: ${error instanceof Error ? error.message : String(error)}`)
    }).finally(() => this.storageTasks.delete(task))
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
    const targets = documentHeaders(store)
      .filter(doc => store.getBase(doc.baseId) !== undefined)
      .map(doc => ({ baseId: doc.baseId, documentId: doc.id }))
    if (targets.length === 0 || signal.aborted) return
    const live = new Set(targets.map(target => target.documentId))
    const scopes = new Map<string, number>()
    for (const target of targets) scopes.set(target.baseId, (scopes.get(target.baseId) ?? 0) + 1)
    let budget = Math.min(1000, Math.max(50, Math.floor(targets.length / 10)))
    // An empty base inventory cannot establish that an old material tree is
    // abandoned. Refuse a suspiciously large pass before removing any of it.
    for (const [baseId, count] of scopes) {
      if (signal.aborted || budget === 0) break
      const limit = Math.min(budget, Math.max(5, Math.floor(count / 10)))
      budget -= await this.artifacts.collectOrphans(baseId, id =>
        !live.has(id) && !this.indexing.has(id) && store.getBase(baseId) !== undefined
        && documentHeaderById(store, id) === undefined && !store.getStagedHeader(id), signal, limit).catch(() => 0)
    }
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
          // Do not re-read every raw document to check a largely empty
          // artifact tree. Revalidate ownership and pins only on stale entries.
          const pinned = (): string[] | undefined => {
            if (signal.aborted) return undefined
            const current = store.getDocument(target.documentId)
            if (current?.baseId !== target.baseId) return undefined
            const staged = store.getStagedHeader(target.documentId)
            return [current?.processing?.revision, staged?.revision]
              .filter((value): value is string => value !== undefined)
          }
          const count = await this.artifacts.collectDocument(target.baseId, target.documentId, pinned, Date.now(), signal)
          removed += count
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
   * Rerank settings for proactive (cross-base) retrieval, which has no single
   * base config. A per-base endpoint can only receive a mixed batch if
   * every participating base explicitly resolves to the same endpoint.
   */
  rerankSettings(bases?: ReadonlyArray<Pick<KnowledgeBase, 'id'>>): { model: string; baseUrl: string; apiKey: string } | undefined {
    const global = this.getConfig()
    if (global.rerankModel.trim() !== '') {
      return { model: global.rerankModel, baseUrl: global.rerankBaseUrl, apiKey: global.rerankApiKey }
    }
    let selected: { model: string; baseUrl: string; apiKey: string } | undefined
    for (const base of bases ?? this.resolveInvocationScope().enabled) {
      const config = this.getConfigFor(base.id)
      if (!config.autoRetrieve || config.autoRetrieveWeight === 0) continue
      if (!config.rerankModel.trim()) return undefined
      if (selected && (selected.model !== config.rerankModel || selected.baseUrl !== config.rerankBaseUrl
        || selected.apiKey !== config.rerankApiKey)) return undefined
      selected = { model: config.rerankModel, baseUrl: config.rerankBaseUrl, apiKey: config.rerankApiKey }
    }
    return selected
  }

  async setConfig(overrides: ConfigOverrides): Promise<KnowledgeConfig> {
    return this.processingGate.change(async () => {
      if (!Object.hasOwn(overrides, 'localModelCacheDir')) return this.saveConfig(overrides)
      const current = this.getConfig().localModelCacheDir
      const next = overrides.localModelCacheDir ?? this.baseConfig.localModelCacheDir
      if (resolveModelCacheDir(next) === resolveModelCacheDir(current)) return this.saveConfig(overrides)
      return this.changeModelCache(() => this.saveConfig(overrides))
    })
  }

  private assertPublishedEncoder(base: KnowledgeBase, model: string, identity: Pick<EmbeddingRuntime, 'identity' | 'unchanged'> | undefined): void {
    const counts = this.requireStore().chunkStats([base.id]).embeddingModelCounts
    if (!counts.length) return
    const key = identity && 'local:' + (model.trim() || DEFAULT_LOCAL_MODEL) + '@' + identity.identity
    if (!identity?.unchanged() || counts.some(row => row.model !== key)) {
      throw new ConflictError(`The selected encoder differs from published vectors in "${base.name}". Use Rebuild base to change the encoder.`)
    }
  }

  private async saveConfig(overrides: ConfigOverrides): Promise<KnowledgeConfig> {
    const store = this.requireStore()
    // Validate the managed OCR root before persisting it: an unsafe path must
    // fail the request, not silently fall back to a directory the operator did
    // not choose. The running-install guard keeps a root switch from orphaning
    // an install that is already writing into the old root.
    if (overrides.ocrInstallDir !== undefined) {
      if (this.ocr3Installer.running) {
        throw new OcrInstallError('install_running', 'Cancel the running OvisOCR3 installation before changing its directory.', 409)
      }
      resolveOcr3Root(overrides.ocrInstallDir)
    }
    if (process.env.DSH_KNOWLEDGE_INDEXER_ONLY === '1' && overrides.researchPlacement === 'harness') {
      throw new InvalidRequestError('This deployment runs deep research on the indexing server.')
    }
    if (overrides.researchPlacement !== undefined && !['indexer', 'harness'].includes(overrides.researchPlacement)) {
      throw new InvalidRequestError('Choose Harness or the indexing server for research.')
    }
    const grace = overrides.researchDisconnectSeconds
    if (grace !== undefined && (!Number.isInteger(grace) || grace < 0 || grace > 300)) {
      throw new InvalidRequestError('Research disconnect delay must be 0–300 seconds.')
    }
    const current = store.getConfigOverrides()
    const next = { ...current, ...overrides }
    checkLayout(resolveConfig(this.baseConfig, next), overrides)
    const backfill: string[] = []
    for (const base of store.listBases()) {
      const before = resolveConfigFor(this.baseConfig, current, base.config)
      const after = resolveConfigFor(this.baseConfig, next, base.config)
      checkLayout(after, overrides)
      // Delegated content requires an active folder authorization. Sync
      // rechecks the drive and repairs missing vectors in the owner's session.
      if (this.checkEmbeddingModelChange(base, before, after) && !base.config?.sharepoint?.delegated) backfill.push(base.id)
    }
    const previous = this.getConfig()
    const proposed = resolveConfig(this.baseConfig, next)
    const changing = runtimeSettings(previous) !== runtimeSettings(proposed)
    const checking = changing || previous.localModelCacheDir !== proposed.localModelCacheDir
    if (proposed.ovPython && proposed.ovPython !== this.baseConfig.ovPython) throw new Error('Configure ovPython in the host profile')
    for (const draft of this.rebuildingBases) {
      const before = resolveConfigFor(this.baseConfig, current, draft.config)
      const after = resolveConfigFor(this.baseConfig, next, draft.config)
      checkLayout(after, overrides)
      if (!sameEncoder(before, after) || (checking && before.embeddingProvider === 'local')) {
        throw new ConflictError('Wait for the base rebuild to finish before changing its embedding model or workers')
      }
    }
    if (checking && this.indexing.size) throw new ConflictError('Wait until active indexing finishes before changing embedding workers')
    const prepared = changing ? await this.prepareAcceleration(proposed) : undefined
    if (checking) {
      // A topology or cache setting can select a different encoder even when
      // the model ID didn't change. Compare against the published vectors.
      for (const base of store.listBases()) {
        const config = resolveConfigFor(this.baseConfig, next, base.config)
        if (config.embeddingProvider !== 'local') continue
        const candidate = changing ? prepared?.identity : this.acceleratorFor(config)
        const identity = candidate?.settings === runtimeSettings(config) ? candidate : await this.prepareCpu(config, false)
        this.assertPublishedEncoder(base, config.embeddingModel, identity)
      }
    }
    if (checking && this.indexing.size) throw new ConflictError('Indexing started while checking the embedding workers')
    const releaseOcr = previous.ocrInstallDir !== proposed.ocrInstallDir ? await beginOvisChange() : undefined
    try {
      await this.saveWithBackfill(backfill, async () => {
        const commit = () => store.setConfigOverrides(overrides)
        if (changing && !this.processingGate.paused) await this.bindAcceleration(prepared, commit)
        else {
          await commit()
          if (changing) this.pausedAcceleration = { identity: prepared?.identity.identity }
        }
        this.applyModelSettings(this.getConfig())
      })
      return this.getConfig()
    } finally { releaseOcr?.() }
  }

  private applyModelSettings(resolved: KnowledgeConfig): void {
    setOnnxCpuReserve(resolved.localEmbeddingCpuReserve)
    this.processingQueue.resize(clampInt(resolved.importConcurrency ?? 2, 1, 8, 2))
    setConfiguredOcr3Root(resolved.ocrInstallDir)
    setHfEndpoint(resolved.hfEndpoint)
    this.selectModelCache(resolved.localModelCacheDir)
    setLocalWorkerIdleTimeoutMs(resolved.localWorkerIdleTimeoutMs)
    setLocalRerankIdleTimeoutMs(resolved.localWorkerIdleTimeoutMs)
  }

  /** Validate a model change before saving; return whether existing sources need vector backfill. */
  private checkEmbeddingModelChange(base: KnowledgeBase, before: KnowledgeConfig, after: KnowledgeConfig): boolean {
    if (sameEncoder(before, after)) return false
    const documents = documentHeaders(this.requireStore(), base.id)
    if (documents.length === 0) return false
    if (hasEncoder(before)) {
      throw new ConflictError('Base "' + base.name + '" still uses the current encoder. Changing its provider, model or endpoint requires a rebuild.', 'embedding_rebuild')
    }
    this.assertProcessingActive()
    if (this.indexing.size > 0) {
      throw new ConflictError('Wait for indexing to finish before enabling embeddings.', 'embedding_busy')
    }
    if (documents.some(doc => doc.sourceType !== 'directory' && !doc.hasRawText && doc.rawFilePath === undefined)) {
      throw new ConflictError('Restore missing source documents in "' + base.name + '" before enabling embeddings.', 'embedding_source_missing')
    }
    return true
  }

  // ── invocation toggle ─────────────────────────────────────────────────────

  /** Optional chat hooks can skip retrieval during startup or a failed open.
   * Explicit requests still go through requireStore and report the failure. */
  get storageUnavailable(): boolean { return this.store === undefined }

  isEnabled(): boolean {
    return this.requireStore().getEnabled()
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await this.setInvocationSettings({ enabled })
  }

  getEnabledBaseIds(): string[] {
    return this.requireStore().getEnabledBaseIds()
  }

  async setEnabledBaseIds(ids: readonly string[]): Promise<void> {
    await this.setInvocationSettings({ enabledBaseIds: ids })
  }

  async setInvocationSettings(patch: {
    enabled?: boolean; enabledBaseIds?: readonly string[]; selection?: { baseId: string; selected: boolean }
  }): Promise<void> {
    // Read the full list under the same lock as replacements. In AD only
    // the visible subset of the selection reaches the panel.
    await this.withBaseWriteLock('\u0000invocation', async () => {
      const store = this.requireStore()
      if (patch.selection) {
        const { baseId, selected } = patch.selection
        const ids = new Set(store.getEnabledBaseIds())
        if (!ids.size) throw new ConflictError('The scope changed to all bases. Refresh the list and try again.')
        if (selected) ids.add(baseId)
        else ids.delete(baseId)
        // An empty list means all. Preserve the final ID and turn the switch off.
        return store.setInvocationSettings(ids.size ? { enabledBaseIds: [...ids] } : { enabled: false })
      }
      if (patch.enabled === undefined && patch.enabledBaseIds === undefined) return
      await store.setInvocationSettings({
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.enabledBaseIds !== undefined ? { enabledBaseIds: [...new Set(patch.enabledBaseIds)] } : {}),
      })
    })
  }

  /**
   * Intersect a caller's requested ids with the saved selection and live bases.
   * An absent request inherits the selection. An explicit empty request or an
   * entirely stale selection matches nothing.
   */
  resolveInvocationScope(requestedBaseIds?: readonly string[]): InvocationScope {
    const store = this.requireStore()
    const all = store.listBases().map(({ id, name }) => ({ id, name }))
    const saved = store.getEnabledBaseIds()
    if (saved.length === 0 && requestedBaseIds === undefined) return { all, enabled: all, baseIds: undefined }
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
    return this.listBases(this.enabledScope())
  }

  // ── bases ─────────────────────────────────────────────────────────────────

  private async prepareBase(request: CreateBaseRequest): Promise<KnowledgeBase> {
    const name = request.name.trim()
    if (name.length === 0) throw new Error('base name is required')
    const now = Date.now()
    const store = this.requireStore()
    const group = request.group?.trim()
    // Resolve the graph target before any durable write: a bad URL/UPN or
    // missing app credentials must not leave an empty half-created base.
    let config = request.config
    checkLayout(resolveConfigFor(this.baseConfig, store.getConfigOverrides(), config && compactBaseConfig(config)), config)
    const graphTarget = request.sharepoint?.target?.trim()
    if (graphTarget !== undefined && graphTarget !== '') {
      const resolved = await this.resolveSharePoint(graphTarget)
      config = {
        ...(config ?? {}),
        sharepoint: {
          target: resolved.target,
          siteId: resolved.siteId,
          driveId: resolved.driveId,
          oneDrive: resolved.oneDrive,
        },
      }
    }
    const base: KnowledgeBase = {
      id: crypto.randomUUID(),
      name,
      description: request.description?.trim() ?? '',
      ...(group !== undefined && group.length > 0 ? { group } : {}),
      ...(config !== undefined ? { config: compactBaseConfig(config) } : {}),
      createdAt: now,
      updatedAt: now,
    }
    return base
  }

  async createBase(request: CreateBaseRequest): Promise<KnowledgeBase> {
    const store = this.requireStore()
    const base = await this.prepareBase(request)
    await this.publishGroupedBase(store, base)
    // The first local base a user creates becomes the drop target: a later
    // import with no explicit selection lands here instead of silently
    // creating another library.
    if (eligibleUploadDefault(base) && this.getDefaultBaseId() === undefined) await store.setDefaultBaseId(base.id)
    return base
  }

  /** Base that receives imports made without an explicit base selection. */
  getDefaultBaseId(): string | undefined {
    const store = this.requireStore()
    const id = store.getDefaultBaseId()
    const base = id === undefined ? undefined : store.getBase(id)
    return base && eligibleUploadDefault(base) ? id : undefined
  }

  /** Set (or clear, with `undefined`) the default import base. */
  async setDefaultBase(baseId: string | undefined): Promise<KnowledgeBase | undefined> {
    const store = this.requireStore()
    if (baseId === undefined) {
      await store.setDefaultBaseId(undefined)
      return undefined
    }
    const base = store.getBase(baseId)
    if (base === undefined) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    this.requireLocalUpload(baseId)
    if (!eligibleUploadDefault(base)) throw new ConflictError('A private base cannot be the profile upload default.')
    await store.setDefaultBaseId(baseId)
    return base
  }

  /**
   * Resolve the base a base-less import should use, creating and persisting a
   * default base when none exists. The name hint is usually the dropped file
   * name; `Knowledge` is the fallback.
   */
  async ensureDefaultBase(nameHint?: string): Promise<{ base: KnowledgeBase; created: boolean }> {
    // Serialize the read-then-create section: two files dropped at once on a
    // fresh install must land in ONE auto-created base, not two libraries
    // racing to become the default.
    return this.withBaseWriteLock(DEFAULT_BASE_LOCK_KEY, async () => {
      const store = this.requireStore()
      const configuredId = store.getDefaultBaseId()
      const configured = configuredId === undefined ? undefined : store.getBase(configuredId)
      if (configured && eligibleUploadDefault(configured)) return { base: configured, created: false }
      // Heal a default pointing at a deleted base before creating the successor.
      if (configuredId !== undefined) await store.setDefaultBaseId(undefined)
      const base = await this.createBase({ name: autoBaseName(nameHint) })
      return { base, created: true }
    })
  }

  // Drafts are deliberately absent from listBases(). Register under the
  // settings lock so a save cannot cross the first document or slip between
  // documents. Never hold that lock while processing or waiting for resume.
  private async withRebuildDraft(store: Store, base: KnowledgeBase, work: () => Promise<void>): Promise<void> {
    await this.processingGate.change(async () => { this.rebuildingBases.add(base) })
    try {
      await store.withDraftBase(base, work)
    } finally {
      this.rebuildingBases.delete(base)
    }
  }

  /** Cherry-style restore: re-embed every source document into a fresh base
   *  (with the source's current config), returning the new base. Raw source
   *  files are copied across so the restored base keeps the rebuild source. */
  async restoreBase(sourceBaseId: string, name: string, config?: BaseConfig, actor?: SessionUser, request?: AbortSignal): Promise<KnowledgeBase> {
    return this.trackStorage(() => this.runRestoreBase(sourceBaseId, name, config, actor, request))
  }

  private async runRestoreBase(sourceBaseId: string, name: string, config?: BaseConfig, actor?: SessionUser, request?: AbortSignal): Promise<KnowledgeBase> {
    this.assertProcessingActive()
    const store = this.requireStore()
    const source = store.getBase(sourceBaseId)
    if (source === undefined) throw new Error(`knowledge base not found: ${sourceBaseId}`)
    if (source.config?.sharepoint?.delegated || config?.sharepoint?.delegated) {
      throw new AuthError(403, 'forbidden', 'Restore is unavailable for delegated OneDrive bases.')
    }
    // Cherry's restore flow rebuilds with a (possibly different) embedding
    // model: an explicit config overrides the source's (used when the user
    // switches models), otherwise the source config carries over. A private
    // source keeps its owner: stripping ownerId turned an admin restore into a
    // public copy of private material.
    const sourceHeaders = documentHeaders(store, sourceBaseId)
    // Restoring can send the source to a different embedding provider. Deny
    // the entire operation before creating a destination or reading any bytes.
    const policy = accessPolicy(source)
    const stop = new AbortController()
    const signal = AbortSignal.any([this.shutdown.signal, stop.signal, ...(request ? [request] : [])])
    const validate = (headers: readonly DocumentHeader[]) => {
      signal.throwIfAborted()
      if (policy !== accessPolicy(store.getBase(source.id))
        || headers.some(header => !samePublication(header, documentHeaderById(store, header.id)))) {
        const error = new ConflictError('Source changed during restore. Retry the restore.')
        stop.abort(error)
        throw error
      }
    }
    const authorize = async (headers: readonly DocumentHeader[]) => {
      signal.throwIfAborted()
      if ((this.authMode === 'ad' && (!actor || !await this.canAccessBase(actor, source.id, signal, true)))
        || (await this.access.allowedRows(actor, headers, signal, true)).size !== headers.length) {
        const error = new AuthError(403, 'forbidden', 'Restoring requires current access to every source document')
        stop.abort(error)
        throw error
      }
      validate(headers)
    }
    await authorize(sourceHeaders)
    // A partially moved tree still contains paths from the previous root.
    // Rebuilding that mixed snapshot would detach children from future scans.
    if (sourceHeaders.some(doc => doc.relocatingSource)) {
      throw new ConflictError('Finish moving the source folder before rebuilding this base. Retry the source path update.')
    }
    const mergedConfig = mergeRestoreConfig(source.config, config)
    const restoredOwner = mergedConfig?.ownerId
    const base = await this.prepareBase({
      name: name.trim() || `${source.name} (restored)`,
      description: source.description,
      group: source.group,
      config: withoutBaseOwnership(mergedConfig) === undefined && restoredOwner === undefined
        ? undefined
        : {
            ...withoutBaseOwnership(mergedConfig),
            ...(restoredOwner !== undefined ? { ownerId: restoredOwner } : {}),
          },
    })
    // A draft is invisible to concurrent quota scans. Open the owner
    // ledger before its first row so every exempt publication and any
    // rollback reconcile against the same baseline.
    await this.beginStorageQuota(restoredOwner || 'public')
    // No other request can discover or import into this destination until
    // all rows, ACLs and vectors are ready. Its UUID is private to this task.
    await this.withRebuildDraft(store, base, async () => {
      // Assign every container ID before writing any row. Pathless folders
      // have no meaningful filesystem depth to sort by.
      const directories = sourceHeaders.filter(doc => doc.sourceType === 'directory')
      const directoryIds = new Map(directories.map(doc => [doc.id, crypto.randomUUID()]))
      let restored = 0
      const failures: string[] = []
      try {
        // A remote service may have silently replaced its encoder under
        // the same ID. Reusing every cached chunk would otherwise skip
        // the only width check. Probe once for the whole rebuild.
        const config = this.getConfigFor(base.id)
        if (config.embeddingProvider === 'openai' || config.embeddingProvider === 'ollama') {
          const key = embeddingKey(config)
          if (key && (this.encoderClaims.has(key) || store.embeddingWidthFor(key) !== undefined)) {
            const [vector] = await this.embedTextsOnce(config, ['test'], signal,
              () => this.beforeProviderSend(base.id, signal))
            if (!vector || !hasValidEmbeddingNorm(vector)) throw new ConflictError('Invalid embedding probe during rebuild')
            this.assertEncoderWidth(key, vector.length)
          }
        }
        for (const doc of directories) {
          await this.processingGate.wait(base.id, signal)
          await authorize([doc])
          const id = directoryIds.get(doc.id)!
          const folder: KnowledgeDocument = {
            id,
            baseId: base.id,
            title: doc.title,
            sourceType: 'directory',
            sourcePath: doc.sourcePath, directoryIdentity: doc.directoryIdentity,
            directorySyncUserId: doc.sourcePath ? doc.directorySyncUserId ?? doc.importedBy : undefined,
            ...(doc.parentDirectoryId !== undefined && directoryIds.has(doc.parentDirectoryId)
              ? { parentDirectoryId: directoryIds.get(doc.parentDirectoryId)! }
              : {}),
            charCount: 0,
            chunkCount: 0,
            createdAt: Date.now(),
            updatedAt: Date.now(),
          }
          await store.putDocument(folder)
          await this.reconcileExemptStorage(folder)
        }
        for (const header of sourceHeaders) {
          if (header.sourceType === 'directory') continue
          await this.processingGate.wait(base.id, signal)
          await authorize([header])
          const doc = store.getDocument(header.id)!
          const text = await this.rebuildText(doc)
          if (!text.trim() || (doc.incomplete && !doc.rawText) || doc.processing?.completeness === 'partial') {
            failures.push(`${doc.title}: source is empty or incomplete`)
            continue
          }
          let rawFilePath: string | undefined
          let restoredHash = doc.sourceHash ?? doc.processing?.sourceHash
          const restoredSourcePath = doc.sourcePath
          if (store.raw !== undefined && doc.rawFilePath !== undefined) {
            const storage = store.raw
            const ext = safeRawExtension(doc.rawFilePath)
            rawFilePath = await this.withStoredSource(base.id, doc.rawFilePath, undefined, signal, async bytes => {
              await authorize([header])
              restoredHash ??= sha256Bytes(bytes)
              return storage.write(base.id, crypto.randomUUID(), ext, bytes)
            }, restoredHash)
          }
          const documentId = crypto.randomUUID()
          try {
            const processed = doc.processing ? await this.artifacts.copyRevision(
              source.id, doc.id, doc.processing, base.id, documentId) : undefined
            await authorize([header])
            const next = await this.ingestDocument({
              restoring: true, documentId, processed, authorize: () => authorize([header]), validate: () => validate([header]),
              baseId: base.id,
              title: doc.title,
              sourceType: doc.sourceType,
              ...(doc.fileName !== undefined ? { fileName: doc.fileName } : {}),
              ...(doc.mimeType !== undefined ? { mimeType: doc.mimeType } : {}),
              ...(doc.url !== undefined ? { url: doc.url } : {}),
              ...(doc.urlTitleOverride ? { urlTitleOverride: true } : {}),
              ...(doc.url ? { urlCheckedAt: doc.urlCheckedAt ?? doc.createdAt } : {}),
              ...(doc.parentDirectoryId !== undefined && directoryIds.has(doc.parentDirectoryId)
                ? { parentDirectoryId: directoryIds.get(doc.parentDirectoryId)! }
                : {}),
              ...(rawFilePath !== undefined ? { rawFilePath } : {}),
              ...(doc.externalOriginal ? { externalOriginal: true } : {}),
              // A graph-backed base keeps its drive coordinates and permission
              // snapshots in the rebuilt library, so future delta syncs still map
              // items by id and readers keep the same visibility.
              ...(doc.sharePointDriveId !== undefined ? { sharePointDriveId: doc.sharePointDriveId } : {}),
              ...(doc.sharePointItemId !== undefined ? {
                sharePointItemId: doc.sharePointItemId,
                sharePointContentUpdatedAt: doc.sharePointContentUpdatedAt ?? doc.updatedAt ?? doc.createdAt,
              } : {}),
              ...(doc.sharePointPath !== undefined ? { sharePointPath: doc.sharePointPath } : {}),
              ...(doc.acl !== undefined ? { acl: doc.acl } : {}),
              ...(restoredSourcePath !== undefined ? { sourcePath: restoredSourcePath } : {}),
              ...(restoredHash !== undefined ? { sourceHash: restoredHash } : {}),
              ...(doc.fileSize !== undefined ? { fileSize: doc.fileSize } : {}),
              ...(doc.fileMtime !== undefined ? { fileMtime: doc.fileMtime } : {}),
              text,
            }, signal)
            if (next.embeddingError) throw new Error(next.embeddingError)
            restored += 1
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error)
            failures.push(`${doc.title}: ${message}`)
            this.ctx.logger.warn(`knowledge: restore skipped ${doc.title}: ${message}`)
            if (store.getDocument(documentId)?.baseId === base.id) {
              await this.deleteDocument(documentId, { recursive: true })
            }
            await this.deleteOrphanArtifacts(base.id, documentId)
            if (rawFilePath !== undefined) await store.raw?.delete(rawFilePath).catch(() => undefined)
            signal.throwIfAborted()
          }
        }
        if (failures.length > 0) {
          throw new Error(`restore failed for ${failures.length} of ${restored + failures.length} documents. ${failures.slice(0, 5).join(', ')}`)
        }
        await this.withProcessingPublication(base.id, signal, () => authorize(sourceHeaders),
          () => this.publishGroupedBase(store, base, () => validate(sourceHeaders)))
      } catch (error) {
        // A fatal failure (storage, raw copy) must not leave a half-restored base
        // visible. Remove it before surfacing the error.
        await this.deleteBase(base.id).catch(() => undefined)
        throw error
      }
    })
    return base
  }

  async deleteBase(id: string): Promise<void> {
    // Publish the tombstone before cancelling or waiting for the base lock. A
    // boot-resumed flat import wakes inside that lock, so without this check it
    // could start a multi-hour scan for a base the delete has already claimed.
    this.deletingBases.add(id)
    try {
      this.cancelWorkForBase(id)
      await this.oneDrive?.disconnectBase(id)
      // Serialize with document deletes and `conflict: 'replace'` on the same
      // base before capturing / crediting markers. Directory sync keeps its own
      // outer lock; the base write lock is the quota-credit boundary.
      return await this.withDirectorySyncLock(id, () => this.withBaseWriteLock(id, () => this.deleteBaseUnlocked(id)))
    } finally {
      this.deletingBases.delete(id)
    }
  }

  /**
   * Stop every background job and active index write for one base before a
   * delete waits on the base lock. Without this, deleting a base that is
   * currently importing/reindexing queues behind hours of work, and the UI
   * just sits in "Processing…". Directory-import loops check `cancelled` after
   * each file, so cancellation takes effect at the next file boundary.
   */
  private cancelWorkForBase(id: string): void {
    // The integrity worker can hold the directory lock while waiting for
    // source bytes, before it has an indexing task to cancel.
    if (this.integrityCheck?.base === id) this.integrityCheck.controller.abort()
    this.processingGate.wake()
    for (const job of this.jobs.values()) {
      if (job.baseId === id && !job.done) job.cancelled = true
    }
    const store = this.store
    if (store === undefined) return
    for (const doc of documentHeaders(store, id)) {
      this.processingControllers.get(doc.id)?.abort()
      this.processingProgress.delete(doc.id)
    }
    for (const [docId, active] of [...this.indexing]) {
      if (active.baseId === id) {
        active.controller?.abort()
        this.indexing.delete(docId)
      }
    }
  }

  private async deleteBaseUnlocked(id: string): Promise<void> {
    const store = this.requireStore()
    if (store.getBase(id) === undefined) throw new Error(`knowledge base not found: ${id}`)
    // Capture the exact ledger credit recorded on each removed row BEFORE the
    // base row disappears. Only documents that actually charged storage carry a
    // marker; uncharged admin/URL/legacy rows contribute zero rather than
    // inventing headroom from a recomputed size. The ledger must be seeded
    // while the rows still exist: a post-delete seed would already exclude them
    // and crediting afterwards would subtract the same bytes twice.
    const documents = documentHeaders(store, id)
    for (const doc of documents) {
      this.processingControllers.get(doc.id)?.abort()
      this.processingProgress.delete(doc.id)
    }
    const credits = await this.captureQuotaCredits(documents)
    // Cancel in-flight imports/reindexes under the deleted base (Cherry cancels
    // active jobs before purging): their finishing writes must not recreate
    // rows or chunks under the removed base, and their paid requests abort.
    for (const [docId, active] of [...this.indexing]) {
      if (active.baseId === id) {
        active.controller?.abort()
        this.indexing.delete(docId)
      }
    }
    // Remove the base record first. If a later cleanup fails, the base is
    // already gone and the leftovers are collectable storage, not a base that
    // still lists documents without chunks or raw files.
    let cleanupFailure: { error: unknown } | undefined
    try {
      await store.deleteBase(id)
    } catch (error) {
      // The catalog is the commit point. A failed row sweep is retried on
      // startup, but an absent base no longer counts against live usage.
      if (store.listBases().some(base => base.id === id)) throw error
      cleanupFailure = { error }
    }
    for (const doc of documents) {
      this.clearIndexingHistory(doc.id)
      this.evictCitationCaches(doc.id)
      this.directorySyncScheduler.remove(doc.id)
      this.deferredDocuments.delete(doc.id)
    }
    for (const [jobId, job] of this.waitingForSignIn) {
      if (job.status.baseId === id) this.waitingForSignIn.delete(jobId)
    }
    // Every marked row the base held is gone now; return exactly the bytes it
    // paid for to the account ledgers so a later import is not rejected by a
    // stale total. Unmarked rows intentionally credit nothing.
    await this.applyQuotaCredits(credits)
    this.endDelegatedWork(id)
    this.access.clear()
    if (cleanupFailure) throw cleanupFailure.error
    // Durable stores coordinate the SQLite and material cleanup against a
    // single removal record. Memory-only hosts have no restart journal.
    if (!store.artifactRepository) {
      await store.deleteChunksByBase(id)
      await store.raw?.deleteBase(id)
      await this.artifacts.deleteBase(id)
      await this.originalCache.purge(id)
    }
    // A whole-base delete frees a large chunk of pages; hand them back to the
    // OS (threshold-gated, so a small base never pays for a VACUUM).
    await this.reconcileAfterDelete()
    // Keep a selected id as a stale marker. If it was the last selected base,
    // enabledScope() must resolve to [] (fail closed), never broaden to all.
  }

  async renameBase(id: string, request: UpdateBaseRequest): Promise<KnowledgeBase> {
    // Lock order is transition, group, base. Pause owns a transition while
    // draining publications, including restores that need the group queue.
    const keys = Object.keys(request.config ?? {})
    const encoder = keys.some(key => /^(?:embedding|localEmbedding|ovPython|ovModelDir)/.test(key))
    const exclusive = encoder || keys.some(key => ['smb', 'shared', 'sharepoint'].includes(key))
    const save = () => this.renameBaseChecked(id, request)
    const write = () => exclusive ? this.withBaseWriteLock(id, save) : save()
    const edit = () => request.group === undefined ? write() : this.withGroupWrite(write)
    return encoder ? this.processingGate.change(edit) : edit()
  }

  private async renameBaseChecked(id: string, request: UpdateBaseRequest): Promise<KnowledgeBase> {
    const store = this.requireStore()
    if (!store.getBase(id)) throw new NotFoundError('knowledge base not found')
    const group = request.group?.trim()
    const policyBefore = accessPolicy(store.getBase(id))
    const patch = withoutBaseOwnership(request.config)
    const before = this.getConfigFor(id)
    const prospective = resolveConfigFor(this.baseConfig, store.getConfigOverrides(), mergeBaseConfig(store.getBase(id)?.config, patch ?? {}))
    checkLayout(prospective, patch)
    const checking = !!patch && prospective.embeddingProvider === 'local' && runtimeSettings(prospective) !== runtimeSettings(before)
    const identity = checking ? await this.prepareEncoder(prospective, false) : undefined
    const backfill = !!patch && this.checkEmbeddingModelChange(store.getBase(id)!, before, prospective)
    const update = (current: KnowledgeBase): KnowledgeBase => {
      if (patch && (current.config?.sharepoint?.delegated || patch.sharepoint?.delegated)) {
        throw new ConflictError('Delegated OneDrive base configuration cannot be changed.')
      }
      let config = patch && mergeBaseConfig(current.config, patch)
      if (config && patch && 'sharepoint' in patch) {
        const proposed = config.sharepoint
        const prior = current.config?.sharepoint
        if (proposed != null && (typeof proposed.driveId !== 'string' || !proposed.driveId.trim() || typeof proposed.target !== 'string' || !proposed.target.trim())) throw new ConflictError('A SharePoint source needs a resolved drive ID and target')
        if (prior && proposed && prior.driveId === proposed.driveId) {
          // Only synchronization owns cursors, progress and reconciliation.
          config = { ...config, sharepoint: prior }
        } else if (prior || proposed) {
          if (proposed && !prior && (this.directorySyncChains.has(id)
            || [...this.indexing.values()].some(task => task.baseId === id)
            || [...this.jobSnapshots().values()].some(job => job.baseId === id && (!job.done || job.suspended || job.retainResumeRecord))
            || documentHeaders(store, id).some(doc => !doc.sharePointItemId))) {
            throw new ConflictError('Connect a drive to an empty base with no local imports in progress.')
          }
          if (this.sharePointSyncChains.has(id) || this.hasForeignDriveDocuments(current.id, proposed?.driveId)) {
            throw new ConflictError('Finish synchronization and remove documents from the previous drive before changing this source. A separate base can use the new drive immediately.')
          }
          const { sharepoint: _old, ...rest } = config
          config = proposed ? { ...rest, sharepoint: { driveId: proposed.driveId, target: proposed.target, siteId: proposed.siteId, oneDrive: proposed.oneDrive } } : rest
        } else {
          const { sharepoint: _empty, ...rest } = config
          config = rest
        }
      }
      const updated: KnowledgeBase = {
        ...current,
        name: request.name?.trim() || current.name,
        description: request.description?.trim() ?? current.description,
        ...(group !== undefined ? { group: group || undefined } : {}),
        ...(patch ? { config } : {}),
        updatedAt: Date.now(),
      }
      if (patch) {
        const effective = resolveConfigFor(this.baseConfig, store.getConfigOverrides(), updated.config)
        if (this.checkEmbeddingModelChange(current, this.getConfigFor(id), effective) !== backfill) {
          throw new ConflictError('The base changed during model selection. Retry the change.')
        }
        if (checking) {
          if (runtimeSettings(effective) !== runtimeSettings(prospective) || [...this.indexing.values()].some(job => job.baseId === id)) {
            throw new ConflictError('Wait for outstanding changes to finish before switching the encoder')
          }
          this.assertPublishedEncoder(current, effective.embeddingModel, identity)
        }
      }
      return updated
    }
    if (group && !store.getGroups().includes(group)) update(store.getBase(id)!)
    return this.saveWithBackfill(backfill ? [id] : [], async () => {
      const next = await this.registerGroupForWrite(store, group, async () => {
        const saved = await store.patchBase(id, update)
        if (!saved) throw new NotFoundError('knowledge base not found')
        return saved
      })
      if (policyBefore !== accessPolicy(next)) this.endDelegatedWork(id)
      if (patch) this.access.clear()
      if (!eligibleUploadDefault(next) && store.getDefaultBaseId() === id) await store.setDefaultBaseId(undefined)
      return next
    })
  }

  /** Record chunks the model marked irrelevant; future searches skip them. */
  omitChunks(agentId: string | undefined, chunkIds: readonly string[]): number {
    if (!agentId) throw new InvalidRequestError('Omitting results requires an active conversation')
    const set = this.omittedChunks.get(agentId) ?? new Set<string>()
    // Never evict an earlier choice silently or apply half of a request.
    if (chunkIds.length > 4096) throw new InvalidRequestError('At most 4096 omissions per conversation.')
    const store = this.requireStore()
    const additions = new Set<string>()
    for (const id of chunkIds) {
      if (typeof id !== 'string' || !id || id.length > 256 || set.has(id) || additions.has(id)) continue
      const chunk = store.getChunk(id, false)
      if (chunk && this.documentVisibleToService(chunk.docId)) additions.add(id)
    }
    if (set.size + additions.size > 4096) throw new InvalidRequestError('At most 4096 omissions per conversation.')
    for (const id of additions) set.add(id)
    if (additions.size) this.omittedChunks.set(agentId, set)
    return additions.size
  }

  /** Chunk ids already dropped for this agent. */
  omittedFor(agentId: string | undefined): ReadonlySet<string> {
    return (agentId && this.omittedChunks.get(agentId)) || new Set<string>()
  }

  /** Base ids a caller may see: unowned/shared bases plus their own private bases. */
  private visibleBaseIds(user: SessionUser | undefined): Set<string> {
    const store = this.requireStore()
    const all = store.listBases()
    return new Set(all.filter(base => this.ownerAllows(user, base)).map(base => base.id))
  }

  /** Create a base owned by the signed-in user (private unless later shared). */
  /** Whether this user owns the private base (readers may only write there). */
  baseOwnedBy(user: SessionUser, baseId: string): boolean {
    const base = this.requireStore().getBase(baseId)
    return base?.config?.ownerId !== undefined && base.config.ownerId === user.id && !base.config.shared
  }

  async createBaseFor(user: SessionUser | undefined, request: CreateBaseRequest): Promise<KnowledgeBase> {
    const ownedId =
      this.authMode !== 'none' && user !== undefined && !user.permissions.includes('settings') ? user.id : undefined
    // Ownership is always decided here, never by the caller: a payload-supplied
    // `ownerId` must not create a base owned by (or hidden from) someone else.
    const config = withoutBaseOwnership(request.config)
    if (config?.sharepoint?.delegated !== undefined) throw new InvalidRequestError('Create a delegated OneDrive base through the OneDrive connector.')
    if (ownedId === undefined) {
      return this.createBase(config === undefined ? request : { ...request, config })
    }
    return this.createBase({ ...request, config: { ...(config ?? {}), ownerId: ownedId } })
  }

  listBases(baseIds?: readonly string[], forTools = false): BaseSummary[] {
    const store = this.requireStore()
    const allowed = baseIds === undefined ? undefined : new Set(baseIds)
    const bases = store.listBases().filter(base => (allowed === undefined || allowed.has(base.id)) && (!forTools || this.baseVisibleToService(base.id)))
    if (bases.length === 0) return []
    const defaultBaseId = this.getDefaultBaseId()
    const byBase = new Map(bases.map(base => [base.id, [] as KnowledgeDocument[]]))
    for (const doc of documentHeaders(store)) {
      if (!forTools || !graphPublicationPending(store.getBase(doc.baseId), doc)) byBase.get(doc.baseId)?.push(doc)
    }
    return bases.map(base => summarizeBase(base, byBase.get(base.id)!, defaultBaseId))
  }

  // ── SharePoint / OneDrive (Microsoft Graph) ───────────────────────────────

  /** True when the app registration needed for graph-backed bases is complete. */
  sharePointConfigured(): boolean {
    const config = this.getConfig()
    return config.sharepointTenantId.trim() !== ''
      && config.sharepointClientId.trim() !== ''
      && config.sharepointClientSecret !== ''
  }

  /** Resolve a site URL / OneDrive UPN / drive id through Graph before creating a base. */
  async resolveSharePoint(target: string): Promise<SharePointResolvedDrive> {
    return new GraphClient(this.graphConfig()).resolveDrive(target)
  }

  /** Last sync state and origin of one graph-backed base. */
  sharePointStatus(baseId: string): SharePointStatus {
    const store = this.requireStore()
    const base = store.getBase(baseId)
    if (base === undefined) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    const source = base.config?.sharepoint
    if (source?.delegated) throw new NotFoundError('SharePoint base not found')
    return {
      configured: this.sharePointConfigured(),
      documentCount: documentHeaders(store, baseId).length,
      ...(source ? { source: visibleDrive(source) } : {}),
      ...(source?.lastSync !== undefined ? { lastSync: source.lastSync } : {}),
    }
  }

  /**
   * Run one delta sync for a graph-backed base. The cursor is only persisted
   * after a complete, failure-free run; a failed item keeps the previous
   * cursor so the next sync retries that delta window.
   */
  async syncSharePointBase(baseId: string, integrity?: { drive: string; repair: boolean }): Promise<SharePointSyncResult> {
    this.assertProcessingActive()
    return this.withSharePointSyncLock(baseId, async () => {
      const store = this.requireStore()
      const base = store.getBase(baseId)
      if (base === undefined) throw new NotFoundError(`knowledge base not found: ${baseId}`)
      let source = base.config?.sharepoint
      if (!source || source.delegated) throw new NotFoundError('SharePoint base not found')
      const driveId = source.driveId
      if (integrity && integrity.drive !== driveId) throw new ConflictError('Drive changed during integrity check')
      const startedAt = Date.now()
      const resetEnumeration = async () => {
        const epoch = crypto.randomUUID()
        const updated = await this.withProcessingPublication(baseId, this.shutdown.signal, () => undefined, () => store.patchBase(baseId, current => {
          if (current.config?.sharepoint?.driveId !== driveId) throw new Error('Graph source changed during synchronization')
          const next = { ...current.config.sharepoint, reconciliation: epoch, deltaToken: undefined, deltaLink: undefined, continuation: undefined }
          return { ...current, config: { ...current.config, sharepoint: next }, updatedAt: Date.now() }
        }))
        if (!updated?.config?.sharepoint) throw new NotFoundError('Graph base no longer exists')
        return updated.config.sharepoint
      }
      const counts = { created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 0 }
      const checkpoint = () => this.processingGate.wait(baseId, this.shutdown.signal)
      const enumeration = { pages: 0, items: 0 }
      let report: SharePointSyncItem[] = []
      const run = (current: SharePointSource) => syncSharePoint({
        baseId, source: current, counts, report, enumeration, client: new GraphClient(this.graphConfig(), fetch, checkpoint), host: this.sharePointHost(baseId, driveId), processingEpoch: () => this.processingGate.signal,
        directorySids: this.authService.usesDirectorySids, checkpoint,
        signal: this.shutdown.signal,
      })
      let outcome
      try {
        // A new pass starts with a fresh marker. A failed or interrupted pass
        // can never preserve an unseen item by using yesterday's marker.
        let unusableCursor = false
        if (source.deltaLink) {
          try { new GraphClient(this.graphConfig()).validateCursor(source.deltaLink) } catch { unusableCursor = true }
        }
        // A tokenless retry may no longer contain an item published before
        // the first cursor was saved. Only a resumed slice of the same full
        // enumeration can reuse its marker, including its identity policy.
        const continuing = source.continuation?.directorySids === this.authService.usesDirectorySids
        const initial = !source.deltaLink && !source.deltaToken
        // A delta cannot repair a lost local copy of an unchanged remote
        // file. Start a fresh enumeration once, preserving in-flight slices.
        if ((integrity?.repair && !source.reconciliation && !source.continuation)
          || unusableCursor || (initial && (!source.reconciliation || !continuing))
          || (source.reconciliation && !continuing)
          || ((source.directorySids ?? false) !== this.authService.usesDirectorySids && !source.reconciliation && (source.deltaToken || source.deltaLink))) {
          source = await resetEnumeration()
        }
        // Consume a saved full-scan slice before publishing any of its rows.
        // Keep its cursor only in memory. If the process dies before the next
        // checkpoint, a fresh epoch must sweep even the rows in this slice.
        if (source.reconciliation && source.continuation) {
          const epoch = source.reconciliation
          const updated = await this.withProcessingPublication(baseId, this.shutdown.signal, () => undefined, () => store.patchBase(baseId, current => {
            const live = current.config?.sharepoint
            if (live?.driveId !== driveId || live.reconciliation !== epoch) throw new ConflictError('Graph source changed during synchronization')
            return { ...current, config: { ...current.config, sharepoint: { ...live, continuation: undefined } }, updatedAt: Date.now() }
          }))
          if (!updated) throw new NotFoundError('Graph base no longer exists')
        }
        try { outcome = await run(source) } catch (error) {
          if (!(error instanceof GraphDeltaExpired) || !(source.deltaLink || source.deltaToken || source.continuation)) throw error
          // The new enumeration resets unresolved failures. Retain the
          // operations whose counts survive the restart, in execution order.
          report = report.filter(row => row.action !== 'failed')
          source = await resetEnumeration()
          outcome = await run(source)
        }
        if (source.reconciliation && outcome.deltaCommitted) {
          const removed = []
          for (const doc of documentHeaders(store, baseId)) {
            if (doc.sharePointDriveId !== driveId || doc.sharePointReconciliation === source.reconciliation) continue
            await this.processingGate.wait(baseId, this.shutdown.signal)
            await this.removeSharePointDocument(baseId, doc.id, driveId)
            removed.push({ path: doc.sharePointPath ?? doc.fileName ?? doc.title, action: 'deleted' as const, documentId: doc.id })
            counts.deleted++
          }
          if (removed.length) outcome = { ...outcome, items: [...outcome.items, ...removed],
            deleted: outcome.deleted + removed.length, status: 'synced' as const }
        }
        outcome = { ...outcome, startedAt, finishedAt: Date.now() }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        // Keep the previous cursor: the next sync re-reads the same window.
        await this.recordSharePointSync(baseId, driveId, {
          startedAt,
          finishedAt: Date.now(),
          status: 'failed',
          ...counts,
          error: safeIndexingErrorMessage(message),
        }).catch(() => {})
        throw new Error(`SharePoint sync failed: ${message}`)
      }
      await this.recordSharePointSync(baseId, driveId, {
        startedAt,
        finishedAt: outcome.finishedAt,
        status: outcome.status,
        created: outcome.created,
        updated: outcome.updated,
        unchanged: outcome.unchanged,
        deleted: outcome.deleted,
        failed: outcome.failed,
        pendingRetries: outcome.pendingRetries,
        pendingRetriesLowerBound: outcome.pendingRetriesLowerBound,
      }, outcome.deltaCommitted ? outcome.deltaToken : undefined, outcome.continuation, outcome.deltaCommitted ? outcome.deltaLink : undefined)
      const { deltaToken: _cursor, deltaLink: _link, continuation: _paging, ...result } = outcome
      return result
    })
  }

  private hasForeignDriveDocuments(baseId: string, driveId?: string): boolean {
    const store = this.requireStore()
    return store.hasForeignDriveDocuments?.(baseId, driveId) ?? documentHeaders(store, baseId).some(doc =>
      (doc.sharePointDriveId !== undefined || doc.sharePointItemId !== undefined) && (!driveId || doc.sharePointDriveId !== driveId))
  }

  private graphNeedsProjection(base: KnowledgeBase | undefined): boolean {
    if (!base) return false
    if (base.config?.sharepoint?.delegated || base.config?.sharepoint?.reconciliation || this.hasForeignDriveDocuments(base.id, base.config?.sharepoint?.driveId)) return true
    if (!base.config?.sharepoint) return false
    const store = this.requireStore()
    return store.hasWithheldGraphDocuments?.(base.id) ?? documentHeaders(store, base.id).some(doc => doc.sharePointWithheld)
  }

  private requireCurrentDrive(baseId: string, driveId: string): void {
    if (this.requireStore().getBase(baseId)?.config?.sharepoint?.driveId !== driveId) throw new ConflictError('Graph source changed during synchronization')
  }

  private withSharePointSyncLock<T>(baseId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.sharePointSyncChains.get(baseId) ?? Promise.resolve()
    const run = previous.then(task, task)
    this.sharePointSyncChains.set(baseId, run)
    const cleanup = (): void => {
      if (this.sharePointSyncChains.get(baseId) === run) this.sharePointSyncChains.delete(baseId)
    }
    void run.then(cleanup, cleanup)
    return run
  }

  /** Keep SQLite open for the whole request, including any rollback
   * outside the publication lock. Pausing only drains active writes. */
  private async trackStorage<T>(work: () => Promise<T>): Promise<T> {
    this.shutdown.signal.throwIfAborted()
    this.citationBackfill.foreground()
    const task = work()
    this.storageTasks.add(task)
    try { return await task } finally { this.storageTasks.delete(task) }
  }

  private readonly activePublications = new Set<Promise<unknown>>()

  private async trackPublication<T>(write: () => Promise<T>): Promise<T> {
    const task = Promise.resolve().then(write)
    this.activePublications.add(task)
    try { return await task } finally { this.activePublications.delete(task) }
  }

  private async checkpoint(baseId: string, signal: AbortSignal | undefined, write: () => Promise<void>): Promise<void> {
    for (;;) {
      await this.processingGate.wait(baseId, signal)
      if (!this.processingGate.signal.aborted) return this.trackPublication(write)
    }
  }

  /** Renew remote evidence outside the write lock. Only the short local
   * transaction may finish while pause is draining, before pause returns. */
  private async withProcessingPublication<P, T>(baseId: string, signal: AbortSignal, prepare: () => P | Promise<P>,
    write: (prepared: P) => Promise<T>, current?: (prepared: P) => boolean): Promise<T> {
    for (;;) {
      await this.processingGate.wait(baseId, signal)
      const epoch = this.processingGate.signal
      if (epoch.aborted) continue
      const prepared = await prepare()
      const result = await this.withBaseWriteLock(baseId, async () => {
        signal.throwIfAborted()
        if (epoch.aborted || (current && !current(prepared))) return undefined
        return { value: await this.trackPublication(() => write(prepared)) }
      })
      if (result) return result.value
    }
  }

  private async recordSharePointSync(
    baseId: string,
    driveId: string,
    lastSync: NonNullable<SharePointSource['lastSync']>,
    deltaToken?: string,
    continuation?: SharePointSource['continuation'],
    deltaLink?: string,
  ): Promise<void> {
    const store = this.requireStore()
    const updated = await this.withProcessingPublication(baseId, this.shutdown.signal, () => undefined, () => store.patchBase(baseId, current => {
      if (current.config?.sharepoint?.driveId !== driveId) throw new ConflictError('Graph source changed during synchronization')
      const nextSource: SharePointSource = {
        ...current.config.sharepoint,
        // Once a window ends without a complete retry list, replaying the
        // same delta may overflow forever even if later deletions resolved
        // every item. Reconcile from the drive root on the next invocation.
        ...(lastSync.pendingRetriesLowerBound && !continuation
          ? { deltaLink: undefined, deltaToken: undefined, reconciliation: crypto.randomUUID() } : {}),
        continuation,
        ...(deltaLink !== undefined ? { deltaToken, deltaLink, reconciliation: undefined, directorySids: this.authService.usesDirectorySids } : {}),
        lastSync,
      }
      return { ...current, config: { ...current.config, sharepoint: nextSource }, updatedAt: Date.now() }
    }))
    if (!updated) throw new NotFoundError(`Graph base no longer exists`)
  }

  private sharePointHost(baseId: string, driveId: string): SharePointSyncHost {
    const store = this.requireStore()
    const byItem = new Map<string, string>()
    const byPath = new Map<string, string>()
    // Index once per serialized sync. Never keep raw document bodies alive or
    // remove a new item that happens to reuse a deleted item's path.
    for (const doc of documentHeaders(store, baseId)) {
      if (doc.sharePointDriveId !== driveId) continue
      if (doc.sharePointItemId) byItem.set(doc.sharePointItemId, doc.id)
      if (doc.sharePointPath) byPath.set(doc.sharePointPath, doc.id)
    }
    const lookup = (item: string, path = ''): KnowledgeDocument | undefined => {
      this.requireCurrentDrive(baseId, driveId)
      const id = item ? byItem.get(item) : byPath.get(path)
      const doc = id ? store.getDocument(id) : undefined
      if (doc?.baseId !== baseId || doc.sharePointDriveId !== driveId) return undefined
      return (item ? doc.sharePointItemId === item : doc.sharePointPath === path) ? doc : undefined
    }
    return {
      reconciledFiles: epoch => documentHeaders(store, baseId).flatMap(doc =>
        doc.sharePointDriveId === driveId && doc.sharePointReconciliation === epoch && doc.sharePointItemId
          ? [{ id: doc.sharePointItemId, path: doc.sharePointPath, eTag: doc.sharePointETag, size: doc.fileSize, acl: doc.acl }] : []),
      findDocument: async (_base, _drive, item, path) => {
        const doc = lookup(item, path)
        return doc === undefined ? undefined : { id: doc.id, sourceHash: doc.sourceHash }
      },
      ingest: async input => {
        if (input.baseId !== baseId || input.driveId !== driveId) throw new ConflictError(`Graph item belongs to another source`)
        const existing = lookup(input.itemId)
        const documentId = existing?.id ?? crypto.randomUUID()
        // Make a new row discoverable even if a follow-up write fails after
        // publication. Lookup still checks the live row and drive identity.
        byItem.set(input.itemId, documentId)
        const result = await this.ingestSharePointItem(input, existing, documentId)
        byPath.set(input.relPath, result.documentId)
        return result
      },
      restrict: async (_drive, item) => this.withBaseWriteLock(baseId, async () => {
        const doc = lookup(item)
        if (doc && !doc.sharePointWithheld) await store.putDocument({ ...doc, sharePointWithheld: true, acl: [],
          sharePointContentUpdatedAt: doc.sharePointContentUpdatedAt ?? doc.updatedAt ?? doc.createdAt,
          updatedAt: nextPublicationTime(doc.updatedAt) })
      }),
      remove: (base, documentId, signal) => this.removeSharePointDocument(base, documentId, driveId, signal),
    }
  }

  /**
   * Parse + chunk + embed one downloaded drive item through the normal upload
   * pipeline. The drive and item IDs identify a document. A complete index
   * with matching bytes, filename and MIME type can reuse its chunks.
   */
  private async ingestSharePointItem(input: SharePointIngestInput, existing?: KnowledgeDocument, documentId = existing?.id ?? crypto.randomUUID()): ReturnType<SharePointSyncHost['ingest']> {
    const store = this.requireStore()
    if (store.getBase(input.baseId) === undefined) {
      throw new Error('knowledge base no longer exists (deleted while syncing)')
    }
    const fileSize = input.bytes.byteLength
    const sourceHash = sharePointItemDigest(input.bytes)
    const stamp = { sharePointReconciliation: input.reconciliation, sharePointETag: input.eTag }
    const previousContentTime = existing?.sharePointContentUpdatedAt ?? existing?.updatedAt ?? existing?.createdAt
    let refreshReason: string | undefined
    if (this.indexing.has(documentId)) throw new Error('SharePoint item is currently being indexed')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.shutdown.signal, ...(input.signal ? [input.signal] : [])])
    const delegated = this.isDelegatedOneDriveBase(input.baseId)
    const title = existing?.sourceHash && existing.title !== existing.fileName ? existing.title : input.name
    const mimeType = mimeTypeForFileName(input.name, input.mimeType)
    this.startIndexingTask(documentId, { baseId: input.baseId, title, phase: 'parsing', total: 0, progress: 0, controller })
    let candidatePath: string | undefined
    let placeholder = false
    try {
      // A Graph delta may resend an intact item whose local original was
      // lost. Repair the pointer without touching its chunks or rerunning OCR.
      const external = !delegated && (existing?.externalOriginal ?? (!existing?.rawFilePath && this.baseConfig.externalOriginals === true))
      const repair = !external && store.raw && existing?.sourceHash === sourceHash && existing.fileName === input.name
        && existing.mimeType === mimeType && this.hasCurrentIndex(existing)
        && await this.savedSourceDigest(existing, signal) !== sourceHash
      if (repair) candidatePath = await store.raw!.write(input.baseId, `${documentId}.${crypto.randomUUID()}`, safeRawExtension(input.name), input.bytes)
      const marker = await this.withProcessingPublication(input.baseId, signal,
        () => input.grantEpoch?.aborted && input.refreshGrant ? input.refreshGrant() : input.acl, async grant => {
        this.requireCurrentDrive(input.baseId, input.driveId)
        const current = store.getDocument(documentId)
        if (!store.getBase(input.baseId) || (existing && (!current || current.baseId !== input.baseId
          || current.sharePointDriveId !== input.driveId || current.sharePointItemId !== input.itemId))) {
          throw new Error('document_generation_target_missing')
        }
        if (current && current.sourceHash === sourceHash && current.fileName === input.name && current.mimeType === mimeType && this.hasCurrentIndex(current)) {
          if (repair || current.fileSize !== fileSize || current.sharePointWithheld || !sameAcl(current.acl, grant) || current.sharePointPath !== input.relPath
            || current.sharePointETag !== input.eTag || current.sharePointReconciliation !== input.reconciliation) {
            refreshReason = repair ? 'Restored the local original without reindexing' : 'Refreshed metadata and permissions without reindexing'
            await this.writeExemptRevision(current, { ...current, sharePointContentUpdatedAt: previousContentTime, fileSize, ...(repair ? { rawFilePath: candidatePath } : {}), sharePointWithheld: undefined, acl: grant, sharePointPath: input.relPath, ...stamp,
              updatedAt: nextPublicationTime(current.updatedAt) }, next => store.putDocument(next))
          }
          return undefined
        }
        // Revoke access before parsing changed bytes. Keep the old revision
        // intact and inaccessible until its replacement is ready. Graph will
        // replay an unfinished delta, so no private candidate needs recovery.
        const now = nextPublicationTime(current?.updatedAt)
        const guarded: KnowledgeDocument = {
          ...(current ?? { id: documentId, baseId: input.baseId, title, fileName: input.name, sourceType: 'file', charCount: 0,
            chunkCount: 0, createdAt: now, sharePointDriveId: input.driveId, sharePointItemId: input.itemId }),
          acl: [], sharePointWithheld: true, sharePointContentUpdatedAt: previousContentTime, updatedAt: now,
        }
        await store.putDocument(guarded)
        // A withheld row from a stopped first sync owns the processor job
        // until its first publication, even across a service restart.
        placeholder = !current?.sourceHash
        if (!current) await this.reconcileExemptStorage(guarded)
        return guarded
      })
      if (!marker) {
        if (repair && existing?.rawFilePath) await store.raw?.delete(existing.rawFilePath).catch(() => {})
        return { documentId, action: 'unchanged', ...(refreshReason && { reason: refreshReason }) }
      }
      signal.throwIfAborted()
      // A versioned path lets the database pointer change atomically with
      // the ACL and chunks. Never overwrite a file held by an older reader.
      if (!external) candidatePath ??= await store.raw?.write(input.baseId, `${documentId}.${crypto.randomUUID()}`, safeRawExtension(input.name), input.bytes)
      const extracted = await this.extractDocumentText({
        baseId: input.baseId, documentId, fileName: input.name, mimeType, bytes: input.bytes, signal, reuseCompleted: true,
      })
      input.releaseBytes?.()
      if (!extracted.text.trim()) throw new Error('parsed document is empty')
      const config = this.getConfigFor(input.baseId)
      const { chunks, embeddingError } = await this.buildChunks(input.baseId, documentId, title, extracted.text,
        config, this.processingChunks(extracted, config, input.name), undefined, signal, extracted.processing.revision)
      if (embeddingError !== undefined) throw new Error('SharePoint embedding failed')
      await this.withProcessingPublication(input.baseId, signal, () => input.refreshGrant ? input.refreshGrant() : input.acl, async grant => {
        signal.throwIfAborted()
        this.requireCurrentDrive(input.baseId, input.driveId)
        const contentHash = sha256(extracted.text)
        // Each Graph item has its own stable identity and ACL, even for identical content.
        const { incomplete: _incomplete, embeddingError: _error, errorCode: _code, ...rest } = marker
        const updatedAt = nextPublicationTime(marker.updatedAt)
        await this.writeExemptRevision(marker, {
          ...rest, sharePointWithheld: undefined, title, fileName: input.name, mimeType, sourceHash, fileSize, rawFilePath: candidatePath, externalOriginal: external || undefined,
          rawText: extracted.text, contentHash, processing: extracted.processing,
          charCount: extracted.text.length, tokenCount: estimateTokens(extracted.text),
          ...completedChunkState(chunks.length), sharePointPath: input.relPath, acl: grant, ...stamp,
          updatedAt, sharePointContentUpdatedAt: existing?.sourceHash === sourceHash ? previousContentTime : updatedAt,
        }, next => this.publishGeneration(store, next, chunks, { expectedUpdatedAt: marker.updatedAt }))
        if (marker.rawFilePath) await store.raw?.delete(marker.rawFilePath).catch(() => {})
        await this.touchBase(input.baseId)
      })
      return { documentId, action: placeholder ? 'created' : 'updated' }
    } catch (error) {
      const current = store.getDocument(documentId)
      if (candidatePath && current?.rawFilePath !== candidatePath) await store.raw?.delete(candidatePath).catch(() => {})
      // The withheld row owns this item's processor receipt and job ID.
      // Another sync must find it before deciding to submit new work.
      if (placeholder && requiresProcessorRecovery(error)) throw error
      if (placeholder && extensionOf(input.name) === 'pdf') {
        const saved = await this.artifacts.getJob(input.baseId, documentId)
        if (saved?.state === 'completed' && ['mineru', 'mineru-local'].includes(saved.artifact?.provider ?? '')) throw error
      }
      if (placeholder && current && !current.sourceHash && !this.shutdown.signal.aborted) await this.withBaseWriteLock(input.baseId, async () => {
        if (this.shutdown.signal.aborted || !samePublication(current, store.getDocument(documentId))) return
        await store.deleteDocument(documentId)
        await this.reconcileExemptStorage(current, true)
      })
      if (placeholder) await this.deleteOrphanArtifacts(input.baseId, documentId)
      throw error
    } finally {
      this.indexing.delete(documentId)
      this.processingProgress.delete(documentId)
    }
  }

  private async deleteOrphanArtifacts(baseId: string, documentId: string): Promise<void> {
    if (this.requireStore().getDocument(documentId)) return
    this.evictCitationCaches(documentId)
    try {
      await this.artifacts.deleteDocument(baseId, documentId)
    } catch {
      this.ctx.logger.warn(`knowledge: artifact cleanup deferred for ${documentId}`)
    }
  }

  private async removeSharePointDocument(baseId: string, documentId: string, driveId: string, request?: AbortSignal): Promise<void> {
    const signal = request ? AbortSignal.any([request, this.shutdown.signal]) : this.shutdown.signal
    const store = this.requireStore()
    if (store.getDocument(documentId) === undefined) return
    // A delta-sync removal is a normal delete: capture the row's exact quota
    // marker under the base write lock (serializing it with a manual delete or
    // `conflict: 'replace'`), then credit it after the row is gone. A row that
    // never charged has no marker and credits nothing.
    await this.withProcessingPublication(baseId, signal, () => undefined, async () => {
      const doc = store.getDocument(documentId)
      if (doc === undefined || doc.baseId !== baseId) return
      this.requireCurrentDrive(baseId, driveId)
      if (doc.sharePointDriveId !== driveId) throw new ConflictError('Graph item belongs to another source')
      const credits = await this.captureQuotaCredits([doc])
      signal.throwIfAborted()
      await this.removePublishedDocument(doc, credits)
      await this.touchBase(baseId)
    })
  }

  private graphConfig(): GraphAuthConfig {
    const config = this.getConfig()
    const tenantId = config.sharepointTenantId.trim()
    const clientId = config.sharepointClientId.trim()
    const clientSecret = config.sharepointClientSecret
    if (tenantId === '' || clientId === '' || clientSecret === '') {
      throw new Error('SharePoint/OneDrive is not configured: set the tenant id, client id and client secret in the knowledge settings')
    }
    return {
      tenantId,
      clientId,
      clientSecret,
      resolveDirectorySids: this.authService.usesDirectorySids,
      ...(config.sharepointBaseUrl.trim() !== '' ? { baseUrl: config.sharepointBaseUrl.trim() } : {}),
      ...(config.sharepointTokenUrl.trim() !== '' ? { tokenUrl: config.sharepointTokenUrl.trim() } : {}),
    }
  }

  // ── groups ────────────────────────────────────────────────────────────────

  listGroups(): string[] {
    return [...this.requireStore().getGroups()].sort((a, b) => a.localeCompare(b))
  }

  // Group labels and library membership share one serialization order.
  private groupWrites: Promise<void> = Promise.resolve()
  private withGroupWrite<T>(run: () => Promise<T>): Promise<T> {
    const work = this.groupWrites.then(async () => {
      await this.requireStore().reconcileGroupChange()
      return run()
    })
    this.groupWrites = work.then(() => {}, () => {})
    return work
  }

  /** Called inside the group queue when assigning a label. A failed or
   * cancelled write must not leave an empty new group in the sidebar. */
  private async registerGroupForWrite<T>(store: Store, group: string | undefined, write: () => Promise<T>): Promise<T> {
    if (!group) return write()
    const previous = store.getGroups()
    if (previous.includes(group)) return write()
    try {
      await store.setGroups([...previous, group])
      return await write()
    } catch (error) {
      // A lost acknowledgement may follow a committed base write.
      if (!store.listBases().some(row => row.group === group)) await store.setGroups(previous)
      throw error
    }
  }

  private publishGroupedBase(store: Store, base: KnowledgeBase, validate?: () => void): Promise<void> {
    const publish = () => this.registerGroupForWrite(store, base.group, async () => {
      validate?.()
      await store.putBase(base)
    })
    return base.group ? this.withGroupWrite(publish) : publish()
  }

  async createGroup(name: string): Promise<string[]> {
    return this.withGroupWrite(() => this.createGroupLocked(name))
  }

  private async createGroupLocked(name: string): Promise<string[]> {
    const store = this.requireStore()
    const trimmed = name.trim()
    if (trimmed.length === 0) throw new InvalidRequestError('group name is required')
    const groups = new Set(store.getGroups())
    if (groups.has(trimmed)) throw new ConflictError(`group "${trimmed}" already exists`)
    groups.add(trimmed)
    await store.setGroups([...groups])
    return [...groups].sort((a, b) => a.localeCompare(b))
  }

  async renameGroup(from: string, to: string): Promise<string[]> {
    return this.withGroupWrite(() => this.renameGroupLocked(from, to))
  }

  private async renameGroupLocked(from: string, to: string): Promise<string[]> {
    const store = this.requireStore()
    const trimmed = to.trim()
    if (!from.trim() || !trimmed) throw new InvalidRequestError('group name is required')
    const groups = new Set(store.getGroups())
    if (!groups.has(from)) throw new NotFoundError(`group "${from}" does not exist`)
    if (groups.has(trimmed) && from !== trimmed) throw new ConflictError(`group "${trimmed}" already exists`)
    await store.reconcileGroupChange({ from, to: trimmed })
    return this.listGroups()
  }

  async deleteGroup(name: string): Promise<void> {
    if (!name.trim()) throw new InvalidRequestError('group name is required')
    return this.withGroupWrite(() => this.requireStore().reconcileGroupChange({ from: name }))
  }

  // ── documents ─────────────────────────────────────────────────────────────

  async addTextDocument(request: AddTextDocumentRequest, quota?: ImportQuota): Promise<KnowledgeDocument> {
    return this.trackStorage(() => this.runAddTextDocument(request, quota))
  }

  private async runAddTextDocument(request: AddTextDocumentRequest, quota?: ImportQuota): Promise<KnowledgeDocument> {
    this.assertProcessingActive()
    const store = this.requireStore()
    if (store.getBase(request.baseId) === undefined) throw new Error(`knowledge base not found: ${request.baseId}`)
    this.requireLocalUpload(request.baseId, request.parentDirectoryId)
    if (request.content.trim().length === 0) throw new InvalidRequestError('document content is empty')
    return this.ingestDocument({
      baseId: request.baseId,
      title: request.title.trim() || 'untitled',
      sourceType: 'text',
      ...(request.parentDirectoryId !== undefined ? { parentDirectoryId: request.parentDirectoryId } : {}),
      text: request.content,
      ...(quota !== undefined ? { quota } : {}),
    })
  }

  private requireLocalUpload(baseId: string, parentDirectoryId?: string): void {
    if (this.requireStore().getBase(baseId)?.config?.sharepoint) {
      throw new ConflictError('Upload files to the connected drive and run Graph sync, or choose a local knowledge base.')
    }
    this.requireUploadParent(baseId, parentDirectoryId)
  }

  private requireUploadParent(baseId: string, parentDirectoryId?: string): void {
    if (parentDirectoryId === undefined) return
    const parent = this.requireStore().getDocument(parentDirectoryId)
    if (!parent || parent.baseId !== baseId || parent.sourceType !== 'directory') {
      throw new NotFoundError('parentDirectoryId must identify a directory in the target knowledge base')
    }
  }

  async addFileDocument(request: AddFileDocumentRequest, quota?: ImportQuota, actor?: SessionUser): Promise<KnowledgeDocument & { skipped?: boolean }> {
    return this.trackStorage(() => this.runAddFileDocument(request, quota, actor))
  }

  private async runAddFileDocument(request: AddFileDocumentRequest, quota?: ImportQuota, actor?: SessionUser): Promise<KnowledgeDocument & { skipped?: boolean }> {
    this.assertProcessingActive()
    const store = this.requireStore()
    if (store.getBase(request.baseId) === undefined) throw new Error(`knowledge base not found: ${request.baseId}`)
    this.requireLocalUpload(request.baseId, request.parentDirectoryId)
    // Reject unsupported formats before the row is created (Cherry's
    // `assertSupportedKnowledgeFilePath`): a binary/image/archive must not be
    // decoded into garbage text and imported as a real document.
    if (!supportsDocument(request.fileName)) {
      throw new InvalidRequestError(`Unsupported knowledge file type: ${request.fileName}`)
    }
    // Directory imports (and some upload clients) omit the MIME; derive it from
    // the extension so raw previews do not fall back to octet-stream.
    const mimeType = mimeTypeForFileName(request.fileName, request.mimeType)
    // Hash the original bytes up front. The duplicate check runs under the same
    // per-base write lock as the placeholder insert, so a concurrent re-drop of
    // identical bytes cannot create a second row even before parsing.
    const sourceBytes = decodeBase64(request.contentBase64)
    const sourceHash = sha256Bytes(sourceBytes)
    // Cherry Studio parity: publish the row FIRST (with "parsing" status) and
    // return immediately; the parse+embed runs on a per-base worker pool
    // (concurrency 5) and the row flips processing → completed/failed as it
    // goes, exactly like Cherry's create-then-index jobs.
    //
    // Conflict resolution, rename suffixing and the placeholder persist all
    // run under the per-base write lock: two concurrent imports of the same
    // file name must not both pass the "taken" check and end up with the same
    // fileName (the rename strategy would silently degrade to keep).
    const lifetime = actor && this.authMode !== 'none' ? AbortSignal.any([this.shutdown.signal, this.authService.sessionSignal(actor)]) : this.shutdown.signal
    const candidate = () => store.findDocumentBySourceHash(request.baseId, sourceHash)
      ?? store.findDocumentByFileName(request.baseId, request.fileName, request.parentDirectoryId)
    const lockResult = await this.withProcessingPublication(request.baseId, lifetime, async () => {
      if (!actor) return undefined
      const match = candidate()
      if (!match) return () => candidate() === undefined
      const guard = this.documentReadGuard(match.id)
      if (!await this.canAccessDocument(actor, match.id, lifetime)) throw new NotFoundError('document not found')
      return () => guard() && candidate()?.id === match.id
    }, async () => {
      if (actor && !actor.permissions.includes('settings') && !this.baseOwnedBy(actor, request.baseId)) {
        throw new AuthError(403, 'forbidden', 'Uploads require a private base owned by this account')
      }
      // A base delete that waited behind this lock must not let the import
      // create a placeholder under a base that no longer exists.
      if (store.getBase(request.baseId) === undefined) {
        throw new Error(`knowledge base not found: ${request.baseId}`)
      }
      this.requireLocalUpload(request.baseId, request.parentDirectoryId)
      // Content-hash idempotency first: re-dropping the same bytes must be a
      // no-op regardless of the conflict strategy or file name. This also
      // covers a placeholder whose parse is still running (its sourceHash is
      // already persisted) and a failed parse (the raw source remains for an
      // explicit reindex).
      const duplicate = store.findDocumentBySourceHash(request.baseId, sourceHash)
      if (duplicate !== undefined) {
        return { skippedDoc: duplicate }
      }
      // Re-run the conflict check against the freshest document list (a
      // concurrent add may have landed since the first pass above).
      const conflictStrategyNow = request.conflict ?? this.getConfigFor(request.baseId).conflictStrategy
      const existing = store.findDocumentByFileName(request.baseId, request.fileName, request.parentDirectoryId)
      if (existing) {
        if (conflictStrategyNow === 'keep') return { skippedDoc: existing }
        if (conflictStrategyNow === 'replace') return { replacement: existing }
        if (conflictStrategyNow === 'detect') {
          throw new ConflictError(`same-name document exists: ${request.fileName} (id ${existing.id}) — re-upload with conflict=replace or conflict=rename`)
        }
      }
      const title = request.title?.trim()
      let resolvedFileName = request.fileName
      let suffix = ''
      if (existing && conflictStrategyNow === 'rename') {
        const dot = request.fileName.lastIndexOf('.')
        // A supported name may consist solely of its suffix, e.g. .xlsx.
        const base = dot >= 0 ? request.fileName.slice(0, dot) : request.fileName
        const ext = dot >= 0 ? request.fileName.slice(dot) : ''
        let counter = 0
        do {
          suffix = `_${++counter}`
          resolvedFileName = base + suffix + ext
        } while (store.findDocumentByFileName(request.baseId, resolvedFileName, request.parentDirectoryId))
      }
      const resolvedTitle = title ? title + suffix : resolvedFileName
      const newDocId = crypto.randomUUID()
      const placeholder: KnowledgeDocument = {
        id: newDocId,
        baseId: request.baseId,
        title: resolvedTitle,
        sourceType: 'file',
        fileName: resolvedFileName,
        ...(mimeType !== undefined ? { mimeType } : {}),
        ...(request.parentDirectoryId !== undefined ? { parentDirectoryId: request.parentDirectoryId } : {}),
        sourceHash,
        charCount: 0,
        chunkCount: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      // Persist the original bytes FIRST (Cherry's "import means copy"): the
      // base keeps its own stable source copy, reindex can re-read and re-parse
      // it, and a crash before/during parse is recoverable from the file
      // instead of being a lost upload.
      const initialBytes = storedDocumentBytes(store.raw ? sourceBytes.byteLength : undefined, 0, 0)
      const validateQuota = quota ? await this.chargeStorageQuota(quota, initialBytes) : undefined
      let newRawFilePath: string | undefined
      try {
        newRawFilePath = await store.raw?.write(request.baseId, newDocId, safeRawExtension(resolvedFileName), sourceBytes)
        const storedDoc: KnowledgeDocument = { ...placeholder, rawFilePath: newRawFilePath, processingQuotaEnforced: !!quota,
          ...(quota ? { importedBy: quota.userId, quotaUserId: quota.userId, quotaChargedBytes: initialBytes } : {}) }
        lifetime.throwIfAborted()
        await store.putDocument(storedDoc, undefined, validateQuota)
        if (!storedDoc.quotaUserId) await this.reconcileExemptStorage(storedDoc)
        return { stored: storedDoc }
      } catch (error) {
        if (!store.getDocument(newDocId)) {
          if (newRawFilePath) await store.raw?.delete(newRawFilePath).catch(() => {})
          if (quota) await this.creditStorageQuota(quota, initialBytes)
        }
        throw error
      }
    }, guard => guard?.() ?? true)
    if ('replacement' in lockResult && lockResult.replacement) {
      return this.replaceUpload(lockResult.replacement, request, sourceBytes.byteLength, sourceHash, mimeType, quota, actor)
    }
    // keep-strategy skip: the duplicate already exists — report it instead of
    // creating a row (the caller surfaces it as "skipped", not as a failure).
    if ('skippedDoc' in (lockResult as { skippedDoc?: KnowledgeDocument })) {
      const skipped = (lockResult as { skippedDoc: KnowledgeDocument }).skippedDoc
      return { ...skipped, skipped: true }
    }
    const { stored } = lockResult
    if (!stored) throw new Error('missing upload placeholder')
    this.queueUploadedDocument(stored, quota, stored.rawFilePath ? undefined : request.contentBase64)
    return stored
  }

  /** Reparse an interrupted tracked generation without exposing it through the download API. */
  private async withTrackedSource<T>(doc: KnowledgeDocument, signal: AbortSignal, use: (bytes: Uint8Array) => Promise<T>): Promise<T> {
    const { sourceHash, fileSize, sharePointDriveId: drive, sharePointItemId: item } = doc
    if (!sourceHash || !fileSize || fileSize > sourceBufferBudget.limit) throw new DocumentChangedError(true)
    if (doc.sourcePath && !drive && !item) {
      const source = await this.importSnapshot(doc.baseId, doc.sourcePath, signal, doc)
      try {
        if (source.sourceHash !== sourceHash || source.fileSize !== fileSize) throw new DocumentChangedError(true)
        return await use(source.bytes)
      } finally { source.release() }
    }
    const graphSource = () => this.requireStore().getBase(doc.baseId)?.config?.sharepoint
    const current = () => graphSource()?.driveId === drive && !graphSource()?.delegated
    if (!drive || !item || doc.sharePointWithheld || !current()) throw new DocumentChangedError(true)
    const release = await sourceBufferBudget.acquire(fileSize, signal)
    try {
      const bytes = await this.processingGate.parse(doc.baseId, signal, attempt =>
        new GraphClient(this.graphConfig()).downloadItem(drive, item, attempt, fileSize))
      signal.throwIfAborted()
      if (!current() || bytes.byteLength !== fileSize || sha256Bytes(bytes) !== sourceHash) throw new DocumentChangedError(true)
      return await use(bytes)
    } finally { release() }
  }

  private async withStoredSource<T>(baseId: string, path: string | undefined, fallback: string | undefined,
    signal: AbortSignal, use: (bytes: Uint8Array) => Promise<T>, expectedHash?: string): Promise<T> {
    const raw = this.requireStore().raw
    const size = path ? await raw?.size(path) : undefined
    const length = size ?? (fallback === undefined ? undefined : Buffer.byteLength(fallback, 'base64'))
    if (length === undefined) throw new Error('raw copy is missing — cannot parse the file')
    const release = await sourceBufferBudget.acquire(Math.max(1, length), signal)
    try {
      const bytes = await this.processingGate.parse(baseId, signal, async attempt => {
        if (path && raw) return raw.read(path, attempt, length)
        return fallback === undefined ? null : decodeBase64(fallback)
      })
      signal.throwIfAborted()
      if (!bytes || bytes.byteLength !== length) throw new Error('stored source changed before parsing')
      if (expectedHash && sha256Bytes(bytes) !== expectedHash) throw new Error('Stored source differs from the recorded digest')
      return await use(bytes)
    } finally { release() }
  }

  /** Create a separate closure scope. The lock callback captures the decoded
   * buffer and original request, neither belongs to a disk-backed queue. */
  private queueUploadedDocument(stored: KnowledgeDocument, quota?: ImportQuota, fallbackPayload?: string): void {
    const store = this.requireStore()
    const { baseId, id: docId, title, parentDirectoryId, mimeType, rawFilePath, sourceHash } = stored
    const fileName = stored.fileName ?? title
    // The task's abort controller: a delete of the row or base aborts the
    // in-flight MinerU batch and embedding requests (Cherry's job cancel).
    const taskController = new AbortController()
    this.indexingFailures.delete(docId)
    // Queue the background parse+ingest. The task re-reads the persisted raw
    // copy instead of holding the payload in memory, so a large batch never
    // accumulates file contents in the queue; only a deployment without a raw
    // backend (e.g. in-memory test stores) keeps the payload for the task. A
    // failed import KEEPS its row (marked failed with the reason — Cherry
    // shows failed rows in the list, reindexable from the raw copy) instead of
    // vanishing from the list.
    const queued = async () => {
      const task = this.indexing.get(docId)
      if (task?.queued === queued) delete task.queued
      try {
        await this.processingGate.wait(baseId, taskController.signal)
        // Reserve source bytes before reading from disk or joining the parser
        // queue. All bases and path imports use the same weighted budget.
        const extracted = await this.withStoredSource(baseId, rawFilePath, fallbackPayload, taskController.signal,
          bytes => this.extractDocumentText({ baseId, documentId: docId, fileName, mimeType, bytes, signal: taskController.signal }), sourceHash)
        const text = extracted.text
        if (text.trim().length === 0) {
          throw new Error('parsed document is empty')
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
          sourceHash,
          text,
          processed: extracted,
          ...(quota !== undefined ? { quota } : {}),
        }, taskController.signal)
      } catch (error) {
        if (taskController.signal.reason === userCancellation) {
          try { await this.settleCancellation(stored) } finally { this.indexing.delete(docId) }
          return
        }
        this.indexing.delete(docId)
        taskController.abort()
        if (this.shutdown.signal.aborted) return
        if (isMetadataWriteFailure(error)) {
          this.ctx.logger.warn(`knowledge: import metadata write deferred for ${docId}; saved sources retained: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
        if ((error as { published?: boolean }).published === true) return
        const message = processorErrorMessage(error)
        // The row may have been deleted (or its base removed) while the task
        // was queued or running — never resurrect it (Cherry's deleting-guard).
        const current = store.getDocument(docId)
        if (!current || (!current.incomplete && (current.rawText !== undefined || current.chunkCount > 0))
          || current.baseId !== baseId || current.createdAt !== stored.createdAt
          || current.rawFilePath !== rawFilePath || current.sourceHash !== sourceHash || !store.getBase(baseId)) return
        this.indexingFailures.set(docId, {
          baseId,
          title,
          phase: 'parsing',
          code: 'parse_failed',
          message: safeIndexingErrorMessage(message),
          expireAt: Date.now() + FAILURE_LINGER_TTL_MS,
        })
        try {
          await store.putDocument({ ...current, embeddingError: message, errorCode: 'parse_failed', updatedAt: nextPublicationTime(current.updatedAt) })
        } catch {
          // best-effort: the row already exists; the status flip is cosmetic
        }
      } finally {
        this.processingProgress.delete(docId)
        this.indexing.delete(docId)
      }
    }
    this.startIndexingTask(docId, { baseId, title, phase: 'parsing', total: 0, progress: 0, controller: taskController, queued })
    this.enqueueIngest(baseId, queued)
  }

  /** Keep private work IDs out of the file list and cancellation API.
   * The original writer and its replacement can be active at the same time. */
  private documentTask(id: string) {
    const staged = this.replacing.get(id)
    return this.indexing.get(id) ?? (staged ? this.indexing.get(staged) : undefined)
  }

  private abortReplacement(id: string, reason?: unknown): boolean {
    const staged = this.replacing.get(id)
    if (!staged) return false
    const task = this.indexing.get(staged)
    const parser = this.processingControllers.get(staged)
    parser?.abort(reason)
    task?.controller?.abort(reason)
    return !!parser || !!task?.controller
  }

  /** Replacement IDs remain distinct. Neither a bad upload nor a rejected
   * charge can destroy the previously published document. */
  private async replaceUpload(previous: KnowledgeDocument, request: AddFileDocumentRequest, length: number,
    sourceHash: string, mimeType?: string, quota?: ImportQuota, actor?: SessionUser): Promise<KnowledgeDocument> {
    const store = this.requireStore()
    const baseId = previous.baseId
    const id = crypto.randomUUID()
    const title = request.title?.trim() || request.fileName
    const controller = new AbortController()
    const session = actor && this.authMode !== 'none' ? this.authService.sessionSignal(actor) : undefined
    const signal = AbortSignal.any([this.shutdown.signal, controller.signal, ...(session ? [session] : [])])
    if (this.replacing.has(previous.id)) throw new ConflictError('Another replacement of this document is in progress')
    this.replacing.set(previous.id, id)
    this.startIndexingTask(id, { baseId, title, phase: 'parsing', total: 0, progress: 0, controller })
    let rawFilePath: string | undefined
    try {
      // Do not retain a decoded buffer while waiting for admission or
      // embeddings. A replacement has no placeholder to read back from yet.
      const file = await this.withStoredSource(baseId, undefined, request.contentBase64, signal, async bytes => {
        rawFilePath = await store.raw?.write(baseId, id, safeRawExtension(request.fileName), bytes)
        return this.extractDocumentText({ baseId, documentId: id, replacementTarget: previous.id, bytes, fileName: request.fileName, mimeType, signal })
      }, sourceHash)
      if (!file.text.trim()) throw new Error('parsed document is empty')
      const config = this.getConfigFor(baseId)
      const { chunks, embeddingError } = await this.buildChunks(baseId, id, title, file.text, config,
        this.processingChunks(file, config, request.fileName), undefined, signal, file.processing.revision)
      if (embeddingError !== undefined) throw new Error('replacement embedding failed')
      // An immediate second upload can arrive while the original is parsing.
      // Let the first writer release its reservation before computing credit.
      while (this.indexing.has(previous.id)) {
        await this.processingGate.wait(baseId, signal)
        await new Promise(resolve => setTimeout(resolve, 20))
      }
      const bypassCeiling = quota === undefined
      const contentHash = sha256(file.text)
      return await this.withProcessingPublication(baseId, signal, async () => {
        signal.throwIfAborted()
        const old = store.getDocument(previous.id)
        if (!old || old.baseId !== baseId || old.createdAt !== previous.createdAt || old.fileName !== request.fileName || old.parentDirectoryId !== request.parentDirectoryId
          || old.sourceHash !== previous.sourceHash || this.indexing.has(old.id)) throw new ConflictError('the replacement target changed')
        const guard = actor && this.documentReadGuard(old.id)
        const validate = () => {
          signal.throwIfAborted()
          if (actor && ((!actor.permissions.includes('settings') && !this.baseOwnedBy(actor, baseId)) || !guard?.())) {
            throw new AuthError(403, 'forbidden', 'The replacement is no longer authorized')
          }
        }
        if (actor && !await this.canAccessDocument(actor, old.id, signal)) throw new NotFoundError('document not found')
        validate()
        const account = quota ?? await this.beginStorageQuota(this.storagePayer(old))
        const credits = await this.captureQuotaCredits([old])
        return { old, validate, account, credits }
      }, async ({ old, validate, account: quota, credits }) => {
        validate()
        this.requireLocalUpload(baseId, request.parentDirectoryId)
        if (!samePublication(old, store.getDocument(previous.id)) || this.indexing.has(old.id)) throw new ConflictError('the replacement target changed')
        this.assertUniqueContent(baseId, contentHash, old.id)
        const actual = storedDocumentBytes(rawFilePath ? length : undefined, file.text.length, chunks.length)
        const paid = credits.find(credit => credit.userId === quota?.userId)?.bytes ?? 0
        const delta = Math.max(0, actual - paid)
        const now = Date.now()
        const next: KnowledgeDocument = {
          id, baseId, title, sourceType: 'file', fileName: request.fileName, mimeType, rawFilePath,
          parentDirectoryId: request.parentDirectoryId, contentHash, sourceHash, rawText: file.text, processing: file.processing,
          charCount: file.text.length, tokenCount: estimateTokens(file.text), ...completedChunkState(chunks.length),
          createdAt: now, updatedAt: now,
          ...(quota ? { importedBy: quota.userId, quotaUserId: quota.userId, quotaChargedBytes: actual } : {}),
        }
        const validateQuota = quota ? await this.chargeStorageQuota(quota, delta, !bypassCeiling) : undefined
        try {
          signal.throwIfAborted()
          await this.publishGeneration(store, next, chunks, {
            replace: { id: old.id, createdAt: old.createdAt }, expectedUpdatedAt: old.updatedAt, validate: () => { validate(); validateQuota?.() },
          })
        } catch (error) {
          if (!store.getDocument(id)) {
            if (quota) await this.creditStorageQuota(quota, delta)
            throw error
          }
          // A journal acknowledgement may fail after the atomic commit.
          this.ctx.logger.warn('knowledge: replacement published, journal acknowledgement deferred')
        }
        for (const credit of credits) {
          for (const id of credit.baselineIds ?? []) this.storageQuotaLedgers.get(credit.userId)?.baseline.delete(id)
          await this.creditRemovedStorage(credit.quota, credit.userId === quota?.userId ? Math.max(0, credit.bytes - actual) : credit.bytes, credit.userId)
        }
        this.evictCitationCaches(old.id)
        if (old.rawFilePath) await store.raw?.delete(old.rawFilePath).catch(() => {})
        await this.artifacts.deleteDocument(baseId, old.id).catch(() => {})
        await this.touchBase(baseId)
        return next
      })
    } catch (error) {
      if (!store.getDocument(id)) {
        if (rawFilePath) await store.raw?.delete(rawFilePath).catch(() => {})
        await this.artifacts.deleteDocument(baseId, id).catch(() => {})
      }
      throw error
    } finally {
      // Failed staging rows are private and never enter the catalog.
      // Keep the failure visible on the original, unless it was deleted.
      const failure = this.indexingFailures.get(id)
      if (failure) {
        this.indexingFailures.delete(id)
        const row = documentHeaderById(store, previous.id)
        if (row && !signal.aborted) {
          this.progressLinger.delete(row.id)
          this.indexingFailures.set(row.id, { ...failure, title: row.title })
        }
      }
      this.replacing.delete(previous.id)
      this.indexing.delete(id)
      this.processingProgress.delete(id)
    }
  }

  /** Resolve skips before rejecting a batch at the ceiling. Actual writes
   * repeat the access checks and charge the committed generation. */
  async estimateUploadGrowth(request: AddFilesRequest, actor: SessionUser): Promise<number> {
    this.requireLocalUpload(request.baseId, request.parentDirectoryId)
    const store = this.requireStore(), config = this.getConfigFor(request.baseId)
    const strategy = request.conflict ?? config.conflictStrategy
    // Batch names are relative to one destination directory. Model the
    // live occupants, including bytes added and then replaced in this batch.
    const incoming = new Set<string>(), replaced = new Set<string>()
    const names = new Map<string, { hash: string; bytes: number }>()
    let growth = 0, peak = 0
    for (const item of request.files) {
      if (item.contentBase64 === undefined) continue
      const bytes = decodeBase64(item.contentBase64), hash = sha256Bytes(bytes)
      const duplicate = store.findDocumentBySourceHash(request.baseId, hash)
      if (duplicate && !replaced.has(duplicate.id)) {
        if (!await this.canAccessDocument(actor, duplicate.id)) throw new NotFoundError('document not found')
        continue
      }
      if (incoming.has(hash)) continue
      const previous = names.get(item.fileName)
      const old = previous ? undefined : store.findDocumentByFileName(request.baseId, item.fileName, request.parentDirectoryId)
      if (old && !await this.canAccessDocument(actor, old.id)) throw new NotFoundError('document not found')
      if (strategy === 'keep' && (old || previous)) continue
      let credit = 0
      if (strategy === 'replace') {
        if (previous) {
          incoming.delete(previous.hash)
          credit = previous.bytes
        } else if (old) {
          replaced.add(old.id)
          const saved = this.quotaCreditOf(old)
          if (saved?.userId === actor.id) credit = saved.bytes
        }
      }
      const charge = estimateFileStorageBytes(bytes.length, config.chunkSize)
      incoming.add(hash)
      names.set(item.fileName, { hash, bytes: charge })
      // Replacements publish and settle before the next item. Only an
      // earlier shrink can pay for later uploads. Never borrow from a
      // replacement that has not yet run.
      growth += charge - credit
      peak = Math.max(peak, growth)
    }
    return peak
  }

  /**
   * Batch file add with Cherry's server-authoritative conflict detection:
   * `conflict: 'detect'` reports every same-name collision (against existing
   * documents AND within the batch) without adding anything; `rename`/`replace`
   * add the whole batch under that strategy. The detect round may omit file
   * contents. Clear names return `clean` if any content is missing.
   * A complete batch with clear names starts importing immediately.
   */
  async addFiles(request: AddFilesRequest, quota?: ImportQuota, actor?: SessionUser): Promise<AddFilesResult> {
    return this.trackStorage(() => this.runAddFiles(request, quota, actor))
  }

  private async runAddFiles(request: AddFilesRequest, quota?: ImportQuota, actor?: SessionUser): Promise<AddFilesResult> {
    this.assertProcessingActive()
    const store = this.requireStore()
    if (store.getBase(request.baseId) === undefined) throw new Error(`knowledge base not found: ${request.baseId}`)
    this.requireLocalUpload(request.baseId, request.parentDirectoryId)
    validateUploadBatch(request)
    if (request.conflict === 'detect') {
      const seen = new Set<string>()
      const conflicts = new Set<string>()
      for (const { fileName } of request.files) {
        const doc = store.findDocumentByFileName(request.baseId, fileName, request.parentDirectoryId)
        if (doc && actor && this.authMode === 'ad' && !await this.canAccessDocument(actor, doc.id)) throw new NotFoundError('document not found')
        if (doc || seen.has(fileName)) conflicts.add(fileName)
        seen.add(fileName)
      }
      const uniqueConflicts = [...conflicts]
      if (uniqueConflicts.length > 0) return { status: 'conflicts', conflicts: uniqueConflicts }
      // No contents in the detect round → nothing to add yet.
      if (request.files.some(file => file.contentBase64 === undefined)) return { status: 'clean' }
    }
    const strategy = request.conflict === 'detect' ? 'rename' : request.conflict
    const accepted: Array<{ id: string; title: string; fileName: string; skipped?: boolean }> = []
    for (const file of request.files) {
      try {
        await this.processingGate.wait(request.baseId)
        const doc = await this.addFileDocument({
          baseId: request.baseId,
          fileName: file.fileName,
          ...(file.mimeType !== undefined ? { mimeType: file.mimeType } : {}),
          ...(request.parentDirectoryId !== undefined ? { parentDirectoryId: request.parentDirectoryId } : {}),
          contentBase64: file.contentBase64 ?? '',
          ...(strategy !== undefined ? { conflict: strategy } : {}),
        }, quota, actor)
        accepted.push({
          id: doc.id,
          title: doc.title,
          fileName: doc.fileName ?? doc.title,
          ...(doc.skipped === true ? { skipped: true } : {}),
        })
      } catch (error) {
        if (!accepted.length) throw error
        // A storage fault may follow publication. Never invite a blind replay.
        return { status: 'partial', accepted, uncertainFile: file.fileName,
          unattempted: request.files.length - accepted.length - 1 }
      }
    }
    return { status: 'added', accepted }
  }

  /**
   * Base-less batch import: "drop one file and it just works". With no
   * explicit `baseId`, the persisted default base receives the batch; if no
   * default exists yet, one is created (named after the first file) and saved
   * as the default so every later bare import reuses it.
   */
  async addFilesToDefault(request: DefaultImportRequest, quota?: ImportQuota, actor?: SessionUser): Promise<DefaultImportResult> {
    return this.trackStorage(() => this.runAddFilesToDefault(request, quota, actor))
  }

  private async runAddFilesToDefault(request: DefaultImportRequest, quota?: ImportQuota, actor?: SessionUser): Promise<DefaultImportResult> {
    this.assertProcessingActive()
    const store = this.requireStore()
    validateUploadBatch(request)
    let base: KnowledgeBase
    let baseCreated = false
    if (request.baseId === undefined || request.baseId.trim() === '') {
      if (request.parentDirectoryId !== undefined) {
        // A pre-existing parent can never belong to a newly created base.
        const id = this.getDefaultBaseId()
        const current = id === undefined ? undefined : store.getBase(id)
        if (!current) throw new NotFoundError('The upload folder requires an existing default base')
        base = current
      } else {
        const resolved = await this.ensureDefaultBase(request.files[0]?.fileName)
        base = resolved.base
        baseCreated = resolved.created
      }
    } else {
      const existing = store.getBase(request.baseId)
      if (existing === undefined) throw new NotFoundError(`knowledge base not found: ${request.baseId}`)
      base = existing
    }
    if (actor && !await this.canAccessBase(actor, base.id)) throw new NotFoundError('knowledge base not found')
    await this.processingGate.wait(base.id)
    const result = await this.addFiles({
      baseId: base.id,
      files: request.files,
      ...(request.conflict !== undefined ? { conflict: request.conflict } : {}),
      ...(request.parentDirectoryId !== undefined ? { parentDirectoryId: request.parentDirectoryId } : {}),
    }, quota, actor)
    return { ...result, baseId: base.id, baseName: base.name, baseCreated }
  }

  /** Start importing a local directory as a cancellable background job. */
  async importDirectory(request: ImportDirectoryRequest): Promise<{ jobId: string; total: number; partial?: boolean }> {
    this.assertProcessingActive()
    const started = await this.trackStorage(() => this.startFlatDirectoryImport(request))
    this.runBackground('directory import job', started.done)
    return { jobId: started.jobId, total: started.total, ...(started.partial && { partial: true }) }
  }

  /**
   * Prepare and register one flat import. The durable intent is written before
   * the first file is read, so a hard kill leaves a resumable record. The
   * caller decides whether to detach the returned promise (normal panel
   * import) or await it (boot resume).
   */
  private async startFlatDirectoryImport(
    request: ImportDirectoryRequest,
    resume?: { jobId: string; attempts: number; startedAt: number; directoryIdentity?: string },
  ): Promise<{ jobId: string; total: number; partial?: boolean; done: Promise<void> }> {
    await this.processingGate.wait(request.baseId)
    const store = this.requireStore()
    if (store.getBase(request.baseId) === undefined) throw new Error(`knowledge base not found: ${request.baseId}`)
    if (this.deletingBases.has(request.baseId)) {
      throw new Error(`knowledge base is being deleted: ${request.baseId}`)
    }
    this.requireLocalUpload(request.baseId)
    // Persist the canonical source identity, never the caller's spelling.
    const path = await this.canonicalDirectoryPath(request.path)
    this.checkSourceMount(request.baseId, path)
    if (this.sourceActor.getStore()) await this.authorizedImportPath(this.sourceActor.getStore()!, request.baseId, request.path)
    if ((resume || this.sourceActor.getStore()) && !this.sameSourcePath(request.path, path)) throw new Error('Interrupted directory source changed')
    // An unmounted share may leave an empty directory at the same path.
    // Pin the root before enumeration and confirm it again at admission.
    const directoryIdentity = await sourceDirectoryIdentity(path, resume?.directoryIdentity)
    const previous = resume ? [] : await this.supersededQuotaJobs({
      kind: 'flat', baseId: request.baseId, path, directoryIdentity, importedBy: request.importedBy,
    })
    const { files, limits } = await scanDirectory(path, () => this.processingGate.wait(request.baseId), this.directoryMaxFiles,
      dir => this.sourceEntries(request.baseId, dir, undefined, dir === path ? directoryIdentity : undefined))
    const jobId = resume?.jobId ?? crypto.randomUUID()
    // One actual-storage reservation for the whole job, seeded from the
    // importer's current usage. A resumed job re-seeds from today's total, so
    // documents committed before the restart stay charged exactly once.
    const quota = await this.beginStorageQuota(request.importedBy)
    await this.processingGate.wait(request.baseId)
    // Bind the durable intent and the live job to the same local source.
    await this.withBaseWriteLock(request.baseId, async () => {
      this.requireLocalUpload(request.baseId)
      if (!store.getBase(request.baseId)) throw new NotFoundError('knowledge base no longer exists')
      await sourceDirectoryIdentity(path, directoryIdentity)
      this.pruneJobs()
      await this.rememberResumeJob({
        jobId,
        kind: 'flat',
        directoryIdentity,
        baseId: request.baseId,
        path,
        ...(request.importedBy !== undefined ? { importedBy: request.importedBy } : {}),
        ...(this.authMode === 'ad' && request.importedBy ? { processingAsAdmin: !!this.sourceAdmin.getStore() } : {}),
        attempts: resume?.attempts ?? 0,
        ...(resume !== undefined ? { startedAt: resume.startedAt } : {}),
      })
      if (this.jobs.get(jobId)?.explicitCancel) throw new DOMException('Processing cancelled.', 'AbortError')
      this.jobs.set(jobId, {
        baseId: request.baseId,
        kind: 'directory',
        cancelled: false,
        imported: 0,
        skipped: 0,
        total: files.length,
        current: '',
        ...(limits.length ? { partial: true } : {}),
        errors: limits.map(error => ({ file: '.', error })),
        done: false,
        startedAt: resume?.startedAt ?? Date.now(), attemptStartedAt: Date.now(),
        ...(request.importedBy !== undefined ? { importedBy: request.importedBy } : {}),
        ...(quota !== undefined ? { quota } : {}),
      })
    })
    const done = this.directoryBinding.run(new DirectoryBinding(path, directoryIdentity), () =>
      this.quotaRecovery.run({}, () => this.runDirectoryImport(jobId, files, { resumed: resume !== undefined, attempts: resume?.attempts, previous })))
      .finally(() => { this.flatCompletions.delete(jobId) })
    this.flatCompletions.set(jobId, done)
    return { jobId, total: files.length, partial: limits.length > 0, done }
  }

  /** Pipeline snapshot for the review page: scan, import, embed, active docs, failures. */
  async pipelineSnapshot(baseId: string, user?: SessionUser, caller?: AbortSignal): Promise<unknown> {
    const store = this.requireStore()
    const signal = caller ? AbortSignal.any([this.shutdown.signal, caller]) : this.shutdown.signal
    signal.throwIfAborted()
    // Local progress only needs an indexed aggregate and the few active titles.
    // AD callers must pass the document ACL before we count or name anything.
    const base = store.getBase(baseId)
    const policy = accessPolicy(base)
    const protectedMode = this.authMode === 'ad'
    if (!base || !this.ownerAllows(user, base)) throw new NotFoundError('knowledge base not found')
    const totals = protectedMode ? undefined : store.documentProgress?.(baseId)
    const version = protectedMode ? store.headerGeneration?.() : undefined
    const allDocs = totals === undefined ? documentHeaders(store, baseId) : []
    if (protectedMode && !(user ? await this.canAccessBase(user, baseId, signal) : this.baseVisibleToService(baseId))) {
      throw new NotFoundError('knowledge base not found')
    }
    const grants = protectedMode ? await this.access.allowedRows(user, allDocs, signal) : undefined
    signal.throwIfAborted()
    if (!store.getBase(baseId) || policy !== accessPolicy(store.getBase(baseId))) throw new NotFoundError('knowledge base not found')
    const docs = grants ? currentGrantedRows(store, allDocs, grants, version) : allDocs
    const privileged = user?.permissions.includes('settings') ?? true
    // Parsing progress is removed when embedding starts. Include the live
    // indexing tasks as well so the embedding bar follows actual checkpoints.
    const progress = new Map<string, { stage: string; progress?: number }>()
    for (const [id, task] of this.indexing) {
      if (task.baseId === baseId) progress.set(id, {
        stage: task.queued ? 'queued' : task.phase,
        progress: task.phase === 'embedding' ? task.progress : undefined,
      })
    }
    for (const [id, stage] of this.processingProgress) {
      if (progress.get(id)?.stage !== 'embedding') progress.set(id, stage)
    }
    // A replacement has a private staging ID until publication. Attribute
    // its work to the existing row, subject to the same visibility and
    // title checks as any other task. Preserve the original writer's status.
    for (const [target, staged] of this.replacing) {
      const stage = progress.get(staged)
      if (stage && !progress.has(target)) progress.set(target, stage)
    }
    const byId = new Map(docs.map(doc => [doc.id, doc]))
    if (totals !== undefined) {
      for (const id of progress.keys()) {
        const doc = store.getDocument(id)
        if (doc?.baseId === baseId) byId.set(id, documentHeader(doc))
      }
    }
    const documentCount = totals?.documents ?? docs.length
    const visibleIds = this.authMode === 'ad' ? [...byId.keys()] : undefined
    const { chunks, vectors } = store.vectorProgress(baseId, visibleIds)
    const dimensions = vectors ? store.firstEmbeddingDimension(baseId, visibleIds) : undefined
    const repairable = totals === undefined ? docs.filter(doc => !this.documentTask(doc.id) && isDamageCandidate(doc)).length
      : (store.chunklessFileIds?.(baseId) ?? []).filter(id => {
        if (this.documentTask(id)) return false
        const doc = store.getDocument(id)
        return doc !== undefined && isDamageCandidate(doc)
      }).length
    const canRepair = privileged && (!protectedMode || !user || user.permissions.includes('sync')
      || !allDocs.some(doc => isDamageCandidate(doc) && reindexNeedsSync(doc)))
    const { entries, positions } = privileged ? this.rankedJobs(user) : { entries: [], positions: new Map<string, number>() }
    const jobs = entries.filter(([, candidate]) => candidate.baseId === baseId)
    // Prefer a running job over any completed one, then the newest start. A
    // completed import must not hide a reindex that is still running.
    const latest = (kind: 'directory' | 'reindex'): [string, (typeof jobs)[number][1]] | undefined => jobs
      .filter(([, candidate]) => candidate.kind === kind)
      .sort((a, b) => {
        if (a[1].done !== b[1].done) return a[1].done ? 1 : -1
        return b[1].startedAt - a[1].startedAt
      })[0]
    // A job's filesystem-derived counts and current name are not an ACL
    // projection. Readers get progress only for documents visible to them.
    const importEntry = privileged ? latest('directory') : undefined
    const job = importEntry?.[1]
    const reindexEntry = privileged ? latest('reindex') : undefined
    const reindexJob = reindexEntry?.[1]
    const jobSummary = (entry: BackgroundJob, id?: string) => {
      const failed = failedItems(entry)
      const doneCount = Math.min(entry.total, entry.imported + entry.skipped + failed)
      const elapsed = Math.max(1, (Date.now() - (entry.attemptStartedAt ?? entry.startedAt) - (entry.pausedMs ?? 0)) / 1000)
      return {
        jobId: id, imported: entry.imported, skipped: entry.skipped, failed, doneCount,
        total: entry.total, current: entry.current, done: entry.done, cancelled: entry.cancelled,
        ...(entry.cancelCleanupPending && { cancelCleanupPending: true }),
        partial: entry.partial ?? false, suspended: entry.suspended ?? false, unprocessed: entry.unprocessed ?? 0,
        startedAt: entry.startedAt, queuePosition: id ? positions.get(id) ?? null : null,
        etaSeconds: !this.processingGate.paused && doneCount && !entry.done && !entry.cancelled
          ? Math.round((entry.total - doneCount) * elapsed / doneCount) : null,
        errors: entry.errors.slice(0, 50),
        ...(entry.warnings && { warnings: entry.warnings }),
        ...(entry.authModeChanged && { authModeChanged: true }),
      }
    }
    const active = [...progress.entries()]
      .filter(([docId]) => byId.has(docId))
      .map(([docId, progress]) => ({ documentId: docId, title: byId.get(docId)?.title ?? docId, stage: progress.stage, progress: progress.progress }))
    return {
      baseId,
      publication: base.updatedAt,
      processing: privileged ? this.processingStatus() : this.processingState(),
      ...(privileged && this.recoveringBaseId === baseId && { recoveringDocuments: true }),
      scanning: {
        total: job?.total ?? documentCount,
        unit: job ? (job.recursiveTree ? 'items' : 'files') : 'documents',
        done: !active.some(task => task.stage === 'scanning')
          && (job ? !job.suspended && !job.partial && (!job.recursiveTree || (job.done && !job.cancelled)) : documentCount > 0),
      },
      import: job && importEntry ? jobSummary(job, importEntry[0]) : null,
      reindex: reindexJob && reindexEntry ? jobSummary(reindexJob, reindexEntry[0]) : null,
      embedding: {
        documents: documentCount,
        chunks, vectors, repairable, canRepair,
        embedded: chunks > 0 && chunks === vectors,
        dimensions,
        chunkless: totals?.chunkless ?? docs.filter(doc => doc.chunkCount === 0 && doc.sourceType !== 'directory').length,
      },
      active,
    }
  }

  private encoderForStats(config: KnowledgeConfig): { key?: string; issue?: BaseStats['encoderIssue'] } {
    if (config.embeddingProvider !== 'local') return { key: embeddingKey(config) }
    try {
      const key = embeddingKey(config, this.runtimeFor(config))
      return key ? { key } : { issue: 'unavailable' }
    } catch (error) {
      return { issue: error instanceof EmbeddingChangedError ? 'changed' : 'unavailable' }
    }
  }

  /** Base statistics restricted to the documents this reader may see. */
  async statsForUser(baseId: string, user: SessionUser, signal?: AbortSignal): Promise<BaseStats> {
    if (user.permissions.includes('settings')) return this.stats(baseId)
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    const all = documentHeaders(store, baseId)
    const visible = new Set(await this.filterDocumentIds(user, all.map(doc => doc.id), signal))
    const documents = all.filter(doc => visible.has(doc.id))
    const stats = store.chunkStats([baseId], [...visible])
    const config = this.getConfigFor(baseId)
    const { key, issue } = this.encoderForStats(config)
    const stale = key === undefined ? 0 : stats.embeddingModelCounts.reduce((n, row) => n + (row.model === key ? 0 : row.count), 0)
    return {
      baseId,
      documentCount: documents.length,
      // "Stored" means a persisted original file, not reconstructed rawText.
      storedDocCount: documents.filter(doc => doc.sourceType !== 'directory' && doc.rawFilePath !== undefined).length,
      chunkCount: stats.count,
      chunklessDocumentCount: documents.filter(doc => doc.sourceType !== 'directory' && doc.chunkCount === 0).length,
      charCount: documents.reduce((sum, doc) => sum + doc.charCount, 0),
      tokenCount: documents.reduce((sum, doc) => sum + (doc.tokenCount ?? 0), 0),
      embedded: stats.embedded,
      embeddingDimensions: stats.dimensions,
      ...(issue ? { encoderIssue: issue } : {}),
      ...(stale ? { staleEmbeddings: true, staleChunkCount: stale } : {}),
    }
  }

  // Waiting is visible under the original ID. Never insert a synthetic
  // worker into the live job map, which controls admission and cancellation.
  private jobSnapshots(): ReadonlyMap<string, BackgroundJob> {
    if (!this.waitingForSignIn.size) return this.jobs
    const snapshot = new Map(this.jobs)
    for (const [id, wait] of this.waitingForSignIn) snapshot.set(id, wait.status)
    return snapshot
  }

  /** Both progress surfaces rank the same visible jobs. Filtering first
   * keeps a private owner's jobs from leaving gaps in another user's list. */
  private rankedJobs(user?: SessionUser) {
    const entries = [...this.jobSnapshots()].filter(([, job]) => {
      if (!user) return true
      const base = this.requireStore().getBase(job.baseId)
      return !!base && this.ownerAllows(user, base)
    })
    const active = entries.filter(([, job]) => !job.done && !job.cancelled)
      .sort((a, b) => a[1].startedAt - b[1].startedAt)
    const positions = new Map(active.map(([id], index) => [id, index + 1]))
    return { entries, positions }
  }

  /** Active, suspended and recently finished background imports/reindexes. */
  importJobs(user?: SessionUser): Array<{ jobId: string; baseId: string; sourceId?: string; kind: string; imported: number; skipped: number; total: number; current: string; errors: number; partial: boolean; cancelCleanupPending?: boolean; suspended: boolean; unprocessed: number; done: boolean; cancelled: boolean; startedAt: number; queuePosition: number | null }> {
    const { entries, positions } = this.rankedJobs(user)
    return entries.map(([jobId, job]) => ({
      jobId,
      baseId: job.baseId,
      ...(job.sourceId ? { sourceId: job.sourceId } : {}),
      kind: job.kind,
      imported: job.imported,
      skipped: job.skipped,
      total: job.total,
      current: job.current,
      errors: failedItems(job),
      ...(job.cancelCleanupPending && { cancelCleanupPending: true }),
      partial: job.partial ?? false, suspended: job.suspended ?? false, unprocessed: job.unprocessed ?? 0,
      done: job.done,
      cancelled: job.cancelled,
      startedAt: job.startedAt,
      queuePosition: positions.get(jobId) ?? null,
    }))
  }

  /** Progress snapshot of an active (or just-finished) directory import. A
   *  reindex job id must not resolve here (the two routes share one job map). */
  directoryImportStatus(jobId: string): BackgroundJob | undefined {
    const job = this.waitingForSignIn.get(jobId)?.status ?? this.jobs.get(jobId)
    return job?.kind === 'directory' ? job : undefined
  }

  /** A saved job may still be waiting behind startup recovery, a processing
   * pause or AD login. Never infer its base from a caller-supplied path. */
  async jobForCancellation(jobId: string, kind: BackgroundJob['kind']): Promise<BackgroundJob | undefined> {
    let job = this.jobs.get(jobId)
    if (!job && this.store?.raw) {
      const record = await this.resumeStore.owned(jobId)
      job = this.jobs.get(jobId)
      if (!job && record && (record.kind === 'reindex' ? 'reindex' : 'directory') === kind) {
        job = { baseId: record.baseId, kind, startedAt: record.startedAt, done: true,
          current: '', total: record.plan?.roots.length ?? 0, errors: [], skipped: 0, imported: 0,
          retainResumeRecord: true, cancelled: false }
      }
    }
    return job?.kind === kind ? job : undefined
  }

  cancelDirectoryImport(jobId: string, expectedBase?: string): Promise<void> {
    return this.cancelJob(jobId, 'directory', expectedBase)
  }

  private async cancelJob(jobId: string, kind: BackgroundJob['kind'], expectedBase?: string): Promise<void> {
    const saved = this.jobs.get(jobId) ?? await this.jobForCancellation(jobId, kind)
    const job = this.jobs.get(jobId) ?? saved
    if (expectedBase && job && expectedBase !== job.baseId) throw new NotFoundError('processing job not found')
    if (job?.kind !== kind || (job.done && !job.cancelCleanupPending && !job.retainResumeRecord && !this.waitingForSignIn.has(jobId))) return
    this.jobs.set(jobId, job)
    this.waitingForSignIn.delete(jobId)
    job.cancelled = true
    job.suspended = false
    if (job.authModeChanged) {
      delete job.authModeChanged
      delete job.warnings
    }
    job.explicitCancel = true
    job.cancelCleanupPending = true
    job.stopInFlight = this.processingGate.paused || job.stopInFlight
    this.processingGate.wake()
    // A queued checkpoint can otherwise recreate a cancelled plan. A failed
    // removal remains retryable even after the worker has exited.
    try {
      await this.retireCheckpoint(jobId, true)
      job.cancelCleanupPending = false
      job.retainResumeRecord = false
    } catch (error) {
      job.partial = true
      job.cancelCleanupPending = true
      job.retainResumeRecord = true
      throw error
    }
  }

  /**
   * Run one directory-import job over independent files.
   *
   * Documents are independent (their own placeholder id, generation journal and
   * chunk rows), so up to `importConcurrency` may parse, chunk and embed at the
   * same time. That overlap is what keeps the embedding worker busy while the
   * next document is still being parsed; the whole-document commit path stays
   * per-document and atomic. Each file's failure is captured here and never
   * aborts its siblings, and cancellation is checked before a new file starts
   * (running files may finish, but cancellation while paused also stops
   * work parked at the processing gate).
   */
  private async runDirectoryImport(jobId: string, files: readonly string[], options: { resumed?: boolean; attempts?: number; previous?: string[] } = {}): Promise<void> {
    const job = this.jobs.get(jobId)
    if (job === undefined) return
    // Resolve once per job: a config change mid-import must not resize the pool
    // underneath the running loop (a stable bound is simpler to reason about).
    try {
      const concurrency = clampInt(this.getConfigFor(job.baseId).importConcurrency, 1, 8, 2)
      let cursor = 0
      // Failures are recorded per file index and appended to `job.errors` in FILE
      // order once the earlier files have settled. Workers finish out of order,
      // but the final job (counts and error list) stays identical to a sequential
      // run; counters still advance as each file settles, so one slow file cannot
      // freeze the progress display. A hole means "not settled yet".
      const store = this.requireStore()
      const pathIds = new Map<string, string>()
      for (const doc of documentHeaders(store, job.baseId)) {
        if (doc.sourceType === 'file' && doc.sourcePath !== undefined) pathIds.set(this.sourcePathKey(doc.sourcePath), doc.id)
      }
      job.failed = 0
      const binding = this.directoryBinding.getStore()
      const failedByIndex: Array<string | undefined> = new Array(files.length)
      let flushCursor = 0
      const flushErrors = (): void => {
        while (flushCursor < files.length && flushCursor in failedByIndex) {
          const index = flushCursor
          const message = failedByIndex[index]
          if (message !== undefined) job.errors.push({ file: files[index]!, error: message })
          flushCursor += 1
        }
      }
      const failFile = (index: number, error: unknown): void => {
        job.failed! += 1
        failedByIndex[index] = error instanceof Error ? error.message : String(error)
        if (options.resumed) {
          job.retainResumeRecord = true
          job.partial = true
        }
        if (error instanceof AuthError && error.code === 'storage_quota_exceeded') job.quotaExhausted = true
      }
      // One shared cursor per pool: each worker claims the next unstarted file.
      // JavaScript's single-threaded turn order makes the claim atomic, so two
      // workers can never import the same path.
      const claim = (): { file: string; index: number } | undefined => {
        const index = cursor
        const file = files[index]
        cursor += 1
        return file === undefined ? undefined : { file, index }
      }
      const worker = async (): Promise<void> => {
        for (;;) {
          // Checked BEFORE claiming a file: cancelling stops scheduling new work
          // while the documents already in flight still finish atomically. A
          // job that exhausted its storage ceiling stops the same way; the
          // remaining files would only be parsed and rejected.
          if (job.cancelled || binding?.changed || job.quotaExhausted === true || this.expiredSourceActor()) return
          if (this.processingGate.paused && !await this.waitForJobResume(job)) return
          const claimed = claim()
          if (claimed === undefined) return
          const { file, index } = claimed
          // With several files in flight, `current` shows the most recently
          // started one (the panel has always shown a single filename).
          job.current = file
          // A concurrent rechunk can finish with old bytes. Let the
          // tracked-file sync report a busy row as partial until a later
          // attempt can compare its published digest to a live snapshot.
          // On resume, skip a file whose bytes are already represented. Startup
          // document recovery may have finished it while this job waited, and a
          // second parse/ingest would duplicate work (or fail on the duplicate).
          let prefetched: PathSnapshot | undefined
          try {
            const trackedId = pathIds.get(this.sourcePathKey(file))
            if (options.resumed === true && trackedId === undefined) {
              try {
                prefetched = await this.importSnapshot(job.baseId, file)
                const existing = this.pathHasOwnAccess(job.baseId, file) ? undefined : store.findDocumentBySourceHash(job.baseId, prefetched.sourceHash)
                if (existing !== undefined) {
                  if (this.hasCurrentIndex(existing)) {
                    job.skipped += 1
                    failedByIndex[index] = undefined
                    flushErrors()
                    continue
                  }
                  // Same bytes, but the row is a crash/failure remnant: repair it
                  // from the persisted raw source instead of counting it skipped.
                  const repairSourceHash = prefetched.sourceHash
                  prefetched.release()
                  prefetched = undefined
                  try {
                    if (this.documentTask(existing.id)) throw new Error(`"${existing.title}" is still being indexed — try again when it finishes`)
                    await this.processingGate.wait(job.baseId)
                    const repaired = await this.continueReindex(existing.id, {
                      mode: 'reparse', quota: job.quota, repairSourceHash,
                    })
                    if (repaired.sourceHash !== repairSourceHash || !this.hasCurrentIndex(repaired)) throw new Error('the incomplete document could not be reindexed')
                    job.imported += 1
                    failedByIndex[index] = undefined
                  } catch (error) {
                    failFile(index, error)
                  }
                  flushErrors()
                  continue
                }
              } catch {
                prefetched?.release()
                prefetched = undefined
              }
            }
            try {
              const tracked = trackedId && store.getDocument(trackedId)
              if (tracked && tracked.sourceType === 'file') {
                const action = await this.syncDirectoryFile(tracked, file, { quota: job.quota, prefetched })
                if (action === 'updated') job.imported += 1
                else job.skipped += 1
                failedByIndex[index] = undefined
                flushErrors()
                continue
              }
              const ingested = await this.ingestPathFile(job.baseId, file, basename(file), undefined, prefetched, job.importedBy, job.quota)
              if (ingested.document.embeddingError !== undefined) throw new Error(ingested.document.embeddingError)
              if (ingested.action === 'unchanged') job.skipped += 1
              else job.imported += 1
              failedByIndex[index] = undefined
            } catch (error) {
              if (job.cancelled || this.expiredSourceActor()) {
                failedByIndex[index] = undefined
                flushErrors()
                return
              }
              // Diagnostic text can include the source filename.
              if (processorErrorCode(error) === 'duplicate_document') {
                job.skipped += 1
                failedByIndex[index] = undefined
              } else failFile(index, error)
            }
            flushErrors()
          } finally { prefetched?.release() }
        }
      }
      const results = await Promise.allSettled(Array.from({ length: Math.min(concurrency, files.length) },
        () => this.processingGate.withJob(job, worker)))
      for (const result of results) if (result.status === 'rejected') throw result.reason
      const expired = this.expiredSourceActor()
      if (expired && !job.cancelled) {
        flushErrors()
        job.retainResumeRecord = true
        job.partial = true
        job.suspended = true
        job.unprocessed = Math.max(0, files.length - cursor)
        job.errors.push({ file: '.', error: 'Import suspended until the original account signs in again.' })
        return
      }
      // Files cancelled before they were claimed stay holes; every claimed file
      // has settled, so this appends any failure still waiting on an earlier one.
      flushErrors()
      // A same-base deletion or a change in delegated access can wake a
      // parked worker without cancelling the job. Never retire unclaimed files.
      if (binding?.changed || (!job.cancelled && !job.quotaExhausted && cursor < files.length)) {
        job.partial = true
        job.retainResumeRecord = true
        job.unprocessed = Math.max(0, files.length - cursor)
        const error = binding?.changed
          ? 'The source directory changed. Restore the original mount before restarting or cancel the saved import.'
          : 'Import interrupted before all files started. The saved job can resume on restart.'
        job.errors.push({ file: '.', error })
        await this.markResumeFailure(jobId, error)
        return
      }
      if (job.quotaExhausted) {
        job.partial = true
        job.unprocessed = Math.max(0, files.length - cursor)
        job.retainResumeRecord = true
        await this.markResumeFailure(jobId, 'Storage quota stopped this import.', 'quota', this.quotaRecovery.getStore()?.block)
        if (job.unprocessed && job.errors.length) job.errors[job.errors.length - 1]!.error +=
          `. ${job.unprocessed} files were not started. Free space or raise the limit, then retry the import.`
      }
      if (!job.cancelled && !this.shutdown.signal.aborted
        && (job.quotaExhausted || (!job.partial && !job.errors.length && !job.retainResumeRecord))) {
        if (!await this.retireQuotaPredecessors(options.previous ?? [], job.baseId, job.errors)) job.partial = true
      }
    } catch (error) {
      job.partial = true
      job.retainResumeRecord = true
      job.unprocessed = Math.max(0, files.length - job.imported - job.skipped - failedItems(job))
      job.errors.push({ file: '.', error: 'Import stopped unexpectedly. Check the source and restart to resume.' })
      await this.markResumeFailure(jobId, error)
      throw error
    } finally {
      // A graceful host stop is not a completion: the same files must be
      // resumed on the next boot. Keep the record on shutdown, on a non-explicit
      // cancellation (delete/cancelWorkForBase may race the delete) and when a
      // repair failed; remove it only for real completion or an operator cancel.
      const retainRecord = job.explicitCancel !== true
        && (this.shutdown.signal.aborted || job.cancelled || job.retainResumeRecord === true)
      if (!retainRecord) await this.retireCompletedJob(jobId, job)
      else {
        const expired = this.expiredSourceActor()
        if (expired && !job.cancelled) await this.deferSourceJob(jobId, expired, job.baseId, options.attempts)
      }
      job.done = true
      job.current = ''
      this.notifyJobCompletion(job)
    }
  }


  private async waitForJobResume(job: BackgroundJob): Promise<boolean> {
    try {
      await this.processingGate.wait(job.baseId, this.delegatedLifetime(job.baseId))
      return !job.cancelled
    } catch {
      return false // explicit cancel, base removal or shutdown while parked
    }
  }

  private pruneJobs(): void {
    if (this.jobs.size < 50) return
    for (const [id, job] of this.jobs) {
      if (job.done && !this.recoveringJobs.has(id) && !job.retainResumeRecord && !job.cancelCleanupPending && !this.waitingForSignIn.has(id)) this.jobs.delete(id)
    }
  }

  /** Create a directory container item (no chunks) under an optional parent.
   *  `importedBy` is set only by directory/path imports so usage attribution
   *  follows the sync operator rather than the (possibly absent) base owner.
   *  A tree import passes its reservation so the 512-byte directory row is
   *  charged and checked against the same ceiling as the files below it. */
  async createDirectory(
    baseId: string,
    title: string,
    parentDirectoryId?: string,
    importedBy?: string,
    quota?: ImportQuota,
    sourcePath?: string,
  ): Promise<KnowledgeDocument> {
    const store = this.requireStore()
    const document: KnowledgeDocument = {
      id: crypto.randomUUID(),
      baseId,
      title: title.trim() || 'directory',
      sourceType: 'directory',
      ...(sourcePath !== undefined ? { sourcePath, directoryIdentity: await sourceDirectoryIdentity(sourcePath) } : {}),
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
      ...(importedBy !== undefined ? { importedBy } : {}),
      // The 512-byte row is a real quota charge: record the exact marker so a
      // later delete/rescan credits the account instead of leaking the row.
      ...(quota !== undefined ? { quotaUserId: quota.userId, quotaChargedBytes: DOCUMENT_ROW_BYTES } : {}),
      charCount: 0,
      chunkCount: 0,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    }
    const create = async () => {
      if (!store.getBase(baseId)) throw new NotFoundError('knowledge base not found')
      this.requireLocalUpload(baseId, parentDirectoryId)
      const validateQuota = quota ? await this.chargeStorageQuota(quota, DOCUMENT_ROW_BYTES) : undefined
      try {
        await store.putDocument(document, undefined, validateQuota)
        if (!document.quotaUserId) await this.reconcileExemptStorage(document)
      } catch (error) {
        if (quota && !store.getDocument(document.id)) await this.creditStorageQuota(quota, DOCUMENT_ROW_BYTES)
        throw error
      }
      await this.touchBase(baseId)
    }
    if (sourcePath) await this.withProcessingPublication(baseId, this.shutdown.signal, () => undefined, create)
    else await this.withBaseWriteLock(baseId, () => {
      // A browser request must reject promptly while paused. After admission,
      // pause waits for the shared store queue and the base timestamp write.
      this.assertProcessingActive()
      return this.trackPublication(create)
    })
    return document
  }

  /** Import a local directory as a nested tree of directory containers + file items. */
  async importDirectoryTree(
    baseId: string,
    path: string,
    parentDirectoryId?: string,
    importedBy?: string,
  ): Promise<DirectoryImportResult> {
    this.assertProcessingActive()
    return this.withDirectorySyncLock(baseId, () => this.importDirectoryTreeUnlocked(baseId, path, parentDirectoryId, undefined, importedBy))
  }

  /** A manual retry may outlive the process that hit the quota. Only
   * supersede that source, importer and admission policy, never unrelated
   * interruptions or a scan of a replacement mount. */
  private async supersededQuotaJobs(target: Pick<ResumeRecord, 'kind' | 'baseId' | 'sourceId' | 'path'
    | 'directoryIdentity' | 'parentDirectoryId' | 'importedBy'>): Promise<string[]> {
    if (!this.store?.raw) return []
    const requiresAD = target.importedBy ? this.authMode === 'ad' : undefined
    const processingAsAdmin = requiresAD ? !!this.sourceAdmin.getStore() : undefined
    const matches: string[] = []
    for (const saved of await this.resumeStore.list()) {
      if (!saved.quotaStopped || !this.resumeStore.matchesIdentity(saved) || saved.kind !== target.kind
        || saved.baseId !== target.baseId || saved.sourceId !== target.sourceId
        || saved.directoryIdentity !== target.directoryIdentity || saved.parentDirectoryId !== target.parentDirectoryId
        || !this.sameSourcePath(saved.path, target.path) || saved.importedBy !== target.importedBy
        || saved.requiresAD !== requiresAD || saved.processingAsAdmin !== processingAsAdmin) continue
      const job = this.jobs.get(saved.jobId)
      if (!job?.explicitCancel && job?.done !== false && !this.recoveringJobs.has(saved.jobId)) matches.push(saved.jobId)
    }
    return matches
  }

  private async retireQuotaPredecessors(previous: string[], baseId: string, errors: Array<{ file: string; error: string }>): Promise<boolean> {
    const before = errors.length
    for (const prior of previous) {
      if (this.jobs.get(prior)?.done === false || this.recoveringJobs.has(prior)) continue
      try { await this.cancelDirectoryImport(prior, baseId) }
      catch {
        errors.push({ file: '.', error: `Cancel the superseded job ${prior} before restarting. Its recovery record could not be removed.` })
      }
    }
    return errors.length === before
  }

  private async importDirectoryTreeUnlocked(
    baseId: string,
    path: string,
    parentDirectoryId?: string,
    resume?: { jobId: string; attempts: number; startedAt: number },
    importedBy?: string,
  ): Promise<DirectoryImportResult> {
    // One shared reservation for the root row and every file/directory below
    // it. Seeking it before the root is created means a limit too small for
    // even the 512-byte root row rejects the import instead of leaving an
    // uncharged container behind.
    const quota = await this.beginStorageQuota(importedBy)
    const prepared = await this.prepareDirectoryImport(baseId, path, parentDirectoryId, importedBy, quota, resume !== undefined)
    const previous = !resume && prepared.mode === 'synced'
      ? await this.supersededQuotaJobs({ kind: 'tree', baseId, sourceId: prepared.root.id, path: prepared.sourcePath, importedBy, parentDirectoryId }) : []
    const jobId = resume?.jobId ?? crypto.randomUUID()
    // Persist the canonical source identity (prepareDirectoryImport resolved
    // it) before the first file is read. The record carries the tree root id
    // and parent so boot can re-enter syncDirectorySource instead of guessing.
    try {
      await this.rememberResumeJob({
        jobId,
        kind: 'tree',
        baseId,
        path: prepared.sourcePath,
        sourceId: prepared.root.id,
        ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
        ...(importedBy !== undefined ? { importedBy } : {}),
        ...(this.authMode === 'ad' && importedBy ? { processingAsAdmin: !!this.sourceAdmin.getStore() } : {}),
        attempts: resume?.attempts ?? 0,
        ...(resume !== undefined ? { startedAt: resume.startedAt } : {}),
      })
    } catch (error) {
      if (prepared.mode === 'created') await this.deleteTrackedSyncSubtree(prepared.root, prepared.sourcePath, [])
      throw error
    }
    const items: DirectorySyncItem[] = []
    try {
      if (this.jobs.get(jobId)?.explicitCancel) throw new DOMException('Processing cancelled.', 'AbortError')
      const recovery: { block?: ResumeRecord['quotaBlock'] } = {}
      let sync = await this.quotaRecovery.run(recovery, () =>
        this.syncDirectorySource(prepared.root, prepared.sourcePath, prepared.mode, items, undefined, importedBy, quota))
      this.shutdown.signal.throwIfAborted()
      this.assertSourceSession()
      const errors = sync.items
        .filter(item => item.action === 'failed' && item.error !== undefined)
        .map(item => ({ file: item.relativePath, error: item.error!.message }))
      const changed = sync.items.some(item => item.error?.code === 'directory_changed')
      if (changed || sync.unprocessed !== undefined) {
        const diagnostic = changed ? 'Restore the original source mount before restarting or cancel this saved job.'
          : `Storage quota stopped this import. At least ${sync.unprocessed} files were not started. Free space or raise the limit before resuming.`
        errors.push({ file: '.', error: diagnostic })
        if (!resume) {
          this.pruneJobs()
          this.jobs.set(jobId, { baseId, sourceId: prepared.root.id, importedBy, kind: 'directory', startedAt: Date.now(), done: true, cancelled: false,
            recursiveTree: true, ...treeJobCounts(sync), current: '', errors: [...errors],
            partial: true, retainResumeRecord: true })
        }
        await this.markResumeFailure(jobId, new Error(diagnostic), changed ? 'retry' : 'quota', recovery.block)
      } else if (resume && sync.failed > 0) {
        await this.markResumeFailure(jobId, new Error('The directory scan was partial. Failed items will be retried within the recovery limit.'))
      } else {
        const job = this.jobs.get(jobId) ?? { baseId, importedBy, kind: 'directory' as const, startedAt: Date.now(),
          done: true, cancelled: false, current: '', recursiveTree: true, ...treeJobCounts(sync), errors: [...errors] }
        if (!await this.retireCompletedJob(jobId, job)) {
          errors.push({ file: '.', error: job.errors.at(-1)!.error })
          sync = { ...sync, status: 'partial' }
        }
      }
      // A second quota stop has its own durable continuation. A general
      // failure with no replacement must leave the earlier retry available.
      if ((!sync.failed || sync.unprocessed !== undefined) && !await this.retireQuotaPredecessors(previous, baseId, errors)) {
        sync = { ...sync, status: 'partial' }
      }
      return {
        // `imported`/`directories` keep their pre-4.0 meaning of "items this call
        // wrote", i.e. created PLUS updated. Counting only `created` made a
        // re-sync that re-parsed and re-embedded every changed file report
        // `imported: 0` — success-shaped zeros for real work. The split lives in
        // `sync` for callers that need it.
        imported: sync.items.filter(item => item.kind === 'file' && (item.action === 'created' || item.action === 'updated')).length,
        directories: sync.items.filter(item => item.kind === 'directory' && (item.action === 'created' || item.action === 'updated')).length,
        errors,
        ...(sync.unprocessed !== undefined || this.jobs.get(jobId)?.retainResumeRecord ? { jobId } : {}),
        sourceId: prepared.root.id,
        mode: prepared.mode,
        sync,
      }
    } catch (error) {
      const baseGone = this.store === undefined || this.store.getBase(baseId) === undefined
      if (baseGone) {
        await this.forgetResumeJob(jobId)
      } else if (this.expiredSourceActor()) {
        await this.deferSourceJob(jobId, this.expiredSourceActor()!, baseId, resume?.attempts)
      } else if (resume && this.shutdown.signal.aborted && error === this.shutdown.signal.reason) {
        // The sync may abort before returning its counts. Keep the retry
        // charged if any file already failed before shutdown.
        const job = this.jobs.get(jobId)
        if (job && items.some(item => item.action === 'failed')) job.partial = true
      } else if (this.shutdown.signal.aborted || resume !== undefined) {
        // A graceful stop is resumable too. A resumed attempt that hit an
        // I/O or transient error must keep its record for the next boot.
        await this.markResumeFailure(jobId, error)
      } else {
        // The caller saw the error; an unrequested retry on every boot would
        // repeat a permanent failure.
        await this.forgetResumeJob(jobId)
      }
      throw error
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
    const normalized = resolve(path).split(sep).join('/')
    return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized
  }

  // A verified AD administrator can bind a host path. Never infer this
  // authority from a saved flag or the current role of a delegated user.
  private checkSourceMount(baseId: string, canonical: string): void {
    if (this.sourceAdmin.getStore() && !this.sourceActor.getStore()) return
    const mount = this.requireStore().getBase(baseId)?.config?.smb?.localRoot
    if (mount && !this.sameSourcePath(mount, canonical) && !withinLocalRoot(mount, canonical)) {
      throw new Error('Source must be inside the configured SMB mount')
    }
  }

  private sameSourcePath(left: string, right: string): boolean {
    return this.sourcePathKey(left) === this.sourcePathKey(right)
  }

  private relativeSourcePath(root: string, target: string): string {
    const value = relative(root, target).split(sep).join('/')
    return value === '' ? '.' : value
  }

  /** Create or reuse exactly one source-root container. A duplicate path never
   * silently creates a second tree, and a legacy ambiguous tree is never
   * guessed or merged. */
  private async prepareDirectoryImport(
    baseId: string,
    path: string,
    parentDirectoryId?: string,
    importedBy?: string,
    quota?: ImportQuota,
    resumed = false,
  ): Promise<{ root: KnowledgeDocument; sourcePath: string; mode: 'created' | 'synced' }> {
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    this.requireLocalUpload(baseId, parentDirectoryId)
    const sourcePath = await this.canonicalDirectoryPath(path)
    this.checkSourceMount(baseId, sourcePath)
    const actor = this.sourceActor.getStore()
    if ((resumed || actor) && !this.sameSourcePath(path, sourcePath)) throw new Error('Directory source changed')
    if (actor) await this.authorizedImportPath(actor, baseId, sourcePath)
    this.requireUploadParent(baseId, parentDirectoryId)
    const candidates = documentHeaders(store, baseId).filter(document =>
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
    const existing = candidates[0] && store.getDocument(candidates[0].id)
    if (existing !== undefined) {
      if (existing.parentDirectoryId !== parentDirectoryId) {
        throw new DirectorySourceError(
          'source_path_conflict',
          'this directory source is already imported under a different parent and cannot be copied or moved automatically',
          { sourcePath, sourceId: existing.id, parentDirectoryId: existing.parentDirectoryId },
        )
      }
      return { root: existing, sourcePath, mode: 'synced' }
    }
    const root = await this.createDirectory(baseId, basename(sourcePath), parentDirectoryId, importedBy, quota, sourcePath)
    return { root, sourcePath, mode: 'created' }
  }

  /** Carry the initiating principal through quota scans, queued file reads
   * and recursive syncs, including work continuing after the HTTP response. */
  withSourceAccess<T>(user: SessionUser, run: () => T): T {
    if (this.authMode !== 'ad') return run()
    const admission = user.permissions.includes('settings') ? this.sourceAdmin : this.sourceActor
    return admission.run(user, run)
  }

  private sourceProvenance(): Pick<KnowledgeDocument, 'processingAccountId' | 'processingAsAdmin'> {
    const delegated = this.sourceActor.getStore()
    if (delegated) return { processingAccountId: delegated.id }
    const admin = this.sourceAdmin.getStore()
    return admin ? { processingAccountId: admin.id, processingAsAdmin: true } : {}
  }

  private endDelegatedWork(baseId: string): void {
    this.delegatedEpochs.get(baseId)?.abort(new AuthError(403, 'forbidden', 'The source binding changed'))
    this.delegatedEpochs.delete(baseId)
  }

  private delegatedLifetime(baseId: string, caller = this.shutdown.signal, snapshot?: PathSnapshot): AbortSignal {
    const actor = this.sourceActor.getStore()
    if (!actor) return caller
    let epoch = this.delegatedEpochs.get(baseId)
    if (!epoch) this.delegatedEpochs.set(baseId, epoch = new AbortController())
    const admission = snapshot && this.snapshotLifetime.get(snapshot)
    const signal = AbortSignal.any([caller, this.authService.sessionSignal(actor), epoch.signal, ...(admission ? [admission] : [])])
    signal.throwIfAborted()
    return signal
  }

  private interruptedAccount(doc: KnowledgeDocument): string | undefined {
    if (doc.processingAccountId) return doc.processingAccountId
    // Older path imports recorded the operator but had no explicit grant marker.
    const base = this.requireStore().getBase(doc.baseId)
    return this.authMode === 'ad' && doc.incomplete && doc.sourcePath && base?.config?.smb && !base.config.shared
      ? doc.importedBy : undefined
  }

  private expiredSourceActor(): SessionUser | undefined {
    const actor = this.sourceActor.getStore()
    return actor && !this.authService.sessionActive(actor) ? actor : undefined
  }

  private assertSourceSession(): void {
    if (this.expiredSourceActor()) throw new AuthError(401, 'unauthorized', 'Import suspended until the original account signs in again.')
  }

  private rememberSignInWait(jobId: string, account: string, baseId: string, record?: ResumeRecord): void {
    const current = this.jobs.get(jobId)
    const total = record?.plan?.roots.length ?? 0
    const status: BackgroundJob = current ? { ...current, recursiveTree: current.recursiveTree ?? record?.kind === 'tree', done: true, suspended: true, partial: true } : {
      baseId, sourceId: record?.sourceId, importedBy: account, recursiveTree: record?.kind === 'tree', kind: record?.kind === 'reindex' ? 'reindex' : 'directory', startedAt: record?.startedAt ?? Date.now(),
      current: '', total, unprocessed: total, errors: [], skipped: 0, imported: 0,
      cancelled: false, done: true, suspended: true, partial: true,
    }
    status.retainResumeRecord = true
    this.waitingForSignIn.set(jobId, { account, status })
  }

  private async deferSourceJob(jobId: string, actor: SessionUser, baseId: string, charged?: number): Promise<void> {
    if (!this.store?.raw || this.shutdown.signal.aborted || this.jobs.get(jobId)?.explicitCancel) return
    if (!this.store.getBase(baseId)) return
    let record: ResumeRecord | undefined
    try {
      record = await this.updateResume(jobId, () => this.resumeStore.suspend(jobId, charged))
      if (!record || this.jobs.get(jobId)?.explicitCancel || !this.store.getBase(baseId)) return
    } catch (error) {
      this.ctx.logger.warn(`knowledge: could not save suspension for ${jobId}: ${error instanceof Error ? error.message : String(error)}`)
      if (this.jobs.get(jobId)?.explicitCancel) return
    }
    this.rememberSignInWait(jobId, actor.id, baseId, record)
    // A replacement sign-in can race the drain of the old workers.
    if (this.authService.activeUser(actor.id)) {
      this.runBackground('renewed import recovery', this.queueResumePass(actor.id))
    }
  }

  private async sourceEntries(baseId: string, dir: string, caller?: AbortSignal, expected?: string) {
    const actor = this.sourceActor.getStore()
    if (!actor) return sourceDirectory(dir, expected)
    const session = this.authService.sessionSignal(actor)
    return this.processingGate.parse(baseId, caller ? AbortSignal.any([session, caller]) : session, async attempt => {
      await this.checkImportPath(actor, baseId, dir, attempt)
      const base = this.requireStore().getBase(baseId)
      const root = base?.config?.smb?.localRoot
      if (!base || !root) throw new AuthError(403, 'forbidden', 'The import source is unavailable')
      // Probe the directory before reading names, and each name before traversal,
      // quota estimation or work scheduling. A denial is never a deletion.
      const entries = (await sourceDirectory(dir, expected)).filter(entry => (entry.isDirectory()
        || (entry.isFile() && supportsDocument(entry.name)))
        && (sep === '\\' || !entry.name.includes('\\')))
      const decisions = await this.access.canImportPaths(actor, base, entries.map(entry => ({
        relativePath: relative(root, join(dir, entry.name)), directory: entry.isDirectory(),
      })), attempt)
      attempt.throwIfAborted()
      this.assertSourceSession()
      return entries.filter((_, i) => decisions[i])
    })
  }

  private namedSource(baseId: string, path: string | undefined, hash: string | undefined,
    lifetime: AbortSignal, snapshot?: PathSnapshot): SourceGrant | undefined {
    const actor = this.sourceActor.getStore()
    if (!actor) return undefined
    if (!path || !hash) throw new AuthError(403, 'forbidden', 'The named import source cannot be verified')
    const policy = accessPolicy(this.requireStore().getBase(baseId))
    const evidence = snapshot && this.snapshotEvidence.get(snapshot)
    return namedSourceGrant(baseId, this.processingGate, lifetime, SOURCE_GRANT_MS,
      owner => this.verifyImportDigest(baseId, path, hash, owner, true, actor),
      () => this.authService.sessionActive(actor) && accessPolicy(this.requireStore().getBase(baseId)) === policy,
      evidence?.actor === actor && evidence.baseId === baseId && evidence.path === path && evidence.hash === hash ? evidence : undefined)
  }

  private async verifyImportDigest(baseId: string, path: string, hash: string, signal: AbortSignal,
    fresh = false, actor = this.sourceActor.getStore()): Promise<void> {
    if (!actor) return
    const base = this.requireStore().getBase(baseId)
    const root = base?.config?.smb?.localRoot
    if (!base || !this.ownerAllows(actor, base) || !root || !this.authService.sessionActive(actor) || !withinLocalRoot(root, path)
      || !await this.access.canImportPath(actor, base, relative(root, path), false, hash, signal, fresh)) {
      throw new AuthError(403, 'forbidden', 'The import source is unavailable')
    }
    signal.throwIfAborted()
    this.assertSourceSession()
    if (accessPolicy(base) !== accessPolicy(this.requireStore().getBase(baseId))) throw new AuthError(403, 'forbidden', 'The import source changed')
  }

  /** A direct reparse has no scan context. Recover all containing mounts
   * from the catalog. A separately bound folder outside that tree is its
   * own source, even if the panel displays it under another folder. */
  private bindingForPath(path: string, document?: KnowledgeDocument): DirectoryBinding | undefined {
    let binding = this.directoryBinding.getStore()
    if (!document?.parentDirectoryId) return binding
    const store = this.requireStore()
    const seen = new Set<string>()
    let id: string | undefined = document.parentDirectoryId
    while (id) {
      const parent = documentHeaderById(store, id)
      if (!parent || parent.baseId !== document.baseId || seen.has(id)) throw new DirectoryChangedError('Missing or cyclic source parent')
      seen.add(id)
      if (parent.sourcePath) {
        if (!withinLocalRoot(parent.sourcePath, path)) break
        if (parent.directoryIdentity && !binding?.covers(parent.sourcePath, parent.directoryIdentity)) {
          binding = new DirectoryBinding(parent.sourcePath, parent.directoryIdentity, binding)
        }
      }
      id = parent.parentDirectoryId
    }
    return binding
  }

  private async importSnapshot(baseId: string, path: string, signal?: AbortSignal, document?: KnowledgeDocument): Promise<PathSnapshot> {
    const actor = this.sourceActor.getStore()
    if (actor) signal = this.delegatedLifetime(baseId, signal)
    let owned: PathSnapshot | undefined
    try {
      return await this.processingGate.parse(baseId, signal, async attempt => {
        owned?.release()
        owned = undefined
        if (actor) await this.checkImportPath(actor, baseId, path, attempt)
        const binding = this.bindingForPath(path, document)
        const read = async () => { owned = await readPathSnapshot(path, attempt); return owned }
        owned = await (binding ? binding.capture(read) : read())
        await this.verifyImportDigest(baseId, path, owned.sourceHash, attempt, true)
        attempt.throwIfAborted()
        if (actor && signal) {
          this.snapshotLifetime.set(owned, signal)
          this.snapshotEvidence.set(owned, { actor, baseId, path, hash: owned.sourceHash, epoch: this.processingGate.signal, until: Date.now() + SOURCE_GRANT_MS })
        }
        return owned
      })
    } catch (error) { owned?.release(); throw error }
  }

  private async importDigest(baseId: string, path: string, document?: KnowledgeDocument, signal?: AbortSignal) {
    const actor = this.sourceActor.getStore()
    if (actor) signal = this.delegatedLifetime(baseId, signal)
    return this.processingGate.parse(baseId, signal, async attempt => {
      if (actor) await this.checkImportPath(actor, baseId, path, attempt)
      const binding = this.bindingForPath(path, document)
      const read = () => readPathDigest(path, attempt)
      const info = await (binding ? binding.capture(read) : read())
      await this.verifyImportDigest(baseId, path, info.sourceHash, attempt)
      return info
    })
  }

  /** Only settings administrators can name arbitrary host files. A sync
   * role may target a mapped share that an administrator attached to this
   * base. Resolve once before quota scans and use only the approved spelling. */
  async authorizedImportPath(user: SessionUser, baseId: string, path: string, caller?: AbortSignal): Promise<string> {
    if (this.requireStore().getBase(baseId)?.config?.sharepoint) throw new ConflictError('Graph sources must be updated by Graph sync')
    if (user.permissions.includes('settings') && !this.sourceActor.getStore()) return path
    const lifetime = this.authService.sessionSignal(user)
    return this.processingGate.parse(baseId, caller ? AbortSignal.any([caller, lifetime]) : lifetime,
      attempt => this.checkImportPath(user, baseId, path, attempt))
  }

  private async checkImportPath(user: SessionUser, baseId: string, path: string, signal: AbortSignal): Promise<string> {
    signal.throwIfAborted()
    const base = this.requireStore().getBase(baseId)
    const root = base?.config?.smb?.localRoot
    const denied = new AuthError(403, 'forbidden', 'Path imports require an authorized SMB source or settings permission')
    const requested = path.trim()
    if (!base || !this.ownerAllows(user, base) || !root || !isAbsolute(root) || !isAbsolute(requested) || !this.authService.sessionActive(user)
      || base.config?.shared || base.config?.sharepoint || !user.permissions.includes('sync')) throw denied
    try {
      const approved = resolve(root)
      if (resolve(requested) !== approved && !withinLocalRoot(approved, requested)) throw denied
      const [canonicalRoot, canonical] = await Promise.all([realpath(approved), realpath(requested)])
      // A path alias could bind a different object on a later rescan. The
      // configured root must be the canonical, administrator-owned mount.
      if (canonicalRoot !== approved || canonical !== resolve(requested)) throw denied
      const rel = relative(approved, canonical)
      if (sep !== '\\' && rel.includes('\\')) throw denied
      const info = await stat(canonical)
      if ((!info.isFile() && !info.isDirectory()) || !await this.access.canImportPath(user, base, rel, info.isDirectory(), undefined, signal)) throw denied
      if (!this.authService.sessionActive(user) || accessPolicy(base) !== accessPolicy(this.requireStore().getBase(baseId))) throw denied
      return canonical
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof AuthError && error.status === 503) throw error
      // Do not disclose existence/metadata for unauthorized host paths.
      throw denied
    }
  }

  /** Import a single local file by its absolute path (server-side). */
  async importFileFromPath(baseId: string, filePath: string, importedBy?: string): Promise<{ imported: boolean; title: string }> {
    return this.trackStorage(() => this.runFileImport(baseId, filePath, importedBy))
  }

  private async runFileImport(baseId: string, filePath: string, importedBy?: string): Promise<{ imported: boolean; title: string }> {
    this.assertProcessingActive()
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    this.requireLocalUpload(baseId)
    // The user-facing name keeps the spelling they chose; the stored source
    // identity is the resolved real path, so the same file reached twice
    // through different spellings is still one source.
    const name = basename(filePath)
    const sourcePath = await this.canonicalSourcePath(filePath)
    this.checkSourceMount(baseId, sourcePath)
    if (this.sourceActor.getStore() && !this.sameSourcePath(filePath, sourcePath)) throw new AuthError(403, 'forbidden', 'Source changed')
    for (const file of new Set([name, basename(sourcePath)])) {
      if (!supportsDocument(file)) throw new Error(`Unsupported knowledge file type: ${file}`)
    }
    await this.pathAdmissions.get(this.fileAdmissionKey(baseId, sourcePath))
    const existing = store.findDocumentBySourcePath(baseId, sourcePath)
    const quota = await this.beginStorageQuota(importedBy)
    if (existing) {
      const action = await this.syncDirectoryFile(existing, sourcePath, { quota })
      return { imported: action === 'updated', title: name }
    }
    const snapshot = await this.importSnapshot(baseId, sourcePath)
    try {
      const duplicate = this.pathHasOwnAccess(baseId, sourcePath) ? undefined : store.findDocumentBySourceHash(baseId, snapshot.sourceHash)
      if (duplicate && this.hasCurrentIndex(duplicate)) return { imported: false, title: name }
      const result = await this.ingestPathFile(baseId, sourcePath, name, undefined, snapshot, importedBy, quota)
      if (result.document.embeddingError) throw new Error(result.document.embeddingError)
      return { imported: result.action !== 'unchanged', title: name }
    } finally { snapshot.release() }
  }

  /**
   * Import a local path (directory tree or single file) by its absolute path,
   * validating that it exists first. Directories reuse the tree import, which
   * records `sourcePath` on every container so reindex rescans the disk.
   */
  async importFromPath(baseId: string, path: string, importedBy?: string): Promise<PathImportResult> {
    this.assertProcessingActive()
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
    await this.processingGate.wait(baseId)
    if (st.isDirectory()) {
      const result = await this.importDirectoryTree(baseId, trimmed, undefined, importedBy)
      return {
        kind: 'directory',
        imported: result.imported,
        errors: result.errors,
        directories: result.directories,
        ...(result.jobId ? { jobId: result.jobId } : {}),
        sourceId: result.sourceId,
        mode: result.mode,
        sync: result.sync,
      }
    }
    if (st.isFile()) {
      const imported = await this.importFileFromPath(baseId, trimmed, importedBy)
      return { kind: 'file', imported: imported.imported ? 1 : 0, errors: [] }
    }
    throw new Error(`not a file or directory: ${trimmed}`)
  }

  /**
   * Pre-scan a server-side path import for quota accounting before its job is
   * registered. Path imports bypass the upload payload, so their bytes are not
   * visible to the `files-batch` quota check; callers that are not `settings`
   * must compare this estimate with the owner's remaining storage first.
   *
   * Only new or changed work is charged: an unchanged file (same size + mtime
   * as a complete document already bound to that source path) contributes
   * nothing, so re-syncing an unchanged tree is not rejected. New directory
   * rows are counted separately (512 bytes each), and each changed file's byte
   * size is returned so the caller can sum per-file chunk ceilings instead of
   * rounding one aggregate. This only stats files/directories — it never
   * parses or copies them.
   */
  async estimatePathImport(path: string, baseId?: string, userId?: string, mode: 'tree' | 'flat' = 'tree', caller?: AbortSignal): Promise<{
    kind: 'file' | 'directory'
    files: number
    directories: number
    bytes: number
    fileBytes: number[]
    replacementCredit?: number
  }> {
    this.assertProcessingActive()
    const actor = this.sourceActor.getStore()
    const signals = [this.shutdown.signal, ...(actor ? [this.authService.sessionSignal(actor)] : []), ...(caller ? [caller] : [])]
    const signal = AbortSignal.any(signals)
    const check = async (): Promise<void> => {
      await this.processingGate.wait(baseId, signal)
      this.assertSourceSession()
    }
    await check()
    const trimmed = path.trim()
    if (trimmed.length === 0) throw new Error('path is required')
    if (!isAbsolute(trimmed)) throw new Error(`path must be absolute: ${trimmed}`)
    let st
    try { st = actor ? await lstat(trimmed) : await stat(trimmed) }
    catch { throw new Error(`path not found: ${trimmed}`) }
    await check()
    // Existing documents can only be compared inside the target base. Without
    // a base id every path is treated as new: under-counting would let an
    // unknown target overrun its quota, over-counting is merely conservative.
    const existing = new Map<string, KnowledgeDocument>()
    if (baseId !== undefined && this.store?.getBase(baseId) !== undefined) {
      for (const document of documentHeaders(this.requireStore(), baseId)) {
        if (document.sourcePath !== undefined) existing.set(this.sourcePathKey(document.sourcePath), document)
      }
    }
    const unchanged = (file: string, size: number, mtime: number): boolean => {
      const document = existing.get(this.sourcePathKey(file))
      return document !== undefined
        && document.fileSize === size
        && document.fileMtime === mtime
        && hasCompleteIndex(document)
    }
    const size = baseId ? this.getConfigFor(baseId).chunkSize : undefined
    const baseOwner = baseId ? this.store?.getBase(baseId)?.config?.ownerId : undefined
    // Existing path rows retain their payer on refresh. They still use
    // a scan slot, but neither the new cost nor the old credit belongs to
    // another operator who happens to initiate this sync.
    const paidElsewhere = (file: string): boolean => {
      const doc = existing.get(this.sourcePathKey(file))
      return !!userId && doc?.sourceType === 'file'
        && this.storagePayer(doc, baseOwner || 'public') !== userId
    }
    const replacementCredit = async (file: string, bytes: number): Promise<number> => {
      const doc = existing.get(this.sourcePathKey(file))
      // A failed embedding can still have a fully charged generation.
      // The final publication checks the actual delta against the ledger.
      if (!userId || !doc || doc.sourceType !== 'file'
        || this.storagePayer(doc, baseOwner || 'public') !== userId) return 0
      const oldRaw = await this.rawBytesOf(doc.rawFilePath)
      const actual = storedDocumentBytes(oldRaw, doc.charCount, doc.chunkCount)
      const previousEstimate = estimateFileStorageBytes(oldRaw ?? doc.fileSize ?? 0, size)
      return Math.min(estimateFileStorageBytes(bytes, size), Math.max(actual, previousEstimate))
    }
    if (st.isDirectory()) {
      const canonical = await this.canonicalDirectoryPath(trimmed)
      let files = 0
      let directories = 0
      let bytes = 0
      let credit = 0
      let enumerated = 0
      let changed = 0
      let exhausted = false
      const fileBytes: number[] = []
      const atFlatLimit = () => mode === 'flat' && enumerated >= this.directoryMaxFiles
      const walk = async (dir: string, depth: number): Promise<void> => {
        if (exhausted || atFlatLimit() || depth > DIRECTORY_MAX_DEPTH) return
        await check()
        if (mode === 'tree' && !existing.has(this.sourcePathKey(dir))) directories += 1
        let entries
        try { entries = baseId ? await this.sourceEntries(baseId, dir, signal) : await sourceDirectory(dir) }
        catch (error) {
          await check()
          if (mode === 'flat' || error instanceof AuthError || (error instanceof DOMException && error.name === 'AbortError')) throw error
          return // An unreadable tree node is reported as a failed item by the sync.
        }
        if (mode === 'tree') entries.sort((a, b) => a.name.localeCompare(b.name))
        const pending: string[] = []
        const flush = async (): Promise<void> => {
          if (!pending.length) return
          await check()
          // Limit outstanding filesystem calls and account in traversal order.
          const records = await Promise.all(pending.splice(0).map(async file => {
            let info
            try { info = actor ? await sourceFileStat(file) : await lstat(file) }
            catch { return undefined } // A removed or inaccessible leaf cannot be imported.
            if (!info.isFile() || unchanged(file, info.size, Math.floor(info.mtimeMs))) return undefined
            return paidElsewhere(file) ? { billedElsewhere: true } as const : { size: info.size, credit: await replacementCredit(file, info.size) }
          }))
          await check()
          for (const record of records) {
            if (!record) continue
            if (changed >= this.directoryMaxFiles) { exhausted = true; break }
            changed++
            if ('billedElsewhere' in record) continue
            files++
            bytes += record.size
            fileBytes.push(record.size)
            credit += record.credit
          }
        }
        for (const entry of entries) {
          if (exhausted || atFlatLimit()) break
          const full = join(dir, entry.name)
          if (entry.isDirectory()) {
            await flush()
            await walk(full, depth + 1)
          } else if (entry.isFile() && supportsDocument(entry.name)) {
            // A flat import selects its first N paths before checking for
            // changes. A tree rescan spends a slot only on a changed file.
            enumerated++
            pending.push(full)
            if (pending.length >= 16) await flush()
          }
        }
        await flush()
      }
      await walk(canonical, 0)
      await check()
      return { kind: 'directory', files, directories, bytes, fileBytes, ...(credit ? { replacementCredit: credit } : {}) }
    }
    if (st.isFile()) {
      const sourcePath = await this.canonicalSourcePath(trimmed)
      if (actor && !this.sameSourcePath(trimmed, sourcePath)) throw new AuthError(403, 'forbidden', 'Source changed')
      const info = actor ? await sourceFileStat(sourcePath) : st
      await check()
      if (unchanged(sourcePath, info.size, Math.floor(info.mtimeMs))) {
        return { kind: 'file', files: 0, directories: 0, bytes: 0, fileBytes: [] }
      }
      if (paidElsewhere(sourcePath)) return { kind: 'file', files: 0, directories: 0, bytes: 0, fileBytes: [], replacementCredit: 0 }
      const credit = await replacementCredit(sourcePath, info.size)
      await check()
      return { kind: 'file', files: 1, directories: 0, bytes: info.size, fileBytes: [info.size], replacementCredit: credit }
    }
    throw new Error(`not a file or directory: ${trimmed}`)
  }

  /**
   * Repoint exactly one top-level file or directory source. Source identity is
   * explicit: a base may contain several independent roots of the same kind,
   * and editing one must never redirect its siblings.
   */
  async setBaseSourcePath(baseId: string, sourceId: string, path: string): Promise<{ set: number }> {
    this.assertProcessingActive()
    const admin = this.sourceAdmin.getStore()
    if (admin && !admin.permissions.includes('sync')) {
      throw new AuthError(403, 'forbidden', 'Binding a live source requires sync permission.')
    }
    return this.withDirectorySyncLock(baseId, () => this.setBaseSourcePathUnlocked(baseId, sourceId, path))
  }

  private async setBaseSourcePathUnlocked(baseId: string, sourceId: string, path: string): Promise<{ set: number }> {
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new NotFoundError(`knowledge base not found: ${baseId}`)
    const source = store.getDocument(sourceId)
    if (source?.baseId !== baseId) throw new NotFoundError('The requested source does not belong to this base.')
    if (source.parentDirectoryId !== undefined) throw new InvalidRequestError('source path can only be changed for a top-level source')
    if (source.sourceType !== 'file' && source.sourceType !== 'directory') {
      throw new InvalidRequestError('source path can only be changed for a file or directory source')
    }
    if (source.sharePointItemId || store.getBase(baseId)?.config?.sharepoint) throw new InvalidRequestError('Graph sources must be updated by Graph sync')
    const trimmed = path.trim()
    if (trimmed.length === 0) throw new InvalidRequestError('path is required')
    if (!isAbsolute(trimmed)) throw new InvalidRequestError(`path must be absolute: ${trimmed}`)
    let st
    try {
      st = await stat(trimmed)
    } catch {
      throw new InvalidRequestError(`path not found: ${trimmed}`)
    }
    const canonical = await this.canonicalSourcePath(trimmed)
    this.checkSourceMount(baseId, canonical)
    await this.processingGate.wait(baseId)
    this.access.clear()
    if (source.sourceType === 'directory') {
      if (!st.isDirectory()) throw new InvalidRequestError('a directory source must be repointed to a directory')
      // Repointing must respect the same one-source-one-path invariant that
      // prepareDirectoryImport enforces. Without this check a repoint onto a path
      // another root already owns left TWO trees bound to one directory: the next
      // import then fails closed with `ambiguous_source` for both, and a rescan of
      // the repointed root matches no child by path, so every file is re-created
      // and rejected as a duplicate — a `partial` sync whose items are all failed.
      const conflict = documentHeaders(store, baseId).find(document =>
        document.id !== source.id
        && document.sourceType === 'directory'
        && document.sourcePath !== undefined
        && this.sameSourcePath(document.sourcePath, canonical),
      )
      if (conflict !== undefined) {
        throw new DirectorySourceError(
          'source_path_conflict',
          'another directory source in this knowledge base is already bound to that path',
          { sourcePath: canonical, sourceId: conflict.id },
        )
      }
      await sourceDirectory(canonical)
      const bound = await this.bindDocumentSourcePath(source, canonical, true)
      if (bound.relocatingSource) {
        const outcome = await this.syncDirectorySource(bound, canonical, 'rebound', [], undefined, bound.directorySyncUserId ?? bound.importedBy)
        if (outcome.status === 'partial') {
          throw new Error(`Source path saved. Partial scan of ${canonical} found ${outcome.failed} unresolved items. `
            + `Created ${outcome.created}, updated ${outcome.updated}, deleted ${outcome.deleted}. Check the folder and retry the scan.`)
        }
      }
    } else {
      if (!st.isFile()) throw new InvalidRequestError('a file source must be repointed to a file')
      const nextFileName = basename(trimmed)
      if (!supportsDocument(nextFileName)) {
        throw new InvalidRequestError(`Unsupported knowledge file type: ${nextFileName}`)
      }
      if (!supportsDocument(canonical)) throw new InvalidRequestError('Unsupported source extension')
      if (documentHeaders(store, baseId).some(doc => doc.id !== sourceId && doc.sourcePath && this.sameSourcePath(doc.sourcePath, canonical))) {
        throw new ConflictError('Another document is already bound to that path')
      }
      // Publication changes the bytes, source ACL identity and chunks together.
      await this.syncDirectoryFile(source, canonical, { manualBinding: true })
    }
    return { set: 1 }
  }

  async addUrlDocument(request: ImportUrlRequest, signal?: AbortSignal): Promise<KnowledgeDocument> {
    this.assertProcessingActive()
    const store = this.requireStore()
    if (store.getBase(request.baseId) === undefined) throw new Error(`knowledge base not found: ${request.baseId}`)
    this.requireLocalUpload(request.baseId, request.parentDirectoryId)
    const docId = crypto.randomUUID()
    const result = await this.runUrlTask(docId, request.baseId, request.title ?? request.url, async taskSignal => {
      const active = signal ? AbortSignal.any([taskSignal, signal]) : taskSignal
      const extracted = await fetchUrlDocument(request.url, active)
      const document = await this.ingestDocument({
        documentId: docId, baseId: request.baseId, sourceType: 'url', url: request.url, sourceHash: sha256(extracted.text),
        title: request.title?.trim() || extracted.title || request.url,
        urlTitleOverride: Boolean(request.title?.trim()), urlCheckedAt: Date.now(),
        parentDirectoryId: request.parentDirectoryId, text: extracted.text,
      }, active)
      return { document, changed: true }
    })
    return result.document
  }

  /** Publish changed URL content through the same generation journal as file rebuilds. */
  async refreshUrlDocument(id: string): Promise<{ changed: boolean; title: string; chunkCount: number }> {
    this.assertProcessingActive()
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
        await this.withProcessingPublication(current.baseId, signal, () => undefined, async () => {
          const live = store.getDocument(id)
          if (live && samePublication(current, live)) await store.putDocument({ ...live, urlCheckedAt })
        })
        return { document: current, changed: false }
      }
      const rawFilePath = await store.raw?.write(current.baseId, crypto.randomUUID(), '.md', encodeUtf8(extracted.text))
      const refreshed = await this.commitRebuiltDocument(current, {
        text: extracted.text, title, urlCheckedAt, rawFilePath,
        candidateRawFilePath: rawFilePath, previousRawFilePath: current.rawFilePath,
      }, signal)
      return { document: refreshed, changed: true }
    })
    return { changed: result.changed, title: result.document.title, chunkCount: result.document.chunkCount }
  }

  private runUrlTask(id: string, baseId: string, title: string, work: (signal: AbortSignal) => Promise<UrlTaskResult>): Promise<UrlTaskResult> {
    this.shutdown.signal.throwIfAborted()
    const existing = this.urlTasks.get(id)
    if (existing) return existing
    if (this.indexing.has(id)) throw new Error(`"${title}" is still being indexed — try again when it finishes`)
    const controller = new AbortController()
    this.startIndexingTask(id, { baseId, title, phase: 'parsing', total: 0, progress: 0, controller })
    const task = work(AbortSignal.any([this.shutdown.signal, controller.signal])).finally(() => {
      this.indexing.delete(id)
      this.urlTasks.delete(id)
    })
    this.urlTasks.set(id, task)
    return task
  }

  /** Preview the exact tree and durable raw snapshots affected by a delete.
   * This is read-only and is safe to call before showing a destructive UI. */
  getDeleteImpact(id: string): DeleteImpact {
    const [impact] = this.getDeleteImpacts([id])
    if (!impact) throw new NotFoundError(`document not found: ${id}`)
    return impact
  }

  getDeleteImpacts(ids: readonly string[]): DeleteImpact[] {
    return planDeletion(this.requireStore(), ids).impacts
  }

  async deleteDocument(id: string, options?: DeleteOptions): Promise<void> {
    if (!documentHeaderById(this.requireStore(), id)) throw new NotFoundError(`document not found: ${id}`)
    await this.deleteDocuments([id], options)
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

  /** Delete one document (recursing into directory containers), one write per item. */
  private async deleteDocumentRecursive(id: string, childrenByParent?: Map<string, string[]>): Promise<void> {
    const store = this.requireStore()
    const existing = store.getDocument(id)
    if (existing === undefined) return
    this.evictCitationCaches(id)
    // Invalidate any in-flight indexing for this document (Cherry cancels a
    // subtree's jobs before a delete): its finishing writes must not
    // resurrect the row or write chunks under the deleted item, and its
    // paid embedding/MinerU requests must be aborted.
    const active = this.indexing.get(id)
    this.abortReplacement(id)
    this.processingControllers.get(id)?.abort()
    this.processingProgress.delete(id)
    active?.controller?.abort()
    this.indexing.delete(id)
    // Credit exactly the bytes this row's committed generation paid for. The
    // marker and the quota seed are captured before any raw/chunk/row delete: a
    // later seed would no longer see the row, and a recomputed size would credit
    // rows that were never charged (admin/URL imports, failed placeholders).
    const credits = await this.captureQuotaCredits([existing])
    // Deleting a directory container also removes its descendants.
    if (existing.sourceType === 'directory') {
      if (!childrenByParent) {
        childrenByParent = new Map()
        for (const child of documentHeaders(store, existing.baseId)) {
          if (child.parentDirectoryId === undefined) continue
          const children = childrenByParent.get(child.parentDirectoryId) ?? []
          children.push(child.id)
          childrenByParent.set(child.parentDirectoryId, children)
        }
      }
      const children = childrenByParent.get(id) ?? []
      childrenByParent.delete(id)
      for (const childId of children) {
        const child = store.getDocument(childId)
        if (child?.parentDirectoryId === id && child.baseId === existing.baseId) {
          await this.deleteDocumentRecursive(childId, childrenByParent)
        }
      }
    }
    await this.removePublishedDocument(existing, credits)
  }

  private async removePublishedDocument(doc: KnowledgeDocument, credits: readonly PendingQuotaCredit[]): Promise<void> {
    const store = this.requireStore()
    await store.deleteDocument(doc.id)
    this.clearIndexingHistory(doc.id)
    this.evictCitationCaches(doc.id)
    this.deferredDocuments.delete(doc.id)
    this.directorySyncScheduler.remove(doc.id)
    await this.applyQuotaCredits(credits)
    if (store.artifactRepository) return // The durable store owns material cleanup.
    if (doc.rawFilePath) await store.raw?.delete(doc.rawFilePath).catch(() => {
      this.ctx.logger.warn(`knowledge: raw-source cleanup deferred for ${doc.id}`)
    })
    await this.deleteOrphanArtifacts(doc.baseId, doc.id)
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
    return this.trackStorage(() => this.runRenameDocument(id, title))
  }

  private async runRenameDocument(id: string, title: string): Promise<KnowledgeDocument> {
    // A refresh publishes the title together with its chunks. Apply a user's
    // rename after that write, including when the refresh rolled back.
    const refreshing = this.urlTasks.get(id)
    if (refreshing) {
      this.assertProcessingActive()
      // A pause parks the refresh. Stop just the waiting rename and leave
      // the original task available to continue when processing resumes.
      await untilAbort(refreshing.catch(() => {}), AbortSignal.any([this.processingSignal, this.shutdown.signal]))
    }
    const store = this.requireStore()
    const existing = store.getDocument(id)
    if (!existing) throw new NotFoundError('document not found')
    const { baseId } = existing
    if (this.replacing.has(id)) throw new ConflictError('Finish indexing before renaming this document.')
    const next = { ...existing, title: title.trim() || existing.title,
      updatedAt: nextPublicationTime(existing.updatedAt),
      ...(existing.sourceType === 'url' && title.trim() ? { urlTitleOverride: true } : {}),
    }
    const check = () => {
      if (!samePublication(existing, store.getDocument(id))) throw new ConflictError('Document changed during rename. Try again.')
    }
    if (!existing.chunkCount || next.title === existing.title || existing.sourceType === 'directory') {
      return this.withBaseWriteLock(baseId, async () => {
        check()
        // A scan summary can change without invalidating the publication.
        // Rename only the fields we own, preserving that latest summary.
        const saved = { ...store.getDocument(id)!, title: next.title, updatedAt: next.updatedAt,
          ...(next.urlTitleOverride ? { urlTitleOverride: true } : {}) }
        await store.putDocument(saved)
        await this.touchBase(baseId)
        return saved
      })
    }
    this.assertProcessingActive()
    const config = this.getConfigFor(baseId)
    if (existing.incomplete || existing.sharePointWithheld || (this.indexing.has(id) && config.embeddingProvider !== 'none')) {
      throw new ConflictError('Finish indexing before renaming this document.')
    }
    const chunks = store.listChunksByDoc(id, undefined, 0, false)
    if (chunks.length !== existing.chunkCount) throw new ConflictError('Reindex this document before renaming it.')
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, this.shutdown.signal])
    const ownsTask = !this.indexing.has(id)
    if (ownsTask) this.startIndexingTask(id, { baseId, title: next.title, phase: 'embedding', total: chunks.length, progress: 0, controller })
    try {
      // A title edit must not restart an explicitly cancelled vector repair.
      // Keep the lexical index current until the user retries the repair.
      const deferred = existing.errorCode === 'interrupted' && store.vectorProgress(baseId, [id]).vectors < chunks.length
      const rebuilt = await this.retitleChunks(next, chunks,
        deferred ? { ...config, embeddingProvider: 'none' } : config, signal)
      return await this.withProcessingPublication(baseId, signal, () => undefined, async () => {
        check()
        const embedded = rebuilt.every(chunk => chunk.embedding?.length)
        const fixed = embedded &&
          (existing.errorCode === 'embedding_provider' || existing.errorCode === 'dimension_mismatch' ||
            (existing.errorCode === undefined && existing.embeddingError !== undefined))
        const published = fixed ? { ...next, embeddingError: undefined, errorCode: undefined } : next
        await this.publishGeneration(store, published, rebuilt, { expectedUpdatedAt: existing.updatedAt, validate: () => signal.throwIfAborted() })
        if (embedded && this.indexingFailures.get(id)?.phase === 'embedding') {
          this.indexingFailures.delete(id)
        }
        await this.touchBase(baseId)
        return published
      })
    } finally {
      if (ownsTask && this.indexing.get(id)?.controller === controller) this.indexing.delete(id)
    }
  }

  /** Title is part of both FTS text and embedding input. Preserve original
   * chunk IDs, spans and boundaries so existing citations still resolve. */
  private async retitleChunks(document: KnowledgeDocument, chunks: KnowledgeChunk[], config: KnowledgeConfig,
    signal: AbortSignal): Promise<KnowledgeChunk[]> {
    // A failed rename must leave the previous searchable publication intact.
    const rebuilt = await this.retitleGeneration(document, chunks, config, signal)
    if (rebuilt.embeddingError !== undefined) throw new Error('Could not index the new document title')
    return rebuilt.chunks
  }

  private async retitleGeneration(document: KnowledgeDocument, chunks: KnowledgeChunk[], config: KnowledgeConfig,
    signal: AbortSignal, authorize?: (signal?: AbortSignal) => Promise<void>) {
    const result = await this.buildChunks(document.baseId, document.id, document.title, '',
      { ...config, chunkTokenLimit: 0 }, chunks, undefined, signal, document.processing?.revision, authorize)
    if (result.chunks.length !== chunks.length) throw new Error('Could not index the new document title')
    return { ...result, chunks: result.chunks.map((chunk, i) => ({ ...chunk, id: chunks[i]!.id, index: chunks[i]!.index,
      headingSeparator: chunks[i]!.headingSeparator, processingRevision: chunks[i]!.processingRevision })) }
  }

  /**
   * Downloads and reparsing require the same proof of the original bytes.
   * Extracted text can replace a missing copy only if its UTF-8 encoding
   * exactly matches the captured digest, regardless of the file extension.
   */
  private async restoreRawFromText(document: KnowledgeDocument, signal: AbortSignal): Promise<KnowledgeDocument> {
    const store = this.requireStore(), raw = store.raw
    if (!raw || document.sourceType !== 'file' || !document.rawFilePath || document.rawText === undefined) return document
    const extension = extname(document.rawFilePath).toLowerCase()
    let written: string | undefined
    try {
      if (await raw.size(document.rawFilePath) !== null) return document
      const verified = this.verifiedOriginalText(document)
      if (!verified) return document
      return await this.withProcessingPublication(document.baseId, signal, () => undefined, async () => {
        const current = store.getDocument(document.id)
        if (!current || current.createdAt !== document.createdAt || current.baseId !== document.baseId
          || current.rawFilePath !== document.rawFilePath || current.rawText !== document.rawText
          || current.sourceHash !== document.sourceHash || current.contentHash !== document.contentHash) {
          throw new ConflictError('Document changed while restoring its original bytes')
        }
        if (await raw.size(current.rawFilePath!) !== null) return current
        signal.throwIfAborted()
        written = await raw.write(current.baseId, crypto.randomUUID(), extension, verified)
        signal.throwIfAborted()
        if (!samePublication(current, store.getDocument(current.id))) throw new ConflictError('Document changed while restoring its original bytes')
        const restored = { ...current, rawFilePath: written, updatedAt: nextPublicationTime(current.updatedAt) }
        await this.writeExemptRevision(current, restored, next => store.putDocument(next))
        return store.getDocument(document.id)!
      })
    } catch (error) {
      if (written && store.getDocument(document.id)?.rawFilePath !== written) await raw.delete(written).catch(() => {})
      signal.throwIfAborted()
      if (error instanceof ConflictError || isMetadataWriteFailure(error)) throw error
      this.ctx.logger.warn('knowledge: could not restore original bytes for ' + document.id)
      return document
    }
  }

  /** An accepted job may finish reading quotas or source snapshots while
   * paused. Park it before admission, without retrying work after it starts. */
  private async continueReindex(...args: Parameters<KnowledgeService['reindexDocument']>): Promise<ReindexDocumentResult> {
    while (this.processingGate.paused) {
      await this.processingGate.wait(this.requireStore().getDocument(args[0])?.baseId)
    }
    return this.reindexDocument(...args)
  }

  async reindexDocument(id: string, options: DocumentReindexOptions = {}): Promise<ReindexDocumentResult> {
    return this.trackStorage(() => this.runDocumentReindex(id, options))
  }

  private async runDocumentReindex(id: string, options: DocumentReindexOptions): Promise<ReindexDocumentResult> {
    this.assertProcessingActive()
    const store = this.requireStore()
    const admin = this.sourceAdmin.getStore()
    // A full rebuild needs its own pass, independent of the earlier scan's
    // result and caller. Recheck admission and read the live row after it.
    while (options.rebuildTree) {
      const pending = this.directoryScans.get(id)
      if (!pending) break
      await pending.result.catch(() => undefined)
      const current = documentHeaderById(store, id)
      if (!current) throw new NotFoundError('directory source no longer exists')
      await this.processingGate.nextItem(current.baseId)
      this.assertSourceSession()
      if (admin && !this.authService.sessionActive(admin)) throw new AuthError(401, 'unauthorized', 'Sign in again to resume the rebuild.')
    }
    const saved = store.getDocument(id)
    if (saved === undefined) throw new Error(`document not found: ${id}`)
    if (this.isDelegatedOneDriveBase(saved.baseId)) throw new ConflictError('Rebuild delegated OneDrive files through OneDrive sync.')
    if (options.repairSourceHash !== undefined && (saved.sourceHash !== options.repairSourceHash
      || options.mode !== 'reparse' || options.replacementPath || this.pathHasOwnAccess(saved.baseId, saved.sourcePath))) {
      throw new Error('The matching source changed before repair')
    }
    let document: KnowledgeDocument = saved
    const actor = this.sourceActor.getStore()
    const account = this.interruptedAccount(document)
    const operator = document.processingAsAdmin ? admin : actor
    if (document.processingRechunk && options.mode === undefined) {
      options = { ...options, mode: 'rechunk' }
    }
    if (admin && document.sourcePath && options.mode !== 'rechunk' && !admin.permissions.includes('sync')) {
      throw new AuthError(403, 'forbidden', 'Reading a live source requires sync permission. Use rechunk for saved text.')
    }
    // A failed first submission has no published generation to resume.
    // A fresh, explicit administrative reparse reads the named live source
    // under the administrator's own authority. Never inherit the delegation.
    const recoverSubmission = account && !document.processingAsAdmin && document.sourceType === 'file'
      && document.sourcePath && document.incomplete === false && document.errorCode === 'parse_failed'
      && document.chunkCount === 0 && document.rawText === undefined
      && options.mode === 'reparse' && options.retrySubmission === true
      && admin?.permissions.includes('settings') && admin.permissions.includes('sync') && this.authService.sessionActive(admin)
    if (account && !recoverSubmission && (operator?.id !== account || !this.authService.sessionActive(operator)
      || (document.processingAsAdmin && (!operator.permissions.includes('settings')
        || (!document.processingRechunk && !operator.permissions.includes('sync')))))) {
      throw new AuthError(403, 'forbidden', 'The original account must resume this source')
    }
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
      const children = options.selection?.manual.children(id)
      if (!children && document.sourcePath !== undefined && options.mode === undefined) {
        const result = await this.rescanDirectory(document, undefined, options.rebuildTree, options.scheduleCurrent).result
        if (result.sync) options.selection?.adopted(result.sync.items)
        return result
      }
      // One bad leaf must not abort the rest of the subtree (Cherry's
      // reindex-subtree job keeps going; failing leaves are surfaced, not
      // fatal). Failures are collected and reported as a summary after the
      // sweep, so the user sees "N failed" instead of a silent partial run.
      const failures: DirectorySyncItem[] = []
      for (const child of children ?? documentHeaders(store, document.baseId)) {
        if (child.parentDirectoryId !== document.id) continue
        await this.processingGate.wait(document.baseId)
        if (children && documentHeaderById(store, child.id)?.parentDirectoryId !== document.id) continue
        try {
          // A manual selection can fold explicit children into this root.
          // Report a partial rebuild instead of silently losing a busy child.
          if (this.documentTask(child.id)) throw new Error('Still being indexed. Retry the rebuild when indexing finishes.')
          const payer = this.storagePayer(child)
          const quota = child.sourceType === 'directory' || options.quota?.userId === payer
            ? options.quota : await this.beginStorageQuota(payer)
          const result = await this.continueReindex(child.id, { ...options, quota })
          if (result.embeddingError) throw new Error(result.embeddingError)
          for (const item of result.sync?.items ?? []) {
            if (item.action !== 'failed') continue
            failures.push({ ...item, relativePath: item.relativePath === '.' ? child.title : child.title + '/' + item.relativePath })
          }
        } catch (error) {
          failures.push({ relativePath: child.title, documentId: child.id, action: 'failed',
            kind: child.sourceType === 'directory' ? 'directory' : 'file', error: this.directoryItemError(error) })
        }
      }
      if (failures.length) {
        // A synchronous selection folds a manual tree into a single root.
        // Preserve the individual failures for its caller, even through nested folders.
        if (options.selection || !document.sourcePath) return { ...document, sync: { sourceId: id, status: 'partial', ...directoryCounts(failures), items: failures } }
        throw new Error('directory reindex finished with ' + failures.length + ' failed item(s): ' + failures[0]?.error?.message)
      }
      // Refresh the container row's timestamp too (Cherry's updatedAt moves
      // with every status flip of the item).
      return this.withProcessingPublication(document.baseId, this.shutdown.signal, () => undefined, async () => {
        const live = store.getDocument(id)
        if (!live || live.baseId !== document.baseId || live.createdAt !== document.createdAt || live.sourceType !== 'directory') {
          throw new NotFoundError('directory no longer exists')
        }
        const next = { ...live, updatedAt: nextPublicationTime(live.updatedAt) }
        await store.putDocument(next)
        return next
      })
    }
    if (this.documentTask(id)) {
      throw new Error(`"${document.title}" is still being indexed — try again when it finishes`)
    }
    // Re-read and re-parse the original source when it was persisted (Cherry's
    // `canKnowledgeItemRebuildSource`): a reindex after a parser upgrade gets
    // the better extraction, and the raw copy is the stable rebuild source.
    // Fall back to the persisted text (then to reconstructed chunks) when the
    // file is gone or unreadable — a reindex must never wipe vectors for a
    // source that cannot be rebuilt.
    const controller = new AbortController()
    const owner = options.integritySignal ? AbortSignal.any([controller.signal, options.integritySignal]) : controller.signal
    owner.throwIfAborted()
    const signal = this.delegatedLifetime(document.baseId, owner, options.snapshot)
    // Reserve the slot before any await: two callers that pass the check above
    // before either sets `indexing` would otherwise reindex the same document
    // concurrently and race their generation commits.
    this.startIndexingTask(id, { baseId: document.baseId, title: document.title, phase: 'parsing', total: 0, progress: 0, controller })
    this.reindexContext.getStore()?.started?.(id)
    let rebuilt: RebuiltSource
    // A strict rescan can read only the freshly verified named file. An
    // authorized edit changes its digest, so it cannot prove the old bytes.
    const liveOnly = !!actor && options.strictSource === true && options.mode !== 'rechunk'
      && document.sourceType === 'file' && !!document.sourcePath
    try {
      if (actor) {
        if (liveOnly) {
          const root = store.getBase(document.baseId)?.config?.smb?.localRoot
          if (!root || !withinLocalRoot(root, document.sourcePath!)) throw new NotFoundError('document not found')
          await this.authorizedImportPath(actor, document.baseId, options.replacementPath ?? document.sourcePath!, signal)
        } else if (!await this.canAccessDocument(actor, id, signal)) throw new NotFoundError('document not found')
        if (options.mode === 'rechunk' && document.sourcePath) {
          if (!document.sourceHash) throw new AuthError(403, 'forbidden', 'The source digest could not be verified')
          await this.verifyImportDigest(document.baseId, document.sourcePath, document.sourceHash, signal)
        }
      }
      signal.throwIfAborted()
      if (!liveOnly) document = await this.restoreRawFromText(document, signal)
      if (options.mode === 'rechunk') {
        const parsed = document.processing !== undefined
          ? await this.artifacts.load(document.baseId, document.id, document.processing) : undefined
        rebuilt = { text: parsed?.text ?? await this.rebuildText(document),
          ...(parsed !== undefined && document.processing !== undefined ? { processed: { text: parsed.text, parsed, processing: { ...document.processing, reused: true } } } : {}),
        }
      } else {
        const path = options.replacementPath
        // A digest match on another path proves only the saved bytes.
        // Preserve its binding but never read that path to repair a duplicate.
        const target = options.repairSourceHash !== undefined ? { ...document, sourcePath: undefined }
          : path === undefined ? document : { ...document, sourcePath: path, fileName: basename(path), mimeType: undefined }
        // Explicit Reparse must read the named file (or uploaded bytes).
        // Only a general recovery/reindex may reuse previous evidence.
        const strict = path !== undefined || options.strictSource === true || options.repairSourceHash !== undefined
          || (target.sourceType === 'file' && options.mode === 'reparse')
        if (recoverSubmission && admin) {
          this.ctx.logger.warn(`knowledge: explicit submission recovery ${JSON.stringify({ documentId: id, admin: admin.id, original: account })}`)
        }
        rebuilt = await this.sourceTextOf(target, signal, strict, options.snapshot, options.retrySubmission, !!options.integritySignal)
        if (path !== undefined) rebuilt.replacementPath = path
      }
      return await this.commitRebuiltDocument(document, rebuilt, signal, options.quota, options.mode === 'rechunk')
    } catch (error) {
      if (signal.reason === userCancellation) {
        await this.settleCancellation(document)
        // Some parsers replace the abort reason. Preserve which scope stopped.
        throw userCancellation
      }
      throw error
    } finally {
      this.indexing.delete(id)
      this.processingProgress.delete(id)
      this.evictCitationCaches(id)
    }
  }

  /** Raw source size used by the quota formula; a missing raw backend/path
   *  falls back to the document's character count, exactly as usageOverview. */
  private async rawBytesOf(rawFilePath: string | undefined): Promise<number | undefined> {
    if (rawFilePath === undefined) return undefined
    // The raw store returns null for a missing original. A transient
    // measurement error must not become a smaller permanent quota seed.
    try {
      return await this.requireStore().raw?.size(rawFilePath) ?? undefined
    } catch {
      throw new StorageUnavailableError('Cannot measure original file storage. Retry when storage is available.')
    }
  }

  /** File rebuilds and URL refreshes publish through the same generation journal. */
  private async commitRebuiltDocument(document: KnowledgeDocument, rebuilt: RebuiltSource, signal: AbortSignal, quota?: ImportQuota, rechunk = false): Promise<KnowledgeDocument> {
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
    const bypassCeiling = quota === undefined
    const owner = this.storagePayer(document)
    let generationStarted = false
    let candidateCommitted = false
    let reservedBytes = 0
    let requiredGrowth = 0
    let markerAt: number | undefined
    try {
      const grant = rebuilt.grant ?? this.namedSource(document.baseId, rebuilt.replacementPath ?? document.sourcePath,
        rebuilt.processed?.processing.sourceHash ?? document.sourceHash, signal)
      if (grant) signal = AbortSignal.any([signal, grant.signal])
      if (quota ? quota.userId !== owner : document.quotaUserId || this.storageQuotaLedgers.has(owner) || this.storageLimitFor(owner) !== undefined) {
        quota = await this.beginStorageQuota(owner)
      }
      signal.throwIfAborted()
      if (!rebuilt.text.trim()) throw new Error('parsed document is empty')
      const config = this.getConfigFor(document.baseId)
      const provenance = document.sourcePath || rebuilt.replacementPath ? this.sourceProvenance() : {}
      const candidate = await this.withProcessingPublication(document.baseId, signal, () => grant?.authorize(signal), async () => {
        grant?.validate()
        const current = store.getDocument(id)
        if (current === undefined || current.baseId !== document.baseId) throw new Error('document_generation_target_missing')
        if (current.updatedAt !== document.updatedAt) throw new Error('document_changed_during_reindex')
        // Mark the document incomplete so a crash mid-reindex is resumed on the
        // next start. The marker timestamp becomes the optimistic token: any
        // later metadata edit changes it and the final commit is rejected instead
        // of overwriting fields this reindex does not own.
        markerAt = nextPublicationTime(current.updatedAt)
        // A published markup-only file and an uncommitted insertion both
        // have zero chunks. Keep the difference durable across a crash.
        const reindexPrior = current.reindexPrior ?? (hasCompletedEmptyIndex(current) ? 'empty'
          : current.errorCode === 'parse_failed' ? 'failed' : 'indexed')
        // A restart must never pair a new marker with a prior attempt's
        // staged source. Persist both in the same transaction.
        const candidate: KnowledgeDocument = { ...current, ...provenance, rawText: rebuilt.text,
          ...(rebuilt.replacementPath !== undefined ? { sourcePath: rebuilt.replacementPath, fileName: basename(rebuilt.replacementPath), mimeType: undefined } : {}),
          sourceHash: current.sourceType === 'url' ? sha256(rebuilt.text) : rebuilt.processed?.processing.sourceHash ?? current.sourceHash,
          ...(rebuilt.fileSize !== undefined ? { fileSize: rebuilt.fileSize, fileMtime: rebuilt.fileMtime } : {}),
          ...(rebuilt.title !== undefined ? { title: rebuilt.title } : {}),
          ...(rebuilt.urlCheckedAt !== undefined ? { urlCheckedAt: rebuilt.urlCheckedAt } : {}),
          rawFilePath: current.externalOriginal ? undefined : rebuilt.rawFilePath ?? current.rawFilePath,
          processing: rebuilt.processed?.processing,
        }
        await store.putDocument({ ...current, ...provenance, reindexPrior, processingQuotaEnforced: !bypassCeiling,
          processingRechunk: rechunk || undefined,
          ...(current.errorCode === 'parse_failed' ? { errorCode: undefined } : {}),
          incomplete: true, updatedAt: markerAt }, candidate)
        return candidate
      }, grant?.current)
      generationStarted = true
      const pieces = this.processingChunks(rebuilt.processed, config, candidate.fileName)
      const { chunks, embeddingError, embeddingErrorCode } = await this.buildChunks(document.baseId, id, candidate.title, rebuilt.text, config, pieces, batch => this.checkpoint(document.baseId, signal, () => store.stageDocumentGeneration(candidate, batch)), signal, candidate.processing?.revision, grant?.authorize)
      signal.throwIfAborted()
      if (embeddingError !== undefined && hasPublishedContent(document)) throw Object.assign(new ReplacementEmbeddingError('embedding failed; the previous document generation was preserved'), { code: embeddingErrorCode })
      const { embeddingError: _staleError, errorCode: _staleCode, incomplete: _staleIncomplete, reindexPrior: _prior, processingAccountId: _account, processingAsAdmin: _admin, processingRechunk: _mode, processingQuotaEnforced: _enforced, contentHash: _staleHash, ...rest } = candidate
      const contentHash = sha256(rebuilt.text)
      // A processor artifact knows the hash of the source bytes it parsed. When
      // the raw file changed (for example `verifyFiles` was just enabled), the
      // live row still carries the pre-rebuild hash; refresh it from the
      // artifact so a later rescan does not treat the file as unchanged.
      const sourceHash = candidate.sourceHash ?? contentHash
      const next: KnowledgeDocument = {
        ...rest,
        sourceHash,
        contentHash,
        charCount: rebuilt.text.length,
        tokenCount: estimateTokens(rebuilt.text),
        ...completedChunkState(chunks.length),
        ...(embeddingError !== undefined
          ? { embeddingError, ...(embeddingErrorCode !== undefined ? { errorCode: embeddingErrorCode } : {}) }
          : {}),
        updatedAt: nextPublicationTime(markerAt),
      }
      // putChunks overwrites the doc's chunk bundle in one write (legacy
      // per-chunk rows, if any, stay hidden because a bundle record is
      // authoritative). A delete that landed mid-reindex must not resurrect
      // rows, chunks, or the candidate raw source.
      if (store.getDocument(document.id) === undefined || store.getBase(document.baseId) === undefined) {
        await discardCandidate()
        return document
      }
      // A rebuild that replaces an existing document is charged only for the
      // storage DELTA. The directory rescan seeds the ledger with the old row's
      // bytes (usageOverview), so adding the full new size would double-charge
      // a changed file; a smaller rebuild credits the difference back after the
      // commit succeeds. The charge runs before the atomic publish, so an
      // over-limit change rejects and the caller's catch restores the marker.
      // Administrator rebuilds reconcile the same owner ledger, even when
      // they bypass its admission ceiling.
      let quotaCredit = 0
      let validateQuota: (() => void) | undefined
      if (quota !== undefined) {
        const nextRawBytes = await this.rawBytesOf(next.rawFilePath)
        const nextBytes = storedDocumentBytes(nextRawBytes, rebuilt.text.length, chunks.length)
        const quotaDelta = nextBytes - this.chargedBytesFor(quota, document)
        if (quotaDelta > 0) {
          requiredGrowth = quotaDelta
          validateQuota = await this.chargeStorageQuota(quota, quotaDelta, !bypassCeiling)
          reservedBytes = quotaDelta
        } else quotaCredit = -quotaDelta
        Object.assign(next, { quotaUserId: quota.userId, quotaChargedBytes: nextBytes })
      }
      await this.withProcessingPublication(document.baseId, signal, () => grant?.authorize(signal), async () => {
        grant?.validate()
        this.validateRebuiltContent(document, next)
        await this.publishGeneration(store, next, chunks, { expectedUpdatedAt: markerAt, validate: () => { signal.throwIfAborted(); grant?.validate(); validateQuota?.() } })
        candidateCommitted = true
        this.deferredDocuments.delete(id)
        if (quota) this.quotaLedgerOf(quota).baseline.delete(id)
        if (quota !== undefined && quotaCredit > 0) {
          // A smaller rebuild frees bytes. Apply the credit only after the commit
          // is authoritative; a failed credit merely over-charges until the next
          // reseed and must never turn a successful rebuild into an error.
          try {
            await this.creditStorageQuota(quota, quotaCredit)
          } catch (error) {
            this.ctx.logger.warn(`knowledge: storage credit after rebuild failed: ${error instanceof Error ? error.message : String(error)}`)
          }
        }

        const superseded = rebuilt.previousRawFilePath ?? document.rawFilePath
        if (superseded !== undefined && superseded !== next.rawFilePath) {
          try {
            await store.raw?.delete(superseded)
          } catch (error) {
            // The new document already points at the committed candidate. Leave
            // an undeleted predecessor for startup orphan reconciliation.
            this.ctx.logger.warn(`knowledge: failed to remove superseded raw source ${superseded}: ${error instanceof Error ? error.message : String(error)}`)
          }
        }
        await this.touchBase(document.baseId)
      }, grant?.current)
      return next
    } catch (error) {
      const recovery = this.quotaRecovery.getStore()
      const path = rebuilt.replacementPath ?? document.sourcePath
      const sourceHash = rebuilt.processed?.processing.sourceHash
      if (recovery && path && sourceHash && requiredGrowth > 0 && error instanceof AuthError && error.code === 'storage_quota_exceeded') {
        recovery.block = { path, sourceHash, requiredBytes: requiredGrowth, documentId: id }
      }
      // A rejected optimistic write must not consume the next retry's quota.
      // Once published, the row and journal own the charge even if ack failed.
      if (quota && reservedBytes > 0 && !candidateCommitted && (error as { published?: boolean } | null)?.published !== true) {
        await this.creditRemovedStorage(quota, reservedBytes, quota.userId)
      }
      // A service stop is a restart boundary. Once the marker and source
      // are durable, leave them and any completed batches for boot recovery.
      if (generationStarted && this.shutdown.signal.aborted && signal.aborted && signal.reason !== userCancellation) throw error
      if (!generationStarted) {
        await discardCandidate()
      } else if (!candidateCommitted && !isMetadataWriteFailure(error) && (error as { published?: boolean } | null)?.published !== true) {
        await this.withBaseWriteLock(document.baseId, async () => {
          // Clear only the recovery marker this reindex wrote. Re-reading the
          // current row preserves a concurrent rename, ACL refresh, or any other
          // metadata edit instead of restoring the stale pre-reindex snapshot.
          const current = store.getDocument(id)
          if (current !== undefined && markerAt !== undefined && current.incomplete === true) {
            const { incomplete: _marker, reindexPrior: _prior, processingAccountId: _actor, processingAsAdmin: _admin, processingRechunk: _mode, processingQuotaEnforced: _enforced, ...prior } = current
            const restored = { ...prior, incomplete: document.incomplete, processingAccountId: document.processingAccountId, processingAsAdmin: document.processingAsAdmin,
              processingRechunk: document.processingRechunk, processingQuotaEnforced: document.processingQuotaEnforced, reindexPrior: document.reindexPrior, errorCode: prior.errorCode ?? document.errorCode }
            // Restore the pre-marker revision when no concurrent edit landed;
            // otherwise leave the newer updatedAt untouched.
            await store.putDocument(current.updatedAt === markerAt ? { ...restored, updatedAt: document.updatedAt } : restored, null)
          } else {
            await store.discardStagedDocumentGeneration(id)
          }
        })
        await discardCandidate()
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
    grant?: SourceGrant
    resume?: boolean
    reuseCompleted?: boolean
    replacementTarget?: string
    sourcePath?: string
    retrySubmission?: boolean
  }): Promise<ProcessedFile> {
    const controller = new AbortController()
    this.processingControllers.set(input.documentId, controller)
    const signal = input.signal === undefined ? controller.signal : AbortSignal.any([controller.signal, input.signal])
    const config = this.getConfigFor(input.baseId)
    const budget = processingBudget(config.documentProcessingTimeoutMs ?? 1_800_000, signal, this.processingGate)
    this.processingProgress.set(input.documentId, { stage: 'queued' })
    try {
      const { grant, sourcePath, ...file } = input
      const header = extensionOf(file.fileName) === 'pdf' ? documentHeaderById(this.requireStore(), file.documentId) : undefined
      const path = sourcePath ?? header?.sourcePath
      const sourceIdentity = path ? 'path:' + this.sourcePathKey(path) : header?.sharePointItemId
        ? JSON.stringify(['drive', header.sharePointDriveId, header.sharePointItemId]) : undefined
      const resume = input.resume || this.recovery.getStore()
      // Admission may fail before work starts. Once admitted, only retry
      // local steps inside the job, never the provider submission.
      let admitted = false
      const runOnce = (): Promise<ProcessedFile> => this.processingQueue.run(() => withSourceRequestGuard(attempt => this.beforeProviderSend(input.baseId, attempt ?? budget.signal, grant?.authorize), async () => {
        await grant?.authorize(budget.signal)
        admitted = true
        return processDocumentFile({ ...file, sourceIdentity, published: header?.processing, config, resume, shutdown: this.shutdown.signal, artifacts: this.artifacts, signal: budget.signal, gate: this.processingGate,
          retryLocal: work => this.withProcessorRetry(work, budget.signal, input.documentId),
          retryStorage: work => this.withProcessorRetry(work, budget.signal, input.documentId,
            error => ['EAGAIN', 'EBUSY', 'EINTR', 'ETIMEDOUT', 'EMFILE', 'ENFILE'].includes(processorErrorCode(error))),
          onProgress: progress => { this.processingProgress.set(input.documentId, progress) } })
      }), budget.signal)
      await this.processingGate.wait(input.baseId, signal)
      return await this.withProcessorRetry(runOnce, budget.signal, input.documentId, error => !admitted && isTransientProcessingError(error))
    } catch (error) {
      this.ctx.logger.warn(`knowledge: document processor ${processorErrorCode(error)}`)
      throw error
    } finally {
      budget.dispose()
      if (this.processingControllers.get(input.documentId) === controller) {
        this.processingControllers.delete(input.documentId)
        this.processingProgress.delete(input.documentId)
      }
    }
  }

  /** Retry a transient parse/OCR failure a bounded number of times. */
  private async withProcessorRetry<T>(work: () => Promise<T>, signal: AbortSignal, documentId: string,
    allowed: (error: unknown) => boolean = isTransientProcessingError): Promise<T> {
    let attempt = 1
    let blocked = 0
    for (;;) {
      await this.processingGate.wait(undefined, signal)
      try {
        return await work()
      } catch (error) {
        if (signal.aborted || !allowed(error)) throw error
        const code = processorErrorCode(error)
        // Saturation is admission backpressure, not a failed parse. Bound the
        // wait by the document's active-time budget and keep deletion instant.
        if (code === 'busy' || code === 'ocr_gpu_busy' || code === 'ocr_busy') {
          this.processingProgress.set(documentId, { stage: 'queued' })
          const delay = Math.min(100 * 2 ** Math.min(6, blocked++), PROCESS_RETRY_MAX_DELAY_MS)
          await this.processingGate.run(undefined, signal, owner => abortableDelay(delay, owner))
          continue
        }
        if (attempt >= PROCESS_MAX_ATTEMPTS) throw error
        const failedAttempt = attempt
        attempt += 1
        const delay = Math.min(PROCESS_RETRY_BASE_DELAY_MS * 2 ** (failedAttempt - 1), PROCESS_RETRY_MAX_DELAY_MS)
        this.ctx.logger.warn(`knowledge: document processor attempt ${failedAttempt}/${PROCESS_MAX_ATTEMPTS} failed (${processorErrorCode(error)}), retrying in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`)
        this.processingProgress.set(documentId, { stage: 'queued' })
        await abortableDelay(delay, signal)
      }
    }
  }

  /** Rebuild source text of a document. A path-imported single file (sourcePath)
   *  is re-read from disk first so EDITS and a repointed source (setBaseSourcePath)
   *  are picked up, refreshing the persisted raw copy; otherwise the raw copy
   *  (parsed through the base's configured processor: MinerU first when set),
   *  then persisted text, then reconstructed chunks are used. Returns the rebuilt
   *  text and, when the raw copy was refreshed, its new base-relative path. */
  private async sourceTextOf(document: KnowledgeDocument, signal?: AbortSignal, strictSource = false, snapshot?: PathSnapshot, retrySubmission = false, reuseCompleted = false): Promise<RebuiltSource> {
    const store = this.requireStore()
    if (this.sourceActor.getStore() && (!document.sourcePath || document.sourceType !== 'file')) {
      throw new AuthError(403, 'forbidden', 'A named file is required to reprocess this source')
    }
    // A URL snapshot already contains the extracted UTF-8 markup. Sending
    // that through a file parser a second time can change its text and hash.
    if (document.sourceType === 'url' && document.rawText !== undefined) {
      return { text: document.rawText }
    }
    const sourceFailures: string[] = []
    let failedLiveSourceHash: string | undefined
    let failedLiveSourceWasPdf = false
    // A single-file path import tracks its live source on disk. Reindex re-reads
    // that path so edits and a repointed source (setBaseSourcePath) are actually
    // applied — the old behavior rebuilt only from the persisted raw copy and
    // ignored sourcePath. An unreadable path falls through to the stored copy.
    if (document.sourceType === 'file' && document.sourcePath !== undefined) {
      let owned: PathSnapshot | undefined
      try {
        const source = snapshot ?? (owned = await this.importSnapshot(document.baseId, document.sourcePath, signal, document))
        const grant = this.namedSource(document.baseId, document.sourcePath, source.sourceHash,
          this.delegatedLifetime(document.baseId, signal, source), source)
        if (grant) signal = grant.signal
        const { bytes: buffer, fileSize, fileMtime } = source
        if ((strictSource || this.sourceActor.getStore()) && !buffer.length) throw new Error('live source is empty')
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
              // Folder sync supplies a captured snapshot. An explicit file
              // reparse reads its own bytes and requests fresh extraction.
              signal, grant, retrySubmission, reuseCompleted: !!snapshot, sourcePath: document.sourcePath,
            })
            processed = extracted
            text = extracted.text
            if (text.trim().length === 0) throw new Error('parsed document is empty')
          } catch (error) {
            failedLiveSourceHash = source.sourceHash
            failedLiveSourceWasPdf = extensionOf(fileName) === 'pdf'
            throw error
          }
          if (store.raw !== undefined && !document.externalOriginal) {
            // Always stage to a fresh path. The caller switches the document
            // reference only after chunks and metadata commit successfully.
            const nextRaw = await store.raw.write(document.baseId, crypto.randomUUID(), safeRawExtension(fileName), buffer)
            return {
              text, grant,
              processed, fileSize, fileMtime,
              rawFilePath: nextRaw,
              candidateRawFilePath: nextRaw,
              ...(document.rawFilePath !== undefined ? { previousRawFilePath: document.rawFilePath } : {}),
            }
          }
          return { text, processed, fileSize, fileMtime, grant }
        }
      } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof DirectoryChangedError || strictSource || this.sourceActor.getStore() || requiresProcessorRecovery(error)) throw error
        const reason = error instanceof Error ? error.message : String(error)
        sourceFailures.push(`source path: ${reason}`)
        this.ctx.logger.warn(`knowledge: re-reading source path failed, falling back to stored copy: ${reason}`)
      } finally { (owned ?? snapshot)?.release() }
    }
    if (document.externalOriginal && document.sharePointDriveId && document.sharePointItemId) {
      const active = signal ?? this.shutdown.signal
      try {
        const processed = await this.withTrackedSource(document, active, bytes =>
          this.extractDocumentText({ baseId: document.baseId, documentId: document.id,
            fileName: document.fileName ?? document.title, mimeType: document.mimeType, bytes, signal: active, retrySubmission }))
        if (!processed.text.trim()) throw new Error('parsed document is empty')
        return { text: processed.text, processed }
      } catch (error) {
        active.throwIfAborted()
        if (strictSource || requiresProcessorRecovery(error)) throw error
        sourceFailures.push('SharePoint original could not be verified or parsed')
      }
    }
    if (document.rawFilePath !== undefined && store.raw) {
      snapshot?.release()
      try {
        const result = await this.withStoredSource(document.baseId, document.rawFilePath, undefined, signal ?? this.shutdown.signal, async raw => {
          const hash = sha256Bytes(raw)
          if (failedLiveSourceWasPdf && extensionOf(document.fileName ?? document.title) === 'pdf' && hash === failedLiveSourceHash) {
            this.ctx.logger.warn('knowledge: stored raw source matches the failed live source; skipping duplicate parse')
            return undefined
          }
          const expectedHash = document.sourceHash ?? document.processing?.sourceHash
          if (expectedHash && expectedHash !== hash) throw new Error('stored raw source does not match its recorded digest')
          const processed = await this.extractDocumentText({
            baseId: document.baseId, documentId: document.id, fileName: document.fileName ?? document.title,
            ...(document.mimeType !== undefined ? { mimeType: document.mimeType } : {}), bytes: raw, signal, retrySubmission, reuseCompleted,
          })
          if (!processed.text.trim()) throw new Error('parsed document is empty')
          return { text: processed.text, processed }
        })
        if (result) return result
      } catch (error) {
        signal?.throwIfAborted()
        const reason = error instanceof Error ? error.message : String(error)
        if (strictSource || requiresProcessorRecovery(error)) throw error
        sourceFailures.push(`stored raw source: ${reason}`)
        this.ctx.logger.warn(`knowledge: re-parsing raw source failed, falling back to stored text: ${reason}`)
      }
    }
    if (strictSource) throw new Error('Original file unavailable. Restore it or use Rechunk to rebuild from saved text.')
    const text = await this.rebuildText(document, true)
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
  private rescanDirectory(document: KnowledgeDocument, runId: string = crypto.randomUUID(), rebuildTree = false, scheduleCurrent?: () => boolean): DirectoryScan {
    const pending = this.directoryScans.get(document.id)
    if (pending !== undefined) return pending
    const items: DirectorySyncItem[] = []
    const result = this.withDirectorySyncLock(document.baseId, async () => {
      const source = this.requireStore().getDocument(document.id)
      if (source === undefined) throw new NotFoundError('directory source no longer exists')
      // The timer could have fired before a pause or a queued settings edit.
      // Validate its exact generation under the same lock as the approved interval.
      if (scheduleCurrent && (!scheduleCurrent() || !source.syncIntervalMinutes
        || (this.authMode !== 'none' && !source.syncApproved))) return source
      // New files discovered by a rescan keep the source root's importer so a
      // scheduled tree sync cannot move their storage back to the owner row.
      const sync = await this.syncDirectorySource(source, source.sourcePath!, 'synced', items, runId,
        source.directorySyncUserId ?? source.importedBy, undefined,
        scheduleCurrent ? 'scheduled' : rebuildTree ? 'rebuild' : 'manual')
      const current = this.requireStore().getDocument(source.id) ?? source
      return { ...current, sync }
    })
    const scan = { runId, items, result }
    this.directoryScans.set(document.id, scan)
    const clear = (): void => { this.directoryScans.delete(document.id) }
    void result.then(clear, clear)
    return scan
  }

  private activeDirectoryScan(doc: KnowledgeDocument): DirectoryScanProgress | undefined {
    const scan = this.directoryScans.get(doc.id)
    if (scan === undefined) return undefined
    return { runId: scan.runId, sourceId: doc.id, title: doc.title, processed: scan.items.length, lastPath: scan.items.at(-1)?.relativePath }
  }

  getDirectoryRescan(sourceId: string): DirectoryScanSnapshot {
    const doc = this.requireStore().getDocument(sourceId)
    return doc === undefined ? {} : { active: this.activeDirectoryScan(doc), last: doc.lastDirectorySync }
  }

  private canImportPathFor(user: SessionUser, baseId: string): boolean {
    const base = this.requireStore().getBase(baseId)
    const root = base?.config?.smb?.localRoot
    return !!base && user.permissions.includes('sync') && !base.config?.sharepoint
      && (user.permissions.includes('settings') || (!!root && isAbsolute(root) && !base.config?.shared))
  }

  startDirectoryRescan(sourceId: string, runId?: string, user = this.sourceActor.getStore() ?? this.sourceAdmin.getStore()): DirectoryScanSnapshot {
    this.assertProcessingActive()
    const doc = this.requireStore().getDocument(sourceId)
    if (doc === undefined) throw new NotFoundError('directory source not found')
    if (doc.sourceType !== 'directory' || doc.sourcePath === undefined) {
      throw new DirectorySourceError('invalid_sync_source', 'rescan requires a directory bound to a server path')
    }
    if (user && !this.canImportPathFor(user, doc.baseId)) {
      throw new AuthError(403, 'forbidden', 'This base does not allow path imports for this account')
    }
    if (!this.directoryScans.has(sourceId) && (runId === undefined || runId !== doc.lastDirectorySync?.runId)) {
      this.runBackground('directory rescan', this.rescanDirectory(doc, runId).result)
    }
    return this.getDirectoryRescan(sourceId)
  }

  private withDirectoryDeleteLock<T>(baseId: string, task: () => Promise<T>): Promise<T> {
    const remove = () => this.processingGate.deletingDocument(baseId, () => this.withDirectorySyncLock(baseId, task))
    const store = this.requireStore()
    if (!store.getBase(baseId)?.config?.sharepoint) return remove()
    if (this.sharePointSyncChains.has(baseId)) throw new ConflictError('Wait for the drive sync to finish before removing a mirrored item.')
    return this.withSharePointSyncLock(baseId, async () => {
      // Forget the cursor before removing a row. A crash between the two
      // writes can cost a full listing but cannot leave a permanent gap.
      await store.patchBase(baseId, base => {
        const source = base.config?.sharepoint
        if (!source) throw new ConflictError('The drive binding changed before deletion.')
        const sharepoint = { ...source, deltaLink: undefined, deltaToken: undefined, continuation: undefined }
        return { ...base, config: { ...base.config, sharepoint } }
      })
      return remove()
    })
  }

  /** Separate from the short metadata write lock: a scan itself performs writes. */
  private withDirectorySyncLock<T>(baseId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.directorySyncChains.get(baseId) ?? Promise.resolve()
    const execute = (): Promise<T> => {
      if (this.shutdown.signal.aborted) throw new Error('knowledge service is stopping')
      return this.processingGate.withDirectory(baseId, task)
    }
    const run = previous.then(execute, execute)
    this.directorySyncChains.set(baseId, run)
    const cleanup = (): void => { if (this.directorySyncChains.get(baseId) === run) this.directorySyncChains.delete(baseId) }
    void run.then(cleanup, cleanup)
    return run
  }

  async setDirectorySyncInterval(sourceId: string, intervalMinutes: number): Promise<{ intervalMinutes: number }> {
    if (![0, 5, 15, 60].includes(intervalMinutes)) throw new Error('sync interval must be 0, 5, 15 or 60 minutes')
    const store = this.requireStore()
    const source = store.getDocument(sourceId)
    if (source === undefined) throw new NotFoundError('directory source not found')
    // A paused scan can hold this queue indefinitely. A schedule edit must
    // either take the lock immediately or fail before the HTTP caller leaves.
    if (this.directorySyncChains.has(source.baseId)) {
      throw new ConflictError('A folder operation is in progress. Finish or resume it before changing the schedule.')
    }
    return this.withDirectorySyncLock(source.baseId, () => this.withBaseWriteLock(source.baseId, async () => {
      const current = store.getDocument(sourceId)
      if (current === undefined) throw new NotFoundError('directory source no longer exists')
      if (current.sourceType !== 'directory' || current.sourcePath === undefined || current.parentDirectoryId !== undefined) {
        throw new DirectorySourceError('invalid_sync_source', 'scheduled sync requires a top-level directory bound to a server path')
      }
      await store.putDocument({ ...current, syncApproved: intervalMinutes > 0, syncIntervalMinutes: intervalMinutes,
        updatedAt: nextPublicationTime(current.updatedAt) })
      this.directorySyncScheduler.configure(sourceId, intervalMinutes)
      await this.touchBase(current.baseId)
      return { intervalMinutes }
    }))
  }

  /** Synchronize a single source-root against disk. Root validation happens
   * before any write; child failures are preserved as itemized `partial`
   * outcomes instead of being rethrown after useful work succeeds. */
  private async syncDirectorySource(
    root: KnowledgeDocument,
    sourcePath: string,
    mode: 'created' | 'synced' | 'rebound',
    items: DirectorySyncItem[] = [],
    runId?: string,
    importedBy?: string,
    quota?: ImportQuota,
    purpose: DirectoryScanPurpose = 'manual',
  ): Promise<DirectorySyncResult> {
    const startedAt = Date.now()
    // The timestamp and history describe one scan. Publish them together so
    // pause cannot acknowledge a half-recorded scan or a pending failure.
    const record = (run: DirectorySyncRun): Promise<void> => this.withProcessingPublication(
      root.baseId, this.shutdown.signal, () => undefined, async () => {
        const store = this.requireStore()
        const current = store.getDocument(root.id)
        if (!current) return
        const completed = run.status !== 'failed'
        await store.putDocument({
          ...current,
          ...(completed ? { updatedAt: nextPublicationTime(current.updatedAt) } : {}),
          lastDirectorySync: { ...run, ...(runId === undefined ? {} : { runId }) },
        })
        if (completed) await this.touchBase(root.baseId)
      })
    try {
      // A manual tree import and the scheduled resync share this entry point.
      // Seed one actual-storage reservation per pass; an existing guard from a
      // flat directory job is reused so the whole job has one running total.
      // A folder created in the panel can be bound later with no importer.
      // New children must use the same storage ceiling as updated children.
      const payer = importedBy || root.directorySyncUserId || root.importedBy
        || this.requireStore().getBase(root.baseId)?.config?.ownerId || 'public'
      const jobQuota = quota ?? await this.beginStorageQuota(payer)
      const result = await this.performDirectorySync(root, sourcePath, mode, items, importedBy, jobQuota, purpose)
      const { items: _items, sourceId: _sourceId, ...summary } = result
      const firstFailure = result.items.find(item => item.action === 'failed')
      await record({ ...summary, startedAt, finishedAt: Date.now(),
        ...(firstFailure !== undefined ? { error: safeIndexingErrorMessage(`${firstFailure.relativePath}: ${firstFailure.error?.message ?? 'sync failed'}`) } : {}) })
      return result
    } catch (error) {
      const counts = directoryCounts(items)
      counts.failed++ // The scan itself failed in addition to any per-item failures.
      await record({ startedAt, finishedAt: Date.now(), status: 'failed', ...counts,
        error: safeIndexingErrorMessage(error instanceof Error ? error.message : String(error)) }).catch(writeError => {
        this.ctx.logger.warn(`knowledge: could not record directory sync failure: ${writeError instanceof Error ? writeError.message : String(writeError)}`)
      })
      throw error
    }
  }

  private async performDirectorySync(
    root: KnowledgeDocument,
    sourcePath: string,
    mode: 'created' | 'synced' | 'rebound',
    items: DirectorySyncItem[],
    importedBy?: string,
    quota?: ImportQuota,
    purpose: DirectoryScanPurpose = 'manual',
  ): Promise<DirectorySyncResult> {
    const store = this.requireStore()
    if (root.sourceType !== 'directory') throw new Error('directory sync requires a directory source')
    const canonicalSource = await this.canonicalDirectoryPath(sourcePath)
    if (root.sourcePath !== undefined && !this.sameSourcePath(root.sourcePath, canonicalSource)) {
      throw new Error('directory source identity changed; rebind it before resuming sync')
    }
    try {
      const actor = this.sourceActor.getStore()
      if (actor) await this.authorizedImportPath(actor, root.baseId, canonicalSource)
      else await sourceDirectory(canonicalSource, root.directoryIdentity)
    } catch (error) {
      if (error instanceof AuthError) throw error
      throw new Error(`source directory is unreadable: ${error instanceof Error ? error.message : String(error)}`)
    }

    const allDocuments = documentHeaders(store, root.baseId)
    const childrenByParent = new Map<string, KnowledgeDocument[]>()
    const directoryPaths = new Map<string, string>()
    for (const document of allDocuments) {
      if (document.sourceType === 'directory' && document.sourcePath) {
        const key = this.sourcePathKey(document.sourcePath)
        directoryPaths.set(key, directoryPaths.has(key) ? '' : document.id)
      }
      if (document.parentDirectoryId === undefined) continue
      const children = childrenByParent.get(document.parentDirectoryId) ?? []
      children.push(document)
      childrenByParent.set(document.parentDirectoryId, children)
    }
    const slots = this.reindexContext.getStore()?.slots ?? new Capacity(clampInt(this.getConfigFor(root.baseId).importConcurrency, 1, 8, 2))
    const budget: DirectorySyncBudget = { slots, files: 0, pendingFiles: 0, capReached: false }
    this.startIndexingTask(root.id, { baseId: root.baseId, title: root.title, phase: 'scanning', total: 0, progress: 0 })
    try {
      const boundRoot = await this.bindDocumentSourcePath(root, canonicalSource)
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
        childrenByParent, directoryPaths,
        items,
        budget,
        purpose, rebind: mode === 'rebound',
        missingVectors: this.getConfigFor(root.baseId).embeddingProvider === 'none'
          ? undefined : store.docChunkStatus(root.baseId).missingEmbedding,
        ...(importedBy !== undefined ? { importedBy } : {}),
        ...(quota !== undefined ? { quota } : {}),
      })
    } finally {
      this.indexing.delete(root.id)
    }
    const counts = directoryCounts(items)
    const changed = counts.created + counts.updated + counts.deleted
    return {
      sourceId: root.id,
      ...(budget.quotaExhausted ? { unprocessed: budget.pendingFiles } : {}),
      status: counts.failed > 0 ? 'partial' : changed === 0 ? 'unchanged' : 'synced',
      ...counts,
      items,
    }
  }

  private async bindDocumentSourcePath(document: KnowledgeDocument, sourcePath: string, rebind = false): Promise<KnowledgeDocument> {
    const sameBinding = !rebind && document.sourcePath === sourcePath
    // A normal scan can upgrade a verified legacy digest. Only an explicit
    // rebind may accept a different directory or establish missing provenance.
    if (sameBinding && !document.directoryIdentity) return document
    const directoryIdentity = await sourceDirectoryIdentity(sourcePath, sameBinding ? document.directoryIdentity : undefined)
    if (sameBinding && directoryIdentity === document.directoryIdentity) return document
    return this.withProcessingPublication(document.baseId, this.shutdown.signal, () => undefined, async () => {
      // A rescan may hold only a header. Never replace stored text with that
      // projection or bind a stale id after a concurrent deletion.
      const current = this.requireStore().getDocument(document.id)
      if (!current || current.baseId !== document.baseId || current.createdAt !== document.createdAt) {
        throw new Error('directory source changed during scan')
      }
      if (current.sourcePath !== document.sourcePath || current.directoryIdentity !== document.directoryIdentity ||
          current.sourceType !== 'directory') throw new Error('Source changed while rebinding')
      if (sameBinding) {
        const upgraded = { ...current, directoryIdentity }
        await this.requireStore().putDocument(upgraded)
        return upgraded
      }
      const roots = new Set(current.relocatingSource ? current.relocationRoots : undefined)
      if (current.sourcePath && !this.sameSourcePath(sourcePath, current.sourcePath)) roots.add(current.sourcePath)
      const next = { ...current, sourcePath, directoryIdentity, updatedAt: nextPublicationTime(current.updatedAt),
        ...(current.sourcePath ? { relocatingSource: true, relocationRoots: [...roots] } : {}) }
      await this.requireStore().putDocument(next)
      if (rebind && !next.relocatingSource) await this.touchBase(document.baseId)
      return next
    })
  }

  // A logical child may be a separate mount. Only a direct child of
  // this physical parent (or a prior root in a partial move) travels with it.
  private tracksDiskChild(parent: KnowledgeDocument, path: string): boolean {
    const folder = dirname(path)
    return !!parent.sourcePath && (this.sameSourcePath(folder, parent.sourcePath)
      || (!!parent.relocatingSource && !!parent.relocationRoots?.some(root => this.sameSourcePath(folder, root))))
  }

  private directoryItemError(error: unknown): { code: string; message: string } {
    if (error instanceof DirectoryChangedError || error instanceof DirectorySourceError || error instanceof DirectoryFileLimitError) {
      return { code: error.code, message: error.message }
    }
    return {
      code: 'sync_failed',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  /** Index each sibling once. A physical path wins over a legacy name,
   * and collisions remain explicit instead of silently picking a document. */
  private directoryChildLookup(children: readonly KnowledgeDocument[], childPath: (child: KnowledgeDocument) => string | undefined) {
    const index = new Map<string, KnowledgeDocument[]>()
    for (const child of children) {
      if (child.sourceType !== 'file' && child.sourceType !== 'directory') continue
      const name = child.sourceType === 'directory' ? child.title : child.fileName ?? child.title
      const path = childPath(child)
      const key = path === undefined
        ? `${child.sourceType}:name:${name}`
        : `${child.sourceType}:path:${this.sourcePathKey(path)}`
      const matches = index.get(key)
      if (matches === undefined) index.set(key, [child])
      else matches.push(child)
    }
    return (kind: 'directory' | 'file', fullPath: string, name: string): {
      document?: KnowledgeDocument; ambiguous?: readonly KnowledgeDocument[]
    } => {
      const matches = index.get(`${kind}:path:${this.sourcePathKey(fullPath)}`) ?? index.get(`${kind}:name:${name}`)
      if (matches === undefined) return {}
      return matches.length === 1 ? { document: matches[0] } : { ambiguous: matches }
    }
  }

  // Called only after the disk and stored source digests matched. Recovery
  // already published this file during this startup or sign-in pass.
  private recoveredDuringScan(scanned: KnowledgeDocument): boolean {
    const revision = this.reindexContext.getStore()?.recovered?.get(scanned.id)
    if (!revision) return false
    const live = this.requireStore().getDocument(scanned.id)
    return !!live && samePublication(scanned, live) && revision === documentRevision(live)
  }

  private async syncDirectoryNode(args: {
    rootBinding?: DirectoryBinding
    rootPath: string
    diskPath: string
    directory: KnowledgeDocument
    depth: number
    childrenByParent: Map<string, KnowledgeDocument[]>
    directoryPaths: Map<string, string>
    /** Trust a new identity at the same path only during explicit confirmation. */
    rebind: boolean
    purpose: DirectoryScanPurpose
    missingVectors?: ReadonlySet<string>
    items: DirectorySyncItem[]
    /** Shared file ceiling for the whole tree pass. */
    budget: DirectorySyncBudget
    /** Signed-in importer for this pass; absent when a rescan runs. */
    importedBy?: string
    /** Shared actual-storage reservation for the files this pass creates. */
    quota?: ImportQuota
  }): Promise<void> {
    const { rootPath, diskPath, directory, depth, childrenByParent, items, budget, importedBy, quota } = args
    await this.processingGate.nextItem(directory.baseId)
    this.assertSourceSession()
    if (args.rootBinding?.changed || budget.capReached) return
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
    let binding: DirectoryBinding
    try {
      const identity = directory.directoryIdentity ?? await sourceDirectoryIdentity(diskPath)
      binding = new DirectoryBinding(diskPath, identity, args.rootBinding)
      entries = await binding.capture(() => this.sourceEntries(directory.baseId, diskPath, undefined, identity))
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
    // Count discovered files only. Never walk another directory to estimate
    // progress after hitting a live quota.
    for (const entry of entries) {
      if (entry.isFile() && supportsDocument(entry.name)) budget.pendingFiles++
    }
    const stopOnQuota = (error: unknown) => {
      if (error instanceof AuthError && error.code === 'storage_quota_exceeded') {
        budget.quotaExhausted = true
        budget.capReached = true
      }
    }
    const entriesByName = new Map(entries.map(entry => [this.sourcePathKey(join(diskPath, entry.name)), entry]))
    const children = childrenByParent.get(directory.id) ?? []
    const removed = new Set<string>()
    const firstItem = items.length
    // A move is resumable. Match tracked descendants by their original
    // basenames within this parent, without changing a file's published ACL.
    const childPath = (child: KnowledgeDocument) => child.sourcePath && directory.relocatingSource
      && this.tracksDiskChild(directory, child.sourcePath) ? join(diskPath, basename(child.sourcePath)) : child.sourcePath

    // Remove only direct, path-bound children whose source really disappeared
    // or changed kind. User-created/legacy children with no source path are
    // retained until a unique disk match lets the sync adopt them safely.
    // A restricted enumeration can never prove that a path disappeared.
    for (const child of this.sourceActor.getStore() ? [] : children) {
      await this.processingGate.nextItem(directory.baseId)
      this.assertSourceSession()
      const candidate = childPath(child)
      if (!candidate || this.sourcePathKey(dirname(candidate)) !== this.sourcePathKey(diskPath)) continue
      const entry = entriesByName.get(this.sourcePathKey(candidate))
      const actualKind = entry?.isDirectory() === true ? 'directory' : entry?.isFile() === true ? 'file' : undefined
      const expectedKind = child.sourceType === 'directory' ? 'directory' : child.sourceType === 'file' ? 'file' : undefined
      if (expectedKind === undefined || actualKind === expectedKind) continue
      try {
        // A pre-upgrade binding carries no proof of the old mount. Do not
        // adopt an empty replacement or remove anything until verified.
        if (!directory.directoryIdentity) throw new Error('Verify the source directory and rebind its path before removing missing items.')
        await this.deleteTrackedSyncSubtree(child, rootPath, items, { path: candidate, kind: expectedKind,
          identity: directory.directoryIdentity })
        removed.add(child.id)
      } catch (error) {
        items.push({
          relativePath: this.relativeSourcePath(rootPath, candidate),
          kind: expectedKind,
          documentId: child.id,
          action: 'failed',
          error: this.directoryItemError(error),
        })
      }
    }

    const lookup = this.directoryChildLookup(children.filter(child => !removed.has(child.id)), childPath)
    const syncFile = async (name: string): Promise<DirectorySyncItem> => {
      const fullPath = join(diskPath, name)
      const relativePath = this.relativeSourcePath(rootPath, fullPath)
      // Same ceiling as scanDirectory/estimatePathImport. The budget counts
      // only rows this pass actually creates or updates: an unchanged file (the
      // common case for a scheduled resync) must not consume a slot, or a tree
      // larger than the cap could never pick up a later change. The check runs
      // after an existing file is known to have changed, so an unchanged file
      // at the cap is not reported as a failure.
      // The active worker holds a slot until syncFile returns. Settle
      // that reservation even if the caller loses an acknowledgement.
      let reserved = false
      const reserveFileSlot = (): void => {
        if (budget.files >= this.directoryMaxFiles) {
          budget.capReached = true
          throw new DirectoryFileLimitError(`directory scan exceeds the ${this.directoryMaxFiles} file limit`)
        }
        reserved = true
      }
      const resolved = lookup('file', fullPath, name)
      if (resolved.ambiguous !== undefined) {
        return {
          relativePath,
          kind: 'file',
          action: 'failed',
          error: { code: 'ambiguous_source', message: `multiple stored file items match ${relativePath}` },
        }
      }
      try {
        let document = resolved.document
        let action: DirectorySyncItem['action']
        let needsRechunk: boolean
        if (document === undefined) {
          reserveFileSlot()
          const entry = await this.ingestDirectoryFile(directory.baseId, directory.id, fullPath, name, args.purpose, importedBy, quota)
          document = entry.document
          action = entry.action
          needsRechunk = entry.needsRechunk === true
        } else {
          action = await this.syncDirectoryFile(document, fullPath, {
            quota, beforeRebuild: reserveFileSlot, missingVectors: args.missingVectors?.has(document.id),
            scheduled: args.purpose === 'scheduled',
          })
          needsRechunk = action === 'unchanged' && !this.recoveredDuringScan(document)
        }
        if (needsRechunk && args.purpose === 'rebuild') {
          // Replay stored evidence for both existing children and newly
          // adopted standalone files without repeating OCR.
          await this.processingGate.nextItem(directory.baseId)
          this.assertSourceSession()
          const owner = this.storagePayer(document)
          const account = owner && owner !== quota?.userId ? await this.beginStorageQuota(owner) : quota
          const result = await this.continueReindex(document.id, { mode: 'rechunk', quota: account })
          if (result.embeddingError) throw new Error(result.embeddingError)
          action = 'updated'
        }
        if (action === 'updated') document = this.requireStore().getDocument(document.id) ?? document
        if (reserved && action !== 'unchanged') budget.files++
        return document.embeddingError !== undefined
          ? { relativePath, kind: 'file', documentId: document.id, action: 'failed', error: { code: document.errorCode ?? 'embedding_provider', message: safeIndexingErrorMessage(document.embeddingError) } }
          : { relativePath, kind: 'file', documentId: document.id, action }
      } catch (error) {
        // Cancelling one file should leave the other files in this scan eligible.
        if (this.shutdown.signal.aborted || (error !== userCancellation && error instanceof DOMException && error.name === 'AbortError')) throw error
        stopOnQuota(error)
        // A processor can fail after the file and its storage charge are
        // durable. Count the retained row, but release a rolled-back slot.
        const before = resolved.document
        const after = !reserved ? undefined : before ? this.requireStore().getDocument(before.id)
          : this.requireStore().findDocumentBySourcePath(directory.baseId, fullPath)
        const retained = after?.parentDirectoryId === directory.id && (!before || !samePublication(before, after))
        if (retained) budget.files++
        return { relativePath, kind: 'file', documentId: retained ? after.id : before?.id, action: 'failed', error: this.directoryItemError(error) }
      }
    }

    // Run siblings concurrently, draining before descending into a directory.
    // Slots cover in-flight changes too. At the ceiling one reader may still
    // verify unchanged files until it encounters the first real change.
    const concurrency = budget.slots.limit
    const files: string[] = []
    const flushFiles = async (): Promise<void> => {
      if (files.length === 0) return
      let cursor = 0
      let active = 0
      const start = items.length
      let stopped = false
      const results: DirectorySyncItem[] = []
      const worker = async (): Promise<void> => {
        try {
          while (cursor < files.length && !stopped && !budget.capReached) {
            const release = await budget.slots.acquire(1, this.shutdown.signal)
            try {
              await this.processingGate.nextItem(directory.baseId)
              this.assertSourceSession()
              if (stopped || binding.changed || budget.capReached || cursor >= files.length) return
              if (active > 0 && budget.files + active >= this.directoryMaxFiles) return
              if (this.shutdown.signal.aborted) throw new Error('knowledge service is stopping')
              this.assertIndexTargetAlive(directory.id, directory.baseId)
              const index = cursor++
              budget.pendingFiles--
              active++
              try {
                const result = await this.directoryBinding.run(binding, () => syncFile(files[index]!))
                results[index] = result
                items.push(result)
              } finally { active-- }
            } finally { release() }
          }
        } catch (error) { stopped = true; throw error }
      }
      const settled = await Promise.allSettled(Array.from({ length: Math.min(files.length, concurrency) }, worker))
      // Active progress follows completion order. Restore scan order once
      // all siblings have settled, including any partial run before a failure.
      let position = start
      for (const result of results) if (result) items[position++] = result
      const failure = settled.find(result => result.status === 'rejected')
      if (failure !== undefined) throw failure.reason
      files.length = 0
    }

    for (const entry of entries) {
      await this.processingGate.nextItem(directory.baseId)
      this.assertSourceSession()
      if (binding.changed || budget.capReached) return
      if (this.shutdown.signal.aborted) throw new Error('knowledge service is stopping')
      if (entry.isFile() && supportsDocument(entry.name)) {
        files.push(entry.name)
        continue
      }
      if (!entry.isDirectory()) continue
      await flushFiles()
      await this.processingGate.nextItem(directory.baseId)
      this.assertSourceSession()
      if (binding.changed || budget.capReached) return
      this.assertIndexTargetAlive(directory.id, directory.baseId)
      const fullPath = join(diskPath, entry.name)
      const relativePath = this.relativeSourcePath(rootPath, fullPath)
      // The estimate does not count a row beyond the depth cap and the sync
      // must not create one either; the container is reported as failed so
      // the pass stays truthful about the skipped subtree.
      if (depth + 1 > DIRECTORY_MAX_DEPTH) {
        items.push({
          relativePath,
          kind: 'directory',
          action: 'failed',
          error: { code: 'max_depth', message: `directory depth exceeds the ${DIRECTORY_MAX_DEPTH} level limit` },
        })
        continue
      }
      const resolved = lookup('directory', fullPath, entry.name)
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
        await binding.verify()
        let child = resolved.document
        const key = this.sourcePathKey(fullPath)
        const owner = args.directoryPaths.get(key)
        if (owner !== undefined && owner !== child?.id) {
          throw new DirectorySourceError(owner ? 'source_path_conflict' : 'ambiguous_source',
            'This directory is already bound elsewhere in the knowledge base.', { sourcePath: fullPath })
        }
        let action: DirectorySyncItem['action'] = 'unchanged'
        if (child === undefined) {
          child = await this.createDirectory(directory.baseId, entry.name, directory.id, importedBy, quota, fullPath)
          action = 'created'
        }
        const bound = await this.bindDocumentSourcePath(child, fullPath, args.rebind)
        args.directoryPaths.set(key, bound.id)
        if (bound !== child && action === 'unchanged') action = 'updated'
        items.push({ relativePath, kind: 'directory', documentId: bound.id, action })
        await this.syncDirectoryNode({ rootBinding: args.rootBinding ?? binding, rootPath, diskPath: fullPath, directory: bound, depth: depth + 1, childrenByParent, directoryPaths: args.directoryPaths, items, budget, rebind: args.rebind, purpose: args.purpose, missingVectors: args.missingVectors, ...(importedBy !== undefined ? { importedBy } : {}), ...(quota !== undefined ? { quota } : {}) })
      } catch (error) {
        if (this.shutdown.signal.aborted || (error instanceof DOMException && error.name === 'AbortError')) throw error
        stopOnQuota(error)
        items.push({ relativePath, kind: 'directory', action: 'failed', error: this.directoryItemError(error) })
      }
    }
    await flushFiles()
    if (directory.relocatingSource && !this.sourceActor.getStore() && !budget.capReached &&
        !items.slice(firstItem).some(item => item.action === 'failed')) {
      await this.withProcessingPublication(directory.baseId, this.shutdown.signal, () => undefined, async () => {
        const live = this.requireStore().getDocument(directory.id)
        if (live?.sourcePath === diskPath) {
          const { relocatingSource: _done, relocationRoots: _roots, ...rest } = live
          await this.requireStore().putDocument(rest)
        }
      })
    }
  }

  private readonly pathAdmissions = new Map<string, Promise<void>>()
  private fileAdmissionKey(baseId: string, path: string): string { return JSON.stringify([baseId, this.sourcePathKey(path)]) }

  private async ingestDirectoryFile(
    baseId: string,
    parentDirectoryId: string,
    sourcePath: string,
    fileName: string,
    purpose: DirectoryScanPurpose,
    importedBy?: string,
    quota?: ImportQuota,
  ): Promise<PathIngest> {
    return this.ingestPathFile(baseId, sourcePath, fileName, { id: parentDirectoryId, purpose }, undefined, importedBy, quota)
  }

  /** Persist source/placeholder before parsing, so path imports recover just
   * like uploads if the host stops during a long-running processor call. */
  private async ingestPathFile(
    baseId: string,
    sourcePath: string,
    title: string,
    parent?: { id: string; purpose: DirectoryScanPurpose },
    prefetched?: PathSnapshot,
    importedBy?: string,
    quota?: ImportQuota,
  ): Promise<PathIngest> {
    const parentDirectoryId = parent?.id
    await this.processingGate.wait(baseId)
    const store = this.requireStore()
    // A resumed job may already have read the bytes to check the source hash;
    // reuse them instead of reading a large file twice.
    const source = prefetched ?? await this.importSnapshot(baseId, sourcePath)
    const key = this.fileAdmissionKey(baseId, sourcePath)
    const previous = this.pathAdmissions.get(key)
    const admit = async (): Promise<PathIngest> => {
      await this.processingGate.wait(baseId)
      this.assertSourceSession()
      const existing = store.findDocumentBySourcePath(baseId, sourcePath)
      if (existing) {
        if (previous && existing.sourceHash !== undefined && existing.sourceHash !== source.sourceHash) {
          throw new ConflictError('Source changed during concurrent imports. Retry to index its current contents.')
        }
        if (parentDirectoryId && existing.parentDirectoryId && existing.parentDirectoryId !== parentDirectoryId) {
          throw new ConflictError('This source file is already tracked in another folder of the base')
        }
        const action = await this.syncDirectoryFile(existing, sourcePath, {
          quota, prefetched: source, ownsAdmission: true, scheduled: parent?.purpose === 'scheduled',
        })
        if (action === 'unchanged' && parent?.purpose === 'scheduled' && existing.errorCode === 'interrupted') {
          return { document: existing, action }
        }
        let current = store.getDocument(existing.id)
        if (!current) throw new NotFoundError('document no longer exists')
        if (parentDirectoryId && !current.parentDirectoryId) {
          const needsRechunk = action === 'unchanged' && !this.recoveredDuringScan(current)
          current = await this.withProcessingPublication(baseId, this.shutdown.signal, () => undefined, async () => {
            const live = store.getDocument(existing.id), parent = store.getDocument(parentDirectoryId)
            if (!live || live.sourcePath !== sourcePath || live.parentDirectoryId || parent?.sourceType !== 'directory' || parent.baseId !== baseId) {
              throw new ConflictError('The tracked source folder changed during import')
            }
            const adopted = { ...live, parentDirectoryId, updatedAt: nextPublicationTime(live.updatedAt) }
            await store.putDocument(adopted)
            return adopted
          })
          return { document: current, action: 'updated', needsRechunk }
        }
        return { document: current, action }
      }
      const document = await this.ingestCapturedFile(store, source, baseId, sourcePath, title, parentDirectoryId, importedBy, quota)
      return { document, action: 'created' }
    }
    const task = (previous ?? Promise.resolve()).then(admit)
    const done = task.then(() => {}, () => {})
    this.pathAdmissions.set(key, done)
    try { return await task } finally {
      if (this.pathAdmissions.get(key) === done) this.pathAdmissions.delete(key)
      if (!prefetched) source.release()
    }
  }

  private async ingestCapturedFile(store: Store, source: PathSnapshot, baseId: string, sourcePath: string, title: string,
    parentDirectoryId?: string, importedBy?: string, quota?: ImportQuota): Promise<KnowledgeDocument> {
    const { sourceHash, fileSize, fileMtime } = source
    // Keep the chosen title. The original, parser and future reparses all use
    // the actual source name, including when an administrator chose an alias.
    const fileName = basename(sourcePath)
    const mimeType = mimeTypeForFileName(fileName)
    const documentId = crypto.randomUUID()
    const controller = new AbortController()
    const lifetime = this.delegatedLifetime(baseId, controller.signal, source)
    const grant = this.namedSource(baseId, sourcePath, sourceHash, lifetime, source)
    const signal = grant?.signal ?? lifetime
    const provenance = this.sourceProvenance()
    const external = this.baseConfig.externalOriginals === true
    const rawFilePath = await store.raw?.write(baseId, documentId, safeRawExtension(fileName), source.bytes)
    try {
      signal.throwIfAborted()
      await this.withProcessingPublication(baseId, signal, () => grant?.authorize(signal), async () => {
        grant?.validate()
        this.assertSourceSession()
        this.requireLocalUpload(baseId, parentDirectoryId)
        if (store.getBase(baseId) === undefined) throw new NotFoundError('knowledge base no longer exists')
        this.assertFileOwner(baseId, sourcePath, documentId)
        const initial = storedDocumentBytes(rawFilePath ? fileSize : undefined, 0, 0)
        const placeholder: KnowledgeDocument = { id: documentId, baseId, title, fileName, sourceType: 'file',
          ...(mimeType !== undefined ? { mimeType } : {}),
          sourcePath, rawFilePath, externalOriginal: external || undefined, sourceHash, fileSize, fileMtime, parentDirectoryId,
          ...(importedBy !== undefined ? { importedBy } : {}),
          ...(quota ? { quotaUserId: quota.userId, quotaChargedBytes: initial } : {}),
          ...provenance, processingQuotaEnforced: !!quota,
          charCount: 0, chunkCount: 0, createdAt: Date.now(), incomplete: true }
        const validateQuota = quota ? await this.chargeStorageQuota(quota, initial) : undefined
        try {
          signal.throwIfAborted()
          await store.putDocument(placeholder, undefined, validateQuota)
          if (!quota) await this.reconcileExemptStorage(placeholder)
        } catch (error) {
          if (quota && !store.getDocument(documentId)) await this.creditStorageQuota(quota, initial)
          throw error
        }
      }, grant?.current)
      this.startIndexingTask(documentId, { baseId, title, phase: 'parsing', total: 0, progress: 0, controller })
      const processed = await this.extractDocumentText({ baseId, documentId, bytes: source.bytes, fileName, ...(mimeType !== undefined ? { mimeType } : {}), signal, grant })
      source.release()
      // Keep the durable staging copy until the parsed publication owns
      // recovery. A crash after commit leaves an ordinary orphan for cleanup.
      return await this.ingestDocument({
        baseId, authorize: grant?.authorize, validate: grant?.validate, current: grant?.current,
        title,
        sourceType: 'file',
        fileName,
        ...(mimeType !== undefined ? { mimeType } : {}),
        parentDirectoryId,
        placeholderId: documentId,
        processed,
        rawFilePath: external ? undefined : rawFilePath,
        externalOriginal: external || undefined,
        sourceHash, fileSize, fileMtime,
        sourcePath,
        ...(importedBy !== undefined ? { importedBy } : {}),
        text: processed.text,
        ...(quota !== undefined ? { quota } : {}),
      }, signal)
    } catch (error) {
      // A published SQLite generation is authoritative even if DomainKV needs
      // startup reconciliation. Never delete its referenced raw source.
      if (!isMetadataWriteFailure(error) && (error as { published?: boolean }).published !== true) {
        // The delete which interrupted this parser may already own the
        // placeholder's quota credit. Read its marker under the same lock.
        await this.withBaseWriteLock(baseId, async () => {
          const current = store.getDocument(documentId)
          // Keep durable placeholders for boot recovery. A copy with no row
          // cannot be resumed and must still be removed during shutdown.
          if (current && (this.shutdown.signal.aborted || !current.incomplete || current.baseId !== baseId || current.rawFilePath !== rawFilePath
            || current.sourceHash !== sourceHash || current.sourcePath !== sourcePath)) return
          if (current && requiresProcessorRecovery(error)) {
            // Keep a visible, explicitly retryable target and its original
            // charge. The saved receipt also protects a recreated path.
            await store.putDocument({ ...current, incomplete: false, errorCode: 'parse_failed',
              embeddingError: processorErrorMessage(error), updatedAt: nextPublicationTime(current.updatedAt) })
          } else if (current) await this.deleteDocumentRecursive(documentId)
          else if (rawFilePath !== undefined) await store.raw?.delete(rawFilePath)
        })
      }
      throw error
    } finally {
      this.indexing.delete(documentId)
      this.processingProgress.delete(documentId)
      // The parsed checkpoint may already have released the staging path
      // even when embedding was interrupted. Never remove a recovery input.
      if (external && rawFilePath) await this.withBaseWriteLock(baseId, async () => {
        if (documentHeaderById(store, documentId)?.rawFilePath !== rawFilePath &&
            store.getStagedHeader(documentId)?.rawFilePath !== rawFilePath)
          await store.raw?.delete(rawFilePath)
      }).catch(() => { /* orphan collection retries when the store is available */ })
    }
  }

  private savedSourceDigest(document: KnowledgeDocument, signal?: AbortSignal): Promise<string | null> {
    const store = this.requireStore()
    return this.processingGate.parse(document.baseId, signal, async attempt => {
      if (!store.raw || (document.externalOriginal && !document.rawFilePath)) return document.sourceHash ?? null
      if (!document.rawFilePath) return null
      if (store.raw.digest) return store.raw.digest(document.rawFilePath, attempt)
      const bytes = await store.raw.read(document.rawFilePath, attempt)
      return bytes ? sha256Bytes(bytes) : null
    })
  }

  /** Returns unchanged only when the live bytes exactly match the stored raw
   * snapshot. A changed source is parsed once up front so an invalid on-disk
   * replacement cannot be silently treated as a successful old-snapshot
   * rebuild. */
  private async syncDirectoryFile(
    document: KnowledgeDocument,
    sourcePath: string,
    options: {
      quota?: ImportQuota
      beforeRebuild?: () => void
      missingVectors?: boolean
      prefetched?: PathSnapshot
      ownsAdmission?: boolean
      manualBinding?: boolean
      scheduled?: boolean
      integritySignal?: AbortSignal
    },
  ): Promise<'updated' | 'unchanged'> {
    const { quota, beforeRebuild, prefetched, ownsAdmission, manualBinding } = options
    let { missingVectors } = options
    const other = !ownsAdmission && this.pathAdmissions.get(this.fileAdmissionKey(document.baseId, sourcePath))
    if (other) {
      await untilAbort(other, options.integritySignal)
      const live = this.requireStore().getDocument(document.id)
      if (!live) throw new ConflictError('Source file changed during import')
      document = live
      missingVectors = undefined
    }
    if (this.documentTask(document.id)) throw new Error(`"${document.title}" is still being indexed — try again when it finishes`)
    const store = this.requireStore()
    const [info, storedHash] = await Promise.all([
      prefetched ?? this.importDigest(document.baseId, sourcePath, document, options.integritySignal),
      this.savedSourceDigest(document, options.integritySignal),
    ])
    const publishedHash = document.sourceHash ?? document.processing?.sourceHash
    const matchesPublication = !publishedHash || publishedHash === storedHash
    const adopting = document.sourcePath === undefined
    const verifyAdoption = (digest: string) => {
      if (adopting && (!storedHash || !matchesPublication || digest !== storedHash)) {
        if (manualBinding) throw new DirectorySourceError('source_path_conflict', 'Choose a file with exactly the same bytes as the original upload. To use edited content, import it separately.')
        throw new DirectorySourceError('source_path_conflict', 'A manual upload has the same name but its original bytes could not be matched. Rename the file on disk and sync again. Editing the upload title does not change its filename.')
      }
    }
    verifyAdoption(info.sourceHash)
    const moved = document.sourcePath !== sourcePath
    if (moved) this.assertFileOwner(document.baseId, sourcePath, document.id)
    const sameBytes = matchesPublication && info.sourceHash === storedHash
    const sameSource = !moved && sameBytes
    // A timer cannot opt a cancelled file back into repair. A new revision
    // or an explicit sync still goes through normal publication checks.
    if (sameBytes && options.scheduled && document.errorCode === 'interrupted') return 'unchanged'
    const unchanged = sameSource && info.fileSize > 0
    // Identical bytes do not prove the index is finished. A crash can leave the
    // row incomplete (or with zero chunks) while the raw snapshot is intact,
    // and an embedding/parse error is a settled failure that still needs a
    // retry. Only a complete row may take the unchanged shortcut.
    if (unchanged && !missingVectors && this.hasCurrentIndex(document, missingVectors)) {
      // Take a fresh full row. A tree scan can hold a header without rawText.
      if (document.fileSize !== info.fileSize || document.fileMtime !== info.fileMtime) {
        await this.withProcessingPublication(document.baseId, this.shutdown.signal, () => undefined, async () => {
          const live = store.getDocument(document.id)
          if (live && live.rawFilePath === document.rawFilePath && live.updatedAt === document.updatedAt) {
            await store.putDocument({ ...live, fileSize: info.fileSize, fileMtime: info.fileMtime })
            if (manualBinding) await this.touchBase(document.baseId)
          }
        })
      }
      return 'unchanged'
    }
    // Only a changed row consumes a tree-sync file slot; the caller's check
    // throws `max_files` before the rebuild when the budget is exhausted.
    beforeRebuild?.()
    // The unified source reader validates and parses once. A changed live
    // source must not silently fall back to the previous snapshot.
    await this.processingGate.wait(document.baseId)
    const owner = this.storagePayer(document)
    const account = owner && owner !== quota?.userId ? await this.beginStorageQuota(owner) : quota
    const snapshot = prefetched ?? await this.importSnapshot(document.baseId, sourcePath, options.integritySignal, document)
    try {
      verifyAdoption(snapshot.sourceHash)
      const result = await this.continueReindex(document.id, { mode: 'reparse', strictSource: true, snapshot, quota: account, integritySignal: options.integritySignal, replacementPath: moved ? sourcePath : undefined })
      if (result.embeddingError) throw new Error(result.embeddingError)
      return 'updated'
    } finally { if (!prefetched) snapshot.release() }
  }

  private async deleteTrackedSyncSubtree(
    document: KnowledgeDocument, rootPath: string, items: DirectorySyncItem[],
    missing?: { path: string; kind: 'directory' | 'file'; identity: string },
  ): Promise<void> {
    const store = this.requireStore(), base = document.baseId, signal = this.shutdown.signal
    const children = (id: string) => store.childDocumentIds?.(base, id)
      ?? documentHeaders(store, base).filter(child => child.parentDirectoryId === id).map(child => child.id)
    const root = documentHeaderById(store, document.id)
    if (!root || !samePublication(document, root)) throw new ConflictError('Directory membership changed during rescan')
    const tracked = new Map<string, DocumentHeader>(), moved: DocumentHeader[] = [], pending = [root]
    while (pending.length) {
      if (tracked.size % 256 === 0) {
        await new Promise<void>(done => setImmediate(done))
        await this.processingGate.nextItem(base)
      }
      const node = pending.pop()!
      if (tracked.has(node.id)) throw new ConflictError('Directory contains a parent cycle')
      tracked.set(node.id, node)
      if (node.sourceType !== 'directory') continue
      for (const id of children(node.id)) {
        const child = documentHeaderById(store, id)
        if (!child || child.baseId !== base || child.parentDirectoryId !== node.id) continue
        if ((child.sourceType === 'directory' || child.sourceType === 'file') && child.sourcePath && node.sourcePath
          && this.tracksDiskChild(node, child.sourcePath)) pending.push(child)
        else moved.push(child)
      }
    }
    // The listing may be stale even without a pause. Probe just the candidate
    // under the publication lock, verifying the mount around every probe.
    const renew = async () => {
      if (!missing) return
      const parent = dirname(missing.path)
      await sourceDirectoryIdentity(parent, missing.identity)
      const entry = await lstat(missing.path).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error
        return undefined
      })
      await sourceDirectoryIdentity(parent, missing.identity)
      if (entry && !(missing.kind === 'file' ? entry.isDirectory() : entry.isFile())) {
        throw new ConflictError('The source reappeared or changed during the rescan')
      }
    }
    const validate = (node: DocumentHeader) => {
      this.processingGate.assertJobActive()
      this.assertSourceSession()
      for (let candidate: DocumentHeader | undefined = node; candidate; candidate = tracked.get(candidate.parentDirectoryId ?? '')) {
        if (!samePublication(candidate, documentHeaderById(store, candidate.id))) throw new ConflictError('Directory membership changed during rescan')
      }
    }
    // Keep manual children. Commit one move or removal per admission, and
    // refuse to erase a directory if a new child appeared after enumeration.
    for (const child of moved) await this.withProcessingPublication(base, signal, () => undefined, async () => {
      await renew()
      validate(child)
      const current = store.getDocument(child.id)!
      await store.putDocument({ ...current, parentDirectoryId: root.parentDirectoryId,
        updatedAt: nextPublicationTime(current.updatedAt) })
    })
    for (const node of [...tracked.values()].reverse()) await this.withProcessingPublication(base, signal, () => undefined, async () => {
      await renew()
      validate(node)
      if (node.sourceType === 'directory' && children(node.id).length) throw new ConflictError('Directory gained children during rescan')
      await this.deleteDocumentRecursive(node.id, new Map())
      items.push({ relativePath: node.sourcePath ? this.relativeSourcePath(rootPath, node.sourcePath) : node.title,
        kind: node.sourceType === 'directory' ? 'directory' : 'file', documentId: node.id, action: 'deleted' })
    })
  }

  /** Reindex a whole base synchronously. Collects per-root failures instead of
   *  aborting the sweep: one unreadable source (a moved folder, an unmounted
   *  drive) must not stop the remaining documents, exactly as the background job
   *  and the bulk endpoint already behave. */
  async reindexBase(baseId: string): Promise<{ reindexed: number; skipped: number; failed: number; items: DirectorySyncItem[] }> {
    this.assertProcessingActive()
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    const documents = documentHeaders(store, baseId)
    const ids = documents.map(doc => doc.id)
    return this.reindexSelection(this.outermostSelectedIds(ids, documents))
  }

  /** Start re-embedding a whole base as a cancellable background job.
   *
   *  `total` counts the folded SOURCE ROOTS the job walks, which is the same unit
   *  as `imported`, so `imported / total` stays meaningful. `documentTotal` is the
   *  size of the base in documents, because a client that compares the job's
   *  total with its document count would otherwise read one directory holding 200
   *  files as a single unit of work. */
  async startReindexBase(
    baseId: string,
    options: { damagedOnly?: boolean; requestedBy?: string } = {},
  ): Promise<{ jobId: string; total: number; documentTotal: number }> {
    this.assertProcessingActive()
    const store = this.requireStore()
    if (store.getBase(baseId) === undefined) throw new Error(`knowledge base not found: ${baseId}`)
    const all = documentHeaders(store, baseId)
    const damagedOnly = options.damagedOnly === true
    const documents = damagedOnly ? all.filter(isDamageCandidate) : all
    const admin = this.sourceAdmin.getStore()
    if (admin && !admin.permissions.includes('sync') && documents.some(reindexNeedsSync)) {
      throw new AuthError(403, 'forbidden', 'Reindexing live sources requires sync permission.')
    }
    // Damaged-only repair must not fold into directory roots: that would re-walk
    // every healthy file under the same folder. Each chunkless file is its own unit.
    const ids = documents.map(document => document.id)
    // An unbound folder is a skipped progress unit. It must not absorb its
    // children, which are independent work items in the background pool.
    const roots = damagedOnly ? ids : this.outermostSelectedIds(ids, documents, 'background')
    const jobId = crypto.randomUUID()
    const startedAt = Date.now()
    const plan: ReindexPlan = { roots, mode: damagedOnly ? 'damaged' : 'full' }
    await this.persistReindex(jobId, baseId, plan, startedAt, 0, options.requestedBy)
    this.runBackground('reindex job', this.launchReindex(baseId, plan, { jobId, startedAt, attempts: 0, importedBy: options.requestedBy }))
    return { jobId, total: roots.length, documentTotal: documents.length }
  }

  /** Stage every affected base before committing settings. A pre-commit
   * crash leaves a lexical base, so startup discards its unused intent. A
   * post-commit crash has the complete set of recoverable leaf plans. */
  private async saveWithBackfill<T>(baseIds: readonly string[], save: () => Promise<T>): Promise<T> {
    const store = this.requireStore()
    const generation = store.headerGeneration?.()
    const staged: Array<{ baseId: string; jobId: string; startedAt: number; attempts: number; plan: ReindexPlan }> = []
    let committing = false
    let saved = false
    try {
      for (const baseId of baseIds) {
        // Rescanning an unchanged or offline directory cannot repair lexical rows.
        const roots = documentHeaders(store, baseId).filter(doc => doc.sourceType !== 'directory').map(doc => doc.id)
        const plan: ReindexPlan = { roots, mode: 'backfill' }
        const job = { baseId, plan, jobId: crypto.randomUUID(), startedAt: Date.now(), attempts: 0 }
        staged.push(job)
        await this.persistReindex(job.jobId, baseId, plan, job.startedAt, 0)
      }
      if (staged.length && (this.indexing.size || store.headerGeneration?.() !== generation)) {
        throw new ConflictError('Documents changed while preparing embedding jobs. Retry the settings change.')
      }
      committing = true
      const value = await save()
      saved = true
      return value
    } finally {
      // Setting an encoder and clearing a now-ineligible default are separate
      // writes. On a lost acknowledgement, use the same test as boot recovery.
      for (const job of staged) {
        if (saved || (committing && store.getBase(job.baseId) && hasEncoder(this.getConfigFor(job.baseId)))) {
          this.runBackground('in-place embedding backfill', this.launchReindex(job.baseId, job.plan, job))
        } else if (store.raw) await this.forgetResumeJob(job.jobId)
      }
    }
  }

  private async persistReindex(jobId: string, baseId: string, plan: ReindexPlan, startedAt: number, attempts: number, importedBy?: string): Promise<void> {
    if (!this.store?.raw || this.jobs.get(jobId)?.explicitCancel) return
    // The record is already scoped to this store. It carries only document
    // IDs, never a path to reopen from an untrusted job manifest.
    await this.rememberResumeJob({
      kind: 'reindex', jobId, baseId, plan, importedBy, path: resolveChunkStorePath(this.baseConfig.chunkStorePath), startedAt, attempts,
    })
  }

  private async launchReindex(baseId: string, plan: ReindexPlan, record: Pick<ResumeRecord, 'jobId' | 'startedAt' | 'attempts' | 'importedBy'>,
    recovered?: ReadonlyMap<string, string>): Promise<void> {
    const { jobId, startedAt, attempts } = record
    this.pruneJobs()
    const job: BackgroundJob = {
      baseId, kind: 'reindex', importedBy: record.importedBy, cancelled: false, imported: 0, skipped: 0,
      total: plan.roots.length, current: '', errors: [], done: false, startedAt, attemptStartedAt: Date.now(),
      ...(plan.mode === 'damaged' ? { damagedOnly: true } : {}),
    }
    this.jobs.set(jobId, job)
    const pending = new Set(plan.roots)
    // Bound write amplification on a large plan. A hard kill can replay one
    // checkpoint interval. Running roots stay pending even out of order.
    const every = Math.max(128, Math.ceil(plan.roots.length / 64))
    const snapshot = () => this.persistReindex(jobId, baseId, { ...plan, roots: [...pending] }, startedAt, attempts, job.importedBy)
    try {
      await this.runReindexJob(job, plan, async id => {
        if (this.shutdown.signal.aborted || job.cancelled) return
        pending.delete(id)
        if (pending.size > 0 && pending.size % every === 0) await snapshot()
      }, recovered)
      if (job.suspended) job.unprocessed = pending.size
    } catch (error) {
      job.partial = true
      job.unprocessed = pending.size
      job.warnings = ['Reindex stopped before all roots were processed. Check profile storage and permissions.']
      throw error
    } finally {
      try {
        if (this.store?.raw && !job.explicitCancel) {
          if (!pending.size) await this.retireCompletedJob(jobId, job)
          else await snapshot()
        }
      } catch (error) {
        job.partial = true
        job.warnings = [...job.warnings ?? [], 'Could not update the saved processing job. The previous checkpoint is retained.']
        throw error
      } finally {
        if (!job.explicitCancel && this.store?.raw && (pending.size || job.partial)) job.retainResumeRecord = true
        job.done = true
        job.current = ''
        const admin = this.sourceAdmin.getStore()
        if (job.suspended && admin && pending.size) await this.deferSourceJob(jobId, admin, baseId, attempts)
        this.notifyJobCompletion(job)
      }
    }
  }

  /** Progress snapshot of an active (or just-finished) reindex job. A
   *  directory-import job id must not resolve here. */
  reindexJobStatus(jobId: string): BackgroundJob | undefined {
    const job = this.waitingForSignIn.get(jobId)?.status ?? this.jobs.get(jobId)
    return job?.kind === 'reindex' ? job : undefined
  }

  cancelReindexJob(jobId: string, expectedBase?: string): Promise<void> {
    return this.cancelJob(jobId, 'reindex', expectedBase)
  }

  private async runReindexJob(job: BackgroundJob, plan: ReindexPlan, settled: (id: string) => Promise<void>,
    recovered?: ReadonlyMap<string, string>): Promise<void> {
    const { baseId } = job
    const { roots } = plan
    const store = this.requireStore()
    // Reindexing is I/O-and-parse bound more than embed bound on repaired
    // files; overlap independent roots the same way directory import does.
    const concurrency = clampInt(this.getConfigFor(baseId).importConcurrency, 1, 8, 2)
    const slots = new Capacity(concurrency)
    const order = plan.mode === 'full' ? this.rebuildOrder(roots) : undefined
    let stopped = false
    const worker = async (claim: () => string | undefined): Promise<void> => {
      for (;;) {
        if (stopped || job.cancelled || this.shutdown.signal.aborted) return
        if (this.processingGate.paused && !await this.waitForJobResume(job)) return
        if (stopped) return
        const id = claim()
        if (id === undefined) return
        // Waiting for a directory lock or for children must not hold a
        // file slot. Its leaves compete with independent roots in this job.
        const directory = documentHeaderById(store, id)?.sourceType === 'directory'
        const release = directory ? undefined : await slots.acquire(1, this.shutdown.signal)
        try {
          if (stopped || job.cancelled || this.shutdown.signal.aborted) return
          if (this.processingGate.paused && !await this.waitForJobResume(job)) return
          const admin = plan.mode !== 'backfill' && job.importedBy && store.raw ? this.sourceAdmin.getStore() : undefined
          if (admin && !this.authService.sessionActive(admin)) {
            stopped = true
            job.suspended = true
            return
          }
          if (order?.attempted.has(id)) {
            job.skipped++
            await settled(id)
            continue
          }
          const doc = store.getDocument(id)
          if (doc?.baseId === baseId && recovered?.has(id) && recovered.get(id) === documentRevision(doc)) {
            if (doc.embeddingError) job.errors.push({ file: doc.title, error: doc.embeddingError })
            else job.imported++
            await settled(id)
            continue
          }
          if (!doc || doc.baseId !== baseId || (this.documentTask(id) && !(plan.mode === 'full' && this.directoryScans.has(id)))
            || (doc.sourceType === 'directory' && (doc.sourcePath === undefined || plan.mode !== 'full'))
            || (plan.mode === 'damaged' && !isDamageCandidate(doc))) {
            job.skipped++
            await settled(id)
            continue
          }
          job.current = doc.title
          let covered: string[] = []
          try {
            const result = await this.continueReindex(doc.id, plan.mode === 'backfill' ? { mode: 'rechunk' } : { rebuildTree: plan.mode === 'full' })
            if (result.sync && order) covered = order.adopted(result.sync.items)
            if (result.sync && result.sync.failed > 0) {
              job.errors.push({ file: doc.title, error: `directory sync failed for ${result.sync.failed} item(s)` })
            } else if (result.embeddingError) {
              job.errors.push({ file: doc.title, error: result.embeddingError })
            } else job.imported += 1
          } catch (error) {
            if (job.cancelled || this.shutdown.signal.aborted) return
            if (admin && !this.authService.sessionActive(admin)) {
              stopped = true
              job.suspended = true
              return
            }
            job.errors.push({ file: doc.title, error: error instanceof Error ? error.message : String(error) })
          }
          for (const child of covered) {
            job.imported++
            await settled(child)
          }
          await settled(id)
        } finally { release?.() }
      }
    }
    // Stop claiming roots on a fatal checkpoint error. The final snapshot
    // must include the outcome of every already-started root.
    for (const batch of order?.batches() ?? [roots]) {
      let cursor = 0
      const claim = () => batch[cursor++]
      const workers = Array.from({ length: Math.min(concurrency, batch.length) }, async () => {
        try { await this.reindexContext.run({ slots, recovered, started: order?.started }, () => this.processingGate.withJob(job, () => worker(claim))) } catch (error) {
          stopped = true
          throw error
        }
      })
      const results = await Promise.allSettled(workers)
      for (const result of results) if (result.status === 'rejected') throw result.reason
    }
  }

  async reindexDocuments(ids: readonly string[], signal?: AbortSignal): Promise<ReindexDocumentsResult> {
    this.assertProcessingActive()
    return this.reindexSelection(this.outermostSelectedIds(ids), signal)
  }

  // A scan can bind a previously independent upload. Run possible adoptees
  // after the selected tree, but never drop them on a name match alone.
  private rebuildOrder(roots: readonly string[], manual?: ManualRebuildPlan) {
    const store = this.requireStore()
    const selected = new Set(roots)
    const deferred = new Set<string>()
    // A file imported directly by path may not have a logical parent yet.
    // Only delay those inside a selected scan. Index mounts once so a large
    // flat import does not compare every file to every directory.
    const mounts = new Set<string>()
    const standalone: { id: string; path: string; baseId: string }[] = []
    const folders = new Set<string>()
    const includeFolder = (row: DocumentHeader) => {
      if (folders.has(row.id)) return
      folders.add(row.id)
      if (row.sourcePath) {
        mounts.add(this.fileAdmissionKey(row.baseId, row.sourcePath))
      } else if (manual) {
        manual.include(store, row.baseId)
        for (const child of manual.children(row.id) ?? []) {
          if (child.sourceType === 'directory') includeFolder(child)
        }
      }
    }
    for (const id of roots) {
      const row = documentHeaderById(store, id)
      if (row?.sourceType === 'directory') includeFolder(row)
      if (row?.sourceType === 'file' && row.sourcePath && !row.parentDirectoryId) {
        standalone.push({ id, path: row.sourcePath, baseId: row.baseId })
      }
      let parent = row?.sourcePath === undefined && (row?.sourceType === 'file' || row?.sourceType === 'directory')
        ? row.parentDirectoryId : undefined
      const seen = new Set<string>()
      // A selected manual folder can contain the disk root that adopts
      // this upload, even if the disk root was folded into its parent.
      let beneathMount = false
      while (parent && !seen.has(parent)) {
        seen.add(parent)
        const dir = documentHeaderById(store, parent)
        if (dir?.sourceType !== 'directory' || dir.baseId !== row?.baseId) break
        if (dir.sourcePath) beneathMount = true
        if (beneathMount && selected.has(parent)) { deferred.add(id); break }
        parent = dir.parentDirectoryId
      }
    }
    if (mounts.size) for (const { id, path, baseId } of standalone) {
      let dir = dirname(path)
      for (let depth = 0; depth <= DIRECTORY_MAX_DEPTH; depth++) {
        if (mounts.has(this.fileAdmissionKey(baseId, dir))) { deferred.add(id); break }
        const parent = dirname(dir)
        if (parent === dir) break
        dir = parent
      }
    }
    // A failed or cancelled leaf is already reported by the tree. A deferred
    // file remains eligible only when the scan never got as far as parsing it.
    const attempted = new Set<string>()
    function started(id: string) {
      if (deferred.has(id)) attempted.add(id)
      manual?.recordUpdate(id)
    }
    function* batches() {
      yield deferred.size ? roots.filter(id => !deferred.has(id)) : roots
      if (deferred.size) yield [...deferred]
    }
    function adopted(items: readonly DirectorySyncItem[]): string[] {
      const covered: string[] = []
      for (const item of items) {
        if (!manual && !deferred.size) break
        if (item.action !== 'updated' || !item.documentId || manual?.recordUpdate(item.documentId) === false) continue
        if (deferred.delete(item.documentId)) covered.push(item.documentId)
      }
      return covered
    }
    return { batches, adopted, started, attempted }
  }

  private async reindexSelection(roots: readonly string[], signal?: AbortSignal) {
    const store = this.requireStore()
    const manual = new ManualRebuildPlan()
    const order = this.rebuildOrder(roots, manual)
    const selection = { manual, adopted: order.adopted }
    let reindexed = 0
    let skipped = 0
    let failed = 0
    const items: DirectorySyncItem[] = []
    for (const batch of order.batches()) for (const id of batch) {
      await this.processingGate.wait(store.getDocument(id)?.baseId, signal)
      const document = store.getDocument(id)
      if (document === undefined) continue
      if (order.attempted.has(id) || this.documentTask(id)) {
        skipped += 1
        continue
      }
      try {
        // The parent absorbed explicitly selected leaves. Even byte-identical
        // descendants need the current chunking and embedding settings.
        const result = await this.reindexContext.run({ started: order.started }, () =>
          this.continueReindex(id, { rebuildTree: true, selection }))
        if (result.embeddingError) throw new Error(result.embeddingError)
        if (!result.sync?.failed) reindexed += 1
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
  async deleteDocuments(ids: readonly string[], options: DeleteOptions = {}): Promise<{ deleted: number; roots: number }> {
    const store = this.requireStore()
    const impacts = this.getDeleteImpacts(ids)
    checkDeletion(impacts, options)
    const groups = new Map<string, DeleteImpact[]>()
    for (const impact of impacts) {
      const group = groups.get(impact.baseId) ?? []
      group.push(impact)
      groups.set(impact.baseId, group)
    }
    let deleted = 0, roots = 0
    for (const [baseId, group] of groups) {
      this.interruptIntegrityCheck(baseId, group)
      await this.withDirectoryDeleteLock(baseId, () => this.withBaseWriteLock(baseId, async () => {
        const plan = planDeletion(store, group.map(item => item.documentId))
        const revisions = options.revisions && Object.fromEntries(group.map(item => [item.documentId, item.revision]))
        checkDeletion(plan.impacts, { recursive: options.recursive, revisions })
        for (const impact of plan.impacts) {
          await this.deleteDocumentRecursive(impact.documentId, plan.children)
          deleted += impact.directories + impact.files
          roots++
        }
      }))
      await this.touchBase(baseId)
    }
    await this.reconcileAfterDelete()
    return { deleted, roots }
  }

  /**
   * Fold a set of selected document ids to its outermost roots (Cherry's
   * `getOutermostSelectedItemIds`): ids that are descendants of another
   * selected id are dropped, so a directory plus one of its children in the
   * same batch resolves to just the directory — the subtree is then handled
   * once by the recursive operations.
   */
  private outermostSelectedIds(
    ids: readonly string[], rows?: readonly KnowledgeDocument[], operation: 'reindex' | 'background' = 'reindex',
  ): string[] {
    if (ids.length === 0) return []
    const store = this.requireStore()
    // A single selection should touch only the requested rows and ancestors.
    // For bulk selection, share a single index over lightweight headers.
    const snapshot = rows ?? (ids.length > 64 ? documentHeaders(store) : undefined)
    const byId = snapshot && new Map(snapshot.map(doc => [doc.id, doc]))
    const read = (id: string) => byId ? byId.get(id) : store.getDocument(id)
    const selected = new Set(ids.filter(id => read(id) !== undefined))
    // Walk only the ancestors of selected documents. A malformed parent
    // cycle must not recurse indefinitely or cross a base boundary.
    return [...selected].filter(id => {
      const row = read(id)!
      let child = row
      let parentId = row.parentDirectoryId
      if (parentId === undefined) return true
      const seen = new Set([id])
      while (parentId !== undefined) {
        if (seen.has(parentId)) throw new Error('cyclic directory hierarchy')
        seen.add(parentId)
        const parent = read(parentId)
        if (parent === undefined || parent.baseId !== row.baseId || parent.sourceType !== 'directory') break
        // Disk scans can only rebuild path-bound children on the scanned
        // path. Uploads, notes and independently mounted subtrees keep their
        // own work item. Deletion still follows the complete logical tree.
        if (parent.sourcePath !== undefined &&
          (!(child.sourceType === 'file' || child.sourceType === 'directory') || !child.sourcePath ||
            !this.tracksDiskChild(parent, child.sourcePath))) break
        if (selected.has(parentId) && (operation !== 'background' || parent.sourcePath !== undefined)) return false
        child = parent
        parentId = parent.parentDirectoryId
      }
      return true
    })
  }

  private indexStatus(doc: KnowledgeDocument, available: boolean): 'pending' | 'processing' | 'completed' | 'failed' {
    // Retries retain the previous publication (and its errors) until commit.
    if (this.documentTask(doc.id)) return 'processing'
    if (doc.embeddingError !== undefined || doc.errorCode !== undefined) return 'failed'
    if (hasCompletedEmptyIndex(doc) || (available && hasCompleteIndex(doc))) return 'completed'
    return 'pending'
  }

  listDocuments(baseId: string, forTools = false): DocumentSummary[] {
    const store = this.requireStore()
    // One grouped pass over the base's chunks (embedding is all-or-nothing per
    // doc), avoiding a full chunk scan per document on every list.
    const { withChunks, missingEmbedding } = store.docChunkStatus(baseId)
    if (forTools && !this.baseVisibleToService(baseId)) return []
    const base = store.getBase(baseId)
    const allDocs = documentHeaders(store, baseId).filter(doc => !forTools || !graphPublicationPending(base, doc))
    const childCount = new Map<string, number>()
    for (const doc of allDocs) {
      if (doc.parentDirectoryId !== undefined) {
        childCount.set(doc.parentDirectoryId, (childCount.get(doc.parentDirectoryId) ?? 0) + 1)
      }
    }
    const lexicalOnly = this.getConfigFor(baseId).embeddingProvider === 'none'
    return allDocs.map(doc => {
      const directoryScan = this.activeDirectoryScan(doc)
      const embedded = withChunks.has(doc.id) && !missingEmbedding.has(doc.id)
      const active = this.documentTask(doc.id)
      const status = this.indexStatus(doc, lexicalOnly ? withChunks.has(doc.id) : embedded)
      return {
        id: doc.id,
        baseId: doc.baseId,
        ...(forTools || doc.sourceType === 'directory' ? {} : { publication: documentRevision(doc) }),
        title: doc.title,
        sourceType: doc.sourceType,
        fileName: doc.fileName,
        url: doc.url,
        ...(doc.parentDirectoryId !== undefined ? { parentDirectoryId: doc.parentDirectoryId } : {}),
        ...(doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath } : {}),
        ...(doc.syncIntervalMinutes !== undefined ? { syncIntervalMinutes: doc.syncIntervalMinutes } : {}),
        ...(doc.lastDirectorySync !== undefined ? { lastDirectorySync: doc.lastDirectorySync } : {}),
        ...(directoryScan !== undefined ? { directoryScan } : {}),
        ...(doc.processing !== undefined ? { processing: doc.processing } : {}),
        charCount: doc.charCount,
        tokenCount: doc.tokenCount,
        chunkCount: doc.chunkCount,
        ...(doc.sourceType === 'directory' ? { childCount: childCount.get(doc.id) ?? 0 } : {}),
        embedded,
        ...(doc.embeddingError !== undefined ? { embeddingError: doc.embeddingError } : {}),
        ...(doc.errorCode !== undefined ? { errorCode: doc.errorCode } : {}),
        ...(doc.sourceType !== 'directory' ? { status } : {}),
        ...(active !== undefined ? { indexingProgress: active.progress, indexingPhase: active.phase } : {}),
        createdAt: doc.createdAt,
        ...(doc.updatedAt !== undefined ? { updatedAt: doc.updatedAt } : {}),
      }
    })
  }

  private readonly inventoryOrder = new Map<string, { version: string; ids: Array<{ id: string; depth: number }> }>()

  /** Page model results before loading document details or vector status. */
  modelInventory(baseId: string, offset: number, limit: number, outline: boolean) {
    if (!this.baseVisibleToService(baseId)) throw new NotFoundError('knowledge base not found')
    return this.readModelInventory(baseId, offset, limit, outline)
  }

  /** Verified directory users can use source ACLs. Local users can only use
   * internal libraries, explicitly shared libraries, and owner-bound OneDrive. */
  baseEligibleForReaderTools(baseId: string): boolean {
    const base = this.requireStore().getBase(baseId)
    const config = base?.config
    return base !== undefined && (this.authMode === 'ad' || config?.shared === true
      || (config?.smb == null && (!config?.sharepoint || config.sharepoint.delegated !== undefined)))
  }

  async modelInventoryFor(user: SessionUser, baseId: string, offset: number, limit: number, outline: boolean, signal: AbortSignal) {
    const [row] = await this.modelCatalogFor(user, [baseId], signal)
    const visible = row?.()
    if (!visible) throw new NotFoundError('knowledge base not found')
    return this.readModelInventory(baseId, offset, limit, outline, visible.documents)
  }

  async modelBasesFor(user: SessionUser, baseIds: readonly string[], signal: AbortSignal): Promise<BaseSummary[]> {
    const rows = await this.modelCatalogFor(user, baseIds, signal)
    return rows.flatMap(current => {
      const row = current()
      return row ? [summarizeBase(row.base, row.documents, undefined, true)] : []
    })
  }

  private async modelCatalogFor(user: SessionUser, baseIds: readonly string[], signal: AbortSignal) {
    const store = this.requireStore()
    const rows: Array<() => { base: KnowledgeBase; documents: DocumentHeader[] } | undefined> = []
    for (const { id } of this.resolveInvocationScope(baseIds).enabled) {
      signal.throwIfAborted()
      if (!this.baseEligibleForReaderTools(id)) continue
      const base = store.getBase(id)
      if (!base) continue
      const policy = accessPolicy(base)
      const version = store.headerGeneration?.()
      const headers = documentHeaders(store, id)
      if (!await this.canAccessBase(user, id, signal, true)) continue
      const allowed = await this.access.allowedRows(user, headers, signal, true)
      // Project counts and titles from the admitted publications at delivery.
      rows.push(() => {
        const live = store.getBase(id)
        if (!live || signal.aborted || !this.isEnabled() || !this.ownerAllows(user, live)
          || !this.resolveInvocationScope([id]).enabled.length || policy !== accessPolicy(live)) return
        const documents = currentGrantedRows(store, headers, allowed, version)
        if (live.config?.sharepoint && !live.config.shared && !documents.length) return
        return { base: live, documents }
      })
    }
    signal.throwIfAborted()
    return rows
  }

  private readModelInventory(baseId: string, offset: number, limit: number, outline: boolean, allowed?: DocumentHeader[]) {
    const store = this.requireStore(), base = store.getBase(baseId)
    const quarantine = this.graphNeedsProjection(base)
    let ids: Array<{ id: string; depth: number }>
    let totalItems: number
    if (!allowed && !outline && !quarantine && store.documentPageIds) {
      const page = store.documentPageIds(baseId, offset, limit)
      totalItems = page.totalItems
      ids = page.ids.map(id => ({ id, depth: 0 }))
    } else {
      const key = JSON.stringify([baseId, outline, quarantine]), version = store.headerGeneration?.()
      let order = !allowed && version && this.inventoryOrder.get(key)?.version === version ? this.inventoryOrder.get(key)!.ids : undefined
      if (!order) {
        const headers = allowed ?? documentHeaders(store, baseId).filter(doc => !quarantine || !graphPublicationPending(base, doc))
        if (!outline) order = headers.map(doc => ({ id: doc.id, depth: 0 }))
        else {
          const all = new Set(headers.map(doc => doc.id)), children = new Map<string, DocumentHeader[]>()
          for (const doc of headers) {
            const parent = doc.parentDirectoryId && all.has(doc.parentDirectoryId) ? doc.parentDirectoryId : ''
            const siblings = children.get(parent) ?? []
            siblings.push(doc)
            children.set(parent, siblings)
          }
          for (const siblings of children.values()) siblings.sort((a, b) => b.title.localeCompare(a.title) || b.id.localeCompare(a.id))
          order = []
          const seen = new Set<string>()
          const stack = (children.get('') ?? []).map(doc => ({ id: doc.id, depth: 0 }))
          while (stack.length) {
            const node = stack.pop()!
            if (seen.has(node.id)) continue
            seen.add(node.id)
            order.push(node)
            for (const child of children.get(node.id) ?? []) stack.push({ id: child.id, depth: node.depth + 1 })
          }
          for (const doc of headers) if (!seen.has(doc.id)) order.push({ id: doc.id, depth: 0 })
        }
        if (!allowed && version && order.length <= 100_000) {
          this.inventoryOrder.delete(key)
          if (this.inventoryOrder.size >= 2) this.inventoryOrder.delete(this.inventoryOrder.keys().next().value!)
          this.inventoryOrder.set(key, { version, ids: order })
        }
      }
      totalItems = order.length
      ids = order.slice(offset, offset + limit)
    }
    const lexical = outline && this.getConfigFor(baseId).embeddingProvider === 'none'
    const rows = ids.flatMap(({ id, depth }) => {
      const doc = documentHeaderById(store, id)
      if (!doc || doc.baseId !== baseId || (quarantine && graphPublicationPending(base, doc))) return []
      let status = 'completed'
      if (outline && doc.sourceType !== 'directory') {
        const { chunks, vectors } = store.vectorProgress(baseId, [id])
        status = this.indexStatus(doc, chunks > 0 && (lexical || vectors === chunks))
      }
      return [{ id, depth, status, title: doc.title, sourceType: doc.sourceType, chunkCount: doc.chunkCount,
        charCount: doc.charCount, ...(this.authMode !== 'ad' && doc.sourcePath ? { sourcePath: doc.sourcePath } : {}) }]
    })
    return { rows, totalItems }
  }

  /** Pre-order DFS outline of one base's directory tree (kb_list outline mode). */
  listBaseOutline(baseId: string, forTools = false): {
    baseId: string
    totalItems: number
    nodes: Array<{ depth: number; docId: string; title: string; type: DocumentSourceType; status: string }>
  } {
    const summaries = this.listDocuments(baseId, forTools)
    const ids = new Set(summaries.map(doc => doc.id))
    const children = new Map<string, DocumentSummary[]>()
    const roots: DocumentSummary[] = []
    for (const doc of summaries) {
      if (!doc.parentDirectoryId || !ids.has(doc.parentDirectoryId)) roots.push(doc)
      else {
        const list = children.get(doc.parentDirectoryId) ?? []
        list.push(doc)
        children.set(doc.parentDirectoryId, list)
      }
    }
    const byTitle = (a: DocumentSummary, b: DocumentSummary): number => a.title.localeCompare(b.title)
    roots.sort(byTitle)
    for (const list of children.values()) list.sort(byTitle)
    const nodes: Array<{ depth: number; docId: string; title: string; type: DocumentSourceType; status: string }> = []
    const walk = (doc: DocumentSummary, depth: number): void => {
      nodes.push({
        depth,
        docId: doc.id,
        title: doc.title,
        type: doc.sourceType,
        status: doc.status ?? 'completed',
      })
      for (const child of children.get(doc.id) ?? []) walk(child, depth + 1)
    }
    for (const root of roots) walk(root, 0)
    return { baseId, totalItems: summaries.length, nodes }
  }

  private clearIndexingHistory(id: string): void {
    this.progressLinger.delete(id)
    this.indexingFailures.delete(id)
  }

  private expireIndexingHistory(): void {
    const now = Date.now()
    for (const [id, entry] of this.progressLinger) if (entry.expireAt <= now) this.progressLinger.delete(id)
    for (const [id, entry] of this.indexingFailures) if (entry.expireAt <= now) this.indexingFailures.delete(id)
  }

  /** Live progress plus recent terminal failures for client-side recovery. */
  indexingStatus(): IndexingStatus[] {
    this.expireIndexingHistory()
    const out: IndexingStatus[] = []
    const targets = new Map([...this.replacing].map(([target, staged]) => [staged, target]))
    for (const [workId, entry] of this.indexing) {
      const target = targets.get(workId)
      const row = target ? documentHeaderById(this.requireStore(), target) : undefined
      if (row && this.indexing.has(row.id)) continue
      // A replacement can still be unwinding after deletion. Until
      // publication neither a deleted target nor its staging ID is visible.
      if (target && !row && !documentHeaderById(this.requireStore(), workId)) continue
      out.push({ docId: row?.id ?? workId, status: 'running', baseId: entry.baseId, title: row?.title ?? entry.title,
        phase: entry.phase, progress: entry.progress,
        ...(this.processingProgress.has(workId) ? { processingProgress: this.processingProgress.get(workId)! } : {}),
      })
    }
    for (const [docId, entry] of this.progressLinger) {
      if (this.documentTask(docId) || this.indexingFailures.has(docId)) continue
      out.push({ docId, status: 'completed', baseId: entry.baseId, title: entry.title, phase: entry.phase, progress: entry.progress })
    }
    for (const [docId, failure] of this.indexingFailures) {
      if (this.documentTask(docId)) continue
      out.push({
        docId,
        baseId: failure.baseId,
        title: failure.title,
        phase: failure.phase,
        progress: 0,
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
    this.assertProcessingActive()
    if (baseId !== undefined && this.requireStore().getBase(baseId) === undefined) throw new NotFoundError('knowledge base not found')
    const config = baseId === undefined ? this.getConfig() : this.getConfigFor(baseId)
    return probeMineruLocal({ apiUrl: config.mineruLocalUrl ?? 'http://127.0.0.1:8000', apiKey: config.mineruLocalApiKey, tier: config.mineruTier, timeoutMs: 10_000 }, this.processingSignal)
  }

  private async settleCancellation(doc: KnowledgeDocument): Promise<void> {
    const store = this.requireStore()
    await this.withBaseWriteLock(doc.baseId, async () => {
      const live = store.getDocument(doc.id)
      if (!live || live.createdAt !== doc.createdAt || live.baseId !== doc.baseId) return
      // A failed parse or embedding can have no resumable checkpoint.
      // Preserve any searchable lexical chunks but stop automatic repair.
      const failedFile = live.sourceType === 'file'
        && (live.errorCode !== undefined || live.embeddingError !== undefined || !this.hasCurrentIndex(live))
      if (!failedFile && !this.needsRecovery(store, live)) return
      const staged = store.getStagedHeader(doc.id)
      // Make the terminal decision durable before dropping any checkpoints.
      // The saved original stays available for an explicit manual retry.
      const { processingAccountId: _actor, processingAsAdmin: _admin, processingRechunk: _mode, processingQuotaEnforced: _enforced, reindexPrior: _prior, ...rest } = live
      await store.putDocument({ ...rest, incomplete: false, errorCode: 'interrupted',
        embeddingError: 'Processing cancelled. Reindex to resume.', updatedAt: nextPublicationTime(live.updatedAt) }, null)
      this.deferredDocuments.delete(doc.id)
      if (staged?.rawFilePath && staged.rawFilePath !== live.rawFilePath) await store.raw?.delete(staged.rawFilePath)
    })
  }

  async cancelProcessing(id: string): Promise<{ cancelled: boolean }> {
    const doc = this.requireStore().getDocument(id)
    if (!doc) throw new NotFoundError('document not found')
    const parsing = this.processingControllers.get(id)
    const task = this.indexing.get(id)
    const replacement = this.abortReplacement(id, userCancellation)
    if (parsing || task || replacement) this.progressLinger.delete(id)
    parsing?.abort(userCancellation)
    task?.controller?.abort(userCancellation)
    if (task?.queued) {
      // A paused worker pool may not claim another task for hours. Detach
      // synchronously and share the durable write between concurrent callers.
      if (!task.cancelling) {
        const queue = this.ingestQueues.get(task.baseId)
        const index = queue?.pending.indexOf(task.queued) ?? -1
        if (queue && index >= 0) queue.pending.splice(index, 1)
        task.cancelling = this.settleCancellation(doc).finally(() => {
          if (this.indexing.get(id) === task) this.indexing.delete(id)
        })
        this.runBackground('cancel queued upload', task.cancelling)
      }
      await task.cancelling
    }
    return { cancelled: replacement || parsing !== undefined || task?.controller !== undefined }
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

  private acceleratorStatus(accelerator: EmbeddingRuntime): LocalModelStatus {
    const model = DEFAULT_LOCAL_MODEL
    if (!accelerator.unchanged()) return { model, status: 'error', progress: 0, runtimeState: 'error',
      message: 'Accelerator files changed. Reopen the runtime.' }
    const { lanes, lastDevice } = this.embeddingStatus()
    const failed = this.localEmbedder instanceof IgpuEmbedder ? this.localEmbedder.failed
      : lanes?.length && lanes.every(lane => !lane.enabled && lane.lastError)
    if (failed) return { model, status: 'error', progress: 0, runtimeState: 'error', message: 'No embedding worker available. Check worker status.' }
    const loaded = lanes ? lanes.some(lane => lane.qualified) : !!lastDevice
    const loading = this.localEmbedder instanceof IgpuEmbedder ? this.localEmbedder.loading : lanes?.some(lane => lane.pending)
    const runtimeState = loaded ? 'loaded' : loading ? 'loading' : 'unloaded'
    return { model, status: 'ready', progress: 100, runtimeState, message: 'Accelerator model files verified' }
  }

  async getLocalModelStatus(modelId?: string, baseId?: string): Promise<LocalModelStatus> {
    const config = baseId ? this.getConfigFor(baseId) : this.getConfig()
    const id = modelId?.trim() || (config.embeddingProvider === 'local' && config.embeddingModel.trim()) || DEFAULT_LOCAL_MODEL
    // The picker can ask about a candidate before saving the provider switch.
    if (id === DEFAULT_LOCAL_MODEL) {
      const candidate = { ...config, embeddingProvider: 'local' as const, embeddingModel: id }
      const accelerator = this.acceleratorFor(candidate)
      if (accelerator) return this.acceleratorStatus(accelerator)
      // Only the global form can create a new pool. Inventory the files
      // without binding workers or changing the live encoder.
      if (!baseId && modelId && runtimeSettings(candidate) !== runtimeSettings(config)) {
        try {
          const prepared = await this.prepareAcceleration(candidate)
          if (prepared?.identity.unchanged()) return {
            model: id, status: 'ready', progress: 100, runtimeState: 'unloaded', message: 'Accelerator model files verified',
          }
        } catch {
          return { model: id, status: 'error', progress: 0, message: 'Check accelerator configuration and model files.' }
        }
      }
    }
    const live = getLocalModelStatus(id)
    if (live.status === 'downloading' || live.status === 'error') return live
    // Share the CPU inventory's validation rule. A cached ONNX file or
    // a previous in-memory load alone doesn't establish current readiness.
    if (await isLocalModelDownloaded(id) && await getLocalEmbeddingReadiness(id)) {
      return { ...live, model: id, status: 'ready', progress: 100 }
    }
    return { model: id, status: 'idle', progress: 0, runtimeState: 'unloaded', message: '' }
  }

  /**
   * Embed one probe text through the given (or current) embedding config and
   * return the vector width — Cherry's `useEmbeddingDimensions` probe, run
   * before a config save so a wrong-dimension model is caught up front.
   * Local models answer from the catalog without loading the ~600MB pipeline.
   */
  async probeEmbeddingDimensions(options: {
    baseId?: string
    provider?: EmbeddingProvider
    baseUrl?: string
    model?: string
    apiKey?: string
    inheritApiKey?: boolean
    redirect?: 'follow' | 'manual'
  } = {}): Promise<number> {
    const config = options.baseId ? this.getConfigFor(options.baseId) : this.getConfig()
    const provider = options.provider ?? config.embeddingProvider
    if (provider === 'none') throw new Error('no embedding provider configured')
    const model = effectiveEmbeddingModel({ embeddingProvider: provider, embeddingModel: options.model ?? config.embeddingModel })
    if (provider === 'local') {
      const descriptor = LOCAL_MODELS.find(entry => entry.kind === 'embedding' && entry.id === model)
      if (descriptor?.dimensions !== undefined) return descriptor.dimensions
    }
    this.assertProcessingActive()
    // Empty base overrides inherit global settings. Omitting the field
    // keeps the saved endpoint, including any redacted URL components.
    const endpoint = options.baseId && options.baseUrl?.trim() === ''
      ? this.getConfig().embeddingBaseUrl : options.baseUrl ?? config.embeddingBaseUrl
    if (provider === 'openai' && !endpoint.trim()) throw new InvalidRequestError('An embedding base URL is required')
    // Only the exact configured provider and endpoint own this credential.
    // A public probe target may be controlled by a models-only account.
    const global = this.getConfig()
    const matches = (saved: KnowledgeConfig) => {
      if (provider !== saved.embeddingProvider) return false
      if (endpoint === saved.embeddingBaseUrl) return true
      if (provider !== 'openai' || !saved.embeddingBaseUrl.trim()) return false
      return providerEndpoint(endpoint, 'embeddings') === providerEndpoint(saved.embeddingBaseUrl, 'embeddings')
    }
    const globalKey = matches(global) ? global.embeddingApiKey : ''
    const inherited = options.baseId && !this.requireStore().getBase(options.baseId)?.config?.embeddingApiKey
    const credential = options.apiKey ?? (options.baseId && options.inheritApiKey ? globalKey
      : matches(config) ? config.embeddingApiKey : inherited ? globalKey : '')
    const requested = { ...config, embeddingProvider: provider, embeddingModel: model, embeddingBaseUrl: endpoint }
    const runtime = provider === 'local' ? await this.prepareEncoder(requested, false, this.processingGate.signal) : undefined
    if (provider === 'local' && !runtime) throw new Error('The requested local embedding model is not installed')
    const [vector] = await embedTexts(
      provider,
      endpoint,
      model,
      credential,
      ['test'],
      this.processingGate.signal,
      options.redirect, runtime, 'query',
    )
    if (vector === undefined || vector.length === 0) throw new Error('embedding returned an empty vector')
    const key = embeddingKey(requested, runtime)
    if (key) this.assertEncoderWidth(key, vector.length)
    return vector.length
  }

  private assertEncoderWidth(key: string, width: number): void {
    for (const expected of [this.encoderClaims.get(key)?.width, this.requireStore().embeddingWidthFor(key)]) {
      if (expected !== undefined && expected !== width) {
        throw new ConflictError(`Embedding dimension ${width} does not match ${expected} for this encoder. Restore its original width or select another model or endpoint.`)
      }
    }
  }

  // ── local model manager (settings "本地模型") ──────────────────────────────

  listLocalModels(): Promise<LocalModelSummary[]> {
    return listLocalModels()
  }

  /** One-click onboarding state: what still needs downloading/loading. */
  async setupStatus(): Promise<{
    ready: boolean
    steps: SetupStep[]
  }> {
    // Use the resolved config (global overrides included) so a model selected
    // in the panel is reported, but keep onboarding usable when the durable
    // store itself failed to open — the HTTP route is how the panel explains
    // that failure.
    const { accelerator, wanted } = this.setupRequirements()
    const models = wanted.length ? await this.listLocalModels() : []
    const steps: SetupStep[] = []
    if (accelerator) {
      const status = this.acceleratorStatus(accelerator)
      steps.push({ id: 'embedding', label: 'Embedding model', state: status.status === 'ready' ? 'ready' : 'error',
        progress: status.progress, detail: status.message, ...(status.status === 'error' && { manualRepair: true }) })
    }
    for (const { id, label, modelId, kind } of wanted) {
      const model = models.find(entry => entry.id === modelId && entry.kind === kind)
      if (!model) {
        steps.push({ id, label, state: 'error', progress: 0, unregistered: true,
          detail: `Select a registered model in Settings. Missing model ${modelId}` })
        continue
      }
      const state = model.status === 'ready'
        ? 'ready'
        : model.status === 'downloading' || model.status === 'validating' ? 'downloading'
          : model?.status === 'error' || model?.status === 'unhealthy' ? 'error' : 'pending'
      steps.push({ id, label, state, progress: Math.round(model?.progress ?? 0), detail: model?.message ?? modelId })
    }
    // OCR is part of a complete install: without it scanned PDFs cannot be
    // indexed, so onboarding stays incomplete until the managed pipeline is
    // detected (or the operator intentionally accepts text-only behaviour).
    const ocr = this.getOcrStatus()
    const install = this.ocr3Installer.status()
    steps.push({
      id: 'ocr',
      label: 'OCR pipeline (OvisOCR3)',
      ...(!this.ocr3Installer.supported ? { optional: true } : {}),
      state: ocr.status === 'ready' ? 'ready' : ocr.status === 'error' ? 'error' : ocr.status === 'downloading' ? 'downloading' : 'pending',
      progress: ocr.status === 'ready' ? 100 : ocr.progress,
      detail: ocr.status === 'ready'
        ? (install.managed ? 'detected (managed install)' : 'detected (legacy install)')
        : (ocr.message || 'install the managed OvisOCR3 pipeline'),
    })
    return { ready: steps.every(step => step.optional || step.state === 'ready'), steps }
  }

  /**
   * Start everything a fresh install needs: configured local embedding and
   * reranker weights and the managed OCR pipeline. Long downloads continue in
   * the background; callers poll `setupStatus()` for progress.
   */
  async ensureSetup(): Promise<{ started: string[]; ready: boolean }> {
    this.assertProcessingActive()
    const { wanted } = this.setupRequirements()
    const models = wanted.length ? await this.listLocalModels() : []
    this.assertProcessingActive()
    const started: string[] = []
    for (const { id: kind, modelId: id, kind: type } of wanted) {
      const model = models.find(entry => entry.id === id && entry.kind === type)
      if (!model || !needsDownload(model)) continue
      started.push(kind)
      void this.downloadLocalModel(id).catch(error => {
        this.ctx.logger.warn(`knowledge: ${kind} model download failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
    if (await this.ensureOcrSetup()) started.push('ocr')
    const status = await this.setupStatus()
    return { started, ready: status.ready }
  }

  private async ensureOcrSetup(): Promise<boolean> {
    if (!this.ocr3Installer.supported || this.ocr3Installer.running || this.getOcrStatus().status === 'ready') return false
    try {
      await this.startOcrInstall()
      return true
    } catch (error) {
      this.ctx.logger.warn(`knowledge: could not start the OCR install: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  async downloadLocalModel(id: string): Promise<LocalModelSummary> {
    this.assertProcessingActive()
    return this.useModelCache(() => downloadLocalModel(id, AbortSignal.any([this.shutdown.signal, this.processingGate.signal])))
  }

  async registerCustomLocalReranker(id: string): Promise<LocalModelSummary> {
    this.assertProcessingActive()
    return this.useModelCache(() => registerCustomLocalReranker(id, AbortSignal.any([this.shutdown.signal, this.processingGate.signal])))
  }

  async selfTestLocalModel(id: string): Promise<LocalModelSummary> {
    this.assertProcessingActive()
    return this.useModelCache(() => selfTestLocalModel(id, AbortSignal.any([this.shutdown.signal, this.processingGate.signal])))
  }

  cancelLocalModel(id: string): Promise<LocalModelSummary> {
    return this.useModelCache(() => cancelLocalModelDownload(id))
  }

  async deleteLocalModel(id: string): Promise<LocalModelSummary> {
    this.assertCacheAvailable()
    const root = join(localModelCacheDir(), id)
    const summary = await this.useModelCache(() => deleteLocalModel(id))
    this.cpuBindings.delete(root)
    return summary
  }

  // ── local OCR (scanned-PDF recognition, Cherry's local-document posture) ──

  /**
   * Legacy-shaped OCR status used by onboarding and the generic settings
   * summary. It now reflects the managed installer's live state so a running
   * install is visible wherever readiness is reported.
   */
  getOcrStatus(): OcrModelStatus {
    const install = this.ocr3Installer.status()
    if (install.state === 'ready') return { status: 'ready', progress: 100, message: install.message }
    if (install.state === 'error') return { status: 'error', progress: install.progress, message: install.message }
    if (install.state === 'idle') return { status: 'idle', progress: 0, message: install.message }
    return { status: 'downloading', progress: install.progress, message: install.message }
  }

  /** Managed OvisOCR3 install status (`GET /knowledge/ocr/install-status`). */
  getOcrInstallStatus(): OcrInstallStatus {
    return this.ocr3Installer.status()
  }

  /** Start the managed install in the background (409 while running/ready). */
  async startOcrInstall(): Promise<OcrInstallStatus> {
    return this.processingGate.change(async () => {
      this.assertProcessingActive()
      return this.ocr3Installer.install()
    })
  }

  cancelOcrInstall(): OcrInstallStatus {
    return this.ocr3Installer.cancel()
  }

  /** Remove only the managed install; the legacy install is never touched. */
  async removeOcrInstall(expected: OcrRemovalTarget): Promise<{ removed: boolean; root: string }> {
    return this.processingGate.change(() => this.ocr3Installer.remove(expected))
  }

  async downloadOcr(): Promise<OcrModelStatus> {
    this.assertProcessingActive()
    throw new OcrInstallError('ocr_managed', 'Use the managed OvisOCR3 installer in the Knowledge settings.')
  }

  async deleteOcr(): Promise<{ deleted: true }> {
    throw new OcrInstallError('ocr_managed', 'Use the managed OvisOCR3 installer to remove its own release.')
  }

  // ── Ollama model management (pull + installed list for the settings page) ──

  listOllamaModels(baseUrl: string): Promise<Array<{ name: string; size?: number }>> {
    return listOllamaModelsHelper(baseUrl)
  }

  deleteOllamaModel(model: string, baseUrl: string): Promise<void> {
    return deleteOllamaModelHelper(model, baseUrl)
  }

  private readonly pullTasks = new Set<Promise<void>>()

  startOllamaPull(model: string, baseUrl: string): ReturnType<typeof startOllamaPullHelper> {
    this.assertProcessingActive()
    const result = startOllamaPullHelper(model, baseUrl)
    const { task } = result
    this.pullTasks.add(task)
    const clear = () => { this.pullTasks.delete(task) }
    void task.then(clear, clear)
    return result
  }

  async pullOllamaModel(model: string, baseUrl: string): Promise<void> {
    return this.startOllamaPull(model, baseUrl).task
  }

  cancelOllamaPull(model: string, jobId?: string): void {
    cancelOllamaPullHelper(model, jobId)
  }

  getOllamaPullStatus(model: string, jobId?: string): OllamaPullStatus {
    return getOllamaPullStatusHelper(model, jobId)
  }

  /** In-flight pulls (the panel restores its progress cards from this on open). */
  activeOllamaPulls(): ReturnType<typeof activeOllamaPullsHelper> {
    return activeOllamaPullsHelper()
  }

  /** Resolve and create the directory only when the settings page opens it. */
  async prepareLocalModelCacheDirectory(path?: string): Promise<{ path: string }> {
    const requested = path?.trim()
    const target = requested ? resolve(expandHomePath(requested)) : localModelCacheDir()
    await mkdir(target, { recursive: true })
    return { path: target }
  }

  readonly maintenance = new MaintenanceReceipts()
  private movingModels = false
  private cacheUsers = 0

  private selectModelCache(directory: string | undefined): void {
    const before = localModelCacheDir()
    setLocalModelCacheDir(directory)
    if (before !== localModelCacheDir()) resetRerankCacheStatus()
  }

  // Reserve the cache synchronously, including the time spent looking up
  // model descriptors before the worker publishes its first progress event.
  private async useModelCache<T>(operation: () => Promise<T>): Promise<T> {
    this.assertCacheAvailable()
    this.cacheUsers++
    try { return await operation() }
    finally { this.cacheUsers-- }
  }

  private async changeModelCache<T>(operation: () => Promise<T>): Promise<T> {
    this.assertCacheAvailable()
    if (this.cacheUsers || hasActiveLocalModelDownload() || hasActiveLocalRerankDownload()) {
      throw new ConflictError('Wait for model downloads and validation to finish before changing the cache', 'cache_busy')
    }
    this.movingModels = true
    try { return await operation() }
    finally { this.movingModels = false }
  }

  private assertCacheAvailable(): void {
    if (this.movingModels) throw new ConflictError('Local model cache migration in progress', 'cache_busy')
  }

  async migrateLocalModels(to: string): Promise<{ moved: number; from: string; to: string; samePath?: boolean }> {
    return this.processingGate.change(() => this.changeModelCache(() => this.moveModelCache(to)))
  }

  private async moveModelCache(to: string): Promise<{ moved: number; from: string; to: string; samePath?: boolean }> {
    const store = this.requireStore()
    const target = resolveModelCacheDir(to)
    const from = localModelCacheDir()
    // Windows paths are case-insensitive: `C:\Users\...` vs `c:\users\...`
    // are the same directory and must not run a migration against itself.
    const samePath = process.platform === 'win32'
      ? from.toLowerCase() === target.toLowerCase()
      : from === target
    const configured = to.trim() ? target : ''
    const switchCache = async () => {
      await store.setConfigOverrides({ localModelCacheDir: configured })
      this.selectModelCache(configured)
    }
    if (samePath) {
      if (this.getConfig().localModelCacheDir !== configured) await switchCache()
      return { moved: 0, from, to: target, samePath: true }
    }
    const managedRoot = (await this.mineruDeployment.status()).root
    if (managedRoot) {
      const inside = (parent: string, child: string) => {
        const rel = relative(parent, child)
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
      }
      if (inside(from, managedRoot) || inside(target, managedRoot) || inside(managedRoot, from) || inside(managedRoot, target)) {
        throw new ConflictError('Keep the managed MinerU folder separate from both cache locations.', 'cache_overlap')
      }
    }
    // A download in flight writes into the current cache directory; moving
    // its half-written files out from under the worker would corrupt the
    // model. Refuse instead of silently breaking the download.
    if (hasActiveLocalModelDownload() || hasActiveLocalRerankDownload() || this.indexing.size > 0) {
      throw new ConflictError('Wait for local model and indexing work to finish', 'cache_busy')
    }
    // Release loaded models (up to ~600MB each) and the OCR worker BEFORE
    // touching the files, and wait for the worker threads to actually exit:
    // onnxruntime keeps model files mmap'd, and a Windows file lock makes
    // both the rename and the copy+delete fallback fail.
    await disposeLocalModelWorker()
    await disposeLocalRerankProcess()
    await disposeOcrWorker()
    const moved = await migrateModelFiles(from, target, async () => {
      if (hasActiveLocalModelDownload() || hasActiveLocalRerankDownload() || this.indexing.size) {
        throw new ConflictError('Wait for local model and indexing work to finish', 'cache_busy')
      }
      // Readiness markers can be stale or missing. Verify the destination
      // with the same artifact digest that search uses for published vectors,
      // while the staged copy can still be rolled back.
      if (this.rebuildingBases.size) throw new ConflictError('Wait for the base rebuild to finish before moving model files')
      for (const base of store.listBases()) {
        const config = this.getConfigFor(base.id)
        if (config.embeddingProvider !== 'local') continue
        const candidate = await this.prepareEncoder({ ...config, localModelCacheDir: configured }, false, this.shutdown.signal)
        this.assertPublishedEncoder(base, config.embeddingModel, candidate)
      }
      if (this.indexing.size || this.rebuildingBases.size) throw new ConflictError('Indexing started while checking the model cache')
      await switchCache()
    }, message => this.warn(message))
    return { moved, from, to: target }
  }

  getDocumentHeader(documentId: string): DocumentHeader {
    const doc = documentHeaderById(this.requireStore(), documentId)
    if (!doc) throw new NotFoundError(`document not found: ${documentId}`)
    return doc
  }

  listChunks(documentId: string, limit?: number, offset?: number, chunkId?: string, includeEmbeddings = true): KnowledgeChunk[] {
    if (chunkId !== undefined) {
      const chunk = this.requireStore().getChunk(chunkId, includeEmbeddings)
      return chunk?.docId === documentId ? [chunk] : []
    }
    // Bounded SQL read (LIMIT/OFFSET) on the SQLite-backed store.
    const start = clampInt(offset ?? 0, 0, Number.MAX_SAFE_INTEGER, 0)
    const count = limit === undefined ? undefined : clampInt(limit, 0, Number.MAX_SAFE_INTEGER, 0)
    return this.requireStore().listChunksByDoc(documentId, count, start, includeEmbeddings)
  }

  /** Chunk numbers identify passages even when an earlier index row is missing. */
  chunkAtIndex(documentId: string, index: number): KnowledgeChunk | undefined {
    return this.requireStore().listChunksByIndexRange(documentId, index, index, false)[0]
  }

  /** Read a bounded ordered context window around one current chunk anchor. */
  getDocumentContext(
    documentId: string,
    options: {
      anchorChunkId?: string
      anchorIndex?: number
      before?: number
      after?: number
      maxTokens?: number
      focus?: string
      crossHeading?: boolean
    },
  ): {
    id: string
    baseId: string
    title: string
    sourceType: DocumentSourceType
    charCount: number
    chunkCount: number
    contextWindow: ContextWindow
  } {
    const hasChunkId = options.anchorChunkId !== undefined
    const hasIndex = options.anchorIndex !== undefined
    if (hasChunkId === hasIndex) throw new Error('provide exactly one of anchorChunkId or anchorIndex')
    if (options.focus !== undefined && options.focus.length > 500) throw new Error('focus must not exceed 500 characters')
    const store = this.requireStore()
    const doc = documentHeaderById(store, documentId)
    if (doc === undefined) throw new Error(`document not found: ${documentId}`)
    let anchor: KnowledgeChunk | undefined
    if (options.anchorChunkId !== undefined) {
      anchor = store.getChunk(options.anchorChunkId, false)
      if (anchor === undefined) throw new Error('anchor chunk is stale or no longer exists; run knowledge_search again')
    } else {
      const requestedIndex = options.anchorIndex!
      if (!Number.isSafeInteger(requestedIndex) || requestedIndex < 0) {
        throw new Error('anchorIndex is outside this document')
      }
      anchor = this.chunkAtIndex(documentId, requestedIndex)
      if (anchor === undefined) throw new Error('anchorIndex is outside this document')
    }
    if (anchor.docId !== documentId || anchor.baseId !== doc.baseId) {
      throw new Error('anchor chunk does not belong to the requested document')
    }
    const before = clampInt(options.before ?? 2, 0, 10, 2)
    const after = clampInt(options.after ?? 2, 0, 10, 2)
    const maxTokens = clampInt(options.maxTokens ?? 1600, 128, 4096, 1600)
    const chunks = store.listChunksByIndexRange(documentId, anchor.index - before, anchor.index + after, false)
    const contextWindow = composeContextWindow(chunks, anchor, {
      before,
      after,
      maxTokens,
      focus: options.focus,
      crossHeading: options.crossHeading === true,
      indexBounds: store.chunkIndexBounds(documentId),
    })
    return {
      id: doc.id,
      baseId: doc.baseId,
      title: doc.title,
      sourceType: doc.sourceType,
      charCount: doc.charCount,
      chunkCount: doc.chunkCount,
      contextWindow,
    }
  }

  getDocument(id: string, opts?: { includeChunks?: boolean; rawTextLimit?: number; chunkLimit?: number; includeEmbeddings?: boolean }): DocumentDetail {
    const store = this.requireStore()
    const doc = store.getDocument(id)
    if (doc === undefined) throw new Error(`document not found: ${id}`)
    const rawText = doc.rawText
    const rawTextLimit = clampRawTextLimit(opts?.rawTextLimit)
    const truncated = rawText !== undefined && rawTextLimit !== undefined && rawText.length > rawTextLimit
    return {
      id: doc.id,
      baseId: doc.baseId,
      title: doc.title,
      sourceType: doc.sourceType,
      ...(doc.fileName !== undefined ? { fileName: doc.fileName } : {}),
      ...(doc.url !== undefined ? { url: doc.url } : {}),
      ...(doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath } : {}),
      ...(doc.acl !== undefined ? { acl: doc.acl } : {}),
      ...(doc.rawFilePath !== undefined ? { rawFilePath: doc.rawFilePath } : {}),
      ...(doc.externalOriginal ? { externalOriginal: true } : {}),
      ...(doc.syncIntervalMinutes !== undefined ? { syncIntervalMinutes: doc.syncIntervalMinutes } : {}),
      ...(doc.lastDirectorySync !== undefined ? { lastDirectorySync: doc.lastDirectorySync } : {}),
      ...(doc.processing !== undefined ? { processing: doc.processing } : {}),
      rawText: truncated ? rawText.slice(0, snapSliceEnd(rawText, rawTextLimit)) : rawText,
      ...(truncated ? { rawTextTruncated: true } : {}),
      charCount: doc.charCount,
      ...(doc.tokenCount !== undefined ? { tokenCount: doc.tokenCount } : {}),
      chunkCount: doc.chunkCount,
      createdAt: doc.createdAt,
      ...(opts?.includeChunks === false ? {} : { chunks: store.listChunksByDoc(id, opts?.chunkLimit, 0, opts?.includeEmbeddings) }),
    }
  }

  /** Share bytes and the page count through the last render using them.
   * Keep up to two small recent PDFs for the next viewport request. */
  private withCitationPdf<R>(id: string, revision: string, signal: AbortSignal | undefined,
    use: (source: { bytes: Uint8Array; pageCount: number } | 'count_failed' | undefined) => R | Promise<R>): Promise<R> {
    const key = id + ':' + revision
    const prune = () => pruneBoundedCache(this.recentCitationSources, entry => entry.bytes.byteLength,
      { maxEntries: 2, maxBytes: 32 * 1024 * 1024, ttlMs: 20_000 })
    return this.citationSources.with(key, signal, async owner => {
      const releaseSlot = await this.rawReadSlots.acquire(1, owner)
      let releaseBytes: (() => void) | undefined
      const release = () => { releaseBytes?.(); releaseSlot() }
      try {
        owner.throwIfAborted()
        this.assertCitationRevision(id, revision)
        prune()
        const store = this.requireStore(), header = documentHeaderById(store, id)
        const cached = header?.externalOriginal ? undefined : this.recentCitationSources.get(key)
        if (cached) { cached.at = Date.now(); return { value: cached, release } }
        const prefix = header?.rawFilePath && store.raw ? await store.raw.prefix(header.rawFilePath, owner) : undefined
        const size = header?.externalOriginal ? header.fileSize : prefix && isPdfBytes(prefix.bytes) ? prefix.size : undefined
        if (!size || size > this.citationReadBytes.limit) return { value: undefined, release }
        releaseBytes = await this.citationReadBytes.acquire(size, owner)
        this.assertCitationRevision(id, revision)
        const raw = await this.getRawFile(id, owner, size).catch(error => {
          // A missing mount must not block the indexed transcript. Continue
          // to reject a changed publication, even for a non-PDF file.
          if (!header?.externalOriginal || !(error instanceof ConflictError) || error instanceof DocumentChangedError
            || !header.fileName || !extensionOf(header.fileName) || extensionOf(header.fileName) === 'pdf'
            || header.mimeType?.split(';')[0]?.trim().toLowerCase() === 'application/pdf') throw error
          this.assertCitationRevision(id, revision)
          return undefined
        })
        owner.throwIfAborted()
        if (!raw || !isPdfBytes(raw.bytes)) return { value: undefined, release }
        let pageCount: number
        raw.bytes = sharePdfBytes(raw.bytes)
        try {
          pageCount = await pdfPageCount(raw.bytes, owner, this.pdfViewWorkers)
        } catch {
          owner.throwIfAborted()
          return { value: 'count_failed' as const, release }
        }
        owner.throwIfAborted()
        this.assertCitationRevision(id, revision)
        const source = { at: Date.now(), bytes: raw.bytes, pageCount }
        if (!header?.externalOriginal && source.bytes.byteLength <= 32 * 1024 * 1024) { this.recentCitationSources.set(key, source); prune() }
        return { value: source, release }
      } catch (error) { release(); throw error }
    }, use)
  }

  /** The viewer walks neighboring windows of one immutable publication.
   * Limit the combined source strings independently of the document-row LRU. */
  private async storedText(doc: KnowledgeDocument, signal?: AbortSignal): Promise<PassageText> {
    if (doc.rawText !== undefined) return { text: doc.rawText }
    if (doc.processing) {
      const parsed = await this.artifacts.load(doc.baseId, doc.id, doc.processing, signal).catch(() => undefined)
      signal?.throwIfAborted()
      if (parsed && (!doc.contentHash || sha256(parsed.text) === doc.contentHash)) return { text: parsed.text }
    }
    return passageText(this.requireStore().listChunksByDoc(doc.id, undefined, 0, false), doc.contentHash)
  }

  private async rebuildText(doc: KnowledgeDocument, allowMissing = false): Promise<string> {
    const source = await this.storedText(doc)
    // Only a failed source reparse can use an empty result to report the
    // original processor diagnostics. Never publish an unverified projection.
    if (source.approximate && !(allowMissing && !source.text.trim())) throw new Error('Only saved passages are available. Restore the original or its matching parsed artifact to rebuild this document.')
    return source.text
  }

  private async citationTextSource(header: DocumentHeader, signal?: AbortSignal): Promise<PassageText & { revision: string }> {
    const store = this.requireStore()
    const prune = () => pruneBoundedCache(this.citationTextSources, entry => entry.text.length * 2 + 256,
      { maxEntries: 8, maxBytes: 256 * 1024 * 1024, ttlMs: 120_000 })
    prune()
    const prior = this.citationTextSources.get(header.id)
    if (prior && (prior.header === header || (header.contentHash && samePublication(prior.header, header)))) {
      prior.at = Date.now()
      return prior
    }
    const doc = store.getDocument(header.id)
    if (!doc) throw new NotFoundError('document not found')
    const source = await this.storedText(doc, signal)
    signal?.throwIfAborted()
    const current = documentHeaderById(store, doc.id)
    if (!current || !samePublication(doc, current)) throw new ConflictError('This source changed. Reload the citation.')
    const published = documentRevision(doc)
    const revision = doc.rawText === undefined
      ? sha256(JSON.stringify([published, source.approximate === true, sha256(source.text)])) : published
    const entry = { at: Date.now(), header: current, ...source, revision }
    this.citationTextSources.set(doc.id, entry)
    prune()
    return entry
  }

  private citationHeaderRevision(header: DocumentHeader): string {
    if (!header.contentHash && header.hasRawText) {
      const prior = this.citationTextSources.get(header.id)
      if (prior?.header === header) return prior.revision
      return documentRevision(this.requireStore().getDocument(header.id) ?? header)
    }
    return documentRevision(header)
  }

  async getCitationText(documentId: string, options: {
    page?: number; chunkId?: string; quote?: string; quoteHint?: string; excerpt?: string; quoteOnly?: boolean; before?: number; after?: number; revision?: string
  }, signal?: AbortSignal): Promise<CitationTextWindow> {
    signal?.throwIfAborted()
    this.citationBackfill.foreground()
    const store = this.requireStore()
    const doc = documentHeaderById(store, documentId)
    if (!doc) throw new NotFoundError('document not found')
    const { text: source, revision, approximate } = await this.citationTextSource(doc, signal)
    signal?.throwIfAborted()
    const { before, after, chunkId } = options
    const adjacent = before !== undefined || after !== undefined
    const offset = before ?? after
    // An initial switch from the original PDF carries its publication token.
    // Subsequent offsets belong exclusively to the returned text projection.
    if (options.revision !== revision && (adjacent || (options.revision !== undefined
      && options.revision !== this.citationHeaderRevision(doc)))) {
      throw new ConflictError('This source changed. Reload the citation.')
    }
    if (offset !== undefined && (offset > source.length || offset !== citationSliceEnd(source, offset))) {
      throw new ConflictError('This text window is no longer available. Reload the citation.')
    }
    const chunk = !adjacent && chunkId ? store.getChunk(chunkId, false) : undefined
    const loadProjection = async () => {
      if (!doc.processing) return undefined
      const parsed = await this.artifacts.load(doc.baseId, doc.id, doc.processing, signal).catch(() => undefined)
      signal?.throwIfAborted()
      const current = documentHeaderById(store, documentId)
      if (!current || !samePublication(doc, current)) throw new ConflictError('This source changed. Reload the citation.')
      return parsed
    }
    let projection: ReturnType<typeof loadProjection> | undefined
    const getProjection = () => projection ??= loadProjection()
    const currentPassage = chunk?.docId === doc.id && matchesCitationRevision(doc, chunk)
    const { focus, pageOffset: targetOffset } = locateTextTarget({
      source, fileName: doc.fileName, options,
      chunk: currentPassage ? chunk : undefined,
      allowUnanchored: !adjacent && chunkId === undefined,
      preceding: index => store.precedingChunkTexts(documentId, index),
      separator: () => this.getConfigFor(doc.baseId).chunkSeparator,
      projection: currentPassage && chunk.sourceSpans?.length && doc.processing && chunk.processingRevision === doc.processing.revision
        ? { parsed: await getProjection(), revision: doc.processing.revision } : undefined,
    })
    let pageOffset = targetOffset
    // An ambiguous quote still has a usable page. Navigate without marking
    // text, but never treat a missing or superseded chunk as a page citation.
    if (!focus && pageOffset === undefined && !adjacent && (chunkId === undefined || currentPassage) && options.page !== undefined) {
      const parsed = await getProjection()
      if (parsed?.text === source) {
        const block = parsed.blocks.find(item => item.pageIndex === options.page && item.text.trim())
        if (block && block.textStart >= 0 && source.slice(block.textStart, block.textEnd) === block.text
          && citationSliceEnd(source, block.textStart) === block.textStart) pageOffset = block.textStart
      }
    }
    const key = documentId + ':' + revision
    const index = this.citationLines.get(key) ?? new CitationLineIndex()
    this.citationLines.delete(key)
    this.citationLines.set(key, index)
    if (this.citationLines.size > 64) this.citationLines.delete(this.citationLines.keys().next().value!)
    const title = doc.fileName ?? doc.title
    return {
      ...citationTextWindow(source, revision, title, { before, after: after ?? pageOffset, focus }, index),
      ...(pageOffset !== undefined && { pageOffset }),
      publication: documentRevision(doc),
      ...(doc.sourceType === 'url' && { isWeb: true, webUrl: publicWebLink(doc) }),
      format: doc.sourceType === 'url' ? 'markdown' : citationFormat(title, doc.processing?.provider, doc.mimeType),
      ...(approximate && { approximate }),
    }
  }

  private assertCitationRevision(documentId: string, revision: string): void {
    const current = documentHeaderById(this.requireStore(), documentId)
    if (current === undefined) throw new NotFoundError('document not found')
    if (this.citationHeaderRevision(current) !== revision) throw new ConflictError('This source changed. Reload the citation.')
  }

  async getDocumentPageImage(documentId: string, pageIndex: number, expectedRevision?: string, signal?: AbortSignal): Promise<PdfPageImage | undefined> {
    this.citationBackfill.foreground()
    return this.renderCitationPage(documentId, pageIndex, expectedRevision, signal)
  }

  private async renderCitationPage(documentId: string, pageIndex: number, expectedRevision?: string, signal?: AbortSignal): Promise<PdfPageImage | undefined> {
    const document = documentHeaderById(this.requireStore(), documentId)
    if (document === undefined) return undefined
    const revision = this.citationHeaderRevision(document)
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new ConflictError('This source changed. Reload the citation.')
    // Revisiting a page must not read or parse the PDF again. The requested
    // index is safe to use as a fast key; an out-of-range page simply misses.
    const earlyKey = `${documentId}:${revision}:${pageIndex}`
    signal?.throwIfAborted()
    this.pruneCitationImages()
    const early = document.externalOriginal ? undefined : this.citationPageImages.get(earlyKey)
    if (early !== undefined) { early.at = Date.now(); return early.image }
    const image = await this.citationImagePending.run(earlyKey, signal, async owner =>
      this.withCitationPdf(documentId, revision, owner, async source => {
        if (source === 'count_failed') throw new PdfViewBusyError()
        if (!source || source.pageCount > MAX_CITATION_PAGE_INDEX + 1 || !validPageIndex(pageIndex, source.pageCount)) return undefined
        let page: PdfPageImage
        try { page = await renderPdfPage(source.bytes, pageIndex, owner, this.pdfViewWorkers) } catch (error) {
          owner.throwIfAborted()
          if (error instanceof PdfViewBusyError || (error instanceof Error && error.name === 'TimeoutError')) throw error
          this.ctx.logger.warn(`knowledge: page render failed for ${documentId} page ${pageIndex}: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        }
        owner.throwIfAborted()
        this.assertCitationRevision(documentId, revision)
        if (!document.externalOriginal) this.citationPageImages.set(earlyKey, { at: Date.now(), image: page })
        this.pruneCitationImages()
        return page
      }))
    this.assertCitationRevision(documentId, revision)
    return image
  }

  /** Opt-in HTML and URL views. A normal citation lookup never refreshes a URL. */
  async getCitationOriginal(documentId: string, signal?: AbortSignal) {
    const document = this.getDocumentHeader(documentId)
    if (document.sourceType !== 'url' && !/\.html?$/i.test(document.fileName ?? '')) return undefined
    const revision = this.citationHeaderRevision(document)
    const base = { kind: 'original' as const, page: 0, pageCount: 0, width: 0, height: 0, boxes: [],
      revision, publication: documentRevision(document) }
    if (document.sourceType !== 'url') return { ...base, original: { kind: 'html-file' } satisfies CitationOriginal }
    const webUrl = publicWebLink(document)
    const active = signal ? AbortSignal.any([this.shutdown.signal, signal]) : this.shutdown.signal
    const release = await this.downloadSlots.acquire(1, active)
    try {
      const source = document.url ? await fetchUrlSource(document.url, active)
        .then(page => page.format === 'html' ? { ...page, text: webReadingCopy(page.text) } : page)
        .catch(() => undefined) : undefined
      active.throwIfAborted()
      this.assertCitationRevision(documentId, revision)
      return { ...base, original: { kind: 'web', webUrl, ...source } satisfies CitationOriginal }
    } finally { release() }
  }

  /**
   * Locate the cited chunk on a PDF page. Returns normalized text-line boxes
   * for the client overlay, or an honest scan/no-match state. Text extraction
   * and matching happen only when a citation is opened.
   */
  async getCitationView(documentId: string, chunkId?: string, pageIndex?: number, exactQuote?: string, signal?: AbortSignal, pageHint?: number, quoteHint?: string, excerpt?: string, quoteOnly = false): Promise<{
    kind: 'pdf' | 'scan' | 'no-match' | 'unsupported'
    page: number
    pageCount: number
    width: number
    height: number
    boxes: readonly CitationRect[]
    reason?: string
    imageUrl?: string
    revision?: string
    publication?: string
    source?: 'text' | 'ocr'
    retryable?: boolean
  }> {
    this.citationBackfill.foreground()
    const document = documentHeaderById(this.requireStore(), documentId)
    if (document === undefined) throw new Error(`document not found: ${documentId}`)
    const chunk = chunkId === undefined ? undefined : this.requireStore().getChunk(chunkId, false)
    const chunkText = chunk !== undefined && chunk.docId === documentId ? chunk.text : undefined
    // The chat links carry the exact sentence that was quoted when the client
    // can recover it. Matching that sentence is far more precise than matching
    // the page-sized chunk that also contains unrelated table rows.
    const quote = citationQuote(chunkText, exactQuote, quoteHint, excerpt)
    const explicit = !!quote?.trim()
    const wanted = explicit ? quote!.trim() : chunkText
    const staleMapping = chunk?.docId === documentId && !matchesCitationRevision(document, chunk)
    const spans = chunk?.docId === documentId && !staleMapping ? chunk.sourceSpans ?? [] : []
    const range = explicit && wanted && chunkText ? locateCitationText(chunkText, chunkText, () => [], wanted) : undefined
    const relevant = range ? spans.filter(span => span.chunkStart < range.end && span.chunkEnd > range.start) : []
    const anchored = explicit ? relevant : spans
    const spanPage = anchored.find(span => span.pageIndex !== undefined)?.pageIndex
    const evidence = (page: number): CitationEvidence => ({
      explicit, context: chunkText, regions: anchored.flatMap(span => span.pageIndex === page && span.bbox ? [span.bbox] : []),
    })
    const initialPage = pageIndex ?? spanPage ?? pageHint ?? 0
    const revision = this.citationHeaderRevision(document)
    return this.withCitationPdf<Awaited<ReturnType<KnowledgeService['getCitationView']>>>(documentId, revision, signal, async raw => {
      if (raw === 'count_failed') {
        return { kind: 'unsupported', page: 0, pageCount: 0, width: 0, height: 0, boxes: [], retryable: true,
          reason: citationReasons.citationCount }
      }
      if (!raw) {
        return {
          kind: 'unsupported', page: 0, pageCount: 0, width: 0, height: 0, boxes: [],
          ...(extensionOf(document.fileName ?? '') === 'pdf' || document.mimeType?.split(';')[0]?.trim().toLowerCase() === 'application/pdf'
            ? { reason: citationReasons.citationUnsupported }
            : {}),
        }
      }
      this.assertCitationRevision(documentId, revision)
      if (raw.pageCount > MAX_CITATION_PAGE_INDEX + 1) {
        return {
          kind: 'unsupported', page: 0, pageCount: 0, width: 0, height: 0, boxes: [],
          reason: citationReasons.citationLimit,
        }
      }
      const loadMany = async (pages: readonly number[], subscriber = signal): Promise<Array<(PdfPageText & { pageCount: number }) | undefined>> => {
        subscriber?.throwIfAborted()
        const keyOf = (page: number): string => `${documentId}:${revision}:${page}`
        const results = new Array<(PdfPageText & { pageCount: number }) | undefined>(pages.length)
        this.pruneCitationTexts()
        // Loading misses can evict hits, including pages in this batch.
        const missing = new Set<number>()
        for (const [i, page] of pages.entries()) {
          const cached = this.citationPageTexts.get(keyOf(page))
          if (cached) { cached.at = Date.now(); results[i] = cached.page }
          else missing.add(page)
        }
        const unique = [...missing].sort((a, b) => a - b)
        const loaded = unique.length ? await this.citationTextBatches.run(keyOf(unique[0]!) + '/' + unique.join(','), subscriber, async owner => {
          try {
            const values = await readPdfPagesText(raw.bytes, unique, owner, this.pdfViewWorkers)
            owner.throwIfAborted()
            this.assertCitationRevision(documentId, revision)
            unique.forEach((page, i) => {
              const text = values[i]
              if (text) this.citationPageTexts.set(keyOf(page), { at: Date.now(), page: text })
            })
            this.pruneCitationTexts()
            return values
          } catch {
            owner.throwIfAborted()
            this.ctx.logger.warn('knowledge: PDF page text unavailable')
            return unique.map(() => undefined)
          }
        }) : []
        subscriber?.throwIfAborted()
        for (const [i, page] of pages.entries()) {
          if (missing.has(page)) results[i] = loaded[unique.indexOf(page)]
        }
        return results
      }
      if (pageIndex !== undefined && !validPageIndex(pageIndex, raw.pageCount)) {
        throw new NotFoundError('The requested page is outside this PDF.')
      }
      const requested = validPageIndex(initialPage, raw.pageCount) ? initialPage : 0
      const first = (await loadMany([requested]))[0]
      if (first === undefined) {
        return { kind: 'unsupported', page: 0, pageCount: 0, width: 0, height: 0, boxes: [], retryable: true, reason: citationReasons.citationRender }
      }
      if (!validPageIndex(requested, first.pageCount)) throw new NotFoundError('The requested page is outside this PDF.')
      const page = requested
      const show = (index: number, text: PdfPageText, boxes: readonly CitationRect[], reason?: string) => {
        this.assertCitationRevision(documentId, revision)
        return { kind: boxes.length ? 'pdf' as const : 'no-match' as const, page: index,
          pageCount: first.pageCount, width: text.width, height: text.height, boxes, reason, revision, publication: documentRevision(document),
          ...(boxes.length ? { source: 'text' as const } : {}),
          imageUrl: `/knowledge/documents/${encodeURIComponent(documentId)}/page-image?page=${index}&revision=${revision}` }
      }
      if (staleMapping) return show(page, first, [], citationReasons.citationEarlier)
      if (chunkId !== undefined && exactQuote !== undefined && !exactQuote.trim()) return show(page, first, [], citationReasons.citationVerify)
      const navigate = quoteOnly && chunkText && !explicit && !excerpt && !exactQuote?.trim()
      if (chunkId !== undefined && (!chunkText || (quoteOnly && !explicit && !navigate) || (explicit && !range))) {
        return show(page, first, [], citationReasons.citationVerify)
      }
      if (spanPage !== undefined && !validPageIndex(spanPage, raw.pageCount) && pageIndex === undefined) {
        return show(page, first, [], citationReasons.citationBounds)
      }
      if (pageIndex !== undefined && spanPage !== undefined && !anchored.some(span => span.pageIndex === pageIndex)) {
        return show(page, first, [], citationReasons.citationDifferent)
      }
      // A legacy citation without page coordinates still needs the unique
      // page lookup. Navigation alone must not mark the whole passage.
      if (navigate && (pageIndex !== undefined || pageHint !== undefined || spanPage !== undefined || first.pageCount === 1)) {
        return show(page, first, [])
      }
      if (wanted && (chunkText || pageIndex === undefined) && spanPage === undefined && first.pageCount > 1) {
        const release = await this.citationScans.acquire(1, signal)
        let found
        try { found = await legacyCitationPage(first, page, wanted, chunkText ?? wanted, explicit, loadMany, signal) }
        finally { release() }
        return found && (pageIndex === undefined || found.page === pageIndex)
          ? show(found.page, found.text, navigate ? [] : found.boxes)
          : show(page, first, [], citationReasons.citationUnique)
      }
      const match = matchCitation(first, wanted, evidence(page))
      let boxes = match.boxes
      let reason = match.reason
      let source: 'text' | 'ocr' | undefined = match.kind === 'match' ? 'text' : undefined
      // The cross-page case above requires conclusive evidence. A known
      // page can use OCR when the native text is only a header or footer.
      if (!match.ambiguous && match.kind !== 'match' && wanted?.trim()) {
        const ocr = this.processingGate.paused ? undefined : await this.ocrCitationBoxes(documentId, page, revision, wanted, signal, evidence(page))
        if (ocr !== undefined && ocr.boxes.length > 0) {
          boxes = ocr.boxes
          source = 'ocr'
          reason = citationReasons.citationOcr
        } else {
          reason = ocr?.truncated ? citationReasons.citationOcrLimit : ocr?.ambiguous ? citationReasons.citationMultiple : this.processingGate.paused
            ? citationReasons.citationOcrPaused
            : citationReasons.citationScroll
        }
      }
      const finalPage = page === requested ? first : (await loadMany([page]))[0] ?? first
      const result = {
        kind: source === 'ocr' || match.kind === 'scan' ? 'scan' as const : match.kind === 'match' ? 'pdf' as const : 'no-match' as const,
        page,
        pageCount: first.pageCount,
        width: finalPage.width,
        height: finalPage.height,
        boxes,
        ...(reason === undefined ? {} : { reason }),
        ...(source === undefined ? {} : { source }),
        revision, publication: documentRevision(document),
        imageUrl: `/knowledge/documents/${encodeURIComponent(documentId)}/page-image?page=${String(page)}&revision=${revision}`,
      }
      this.assertCitationRevision(documentId, revision)
      return result
    })
  }

  /** Yield to chat and indexing. Native text pages usually need no word OCR.
   * A failed background page is retried on the next sweep or citation click. */
  private backfillCitationPage() {
    if (this.shutdown.signal.aborted || this.processingGate.paused || !this.store) return
    const store = this.store
    const idle = () => !this.processingGate.paused && !this.exporting && !this.activeSearches.size && !this.activeInteractiveAgents.size &&
      !this.indexing.size && !this.activePublications.size && !this.storageTasks.size &&
      ![...this.jobs.values()].some(job => !job.done && !job.cancelled)
    return this.citationBackfill.tick(store, idle,
      id => this.isEnabled() && this.baseVisibleToService(id) && this.resolveInvocationScope().enabled.some(base => base.id === id),
      async (doc, firstPage, signal, advance) => {
        if (!this.documentVisibleToService(doc.id)) return
        const revision = this.citationHeaderRevision(doc)
        return this.withCitationPdf(doc.id, revision, signal, async raw => {
          if (!raw || raw === 'count_failed' || raw.pageCount > MAX_CITATION_PAGE_INDEX + 1 ||
              !validPageIndex(firstPage, raw.pageCount)) return
          // Amortize a remote original read over a short burst. Commit each
          // page separately so a foreground request can preempt immediately.
          const until = performance.now() + 10_000
          const end = Math.min(raw.pageCount, firstPage + 8)
          for (let page = firstPage; page < end; page++) {
            signal.throwIfAborted()
            if (!idle() || !this.documentVisibleToService(doc.id)) return
            // A corrupt page must not prevent later pages from being prepared.
            const [native] = await readPdfPagesText(raw.bytes, [page], signal, this.pdfViewWorkers).catch(() => [])
            signal.throwIfAborted()
            this.assertCitationRevision(doc.id, revision)
            if (!idle()) return
            const sample = store.citationSample?.(doc.id, page) ?? ''
            const plain = native?.text.replace(/\s+/gu, ' ').trim() ?? ''
            // A scan can contain a native page number or a running header.
            const nativeText = plain.length >= 80 && (!sample || plain.includes(sample.replace(/\s+/gu, ' ').trim().slice(0, 60)))
            const failed = !nativeText && !await this.ocrCitationBoxes(doc.id, page, revision, sample || doc.title, signal)
            // Avoid scheduling every scan for retry when the engine is offline.
            if (failed && !await this.citationRuntime.available(signal)) return
            if (!advance(raw.pageCount, failed) || performance.now() >= until) return
          }
        })
      }, this.processingGate.signal)
  }

  /** Persist raw word positions, never a reader's quote or their selection. */
  private async ocrCitationBoxes(
    documentId: string,
    page: number,
    revision: string,
    chunkText: string,
    signal?: AbortSignal,
    evidence: CitationEvidence = {},
  ): Promise<{ boxes: readonly CitationRect[]; ambiguous?: boolean; truncated?: boolean; width: number; height: number } | undefined> {
    // Key on the installed selection tesseract will actually run, not on the
    // requested script: a host with only `eng` recognizes both an English and
    // a CJK quote with `eng`, so those requests share one page result. When CJK
    // traineddata is installed the selection differs and the CJK quote gets its
    // own recognition (the selection is included in the returned OcrPage too).
    const epoch = AbortSignal.any([this.processingGate.signal, this.shutdown.signal])
    const demand = signal ? AbortSignal.any([epoch, signal]) : epoch
    let languages: string[]
    try {
      languages = await selectedTesseractLanguages(chunkText, demand, this.citationRuntime)
    } catch (error) {
      if (epoch.aborted) return undefined
      throw error
    }
    signal?.throwIfAborted()
    if (epoch.aborted) return undefined
    this.assertCitationRevision(documentId, revision)
    const store = this.requireStore().citationWords
    const token = store?.generation(documentId)?.token
    const language = languages.join('+')
    const key = `${documentId}:${revision}:${page}:${language}:${token ?? ''}`
    const locate = (words: OcrPage) => {
      let ambiguous = false
      const boxes = matchOcrCitation(words, chunkText, evidence, () => { ambiguous = true })
      return { boxes, ambiguous, truncated: words.truncated, width: words.width, height: words.height }
    }
    this.pruneCitationOcr()
    const cached = this.citationOcr.get(key)
    if (cached !== undefined) {
      cached.at = Date.now()
      return locate(cached.page)
    }
    const saved = token && store?.read(documentId, token, page, language)
    if (saved) {
      this.citationOcr.set(key, { at: Date.now(), page: saved })
      this.pruneCitationOcr()
      return locate(saved)
    }
    const pageResult = await this.citationOcrPending.run(key, signal, async owner => {
      const combined = AbortSignal.any([epoch, owner])
      try {
        if (combined.aborted || !await this.citationRuntime.available(combined)) return undefined
        const image = await this.renderCitationPage(documentId, page, revision, combined)
        if (!image || combined.aborted) return undefined
        const ocr = await ocrPageWords(image.png, chunkText, languages, combined, this.citationRuntime)
        if (!ocr || combined.aborted) return undefined
        this.assertCitationRevision(documentId, revision)
        if (token && store && !store.save(documentId, token, page, language, ocr)) return undefined
        this.citationOcr.set(key, { at: Date.now(), page: ocr })
        this.pruneCitationOcr()
        return ocr
      } catch (error) {
        owner.throwIfAborted()
        if (epoch.aborted) return undefined
        if (error instanceof OcrCapacityError) throw error
        this.ctx.logger.warn(`knowledge: OCR citation boxes failed for ${documentId} page ${page}: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    })
    return !pageResult ? undefined : locate(pageResult)
  }

  private pruneCitationOcr(): void {
    pruneBoundedCache(this.citationOcr, value => value.page.words.length * 96 + 128, {
      maxEntries: 40,
      maxBytes: 8 * 1024 * 1024,
      ttlMs: 10 * 60_000,
    })
  }

  private pruneCitationTexts(): void {
    pruneBoundedCache(this.citationPageTexts, value => value.page.text.length * 2 +
      value.page.lines.reduce((bytes, line) => bytes + 48 + (line.glyphs?.byteLength ?? 0), 0), {
      maxEntries: 60,
      maxBytes: 32 * 1024 * 1024,
      ttlMs: 10 * 60_000,
    })
  }

  private pruneCitationImages(): void {
    pruneBoundedCache(this.citationPageImages, value => value.image.png.byteLength, {
      maxEntries: 24,
      maxBytes: 64 * 1024 * 1024,
      ttlMs: 10 * 60_000,
    })
  }

  /** Drop every cached view of a document (delete or a new revision). */
  private evictCitationCaches(documentId: string): void {
    this.citationTextSources.delete(documentId)
    const prefix = `${documentId}:`
    for (const map of [this.recentCitationSources, this.citationLines, this.citationPageTexts, this.citationPageImages, this.citationOcr]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key)
      }
    }
  }

  private verifiedOriginalText(doc: KnowledgeDocument): Uint8Array | undefined {
    if (!doc.sourceHash || doc.rawText === undefined) return undefined
    const bytes = encodeUtf8(doc.rawText)
    return sha256Bytes(bytes) === doc.sourceHash ? bytes : undefined
  }

  /** Keep resources reserved through socket completion, including slow readers. */
  async openRawDownload(id: string, signal?: AbortSignal, publication?: string) {
    const done = await this.downloadSlots.acquire(1, signal)
    let releaseBytes: (() => void) | undefined, close: (() => Promise<void>) | undefined, retained = false
    const release = async () => { try { await close?.() } finally { releaseBytes?.(); done() } }
    try {
      const store = this.requireStore(), doc = documentHeaderById(store, id)
      if (doc && publication !== undefined && documentRevision(doc) !== publication) throw new DocumentChangedError()
      if (!doc || (!doc.rawFilePath && !doc.externalOriginal)) return undefined
      const size = doc.externalOriginal ? doc.fileSize ?? null : await store.raw?.size(doc.rawFilePath!) ?? null
      const large = !!doc.rawFilePath && !doc.externalOriginal && size !== null && size > 2 * 1024 * 1024 && !!store.raw?.openDownload
      const cost = large ? downloadStreamCost(size!) : size ?? doc.charCount * 5
      const budget = doc.externalOriginal ? this.citationReadBytes : this.downloadBytes
      if (cost > budget.limit || !Number.isSafeInteger(cost) || cost < 0)
        throw new AuthError(413, 'original_too_large', 'The original exceeds the available download buffer')
      releaseBytes = await budget.acquire(Math.max(1, cost), signal)
      signal?.throwIfAborted()
      if (!samePublication(doc, documentHeaderById(store, id))) return undefined
      const { fileName, mimeType } = downloadMetadata(doc)
      if (large) {
        const opened = await store.raw!.openDownload!(doc.rawFilePath!, size!, doc.sourceHash ?? doc.processing?.sourceHash, mimeType ?? 'application/octet-stream', signal)
        if (!opened) return undefined
        close = opened.release
        signal?.throwIfAborted()
        if (!samePublication(doc, documentHeaderById(store, id))) return undefined
        retained = true
        return { ...opened, fileName, mimeType, release }
      }
      const raw = await this.getRawFile(id, signal, size)
      if (!raw || !samePublication(doc, documentHeaderById(store, id))) return undefined
      retained = true
      return { ...raw, release }
    } finally { if (!retained) await release() }
  }

  /** Original source bytes of a file document (for the download route). */
  async getRawFile(id: string, signal?: AbortSignal, expectedSize?: number | null): Promise<{ bytes: Uint8Array; fileName: string; mimeType?: string } | undefined> {
    const store = this.requireStore()
    const doc = documentHeaderById(store, id)
    if (!doc) return undefined
    const { fileName, mimeType } = downloadMetadata(doc)
    if (doc.externalOriginal) {
      // A queued rebuild retains the previous publication until the atomic swap.
      const unpublished = doc.incomplete && doc.reindexPrior !== 'indexed' && doc.reindexPrior !== 'empty'
      if (unpublished || doc.sharePointWithheld || !doc.sourceHash || !doc.fileSize ||
          (expectedSize !== undefined && expectedSize !== doc.fileSize)) return undefined
      const active = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(120_000), ...(signal ? [signal] : [])])
      let bytes: Uint8Array
      try {
        if (doc.sharePointDriveId && doc.sharePointItemId) {
          const drive = store.getBase(doc.baseId)?.config?.sharepoint
          if (drive?.driveId !== doc.sharePointDriveId) return undefined
          const graph = new GraphClient(this.graphConfig())
          const driveId = doc.sharePointDriveId, itemId = doc.sharePointItemId
          const load = () => graph.downloadItem(driveId, itemId, active, doc.fileSize)
          const cap = (this.baseConfig.originalCacheMiB ?? 0) * 1024 * 1024
          if (!doc.sharePointETag || !cap || driveId.startsWith('onedrive:')) bytes = await load()
          else bytes = await this.originalCache.load({
            base: doc.baseId, item: JSON.stringify([driveId, itemId]), revision: doc.sharePointETag,
            digest: doc.sourceHash, bytes: doc.fileSize,
          }, cap, active, async () => {
            const meta = await graph.get<{ id: string; eTag: string; size: number }>(
              '/drives/' + encodeURIComponent(driveId) + '/items/' + encodeURIComponent(itemId) + '?$select=id,eTag,size', active)
            if (meta.id !== itemId || meta.eTag !== doc.sharePointETag || meta.size !== doc.fileSize ||
                !samePublication(doc, documentHeaderById(store, id))) throw new DocumentChangedError(true)
          }, load)
        } else if (doc.sourcePath && !doc.sharePointItemId && !doc.sharePointDriveId) {
          // Both viewer entry points pass a size only after reserving
          // that many bytes. A direct read still uses ordinary admission.
          const snapshot = await readPathSnapshot(doc.sourcePath, active,
            expectedSize === doc.fileSize ? { reserved: expectedSize } : sourceBufferBudget)
          try {
            if (snapshot.sourceHash !== doc.sourceHash) throw new DocumentChangedError(true)
            bytes = snapshot.bytes
          } finally { snapshot.release() }
        } else return undefined
      } catch (error) {
        active.throwIfAborted()
        if (error instanceof DocumentChangedError) throw error
        throw new ConflictError('Original unavailable. Check the source connection and permissions, then sync again.')
      }
      active.throwIfAborted()
      if (bytes.byteLength !== doc.fileSize || sha256Bytes(bytes) !== doc.sourceHash ||
          !samePublication(doc, documentHeaderById(store, id))) throw new DocumentChangedError(true)
      return { bytes, fileName, mimeType }
    }
    if (!doc.rawFilePath) return undefined
    const bytes = expectedSize === null ? null : await store.raw?.read(doc.rawFilePath, signal, expectedSize)
    signal?.throwIfAborted()
    if (!samePublication(doc, documentHeaderById(store, id))) return undefined
    if (bytes !== null && bytes !== undefined) {
      const digest = doc.sourceHash ?? doc.processing?.sourceHash
      if (digest && sha256Bytes(bytes) !== digest) return undefined
      return { bytes, fileName, mimeType }
    }
    if (typeof expectedSize === 'number') return undefined
    const live = store.getDocument(id)
    if (!live || !samePublication(doc, live)) return undefined
    const verified = this.verifiedOriginalText(live)
    const mime = mimeType
    return verified ? { bytes: verified, fileName, mimeType: mime?.startsWith('text/') && !mime.includes(';') ? mime + '; charset=utf-8' : mime } : undefined
  }

  /**
   * Current listener origin used to make citations clickable in chat. A
   * citation must be absolute: DSH's Markdown renderer treats a root-relative
   * link as a local file path. Read defensively so tools that render before the
   * listener bound (or non-web embeddings) degrade to "source unavailable".
   */
  citationOrigin(): string | undefined {
    const external = process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN
    if (external) {
      const url = new URL(external)
      if (url.origin !== external || !(url.protocol === 'https:' || (url.protocol === 'http:' && url.hostname === '127.0.0.1'))) {
        throw new Error('Set a public HTTPS origin without a trailing slash.')
      }
      return external
    }
    try {
      return this.ctx.webServer.getOrigin()
    } catch {
      return undefined
    }
  }

  /**
   * Resolve one search hit to its original uploaded file, page-anchored when
   * the current processing revision still maps the cited span to a PDF page.
   * Returns undefined for text/URL documents (no original upload) and deleted
   * documents, letting the renderer emit a clear unavailable marker.
   */
  citationFor(hit: SearchHit): OriginalSourceCitation | undefined {
    if (this.store === undefined) return undefined
    return originalCitationFor(hit, documentHeaderById(this.store, hit.docId), this.citationOrigin())
  }

  citationPathFor(hit: SearchHit): string | undefined {
    if (!this.store) return undefined
    return originalCitationPathFor(hit, documentHeaderById(this.store, hit.docId))?.href
  }

  /** Read one document's source text as a `[charStart, charEnd)` slice (kb_read read mode). */
  async readDocumentText(id: string, charStart?: number, charEnd?: number, includeReferences = false): Promise<{
    references?: ReadReference[]
    approximate?: true
    id: string
    baseId: string
    title: string
    sourceType: DocumentSourceType
    totalChars: number
    charStart: number
    charEnd: number
    content: string
    truncated: boolean
  }> {
    const store = this.requireStore()
    const doc = store.getDocument(id)
    if (doc === undefined) throw new Error(`document not found: ${id}`)
    const { text, approximate } = await this.storedText(doc)
    if (!samePublication(doc, documentHeaderById(store, id))) throw new ConflictError('The document changed during this read')
    const total = text.length
    const rawStart = clampInt(charStart ?? 0, 0, total, 0)
    const start = snapSliceStart(text, rawStart)
    // Where the caller would have ended without the cap (an omitted charEnd
    // reads to the document end) — Cherry's readConcept slice cap.
    const naturalEnd = clampInt(charEnd ?? total, start, total, total)
    const rawEnd = Math.max(start, Math.min(naturalEnd, start + CONCEPT_READ_MAX_CHARS))
    const end = Math.max(start, snapSliceEnd(text, rawEnd))
    let references: ReadReference[] | undefined
    if (includeReferences && (doc.rawFilePath || doc.externalOriginal) && end > start && !approximate) {
      const parsed = doc.processing && await this.artifacts.load(doc.baseId, id, doc.processing).catch(() => undefined)
      if (!samePublication(doc, documentHeaderById(store, id))) throw new ConflictError('The document changed during this read')
      references = readReferences(store, doc, text, start, end, parsed, this.getConfigFor(doc.baseId).chunkSeparator)
    }
    return {
      ...(references && { references }),
      id: doc.id,
      baseId: doc.baseId,
      title: doc.title,
      sourceType: doc.sourceType,
      totalChars: total, ...(approximate && { approximate }),
      charStart: start,
      charEnd: end,
      content: text.slice(start, end),
      // "There is more to read" — true both when the 20k cap cut the slice
      // short and when the caller stopped before the document end.
      truncated: end < total,
    }
  }

  /** Grep one document's source text for a regular expression (kb_read grep mode). */
  async grepDocument(id: string, pattern: string, maxMatches?: number, ignoreCase = true) {
    const store = this.requireStore()
    const doc = store.getDocument(id)
    if (doc === undefined) throw new Error(`document not found: ${id}`)
    const { text, approximate } = await this.storedText(doc)
    const cap = clampInt(maxMatches ?? 50, 1, 200, 50)
    const scan = await documentGrep(text, pattern, ignoreCase, cap, this.shutdown.signal)
    if (!samePublication(doc, documentHeaderById(store, id))) throw new ConflictError('The document changed during this read')
    return { id: doc.id, baseId: doc.baseId, title: doc.title, ...scan, ...(approximate && { approximate }) }
  }

  // ── statistics ────────────────────────────────────────────────────────────

  stats(baseId?: string, forTools = false): BaseStats {
    const store = this.requireStore()
    // An unknown base must be an explicit error: filtering would answer with a
    // plausible-looking zero summary that hides the caller's mistake.
    if (baseId !== undefined && store.getBase(baseId) === undefined) {
      throw new NotFoundError(`knowledge base not found: ${baseId}`)
    }
    const bases = store.listBases().filter(base => (baseId === undefined || base.id === baseId) && (!forTools || this.baseVisibleToService(base.id)))
    const project = forTools && bases.some(base => this.graphNeedsProjection(base))
    const documents = bases.flatMap(base => {
      const rows = documentHeaders(store, base.id)
      return project ? rows.filter(doc => !graphPublicationPending(base, doc)) : rows
    })
    const charCount = documents.reduce((sum, doc) => sum + doc.charCount, 0)
    const tokenCount = documents.reduce((sum, doc) => sum + (doc.tokenCount ?? 0), 0)
    const chunkStats = store.chunkStats(bases.map(base => base.id), project ? documents.map(doc => doc.id) : undefined)
    const chunklessDocumentCount = project ? documents.filter(doc => doc.sourceType !== 'directory' && !doc.chunkCount).length : store.documentsWithoutChunks(bases.map(base => base.id))
    // Staleness: an embedded chunk is stale when it was produced by a different
    // embedding source than the base's currently resolved configuration.
    let staleChunkCount = 0
    let hasCurrentKey = false
    let encoderIssue: BaseStats['encoderIssue']
    for (const base of bases) {
      const effective = this.getConfigFor(base.id)
      const { key, issue } = this.encoderForStats(effective)
      if (issue && (!encoderIssue || issue === 'changed')) encoderIssue = issue
      if (key === undefined) continue
      hasCurrentKey = true
      for (const entry of chunkStats.embeddingModelCounts) {
        if (entry.baseId === base.id && entry.model !== key) staleChunkCount += entry.count
      }
    }
    return {
      ...(baseId !== undefined ? { baseId } : {}),
      documentCount: documents.length,
      storedDocCount: documents.reduce((sum, doc) => sum + (doc.rawFilePath !== undefined ? 1 : 0), 0),
      chunkCount: chunkStats.count,
      ...(chunklessDocumentCount > 0 ? { chunklessDocumentCount } : {}),
      charCount,
      tokenCount,
      embedded: chunkStats.embedded,
      ...(chunkStats.dimensions !== undefined ? { embeddingDimensions: chunkStats.dimensions } : {}),
      ...(encoderIssue ? { encoderIssue } : {}),
      ...(hasCurrentKey && staleChunkCount > 0 ? { staleEmbeddings: true, staleChunkCount } : {}),
    }
  }

  // ── retrieval ─────────────────────────────────────────────────────────────

  /**
   * Search as the trusted service principal. In AD mode this principal has no
   * Kerberos ticket, so SMB-backed bases are hidden (shared/internal bases
   * remain searchable). Browser requests use {@link searchAuthorized} with the
   * signed-in user's ticket instead.
   */
  async search(request: SearchRequest, execution: SearchExecutionOptions = {}): Promise<SearchResult> {
    return this.searchAuthorized(undefined, request, execution)
  }

  private searchLifetime<T>(signal: AbortSignal | undefined, work: (combined: AbortSignal) => Promise<T>): Promise<T> {
    this.citationBackfill.foreground()
    const combined = signal ? AbortSignal.any([this.shutdown.signal, signal]) : this.shutdown.signal
    combined.throwIfAborted()
    const task = work(combined)
    this.activeSearches.add(task)
    return task.finally(() => this.activeSearches.delete(task))
  }

  /**
   * Multi-round retrieval for broad questions. The first pass widens the query,
   * the second follows the strongest documents, and the merged set is capped
   * per document so one file cannot crowd out the rest.
   */
  async deepResearch(
    request: SearchRequest,
    execution: SearchExecutionOptions = {},
    user?: SessionUser,
  ): Promise<SearchResult & { research: DeepResearchReport }> {
    return this.searchLifetime(execution.signal, signal => this.deepResearchInner(request, { ...execution, signal }, user))
  }

  private async deepResearchInner(request: SearchRequest, execution: SearchExecutionOptions, user?: SessionUser) {
    const startedAt = Date.now()
    const guards = new WeakMap<SearchHit, () => boolean>()
    const run = async (next: SearchRequest): Promise<SearchResult> => {
      const selected = new Map<string, () => boolean>()
      // Respect explicit lane requests, but a base's chat default must not
      // silently turn an ordinary deep search into lexical-only retrieval.
      const search = next.mode || this.processingGate.paused ? next : { ...next, mode: 'hybrid' as const }
      const result = await this.searchAuthorized(user, search, { ...execution, focus: false, accepts: id => {
        let guard = selected.get(id)
        if (!guard) { guard = this.documentReadGuard(id); selected.set(id, guard) }
        return guard() && (execution.accepts?.(id) ?? true)
      } })
      const hits = result.hits.filter(hit => {
        const guard = selected.get(hit.docId)
        if (!guard || !guard()) return false
        guards.set(hit, guard)
        return true
      })
      return { ...result, hits }
    }
    const topK = clampInt(request.topK, 1, 50, 20)
    const queries = deepResearchQueries(request.query, request.queries)
    const first = await run({
      ...request,
      ...(queries.length > 1 ? { queries: queries.slice(1) } : { queries: undefined }),
      topK: Math.max(12, topK),
    })
    const results = [first]
    const followed: SearchHit[] = []
    for (const follow of followUpQueries(request.query, first.hits)) {
      const baseFilter = request.filter ?? {}
      const result = await run({
        ...request,
        query: follow.query,
        queries: undefined,
        topK: 4,
        filter: { ...baseFilter, docIds: [follow.docId] },
      })
      results.push(result)
      if (result.hits[0]) followed.push(result.hits[0])
    }
    const rounds = results.map(result => result.hits)
    const ids = [...new Set(rounds.flat().map(hit => hit.docId))]
    const visible = await this.filterDocumentIds(user, ids, execution.signal)
    execution.signal?.throwIfAborted()
    const stillVisible = (hit: SearchHit) => visible.has(hit.docId) && guards.get(hit)?.() === true
    const hits = mergeDeepHits(rounds.map(round => round.filter(stillVisible)), topK)
    const notes = followed.filter(stillVisible).map(hit => `Follow-up inside "${hit.documentTitle}"`)
    const retrieval = combineRetrievalStatus(first.retrieval?.requestedMode ?? first.mode, results)
    const reranks = results.flatMap(({ rerank }, index) => rerank ? [{
      round: index + 1, status: rerank.status, ...(rerank.error && { errorCode: rerank.error.code }),
    }] : [])
    if (!hits.length) notes.push(retrieval.emptyScope || retrieval.lexical.succeeded || retrieval.vector.succeeded
      ? 'No passages matched the deep pass.' : 'Search unavailable. No retrieval method completed.')
    return {
      query: request.query,
      mode: retrieval.effectiveMode,
      retrieval,
      hits,
      total: hits.length,
      elapsedMs: Date.now() - startedAt,
      scoreKind: 'rrf' as const,
      reranked: false,
      research: {
        queries,
        rounds: rounds.length,
        notes,
        ...(reranks.length && { reranks }),
      },
    }
  }

  /** Restrict a search to bases the caller may see (private bases of others hidden). */
  private scopedToVisibleBases(user: SessionUser | undefined, request: SearchRequest): SearchRequest {
    const all = this.requireStore().listBases()
    if (!all.some(base => base.config?.ownerId !== undefined && base.config.ownerId !== '')) return request
    const allowed = this.visibleBaseIds(user)
    if (request.baseId !== undefined) {
      return allowed.has(request.baseId) ? request : { ...request, baseId: undefined, baseIds: [] }
    }
    if (request.baseIds !== undefined) return { ...request, baseIds: request.baseIds.filter(id => allowed.has(id)) }
    return { ...request, baseIds: [...allowed] }
  }

  /** Search with per-user ACL filtering and per-user usage metering. */
  async searchAuthorized(
    user: SessionUser | undefined,
    request: SearchRequest,
    execution: SearchExecutionOptions = {},
  ): Promise<SearchResult> {
    assertSearchScope(request.baseId, request.baseIds)
    return this.searchLifetime(execution.signal, signal => this.runSearch(user, request, { ...execution, signal }))
  }

  /** Exercise the same authorized lanes as a service query without recording a user search. */
  warmRetrieval(baseId: string, signal: AbortSignal): Promise<SearchResult> {
    const request = { baseId, query: 'index readiness', mode: 'hybrid' as const, topK: 1 }
    return this.searchLifetime(signal, active => this.runSearch(undefined, request, { signal: active, focus: false, rerank: 'skip' }, false))
  }

  private async runSearch(user: SessionUser | undefined, request: SearchRequest, execution: SearchExecutionOptions, metered = true): Promise<SearchResult> {
    const startedAt = Date.now()
    // Keep reading/searching available without reloading an inference process.
    if (this.processingGate.paused) {
      execution = { ...execution, lexicalOnly: true, rerank: 'skip' }
    }
    const epoch = this.processingGate.signal
    const readOnly = (execution.lexicalOnly || request.mode === 'lexical') && execution.rerank === 'skip'
    const lifetime = execution.signal ? AbortSignal.any([this.shutdown.signal, execution.signal]) : this.shutdown.signal
    const signal = readOnly ? lifetime : AbortSignal.any([epoch, lifetime])
    try {
      const result = await this.searchAuthorizedInner(user, request, { ...execution, signal })
      signal.throwIfAborted()
      return result
    } catch (error) {
      // If pause interrupts inference or its access checks, repeat once with
      // the caller's original deadline and no inference workers.
      if (readOnly || !epoch.aborted || lifetime.aborted || !(epoch.reason instanceof ProcessingPausedError)) throw error
      const result = await this.searchAuthorizedInner(user, request, { ...execution, signal: lifetime, lexicalOnly: true, rerank: 'skip' })
      lifetime.throwIfAborted()
      return result
    } finally {
      if (metered) this.store?.recordUsage(user?.id ?? 'service', 'search', Math.ceil(request.query.length / 4), Date.now() - startedAt)
    }
  }

  private async searchAuthorizedInner(
    user: SessionUser | undefined,
    request: SearchRequest,
    execution: SearchExecutionOptions = {},
  ): Promise<SearchResult> {
    request = this.scopedToVisibleBases(user, request)
    const store = this.requireStore()
    const ids = request.baseId ? [request.baseId] : request.baseIds ?? store.listBases().map(base => base.id)
    const driveScope = this.authMode !== 'ad' && ids.some(id => store.getBase(id)?.config?.sharepoint || this.hasForeignDriveDocuments(id))
    if (this.authMode === 'none' && !driveScope) return this.searchEngine.search(request, execution)
    if (this.authMode === 'local' && !driveScope) {
      const store = this.requireStore()
      const accepts = (id: string) => {
        const doc = documentHeaderById(store, id)
        return !!doc && this.ownerAllows(user, store.getBase(doc.baseId)) && (execution.accepts?.(id) ?? true)
      }
      const result = await this.searchEngine.search(request, { ...execution, accepts })
      return { ...result, hits: result.hits.filter(hit => accepts(hit.docId)) }
    }
    // Remove unreachable bases before selecting endpoints or invoking inference.
    const excluded = new Set(request.filter?.excludeDocIds)
    const requested = request.filter?.docIds
    const selected = requested === undefined ? undefined : documentHeadersByIds(store, requested.filter(id => !excluded.has(id)))
    const candidateBases = selected && new Set(selected.map(row => row.baseId))
    const scope = (request.baseId !== undefined ? [request.baseId] : request.baseIds ?? (candidateBases ? [...candidateBases] : store.listBases().map(base => base.id)))
      .filter(id => !candidateBases || candidateBases.has(id))
    const policies = new Map(scope.map(id => [id, accessPolicy(store.getBase(id))]))
    const startedAt = Date.now()
    const visible = await this.accessibleBases(user, scope, execution.signal, execution.freshPermissions)
    for (const id of visible) if (policies.get(id) !== accessPolicy(store.getBase(id))) visible.delete(id)
    if (request.baseId === undefined || !visible.has(request.baseId)) {
      request = { ...request, baseId: undefined, baseIds: scope.filter(id => visible.has(id)) }
    }
    // Security wins over latency: resolve every candidate before retrieval so
    // a denied passage can never reach the reranker. The old postfilter ranked
    // first and only checked hits afterwards, which sent forbidden text to the
    // cross-encoder and exposed passage titles in its score path.
    const documents = selected ? selected.filter(doc => visible.has(doc.baseId)) : this.scopeDocuments(request).filter(doc => !excluded.has(doc.id))
    const allowed = await this.access.allowedRows(user, documents, execution.signal, execution.freshPermissions)
    execution.signal?.throwIfAborted()
    const revisions = new Map(documents.map(doc => [doc.id, doc]))
    const checked = revisions.size
    const accepts = (id: string) => {
      const doc = revisions.get(id)
      return !!doc && allowed.has(id) && visible.has(doc.baseId) && (execution.accepts?.(id) ?? true)
        && this.ownerAllows(user, store.getBase(doc.baseId))
        && policies.get(doc.baseId) === accessPolicy(store.getBase(doc.baseId))
        && samePublication(doc, documentHeaderById(store, id))
    }
    const filter = intersectFilter(request.filter, allowed)
    const elapsedMs = Date.now() - startedAt
    const result = await this.searchEngine.search({ ...request, filter }, { ...execution, accepts })
    const hits = result.hits.filter(hit => accepts(hit.docId))
    return {
      ...result, hits,
      acl: {
        mode: 'prefilter',
        // Non-admins get a boolean "something was hidden" signal, not the size
        // of the candidate set or the exact number of denied documents.
        checked: (user?.permissions.includes('settings') ?? true) ? checked : Math.min(1, checked),
        hidden: (user?.permissions.includes('settings') ?? true) ? Math.max(0, checked - allowed.size) : Math.min(1, Math.max(0, checked - allowed.size)),
        elapsedMs,
      },
    }
  }

  /** Documents in the requested retrieval scope, for prefilter ACL checks. */
  private scopeDocuments(request: SearchRequest): KnowledgeDocument[] {
    const store = this.requireStore()
    if (request.baseId !== undefined) return documentHeaders(store, request.baseId)
    if (request.baseIds !== undefined) {
      if (request.baseIds.length === 0) return []
      return request.baseIds.flatMap(baseId => documentHeaders(store, baseId))
    }
    return documentHeaders(store)
  }

  /** Filter any id-bearing rows (document summaries, hits) through the ACL. */
  async filterDocuments<T extends { id: string }>(user: SessionUser | undefined, documents: readonly T[], signal?: AbortSignal): Promise<T[]> {
    if (this.authMode === 'none' && !this.requireStore().listBases().some(base => this.graphNeedsProjection(base))) return [...documents]
    const allowed = await this.filterDocumentIds(user, documents.map(document => document.id), signal)
    return documents.filter(document => allowed.has(document.id))
  }

  async filterDocumentIds(user: SessionUser | undefined, documentIds: readonly string[], signal?: AbortSignal, fresh = false): Promise<Set<string>> {
    const store = this.requireStore()
    signal?.throwIfAborted()
    const version = store.headerGeneration?.()
    const rows = documentHeadersByIds(store, documentIds)
    // Ownership is a separate boundary from folder and item ACLs.
    const candidates = rows.filter(row => this.ownerAllows(user, store.getBase(row.baseId)) && !graphPublicationPending(store.getBase(row.baseId), row))
    if (this.authMode !== 'ad' && !candidates.some(row => store.getBase(row.baseId)?.config?.sharepoint?.delegated)) {
      return new Set(candidates.map(row => row.id))
    }
    const policies = new Map([...new Set(candidates.map(doc => doc.baseId))].map(id => [id, accessPolicy(store.getBase(id))]))
    const visible = await this.accessibleBases(user, [...policies.keys()], signal, fresh)
    const allowed = await this.access.allowedRows(user, candidates.filter(doc => visible.has(doc.baseId)), signal, fresh)
    signal?.throwIfAborted()
    return new Set(currentGrantedRows(store, candidates, allowed, version)
      .filter(doc => this.ownerAllows(user, store.getBase(doc.baseId)) && policies.get(doc.baseId) === accessPolicy(store.getBase(doc.baseId))).map(doc => doc.id))
  }

  private async accessibleBases(user: SessionUser | undefined, ids: readonly string[], signal?: AbortSignal, fresh = false): Promise<Set<string>> {
    const visible = new Set<string>()
    await Promise.all([...new Set(ids)].map(async id => {
      if (user ? await this.canAccessBase(user, id, signal, fresh) : this.baseVisibleToService(id)) visible.add(id)
    }))
    return visible
  }

  /** Private-base ownership: unowned bases and shared catalog entries are open. */
  private ownerAllows(user: SessionUser | undefined, base: KnowledgeBase | undefined): boolean {
    if (base?.config?.sharepoint?.delegated) {
      return this.authMode !== 'none' && base.config.ownerId === user?.id && this.oneDrive.allowsBase(user, base.id)
    }
    if (this.authMode === 'none') return true
    const owner = base?.config?.ownerId
    if (owner === undefined || owner === '') return true
    return base?.config?.shared === true || (user !== undefined && user.id === owner)
  }

  delegatedOneDriveDocumentBase(id: string): string | undefined {
    const row = documentHeaderById(this.requireStore(), id)
    return row && this.isDelegatedOneDriveBase(row.baseId) ? row.baseId : undefined
  }

  oneDriveDocumentSignal(id: string): AbortSignal | undefined {
    const baseId = this.delegatedOneDriveDocumentBase(id)
    return baseId ? this.oneDrive.baseSignal(baseId) : undefined
  }

  /** A protected asynchronous read is authorized for this publication only. */
  documentReadGuard(id: string): () => boolean {
    const store = this.requireStore()
    const row = documentHeaderById(store, id)
    if (!row) return () => false
    const base = store.getBase(row.baseId)
    if (graphPublicationPending(base, row)) return () => false
    const policy = accessPolicy(base)
    const delegated = base?.config?.sharepoint?.delegated ? this.oneDrive.baseSignal(row.baseId) ?? AbortSignal.abort() : undefined
    const mapping = this.authMode === 'ad' ? inheritedSmbGuard(store, base, row) : undefined
    return () => !delegated?.aborted && (mapping?.() ?? true) && policy === accessPolicy(store.getBase(row.baseId)) && samePublication(row, documentHeaderById(store, id))
  }

  async canAccessDocument(user: SessionUser | undefined, documentId: string, signal?: AbortSignal, fresh = false): Promise<boolean> {
    const store = this.requireStore()
    const document = documentHeaderById(store, documentId)
    if (document === undefined) return false
    if (!(user ? await this.canAccessBase(user, document.baseId, signal, fresh) : this.baseVisibleToService(document.baseId))) return false
    if (graphPublicationPending(store.getBase(document.baseId), document)) return false
    const base = store.getBase(document.baseId)
    if (this.authMode !== 'ad' && !base?.config?.sharepoint?.delegated) return samePublication(document, documentHeaderById(store, documentId))
    const policy = accessPolicy(store.getBase(document.baseId))
    return (await this.access.allowedRows(user, [document], signal, fresh)).has(documentId)
      && this.ownerAllows(user, store.getBase(document.baseId))
      && policy === accessPolicy(store.getBase(document.baseId))
      && samePublication(document, documentHeaderById(store, documentId))
  }

  async canAccessBase(user: SessionUser | undefined, baseId: string, signal?: AbortSignal, fresh = false): Promise<boolean> {
    const base = this.requireStore().getBase(baseId)
    if (base === undefined) return false
    if (!this.ownerAllows(user, base)) return false
    if (this.authMode !== 'ad') return true
    return await this.access.baseVisible(user, base, signal, fresh) && accessPolicy(base) === accessPolicy(this.requireStore().getBase(baseId))
  }

  private notifyJobCompletion(job: BackgroundJob): void {
    if (this.shutdown.signal.aborted) return
    try {
      const base = this.requireStore().getBase(job.baseId)
      const userId = this.authMode === 'none' ? 'public' : job.importedBy || base?.config?.ownerId || 'public'
      const rebuilding = job.kind === 'reindex'
      const label = rebuilding ? 'Reindex' : 'Import'
      const warnings = job.warnings?.length ? ' ' + job.warnings.join(' ') : ''
      if (job.suspended && !job.cancelled) {
        const remaining = Math.max(0, job.total - job.imported - job.skipped - failedItems(job))
        const pending = job.recursiveTree && !job.total ? 'Folder scan paused.' : `${remaining} pending.`
        this.notify(userId, rebuilding ? 'reindex' : 'import', `${label} suspended · ${base?.name ?? job.baseId}`,
          `${pending} Sign in again as the original importer to resume.${warnings}`, job.baseId)
        return
      }
      const status = job.cancelled ? `${label} cancelled` : job.partial ? `Partial ${label.toLowerCase()}`
        : failedItems(job) ? `${label} finished with errors` : `${label} finished`
      this.notify(userId, rebuilding ? 'reindex' : 'import', `${status} · ${base?.name ?? job.baseId}`,
        `${job.imported} ${rebuilding ? 'reindexed' : 'imported'}, ${job.skipped} skipped, ${failedItems(job)} failed${job.unprocessed ? ', ' + job.unprocessed + ' not started' : ''}${warnings}`,
        job.baseId)
    } catch {
      // Notifications are best-effort and cannot change a job's outcome.
    }
  }

  /** Best-effort in-app notification for long-running work. */
  notify(userId: string, kind: string, title: string, body: string, baseId?: string): void {
    const payload = { id: crypto.randomUUID(), userId, kind, title, body, at: Date.now() }
    try {
      this.requireStore().addNotification(payload)
    } catch {
      // ignore
    }
    let sinks: NotificationSink[] = []
    try {
      sinks = webhookSinks(this.getConfigFor(baseId).notificationWebhookUrl)
    } catch {
      return
    }
    for (const sink of sinks) {
      void sink.deliver(payload).catch(error => {
        this.ctx.logger.warn(`knowledge: notification webhook failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    }
  }

  notifications(userId: string, limit = 50): Array<{ id: string; userId: string; kind: string; title: string; body: string; at: number; read: boolean }> {
    return this.requireStore().listNotifications(this.authMode === 'none' ? 'public' : userId, limit)
  }

  markNotificationRead(id: string, userId: string): void {
    this.requireStore().markNotificationRead(id, this.authMode === 'none' ? 'public' : userId)
  }

  /** Admin usage summary (per user/kind counts, tokens, total ms). */
  usageSummary(): Array<{ userId: string; kind: string; count: number; tokens: number; totalMs: number; lastAt: number }> {
    return this.requireStore().usageSummary()
  }

  /** Admin daily search buckets for the last `days` UTC days. */
  usageTimeseries(days = 30): UsageTimeseriesPoint[] {
    return this.requireStore().usageTimeseries(days)
  }

  /** A recorded payer survives changes of base ownership or visibility.
   * Pass the known owner during a bulk scan to avoid repeated catalog reads. */
  private storagePayer(doc: Pick<KnowledgeDocument, 'quotaUserId' | 'importedBy' | 'baseId'>, owner?: string): string {
    return doc.quotaUserId || doc.importedBy || owner || this.requireStore().getBase(doc.baseId)?.config?.ownerId || 'public'
  }

  /** Called only after a successful investigation. No prompt or answer is retained. */
  recordCompletedResearch(runId: string, userId: string | null): void {
    this.requireStore().recordResearch(runId, userId, Date.now())
  }

  get researchJournal() { return this.requireStore().researchJournal }

  researchEvidenceStamp(documentId: string): string | undefined {
    const store = this.requireStore()
    const row = documentHeaderById(store, documentId)
    if (!row) return undefined
    const base = store.getBase(row.baseId)
    if (!base || graphPublicationPending(base, row)) return undefined
    return sha256(JSON.stringify([this.citationHeaderRevision(row), accessPolicy(base), row.title,
      row.sourcePath, row.sharePointPath, row.acl]))
  }

  // A unique run ID makes retries safe even if SQLite committed the
  // first attempt before reporting an error. Accounting must not discard
  // evidence or require another investigation.
  async tryRecordResearch(runId: string, userId: string | null, signal: AbortSignal): Promise<boolean> {
    for (const delay of [0, 100, 300]) {
      if (delay) await untilAbort(new Promise<void>(resolve => setTimeout(resolve, delay)), signal)
      signal.throwIfAborted()
      try {
        this.recordCompletedResearch(runId, userId)
        return true
      } catch { /* Retry the same run without collecting more evidence. */ }
    }
    this.ctx.logger.warn('knowledge: research completed but usage could not be confirmed after three attempts')
    return false
  }

  /** Storage estimates and search usage by account, without document contents. */
  async usageOverview(): Promise<{
    research: { completed: number; uniqueUsers: number; unattributed: number; users: Array<{ userId: string; runs: number; lastAt: number }>; work?: import('./research-work.js').ResearchTotals[] }
    users: Array<{ userId: string; disabled: boolean; storageLimitBytes?: number; searches: number; tokens: number; totalMs: number; avgMs: number; lastAt: number; storageBytes: number; bases: number; documents: number; chunks: number }>
    totals: { users: number; searches: number; tokens: number; totalMs: number; storageBytes: number; bases: number; documents: number; chunks: number }
  }> {
    const store = this.requireStore()
    const stat = new Map<string, { searches: number; tokens: number; totalMs: number; lastAt: number; storageBytes: number; bases: number; documents: number; chunks: number }>()
    const entry = (id: string) => {
      let value = stat.get(id)
      if (value === undefined) {
        value = { searches: 0, tokens: 0, totalMs: 0, lastAt: 0, storageBytes: 0, bases: 0, documents: 0, chunks: 0 }
        stat.set(id, value)
      }
      return value
    }
    for (const row of store.usageSummary()) {
      if (row.kind !== 'search') continue
      const user = entry(row.userId)
      user.searches += row.count
      user.tokens += row.tokens
      user.totalMs += row.totalMs
      user.lastAt = Math.max(user.lastAt, row.lastAt)
    }
    for (const base of store.listBases()) {
      const owner = base.config?.ownerId !== undefined && base.config.ownerId !== '' ? base.config.ownerId : 'public'
      entry(owner).bases += 1
      for (const document of documentHeaders(store, base.id)) {
        const holder = this.storagePayer(document, owner)
        const user = entry(holder)
        user.documents += 1
        user.chunks += document.chunkCount
        const rawBytes = await this.rawBytesOf(document.rawFilePath)
        user.storageBytes += storedDocumentBytes(rawBytes, document.charCount, document.chunkCount)
      }
    }
    const managed = new Map(store.listManagedUsers().map(entry => [entry.userId, entry]))
    for (const userId of managed.keys()) entry(userId)
    const users = [...stat.entries()]
      .map(([userId, value]) => {
        const controls = userId === 'service' ? undefined : managed.get(userId)
        return {
          userId,
          ...value,
          avgMs: value.searches === 0 ? 0 : Math.round(value.totalMs / value.searches),
          disabled: controls?.disabled ?? false,
          ...(controls?.storageLimitBytes === undefined ? {} : { storageLimitBytes: controls.storageLimitBytes }),
        }
      })
      .sort((a, b) => b.storageBytes - a.storageBytes || b.lastAt - a.lastAt)
    const totals = users.reduce((acc, user) => ({
      users: acc.users + (user.userId === 'service' || user.userId === 'public' ? 0 : 1),
      searches: acc.searches + user.searches,
      tokens: acc.tokens + user.tokens,
      totalMs: acc.totalMs + user.totalMs,
      storageBytes: acc.storageBytes + user.storageBytes,
      bases: acc.bases + user.bases,
      documents: acc.documents + user.documents,
      chunks: acc.chunks + user.chunks,
    }), { users: 0, searches: 0, tokens: 0, totalMs: 0, storageBytes: 0, bases: 0, documents: 0, chunks: 0 })
    const rows = store.researchUsage()
    const work = store.researchJournal?.researchTotals()
    const participants = rows.flatMap(row => row.userId === null ? [] : [{ ...row, userId: row.userId }])
    return { users, totals, research: {
      completed: rows.reduce((total, row) => total + row.runs, 0),
      uniqueUsers: participants.length,
      unattributed: rows.find(row => row.userId === null)?.runs ?? 0,
      users: participants,
      ...(work?.length && { work }),
    } }
  }

  /** Admin view of accounts: metered usage plus explicit enable/disable and quota controls. */
  authEvents(limit = 100): Array<{ userId: string; kind: string; ok: boolean; detail: string; at: number }> {
    return this.requireStore().listAuthEvents(limit)
  }

  async adminUsers(): Promise<Array<{
    userId: string
    searches: number
    tokens: number
    totalMs: number
    avgMs: number
    lastAt: number
    storageBytes: number
    bases: number
    documents: number
    chunks: number
    disabled: boolean
    storageLimitBytes?: number
  }>> {
    const store = this.requireStore()
    const overview = await this.usageOverview()
    const managed = new Map(store.listManagedUsers().map(entry => [entry.userId, entry]))
    const ids = new Set<string>([...overview.users.map(user => user.userId), ...managed.keys()])
    return [...ids].filter(id => id !== 'service').map(userId => {
      const usage = overview.users.find(user => user.userId === userId)
      const controls = managed.get(userId)
      return {
        userId,
        searches: usage?.searches ?? 0,
        tokens: usage?.tokens ?? 0,
        totalMs: usage?.totalMs ?? 0,
        avgMs: usage?.avgMs ?? 0,
        lastAt: usage?.lastAt ?? 0,
        storageBytes: usage?.storageBytes ?? 0,
        bases: usage?.bases ?? 0,
        documents: usage?.documents ?? 0,
        chunks: usage?.chunks ?? 0,
        disabled: controls?.disabled ?? false,
        ...(controls?.storageLimitBytes === undefined ? {} : { storageLimitBytes: controls.storageLimitBytes }),
      }
    }).sort((a, b) => b.storageBytes - a.storageBytes || b.lastAt - a.lastAt)
  }

  /** Admin action: disable an account or pin a storage ceiling for it. */
  setUserControls(userId: string, controls: { disabled?: boolean; storageLimitBytes?: number | null }, actor?: SessionUser) {
    const id = String(userId ?? '').trim()
    if (id === '') throw new InvalidRequestError('a user id is required')
    if (id === 'service') throw new ConflictError('Service usage is a read-only aggregate')
    const disabled = controls.disabled
    const limit = controls.storageLimitBytes === undefined ? undefined : storageLimitBytes(controls.storageLimitBytes)
    if (disabled === undefined && limit === undefined) {
      throw new InvalidRequestError('nothing to update: pass disabled and/or storageLimitBytes')
    }
    if (disabled === true) {
      // The trusted-local administrator is the only recovery identity in
      // `authMode: none`; disabling it would make the panel unreachable.
      if (id === 'local-admin' || id === 'public') {
        throw new ConflictError('The built-in local administrator cannot be disabled')
      }
      if (actor?.id === id) throw new ConflictError('An administrator cannot disable their own account')
    }
    const ledger = this.storageQuotaLedgers.get(id)
    // Enabling a ceiling after an unlimited interval incorporates newly
    // committed unmarked rows. Do not reset reservations held by live jobs.
    if (ledger && typeof limit === 'number' && this.storageLimitFor(id) === undefined) ledger.revision++
    this.requireStore().setManagedUser(id, {
      ...(disabled === undefined ? {} : { disabled }),
      ...(limit === undefined ? {} : { storageLimitBytes: limit }),
    })
    if (disabled === true) this.authService.revokeUser(id)
    this.ctx.logger.info(`knowledge: user controls changed for ${id} by ${actor?.id ?? 'system'} disabled=${String(disabled ?? 'unchanged')} limit=${limit === undefined ? 'unchanged' : limit === null ? 'none' : limit}`)
    const current = this.requireStore().managedUser(id)
    return { userId: id, disabled: current?.disabled ?? false, storageLimitBytes: current?.storageLimitBytes ?? null }
  }

  /** Storage ceiling for one user, if an admin pinned one. */
  storageLimitFor(userId: string): number | undefined {
    return this.requireStore().managedUser(userId)?.storageLimitBytes
  }

  /**
   * Every attributed import keeps a handle to the account's live ceiling.
   * Enabling or lowering a limit applies to outstanding publication charges.
   * The account's existing bytes are read once, then updated incrementally.
   */
  async beginStorageQuota(userId: string | undefined, seedBytes?: number): Promise<ImportQuota | undefined> {
    if (userId === undefined || userId === '') return undefined
    const ledger = this.storageQuotaLedger(userId)
    await this.withStorageQuotaLock(ledger, () => this.seedStorageQuotaLedger(ledger, userId, seedBytes))
    const service = this
    const quota: ImportQuota = {
      userId,
      get limit(): number { return service.storageLimitFor(userId) ?? Number.POSITIVE_INFINITY },
      get usedBytes(): number { return ledger.usedBytes },
    }
    this.storageQuotaHandles.set(quota, ledger)
    return quota
  }

  private storageQuotaLedger(userId: string): StorageQuotaLedger {
    let ledger = this.storageQuotaLedgers.get(userId)
    if (ledger === undefined) {
      ledger = { usedBytes: 0, seeded: false, scanned: -1, revision: 0, baseline: new Map(), deferred: new Set(), chain: Promise.resolve() }
      this.storageQuotaLedgers.set(userId, ledger)
    }
    return ledger
  }

  private quotaLedgerOf(quota: ImportQuota): StorageQuotaLedger {
    let ledger = this.storageQuotaHandles.get(quota)
    if (ledger === undefined) {
      // A handle created outside `beginStorageQuota` still participates in the
      // per-account ledger; it just has to load the usage seed on first use.
      ledger = this.storageQuotaLedger(quota.userId)
      this.storageQuotaHandles.set(quota, ledger)
    }
    return ledger
  }

  /**
   * Load the account's existing storage into the ledger once. A caller-supplied
   * seed is a startup snapshot only. Later usage scans include unfinished
   * placeholders whose full bytes will be reserved at commit. Merging those
   * scans into a live or initializing ledger charges the same bytes twice.
   */
  private async seedStorageQuotaLedger(ledger: StorageQuotaLedger, userId: string, seedBytes?: number): Promise<void> {
    while (!ledger.seeded || ledger.scanned !== ledger.revision) {
      const revision = ledger.revision
      const initial = !ledger.seeded
      const store = this.requireStore()
      let added = 0
      const baseline = new Map<string, number>()
      for (const base of store.listBases()) {
        const owner = base.config?.ownerId || 'public'
        for (const doc of documentHeaders(store, base.id)) {
          if (this.storagePayer(doc, owner) !== userId) continue
          // A charge taken just before publication may still be in flight.
          // On renewal only add settled unmarked rows, never all usage again.
          if (!initial && (doc.quotaUserId || ledger.baseline.has(doc.id) || doc.incomplete || this.indexing.has(doc.id))) continue
          const bytes = storedDocumentBytes(await this.rawBytesOf(doc.rawFilePath), doc.charCount, doc.chunkCount)
          if (!doc.quotaUserId || doc.quotaChargedBytes !== bytes) baseline.set(doc.id, bytes)
          added += bytes
        }
      }
      for (const [id, bytes] of baseline) ledger.baseline.set(id, bytes)
      ledger.usedBytes += initial ? Math.max(added, seedBytes ?? 0) : added
      ledger.seeded = true
      ledger.scanned = revision
    }
    // Re-read only the missed publications. A placeholder can already have a
    // baseline, so apply the signed difference before admitting another job.
    for (const id of ledger.deferred) {
      const row = documentHeaderById(this.requireStore(), id)
      if (!row?.quotaUserId) await this.replaceStorageBaseline(ledger, id, row)
      ledger.deferred.delete(id)
    }
  }

  private async replaceStorageBaseline(ledger: StorageQuotaLedger, id: string, row?: Pick<KnowledgeDocument, 'rawFilePath' | 'charCount' | 'chunkCount'>): Promise<void> {
    const bytes = row ? storedDocumentBytes(await this.rawBytesOf(row.rawFilePath), row.charCount, row.chunkCount) : 0
    ledger.usedBytes = Math.max(0, ledger.usedBytes + bytes - (ledger.baseline.get(id) ?? 0))
    if (row) ledger.baseline.set(id, bytes)
    else ledger.baseline.delete(id)
  }

  /** Serialize reservations for one account; work runs in arrival order. */
  private withStorageQuotaLock<T>(ledger: StorageQuotaLedger, work: () => Promise<T>): Promise<T> {
    const run = ledger.chain.then(work, work)
    ledger.chain = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * Charge actual bytes against the account's shared ceiling. Runs under the
   * per-account commit lock: the current total is read from the ledger, the
   * actual bytes are added only when they fit, and a rejection leaves the
   * ledger untouched so the next job sees the same remaining allowance.
   */
  private async chargeStorageQuota(quota: ImportQuota, bytes: number, enforceCeiling = true): Promise<(() => void) | undefined> {
    if (!(bytes > 0)) return
    const ledger = this.quotaLedgerOf(quota)
    // Reservations are already included in usedBytes when the queued
    // transaction runs. Re-read the live ceiling without charging twice.
    const validate = (pending = 0) => {
      const limit = quota.limit
      if (ledger.usedBytes + pending > limit) {
        throw new AuthError(413, 'storage_quota_exceeded',
          `This account's storage limit does not allow ${bytes} more bytes of imported content (${ledger.usedBytes + pending - bytes} of ${limit} bytes already used)`)
      }
    }
    await this.withStorageQuotaLock(ledger, async () => {
      await this.seedStorageQuotaLedger(ledger, quota.userId)
      if (enforceCeiling) validate(bytes)
      ledger.usedBytes += bytes
    })
    return enforceCeiling ? validate : undefined
  }

  /** Return bytes freed by replacing a smaller document generation. */
  private async creditStorageQuota(quota: ImportQuota, bytes: number): Promise<void> {
    if (!(bytes > 0)) return
    const ledger = this.quotaLedgerOf(quota)
    await this.withStorageQuotaLock(ledger, async () => {
      await this.seedStorageQuotaLedger(ledger, quota.userId)
      ledger.usedBytes = Math.max(0, ledger.usedBytes - bytes)
    })
  }

  // A missing or damaged sidecar can change the size on disk without
  // changing what was charged. Always compare against the live ledger.
  private chargedBytesFor(quota: ImportQuota, document: KnowledgeDocument): number {
    const previous = this.quotaCreditOf(document)
    return previous?.userId === quota.userId ? previous.bytes : 0
  }

  /** Credit only bytes from a published charge or the initial usage snapshot. */
  private quotaCreditOf(document: KnowledgeDocument): PendingQuotaCredit | undefined {
    const owner = this.storagePayer(document)
    const baseline = this.storageQuotaLedgers.get(owner)?.baseline.get(document.id)
    if (baseline !== undefined) return { userId: owner, bytes: baseline, baselineIds: [document.id] }
    const bytes = document.quotaChargedBytes
    return document.quotaUserId && bytes && bytes > 0 ? { userId: owner, bytes: Math.floor(bytes) } : undefined
  }

  /**
   * Resolve every marker's account ledger while the rows still exist (a
   * post-delete seed would exclude them and the later credit would subtract
   * from an already-low total). Called by delete/replace/base-delete under the
   * base write lock, so two removals cannot capture the same marker twice.
   */
  private async captureQuotaCredits(documents: readonly KnowledgeDocument[]): Promise<PendingQuotaCredit[]> {
    const byUser = new Map<string, { bytes: number; baselineIds: string[] }>()
    const handles = new Map<string, ImportQuota | undefined>()
    for (const document of documents) {
      const owner = this.storagePayer(document)
      if (!handles.has(owner) && (document.quotaUserId || this.storageQuotaLedgers.has(owner) || this.storageLimitFor(owner) !== undefined)) {
        handles.set(owner, await this.quotaForRemovedStorage(owner))
      }
      const credit = this.quotaCreditOf(document)
      if (!credit) continue
      const entry = byUser.get(credit.userId) ?? { bytes: 0, baselineIds: [] }
      entry.bytes += credit.bytes
      if (credit.baselineIds) entry.baselineIds.push(...credit.baselineIds)
      byUser.set(credit.userId, entry)
    }
    return [...byUser].map(([userId, value]): PendingQuotaCredit => ({ userId, quota: handles.get(userId), ...value }))
  }

  /** Apply the captured credits after the rows are gone. Never throws. */
  private async applyQuotaCredits(credits: readonly PendingQuotaCredit[]): Promise<void> {
    for (const credit of credits) {
      for (const id of credit.baselineIds ?? []) this.storageQuotaLedgers.get(credit.userId)?.baseline.delete(id)
      await this.creditRemovedStorage(credit.quota, credit.bytes, credit.userId)
    }
  }

  /** Seed the attributed account's ledger while the removed rows still exist.
   *  A post-delete seed would exclude them, so the following credit would
   *  subtract the same bytes twice. No configured limit means no ledger. */
  private async quotaForRemovedStorage(holder: string): Promise<ImportQuota | undefined> {
    try {
      return await this.beginStorageQuota(holder)
    } catch (error) {
      this.ctx.logger.warn(`knowledge: could not seed the storage ledger for ${holder} before a delete: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    }
  }

  /** Credit bytes freed by a delete after the row is gone. Bookkeeping failures
   *  must never turn a successful delete into an error. */
  private async creditRemovedStorage(quota: ImportQuota | undefined, bytes: number, holder: string): Promise<void> {
    if (quota === undefined || !(bytes > 0)) return
    try {
      await this.creditStorageQuota(quota, bytes)
    } catch (error) {
      this.ctx.logger.warn(`knowledge: could not credit ${bytes} bytes freed for ${holder}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  /** Base list visible to one principal (AD hides unreachable SMB bases). */
  async listBasesFor(user: SessionUser | undefined, caller?: AbortSignal): Promise<BaseSummary[]> {
    const store = this.requireStore()
    const signal = caller ? AbortSignal.any([caller, this.shutdown.signal]) : this.shutdown.signal
    signal.throwIfAborted()
    const capabilities = (summary: BaseSummary): BaseSummary => {
      if (!user) return summary
      const config = store.getBase(summary.id)?.config
      const manage = user.permissions.includes('settings')
      const sync = user.permissions.includes('sync')
      const writable = manage || this.baseOwnedBy(user, summary.id)
      return { ...summary,
        canImportPath: this.canImportPathFor(user, summary.id),
        canUploadFiles: writable && !config?.sharepoint,
        ...(config?.sharepoint?.delegated && { managedByOneDrive: true }),
        canSyncDrive: sync && writable && !!config?.sharepoint && !config.sharepoint.delegated,
      }
    }
    if (this.authMode !== 'ad' && !store.listBases().some(base => this.graphNeedsProjection(base))) {
      return this.listBases([...this.visibleBaseIds(user)]).map(capabilities)
    }
    const reader = !user?.permissions.includes('settings')
    const candidates = store.listBases().filter(base => this.ownerAllows(user, base))
      .map(base => ({ id: base.id, base, policy: accessPolicy(base) }))
    const admitted = []
    for (const row of candidates) {
      signal.throwIfAborted()
      if (await this.access.baseVisible(user, row.base, signal)) admitted.push(row)
    }
    const version = store.headerGeneration?.()
    const headers = admitted.flatMap(({ id }) => documentHeaders(store, id))
    const delegated = headers.filter(row => store.getBase(row.baseId)?.config?.sharepoint?.delegated)
    const grants = reader ? await this.access.allowedRows(user, headers, signal) : delegated.length
      ? new Set([...headers.filter(row => !store.getBase(row.baseId)?.config?.sharepoint?.delegated).map(row => row.id),
        ...await this.access.allowedRows(user, delegated, signal)]) : undefined
    signal.throwIfAborted()
    const byBase = new Map<string, KnowledgeDocument[]>()
    for (const doc of currentGrantedRows(store, headers, grants, version)) {
      const list = byBase.get(doc.baseId)
      if (list) list.push(doc)
      else byBase.set(doc.baseId, [doc])
    }
    // Publish in one synchronous turn. A later probe can outlive revocation
    // or deletion of a base that was admitted earlier in this same request.
    const defaultId = this.getDefaultBaseId()
    return admitted.flatMap(({ id, policy }) => {
      const live = store.getBase(id)
      return live && this.ownerAllows(user, live) && accessPolicy(live) === policy
        ? [capabilities(summarizeBase(live, byBase.get(id) ?? [], defaultId, reader))] : []
    })
  }

  /** Synchronous visibility for model-facing tools (no browser session). */
  baseVisibleToService(baseId: string): boolean {
    const base = this.store?.getBase(baseId)
    if (!base || !this.ownerAllows(undefined, base)) return false
    if (this.authMode !== 'ad') return true
    if (base.config?.shared === true) return true
    // A private base belongs to one reader; a model call cannot prove it is
    // acting for that reader, so keep it out of ticketless tools entirely.
    if (base.config?.ownerId !== undefined) return false
    // A graph base needs the signed-in user's identity for its per-item
    // permission snapshot; the ticketless service context cannot match one.
    if (base.config?.sharepoint) return false
    return base.config?.smb == null
  }

  documentVisibleToService(id: string): boolean {
    const store = this.requireStore()
    const doc = documentHeaderById(store, id)
    return !!doc && this.baseVisibleToService(doc.baseId) && !graphPublicationPending(store.getBase(doc.baseId), doc)
  }

  /** Bases a ticketless model tool may search and describe. */
  toolBases(): Array<{ id: string; name: string }> {
    return this.listBases()
      .filter(base => this.baseVisibleToService(base.id))
      .map(base => ({ id: base.id, name: base.name }))
  }

  /** Drop cached per-user decisions (base shared flag/SMB coordinates changed). */
  invalidateAccessCache(): void {
    this.access.clear()
  }

  // ── internal ──────────────────────────────────────────────────────────────

  /**
   * How many parse+ingest tasks may run concurrently per base (Cherry Studio:
   * 5, on a per-base queue). Local-model inference no longer constrains this:
   * it runs in a dedicated worker thread (see embed.ts), exactly like Cherry's
   * own-worker embedding service.
   */
  private static readonly INGEST_CONCURRENCY = 5

  private ingestConcurrency(): number {
    return KnowledgeService.INGEST_CONCURRENCY
  }

  /** Queue one parse+ingest task behind a per-base worker pool (Cherry's job queue). */
  private enqueueIngest(baseId: string, task: () => Promise<void>): void {
    let entry = this.ingestQueues.get(baseId)
    if (entry === undefined) {
      entry = { pending: [], running: 0 }
      this.ingestQueues.set(baseId, entry)
    }
    entry.pending.push(task)
    this.pumpIngestQueue(baseId)
  }

  private pumpIngestQueue(baseId: string): void {
    const entry = this.ingestQueues.get(baseId)
    if (entry === undefined) return
    const concurrency = this.ingestConcurrency()
    while (entry.running < concurrency && entry.pending.length > 0) {
      const task = entry.pending.shift()
      if (task === undefined) break
      entry.running += 1
      this.runBackground('ingest task', task().finally(() => {
        entry.running -= 1
        this.pumpIngestQueue(baseId)
      }))
    }
    if (entry.running === 0 && entry.pending.length === 0) this.ingestQueues.delete(baseId)
  }

  /** Serialize a read-then-write section per base (dedup check + first persist). */
  private withBaseWriteLock<T>(baseId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.baseWriteChains.get(baseId) ?? Promise.resolve()
    const run = prev.then(fn, fn)
    this.baseWriteChains.set(baseId, run)
    const cleanup = () => { if (this.baseWriteChains.get(baseId) === run) this.baseWriteChains.delete(baseId) }
    void run.then(cleanup, cleanup)
    return run
  }

  // A failed embedding backfill can leave a valid lexical generation on
  // disk. Use the tree scan's coverage snapshot or the per-document index.
  private hasCurrentIndex(doc: KnowledgeDocument, missingVectors?: boolean): boolean {
    if (!hasCompleteIndex(doc)) return false
    if (hasCompletedEmptyIndex(doc)) return true
    const lexical = this.getConfigFor(doc.baseId).embeddingProvider === 'none'
    if (missingVectors !== undefined) return lexical || !missingVectors
    // A full drive repair must not reuse a matching hash if the lexical
    // index lost rows. Ordinary local imports keep their fast path.
    if (lexical && !doc.sharePointItemId) return true
    const { chunks, vectors } = this.requireStore().vectorProgress(doc.baseId, [doc.id])
    return chunks === doc.chunkCount && (lexical || vectors === chunks)
  }

  private pathHasOwnAccess(baseId: string, sourcePath?: string): boolean {
    return !!sourcePath && !!this.requireStore().getBase(baseId)?.config?.smb
  }

  /** Admission can race a folder move while the original bytes are being
   * parsed. Check the indexed path again under the publication lock. */
  private assertFileOwner(baseId: string, path: string, id: string): void {
    const owner = this.requireStore().findDocumentBySourcePath(baseId, path)
    if (owner && owner.id !== id) {
      throw new DirectorySourceError('source_path_conflict', 'Another document is already bound to that path')
    }
  }

  /** Both normal and recovered publication must validate a new source.
   * A failed upload placeholder has never passed a duplicate check.
   * Existing tracked files can converge when edited in place. */
  private validateRebuiltContent(previous: KnowledgeDocument, next: KnowledgeDocument): void {
    if (next.sourceType === 'file' && next.sourcePath && next.sourcePath !== previous.sourcePath) {
      this.assertFileOwner(next.baseId, next.sourcePath, next.id)
    }
    if (this.pathHasOwnAccess(next.baseId, next.sourcePath)) return
    const unchecked = previous.sourceType === 'file' && !previous.sharePointItemId
      && previous.rawText === undefined && previous.contentHash === undefined && previous.chunkCount === 0
    if (unchecked || next.sourceType === 'url' || next.sourcePath !== previous.sourcePath) {
      this.assertUniqueContent(next.baseId, next.contentHash!, next.id)
    }
  }

  private assertUniqueContent(baseId: string, hash: string, exceptId?: string): void {
    const duplicate = this.requireStore().findDocumentByContentHash(baseId, hash)
    if (duplicate !== undefined && duplicate.id !== exceptId) {
      throw Object.assign(new Error(`duplicate document: "${duplicate.title}" already contains identical content`), { code: 'duplicate_document' })
    }
  }

  /**
   * Resolve once every queued/active ingest task has settled (all bases).
   * Pipeline/test helper — the HTTP surface never needs it because the client
   * polls /indexing-status. Throws when the tasks do not drain in time.
   * The initial 25ms tick lets a fire-and-forget task (e.g. the in-place
   * backfill after a model change) reach its first indexing entry before the
   * first busy() probe, avoiding a false "idle".
   */
  async waitForIdle(timeoutMs = 15000): Promise<void> {
    const deadline = Date.now() + timeoutMs
    await new Promise(resolve => setTimeout(resolve, 25))
    const busy = (): boolean =>
      this.indexing.size > 0 || this.flatCompletions.size > 0 || [...this.jobs.values()].some(job => !job.done)
      || [...this.ingestQueues.values()].some(entry => entry.running > 0 || entry.pending.length > 0)
    while (busy()) {
      if (Date.now() > deadline) throw new Error('knowledge: ingest tasks did not settle in time')
      await new Promise(resolve => setTimeout(resolve, 25))
    }
  }

  private async ingestDocument(input: {
    /** A private draft must preserve distinct source rows that converged. */
    restoring?: boolean
    baseId: string
    title: string
    sourceType: DocumentSourceType
    fileName?: string
    mimeType?: string
    url?: string
    urlTitleOverride?: boolean
    urlCheckedAt?: number
    parentDirectoryId?: string
    text: string
    authorize?: (signal?: AbortSignal) => Promise<void>
    current?: () => boolean
    validate?: () => void
    documentId?: string
    processed?: ProcessedFile
    /** Base-relative path of the persisted original source bytes (file docs). */
    rawFilePath?: string
    externalOriginal?: boolean
    /** SHA-256 of the original uploaded bytes (re-drop idempotency). */
    sourceHash?: string
    /** Absolute source path the item was imported from (file/path imports). */
    sourcePath?: string
    /** Signed-in importer for a directory/path import; carried onto the row. */
    importedBy?: string
    /** Source stat used by the directory rescan fast path. */
    fileSize?: number
    fileMtime?: number
    /** Microsoft Graph coordinates for a SharePoint/OneDrive document. */
    sharePointDriveId?: string
    sharePointItemId?: string
    sharePointContentUpdatedAt?: number
    sharePointPath?: string
    /** Per-item Graph permission snapshot used by the ACL layer. */
    acl?: readonly SharePointAclEntry[]
    /** Pre-created placeholder id (already stored, shown while embedding). */
    placeholderId?: string
    /** Per-job actual-storage reservation; absent for unlimited accounts and
     *  internal rebuilds that do not add storage. */
    quota?: ImportQuota
  }, signal?: AbortSignal): Promise<KnowledgeDocument> {
    await this.processingGate.wait(input.baseId, signal)
    const store = this.requireStore()
    const config = this.getConfigFor(input.baseId)
    const contentHash = sha256(input.text)
    const rememberQuotaBlock = (error: unknown, requiredBytes: number) => {
      const recovery = this.quotaRecovery.getStore()
      if (recovery && input.sourcePath && input.sourceHash && error instanceof AuthError && error.code === 'storage_quota_exceeded') {
        recovery.block = { path: input.sourcePath, sourceHash: input.sourceHash, requiredBytes }
      }
    }
    // Dedup check + first persist run under the per-base write lock: concurrent
    // imports of identical content must not both pass the check (Cherry guards
    // the same read-then-write with its per-base mutation lock).
    const half = await this.withProcessingPublication(input.baseId, signal ?? this.shutdown.signal, () => input.authorize?.(signal), async () => {
      input.validate?.()
      signal?.throwIfAborted()
      // Cherry's deleting-guard: a base deleted while a queued import waited
      // must not accept new rows; a placeholder row deleted by the user before
      // its queued task ran must not be recreated.
      if (store.getBase(input.baseId) === undefined) {
        throw new Error('knowledge base no longer exists (deleted while indexing)')
      }
      if (input.restoring || input.sharePointItemId) this.requireUploadParent(input.baseId, input.parentDirectoryId)
      else this.requireLocalUpload(input.baseId, input.parentDirectoryId)
      if (input.placeholderId !== undefined && store.getDocument(input.placeholderId) === undefined) {
        throw new Error('document no longer exists (deleted while indexing)')
      }
      if (!input.restoring && !input.sharePointItemId && !this.pathHasOwnAccess(input.baseId, input.sourcePath)) this.assertUniqueContent(input.baseId, contentHash, input.placeholderId)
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
      let halfDoc: KnowledgeDocument = {
        id: docId,
        baseId: input.baseId,
        title: prior?.title ?? input.title,
        sourceType: input.sourceType,
        ...(input.processed !== undefined ? { processing: input.processed.processing } : {}),
        ...(input.fileName !== undefined ? { fileName: input.fileName } : {}),
        ...(input.mimeType !== undefined ? { mimeType: input.mimeType } : {}),
        ...(input.url !== undefined ? { url: input.url } : {}),
        ...(input.urlTitleOverride ? { urlTitleOverride: true } : {}),
        ...(input.urlCheckedAt !== undefined ? { urlCheckedAt: input.urlCheckedAt } : {}),
        ...(input.parentDirectoryId !== undefined ? { parentDirectoryId: input.parentDirectoryId } : {}),
        ...(rawFilePath !== undefined ? { rawFilePath } : {}),
        ...(input.externalOriginal ? { externalOriginal: true } : {}),
        ...(input.sourceHash !== undefined ? { sourceHash: input.sourceHash } : {}),
        ...(input.sourcePath !== undefined ? { sourcePath: input.sourcePath } : {}),
        ...((input.importedBy ?? prior?.importedBy ?? input.quota?.userId) !== undefined
          ? { importedBy: input.importedBy ?? prior?.importedBy ?? input.quota?.userId } : {}),
        ...(input.fileSize !== undefined ? { fileSize: input.fileSize } : {}),
        ...(input.fileMtime !== undefined ? { fileMtime: input.fileMtime } : {}),
        ...(input.sharePointDriveId !== undefined ? { sharePointDriveId: input.sharePointDriveId } : {}),
        ...(input.sharePointItemId !== undefined ? { sharePointItemId: input.sharePointItemId } : {}),
        ...(input.sharePointContentUpdatedAt !== undefined ? { sharePointContentUpdatedAt: input.sharePointContentUpdatedAt } : {}),
        ...(input.sharePointPath !== undefined ? { sharePointPath: input.sharePointPath } : {}),
        ...(input.acl !== undefined ? { acl: input.acl } : {}),
        // Recovery/reindex of a previously charged row runs without a new
        // reservation. Keep the old marker on the incomplete generation so
        // completing it cannot silently drop the only record of paid bytes.
        ...(prior?.quotaUserId !== undefined && prior.quotaChargedBytes !== undefined
          ? { quotaUserId: prior.quotaUserId, quotaChargedBytes: prior.quotaChargedBytes }
          : {}),
        contentHash,
        rawText: input.text,
        charCount: input.text.length,
        tokenCount: estimateTokens(input.text),
        chunkCount: 0,
        ...(prior?.processingAccountId ? { processingAccountId: prior.processingAccountId, processingAsAdmin: prior.processingAsAdmin } : {}),
        processingQuotaEnforced: !!input.quota,
        incomplete: true,
        createdAt,
        updatedAt: nextPublicationTime(prior?.updatedAt),
      }
      // A retained raw file, extracted text and row are billable even if
      // parsing or embedding fails, pauses or is interrupted by shutdown.
      let textDelta = 0
      let validateQuota: (() => void) | undefined
      if (input.quota) {
        const actual = storedDocumentBytes(await this.rawBytesOf(rawFilePath), halfDoc.charCount, 0)
        textDelta = actual - (prior ? this.chargedBytesFor(input.quota, prior) : 0)
        try {
          validateQuota = await this.chargeStorageQuota(input.quota, textDelta)
        } catch (error) {
          rememberQuotaBlock(error, actual)
          if (prior) await this.discardQuotaRejectedImport(prior)
          if (snapshot && snapshot !== prior?.rawFilePath) await store.raw?.delete(snapshot)
          throw error
        }
        halfDoc = { ...halfDoc, quotaUserId: input.quota.userId, quotaChargedBytes: actual }
      }
      try {
        signal?.throwIfAborted()
        await store.putDocument(halfDoc, undefined, validateQuota)
        if (!halfDoc.quotaUserId) await this.reconcileExemptStorage(halfDoc)
        if (input.quota) {
          this.quotaLedgerOf(input.quota).baseline.delete(docId)
          if (textDelta < 0) await this.creditStorageQuota(input.quota, -textDelta)
        }
      } catch (error) {
        const live = store.getDocument(docId)
        if (input.quota && textDelta > 0 && live?.updatedAt !== halfDoc.updatedAt) await this.creditStorageQuota(input.quota, textDelta)
        if (halfDoc.quotaChargedBytes) rememberQuotaBlock(error, halfDoc.quotaChargedBytes)
        if (prior && error instanceof AuthError && error.code === 'storage_quota_exceeded') await this.discardQuotaRejectedImport(prior)
        if (snapshot !== undefined && live?.rawFilePath !== snapshot) await store.raw?.delete(snapshot)
        throw error
      }
      return halfDoc
    }, input.current)
    this.indexingFailures.delete(half.id)
    // Chunking (regular or semantic) happens inside buildChunks; passing no
    // pieces lets the configured semanticChunk path run.
    const pieces = this.processingChunks(input.processed, config, input.fileName)
    // A direct text/URL import has no parser to create its controller. Give
    // deletion an owner to abort even when the import is parked before batch 1.
    if (signal === undefined) {
      const controller = new AbortController()
      this.startIndexingTask(half.id, { baseId: input.baseId, title: input.title, phase: 'embedding', total: 0, progress: 0, controller })
      signal = controller.signal
    }
    try {
      const first = await this.buildChunks(input.baseId, half.id, half.title, input.text, config, pieces, batch => this.checkpoint(input.baseId, signal, () => store.stageDocumentGeneration(half, batch)), signal, half.processing?.revision, input.authorize)
      signal.throwIfAborted()
      // A delete that landed mid-embedding must not resurrect the row nor write
      // chunks under a deleted base (Cherry's deleting-guard).
      if (store.getDocument(half.id) === undefined || store.getBase(input.baseId) === undefined) {
        // A delete landed mid-embedding: the row is gone, so any batch that had
        // already passed its liveness check must not survive as orphan chunks
        // that keep matching the retrieval lanes.
        await store.deleteChunks(half.id).catch(() => {})
        return half
      }
      // Enforce the storage ceiling on ACTUAL bytes, not the pre-import estimate:
      // a compressed DOCX/PDF is small on disk but can extract to hundreds of
      // kilobytes of text, so an estimate-based check is only a fast reject.
      // This runs after chunking/embedding staged the generation and before the
      // atomic commit, using the same per-document formula `usageOverview`
      // reports, and charges the account's shared ledger under its commit lock.
      let publicationCharge = 0
      let validateQuota: (() => void) | undefined
      let quotaMarker: Pick<KnowledgeDocument, 'quotaUserId' | 'quotaChargedBytes'> | undefined
      if (input.quota !== undefined) {
        const rawBytes = await this.rawBytesOf(half.rawFilePath)
        const actualBytes = storedDocumentBytes(rawBytes, half.charCount, first.chunks.length)
        const quota = input.quota
        const ledger = this.quotaLedgerOf(quota)
        // Settle a rejected job's prepaid bytes before the next finished
        // document checks the limit. Two partial reservations can otherwise
        // prevent both jobs from fitting when there is room for one.
        const settle = async () => {
          publicationCharge = actualBytes - this.chargedBytesFor(quota, half)
          try { validateQuota = await this.chargeStorageQuota(quota, publicationCharge) } catch (error) {
            rememberQuotaBlock(error, actualBytes)
            await this.withBaseWriteLock(half.baseId, () => this.discardQuotaRejectedImport(half))
            throw error
          }
        }
        const reservation = (ledger.publication ?? Promise.resolve()).then(settle)
        ledger.publication = reservation.catch(() => {})
        await reservation
        // Record exactly what this committed generation paid, so a later delete or
        // replace credits the ledger without recomputing bytes that were never
        // charged. Only a successful charge writes the marker.
        quotaMarker = { quotaUserId: input.quota.userId, quotaChargedBytes: actualBytes }
      }
      // Accept metadata edits made during parsing or embedding without
      // publishing on top of a different source generation.
      let document: KnowledgeDocument
      try {
        let indexedTitle = half.title
        let generation = first
        document = await this.withProcessingPublication(half.baseId, signal, async () => {
          await input.authorize?.(signal)
          const current = documentHeaderById(store, half.id)
          if (current && current.title !== indexedTitle) {
            // No prior publication exists. Publish the last attempt's lexical
            // fallback and error together if embedding is still unavailable.
            generation = await this.retitleGeneration(current, first.chunks, config, signal!, input.authorize)
            indexedTitle = current.title
            await input.authorize?.(signal)
          }
        }, async () => {
          input.validate?.()
          signal.throwIfAborted()
          const current = store.getDocument(half.id)
          if (!current || current.baseId !== half.baseId || current.createdAt !== half.createdAt
            || current.contentHash !== half.contentHash || current.rawFilePath !== half.rawFilePath
            || current.incomplete !== true) throw new Error('document_changed_during_generation')
          const { incomplete: _resumableMarker, processingAccountId: _actor, processingAsAdmin: _admin, processingRechunk: _mode, processingQuotaEnforced: _enforced, ...completed } = current
          const { chunks, embeddingError, embeddingErrorCode } = generation
          const next: KnowledgeDocument = {
            ...completed,
            ...(quotaMarker ?? {}),
            ...completedChunkState(chunks.length),
            ...(embeddingError !== undefined
              ? { embeddingError, ...(embeddingErrorCode !== undefined ? { errorCode: embeddingErrorCode } : {}) }
              : {}),
            updatedAt: nextPublicationTime(current.updatedAt),
          }
          await this.publishGeneration(store, next, chunks, { expectedUpdatedAt: current.updatedAt, validate: () => { signal?.throwIfAborted(); input.validate?.(); validateQuota?.() } })
          if (embeddingError === undefined && this.indexingFailures.get(half.id)?.phase === 'embedding') {
            this.indexingFailures.delete(half.id)
          }
          if (input.quota && publicationCharge < 0) await this.creditStorageQuota(input.quota, -publicationCharge)
          await this.touchBase(input.baseId)
          return next
        }, () => {
          if (input.current && !input.current()) return false
          const live = documentHeaderById(store, half.id)
          return !live || live.title === indexedTitle
        })
      } catch (error) {
        if (input.quota && publicationCharge > 0 && (error as { published?: boolean } | null)?.published !== true) {
          await this.creditRemovedStorage(input.quota, publicationCharge, input.quota.userId)
          if (error instanceof AuthError && error.code === 'storage_quota_exceeded') {
            rememberQuotaBlock(error, publicationCharge + (half.quotaChargedBytes ?? 0))
            await this.withBaseWriteLock(half.baseId, () => this.discardQuotaRejectedImport(half))
          }
        }
        throw error
      }
      return document
    } catch (error) {
      if (signal.reason === userCancellation) await this.settleCancellation(half)
      throw error
    } finally {
      this.indexing.delete(half.id)
    }
  }

  /**
   * Drop every artifact a quota-rejected import staged: the generation journal,
   * chunk rows, the copied raw source, and the half/placeholder document row.
   * Cleanup is best-effort and must never mask the 413; a leftover row would be
   * charged to the importer as a 512-byte empty document, so the row delete is
   * attempted last and its failure logged.
   */
  private async discardQuotaRejectedImport(document: KnowledgeDocument): Promise<void> {
    const store = this.requireStore()
    const live = store.getDocument(document.id)
    if (!live || live.baseId !== document.baseId || live.createdAt !== document.createdAt) return
    // Queued uploads already returned an acceptance response. Keep this
    // receipt private to the uploader, including when recovery finishes it.
    if (live.quotaUserId && live.sourceType === 'file' && !live.sourcePath && !live.sharePointItemId) {
      try {
        store.addNotification({ id: crypto.randomUUID(), userId: live.quotaUserId, kind: 'import',
          title: 'Upload exceeded storage limit', at: Date.now(),
          body: `${live.fileName ?? live.title} could not be indexed after extraction. Free up storage or ask an administrator to raise your limit, then upload again.` })
      } catch { /* A notification failure must not prevent quota cleanup. */ }
    }
    const credits = await this.captureQuotaCredits([live])
    try {
      await this.removePublishedDocument(live, credits)
    } catch (error) {
      this.ctx.logger.warn(`knowledge: quota rejection cleanup deferred for ${document.id}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private processingChunks(processed: ProcessedFile | undefined, config: KnowledgeConfig, fileName: string | undefined): readonly ChunkPiece[] | undefined {
    // Keep legacy/plain-text segmentation exactly as before. A structured
    // MinerU result introduces structural boundaries; a built-in OCR result
    // introduces page boundaries (and therefore pageIndex source spans) even
    // though its page blocks are plain text.
    if (processed === undefined || processed.parsed.blocks.length === 0) return undefined
    const structured = processed.parsed.provider === 'mineru-local'
    const pageMapped = processed.parsed.blocks.some(block => block.pageIndex !== undefined)
    const worksheet = processed.parsed.provider === 'builtin' && extensionOf(fileName ?? '') === 'xlsx'
    if (!structured && !pageMapped && !worksheet) return undefined
    return chunkParsedDocument(processed.parsed, processed.processing.revision, config.chunkSize, config.chunkOverlap, {
      worksheet, structured: structured ? config.structuredChunking !== false : false, smartChunk: config.smartChunk,
      separator: config.chunkSeparator, tokenLimit: config.chunkTokenLimit,
    })
  }

  /** A restored original or drive item may have a paid marker. Its new
   * size is exempt from the ceiling, but must replace that exact balance.
   * The caller serializes changes to the item with the base write lock. */
  private async writeExemptRevision(previous: KnowledgeDocument, next: KnowledgeDocument,
    write: (doc: KnowledgeDocument) => Promise<void>): Promise<void> {
    const quota = previous.quotaUserId ? await this.beginStorageQuota(previous.quotaUserId) : undefined
    if (!quota) {
      await write(next)
      // Generation publication handles this for changed bytes. The metadata
      // path can restore a missing original without writing new chunks.
      if (next.sourceHash === previous.sourceHash) await this.reconcileExemptStorage(next)
      return
    }
    const actual = storedDocumentBytes(await this.rawBytesOf(next.rawFilePath), next.charCount, next.chunkCount)
    const delta = actual - (this.quotaCreditOf(previous)?.bytes ?? 0)
    await this.chargeStorageQuota(quota, delta, false)
    try {
      await write({ ...next, quotaChargedBytes: actual })
    } catch (error) {
      await this.creditRemovedStorage(quota, delta, quota.userId)
      throw error
    }
    this.quotaLedgerOf(quota).baseline.delete(next.id)
    await this.creditRemovedStorage(quota, -delta, quota.userId)
  }

  /** An exempt write can change what is left for future quota-bound jobs.
   * Reconcile only a previously opened ledger. A later first seed reads the
   * new row directly. Caller holds the base publication lock. */
  private async reconcileExemptStorage(doc: KnowledgeDocument, removed = false): Promise<void> {
    if (doc.quotaUserId) return
    const owner = this.storagePayer(doc)
    const ledger = this.storageQuotaLedgers.get(owner)
    if (!ledger) return
    await this.withStorageQuotaLock(ledger, async () => {
      try {
        await this.seedStorageQuotaLedger(ledger, owner)
        await this.replaceStorageBaseline(ledger, doc.id, removed ? undefined : doc)
      } catch {
        // The generation is already committed. Record the debt before the
        // next reservation can acquire this account's lock.
        ledger.deferred.add(doc.id)
        this.ctx.logger.warn('knowledge: storage usage reconciliation deferred')
      }
    })
  }

  private async publishGeneration(store: Store, document: KnowledgeDocument, chunks: KnowledgeChunk[],
    options?: Parameters<Store['commitDocumentGeneration']>[2]): Promise<void> {
    const validate = () => {
      options?.validate?.()
      this.assertSourceSession()
      if (!chunks.some(chunk => chunk.embedding !== undefined)) return
      const config = this.getConfigFor(document.baseId)
      const key = embeddingKey(config, this.runtimeFor(config))
      if (!key || chunks.some(chunk => chunk.embedding && chunk.embeddingModel !== key)) throw new EmbeddingChangedError()
    }
    await store.commitDocumentGeneration(document, chunks, { ...options, validate }).catch(error => {
      // SQLite already committed both the row and the chunks. Complete all
      // normal post-publication bookkeeping, including baseline retirement
      // and any shrink credit, exactly once. Startup can finish the journal.
      if (!(error instanceof DocumentGenerationCommitError)) throw error
      this.ctx.logger.warn('knowledge: generation published, journal acknowledgement deferred')
    })
    if (options?.replace) this.clearIndexingHistory(options.replace.id)
    this.evictCitationCaches(document.id)
    // Completed means the publication transaction committed. An aborted
    // inference or a failed metadata write must never leave a success row.
    this.progressLinger.delete(document.id)
    if (document.embeddingError === undefined) {
      this.indexingFailures.delete(document.id)
      if (this.indexing.get(document.id)?.phase === 'embedding') {
        this.progressLinger.set(document.id, {
          baseId: document.baseId, title: document.title, phase: 'embedding',
          progress: 100, expireAt: Date.now() + PROGRESS_LINGER_TTL_MS,
        })
      }
    } else if (chunks.length && !chunks.some(chunk => chunk.embedding !== undefined)) {
      this.ctx.logger.warn('knowledge: published lexical-only chunks after embedding failure')
    }
    await this.reconcileExemptStorage(document)
  }

  private async buildChunks(
    baseId: string,
    docId: string,
    title: string,
    text: string,
    config: KnowledgeConfig,
    pieces?: readonly ChunkPiece[],
    onBatch?: (chunks: KnowledgeChunk[]) => Promise<void>,
    signal?: AbortSignal,
    processingRevision?: string,
    authorize?: (signal?: AbortSignal) => Promise<void>,
  ): Promise<{ chunks: KnowledgeChunk[]; embeddingError?: string; embeddingErrorCode?: 'dimension_mismatch' | 'embedding_provider' }> {
    await this.processingGate.wait(baseId, signal)
    let preparingError: unknown
    if (config.embeddingProvider === 'local') {
      try {
        const runtime = await this.processingGate.parse(baseId, signal, async attempt => {
          const encoder = await this.prepareEncoder(config, true, attempt)
          // Record the pin before the gate can suspend the completed open.
          const task = this.indexing.get(docId)
          if (task && encoder && !this.acceleratorFor(config)) {
            const { cache, model } = cpuModelLocation(config)
            task.cpu = { cache, model, identity: encoder.identity }
          }
          return encoder
        })
        if (!runtime) throw new Error('The local embedding model is incomplete. Prepare it in Local Models and retry.')
      } catch (error) { signal?.throwIfAborted(); preparingError = error }
    }
    const key = preparingError ? undefined : embeddingKey(config, this.runtimeFor(config))
    const assertEncoder = () => {
      if (key !== embeddingKey(config, this.runtimeFor(config))) throw new EmbeddingChangedError()
    }
    let slices: ReadonlyArray<ChunkPiece & { embedding?: number[] }>
    if (pieces !== undefined) {
      slices = pieces
    } else if (config.semanticChunk && !preparingError) {
      // Semantic chunking: embed paragraph-level segments, merge adjacent
      // similar ones. The means determine boundaries only. Retrieval always
      // embeds the final context and body directly under the reuse hash.
      // Segment embedding is best-effort: any failure falls back to the
      // regular chunker and the normal embedding flow below still runs.
      const segments = splitSemanticSegments(text, { separator: config.chunkSeparator, size: config.chunkSize, overlap: config.chunkOverlap })
      // A regular fallback may ignore the semantic separator and resurrect
      // candidates that were deliberately filtered before embedding.
      if (segments.length === 0) return { chunks: [] }
      let merged: Array<ChunkPiece & { embedding?: number[] }> | null = null
      if (config.embeddingProvider !== 'none') {
        try {
          const vectors: Array<number[] | undefined> = []
          let batchSize = this.embeddingDispatchSize(config)
          for (let i = 0; i < segments.length;) {
            const batch = segments.slice(i, i + batchSize)
            let embedded: number[][]
            try {
              embedded = await this.embedWithRetry(config, batch.map(segment => segment.text), assertEncoder, signal, authorize)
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
          if (error instanceof EmbeddingChangedError || this.shutdown.signal.aborted || (error as Error)?.name === 'AbortError') throw error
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
    // Refine passage bodies against the estimated budget. The embedding
    // tokenizer and any added context can change the actual input size.
    if (config.chunkTokenLimit > 0) {
      slices = refineChunksByTokenLimit(slices, config.chunkTokenLimit, estimateTokens)
    }
    // Cherry's deleting-guard on every persisted batch: a delete that lands
    // mid-embedding aborts the remaining batches instead of writing chunks
    // under a vanished document/base. The caller's finishing write re-checks
    // too (buildChunks reports the abort as an embeddingError).
    const guardedOnBatch = onBatch !== undefined
      ? (batch: KnowledgeChunk[]): Promise<void> => {
          this.assertIndexTargetAlive(docId, baseId)
          return onBatch(batch)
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
      ...(piece.heading && !piece.sourceSpans ? { headingSeparator: config.chunkSeparator } : {}),
      context: piece.heading !== undefined ? `${title} > ${piece.heading}` : title,
    }))
    let embeddingError: string | undefined
    let embeddingErrorCode: 'dimension_mismatch' | 'embedding_provider' | undefined
    if (config.embeddingProvider !== 'none' && chunks.length > 0) {
      const active = this.indexing.get(docId)
      this.progressLinger.delete(docId)
      const task: IndexingTask = { baseId, title, phase: 'embedding', total: chunks.length, progress: 0,
        controller: active?.controller, cpu: active?.cpu }
      this.startIndexingTask(docId, task)
      let claimed = false
      try {
        if (preparingError) throw preparingError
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
        let storedDimension = key ? this.encoderClaims.get(key)?.width ?? this.requireStore().embeddingWidthFor(key) : undefined
        const pendingHashes = new Map<string, number>()
        const duplicateOf = new Map<number, number[]>()
        const need: number[] = []
        const needTexts: string[] = []
        for (let i = 0; i < chunks.length; i += 1) {
          const cached = stored.get(hashes[i])
          if (cached !== undefined && cached.length === storedDimension) {
            chunks[i] = { ...chunks[i], embedding: cached, ...(key !== undefined ? { embeddingModel: key } : {}) }
          } else {
            const original = pendingHashes.get(hashes[i]!)
            if (original !== undefined) {
              const duplicates = duplicateOf.get(original) ?? []
              duplicates.push(i)
              duplicateOf.set(original, duplicates)
              continue
            }
            if (key !== undefined) pendingHashes.set(hashes[i]!, i)
            need.push(i)
            needTexts.push(searchTextOf(chunks[i]))
          }
        }
        // Embed in batches and persist every finished batch as it lands: a
        // crash mid-embedding then leaves each completed batch in the store
        // (onBatch → putChunkBatch), so startup recovery resumes from the
        // persisted state — hash reuse re-embeds only the missing batches.
        // Bound the isolated local process's forward-pass memory as well as
        // honoring smaller user-configured batches.
        //
        // Local inference pads every text in a batch to the longest one, so a
        // batch that mixes long and short chunks spends most of its forward
        // pass on padding. Ordering the pending chunks by estimated token
        // length (within this document) groups similar sizes and cuts that
        // waste; vectors are mapped back through the original chunk index, so
        // chunk order, reuse keys and stored values are unchanged.
        const order = need.map((_, position) => position)
        if (config.embeddingProvider === 'local') {
          const lengths = needTexts.map(text => estimateTokens(text))
          order.sort((left, right) => lengths[left]! - lengths[right]!)
        }
        const embeddingIndexes = order.map(position => need[position]!)
        const embeddingTexts = order.map(position => needTexts[position]!)
        const batchSize = this.embeddingDispatchSize(config)
        // Four 32-text calls keep a deep queue even when a slow CPU worker
        // owns the last item in a call. Remote providers remain sequential.
        const pooled = this.acceleratorFor(config) !== undefined && this.localEmbedder instanceof MultiLaneEmbedder
        const window = pooled ? Math.max(1, Math.min(4, Math.floor(128 / batchSize))) : 1
        let completed = 0
        await runEmbeddingWindow(need.length, batchSize, window, async (start, end) => {
          const batch = embeddingIndexes.slice(start, end)
          const vectors = await this.embedWithRetry(config, embeddingTexts.slice(start, end), assertEncoder, signal, authorize)
          if (vectors.length !== batch.length) throw new Error('embedding provider returned the wrong number of vectors')
          // Same-width guarantee across the whole batch (a provider mixing
          // widths would poison every vector comparison in the store).
          const widths = new Set(vectors.map(vector => vector.length))
          if (widths.size > 1) {
            throw new EmbeddingDimensionError(`embedding returned mixed vector dimensions: ${[...widths].join(', ')}`)
          }
          const width = vectors[0]?.length ?? 0
          if (width === 0 || vectors.some(vector => !hasValidEmbeddingNorm(vector))) {
            throw new Error('embedding returned empty or invalid vectors')
          }
          // Another job can finish the first batch while this one awaits inference.
          if (key) storedDimension ??= this.encoderClaims.get(key)?.width ?? this.requireStore().embeddingWidthFor(key)
          if (storedDimension !== undefined && storedDimension !== width) {
            throw new EmbeddingDimensionError(`embedding vector dimension ${width} does not match the ${storedDimension} already stored for model "${key}" — switch back or reindex the base`)
          }
          storedDimension ??= width
          if (key && !claimed) {
            const claim = this.encoderClaims.get(key) ?? { width, users: 0 }
            claim.users++
            this.encoderClaims.set(key, claim)
            claimed = true
          }
          const done: KnowledgeChunk[] = []
          for (let j = 0; j < batch.length; j += 1) {
            const index = batch[j]
            chunks[index] = { ...chunks[index], embedding: vectors[j], ...(key !== undefined ? { embeddingModel: key } : {}) }
            done.push(chunks[index])
            // Checkpoint just the first occurrence. Restart recovery already
            // fills all byte-identical passages from that one model/hash pair.
            for (const duplicate of duplicateOf.get(index) ?? []) {
              chunks[duplicate] = { ...chunks[duplicate], embedding: vectors[j], embeddingModel: key }
            }
          }
          if (guardedOnBatch !== undefined) {
            try { await guardedOnBatch(done) } catch (error) {
              signal?.throwIfAborted()
              if (isMetadataWriteFailure(error)) throw error
              throw new MetadataWriteError(error)
            }
          }
          completed += batch.length
          task.total = need.length
          task.progress = Math.round(completed / need.length * 100)
        }, (error, count) => {
          if (isMetadataWriteFailure(error)) throw error
          return this.reduceEmbeddingBatchSize(error, count, signal)
        })
      } catch (error) {
        signal?.throwIfAborted()
        if (error instanceof EmbeddingChangedError || this.shutdown.signal.aborted || (error as Error)?.name === 'AbortError' || isMetadataWriteFailure(error)) throw error
        embeddingError = error instanceof Error ? error.message : String(error)
        embeddingErrorCode = error instanceof EmbeddingDimensionError ? error.code : 'embedding_provider'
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
          message: safeIndexingErrorMessage(embeddingError),
          expireAt: Date.now() + FAILURE_LINGER_TTL_MS,
        })
        this.ctx.logger.warn(`knowledge: embedding failed (${embeddingErrorCode})`)
        // A local model that cannot embed must not keep reporting `ready` in the
        // settings poller: previously only the download path marked an error, so
        // every embed could fail while /local-model-status stayed green.
        if (config.embeddingProvider === 'local') {
          markLocalModelError(effectiveEmbeddingModel(config), embeddingError)
        }
      } finally {
        // Checkpoints now carry the width. Never pin a retired model's
        // dimension in memory after the last in-flight writer finishes.
        if (key && claimed && --this.encoderClaims.get(key)!.users === 0) this.encoderClaims.delete(key)
      }
    }
    assertEncoder()
    // A failed first generation is searchable lexically as a whole.
    // Keep batch checkpoints private until the publication transaction.
    if (embeddingError !== undefined) {
      return { chunks: chunks.map(({ embedding, embeddingModel, ...chunk }) => chunk), embeddingError, embeddingErrorCode }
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

  // The pool splits a dispatch across independent workers. A single-process
  // forward-pass cap here would feed only one lane per document, even when
  // five CPU workers and three accelerators are available. The workers still
  // enforce their own inference limits. Keep the durable checkpoints bounded.
  private embeddingDispatchSize(config: KnowledgeConfig): number {
    return this.acceleratorFor(config) !== undefined && this.localEmbedder instanceof MultiLaneEmbedder
      ? Math.min(128, config.embeddingBatchSize)
      : embeddingBatchSize(config.embeddingProvider, config.embeddingBatchSize)
  }

  /** One logical call can involve several HTTP attempts, including legacy
   * single-prompt fallback. Check admission at each send, including when an
   * authorization check itself straddles a pause. */
  private async beforeProviderSend(baseId: string | undefined, signal: AbortSignal, authorize?: SourceGrant['authorize']): Promise<void> {
    do {
      await this.processingGate.wait(baseId, signal)
      if (authorize) await authorize(signal)
      signal.throwIfAborted()
    } while (this.processingGate.paused)
  }

  private async embedTextsOnce(config: KnowledgeConfig, texts: readonly string[], signal?: AbortSignal, beforeSend?: () => Promise<void>): Promise<number[][]> {
    if (texts.length === 0) return []
    const embed = (batch: readonly string[]): Promise<number[][]> => embedTexts(
      config.embeddingProvider,
      config.embeddingBaseUrl,
      config.embeddingModel,
      config.embeddingApiKey,
      batch,
      signal, undefined, this.runtimeFor(config), 'bulk', beforeSend,
    )
    if (config.embeddingProvider !== 'local' || (this.acceleratorFor(config) !== undefined && this.localEmbedder instanceof MultiLaneEmbedder)) return embed(texts)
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
  private async embedWithRetry(config: KnowledgeConfig, texts: readonly string[], assertEncoder: () => void, signal?: AbortSignal, authorize?: (signal?: AbortSignal) => Promise<void>): Promise<number[][]> {
    let attempt = 1
    for (;;) {
      if (signal?.aborted === true) throw new Error('embedding aborted (document was deleted)')
      try {
        const embed = async (owner: AbortSignal) => {
          if (authorize && config.embeddingProvider === 'local') await authorize(owner)
          owner.throwIfAborted()
          assertEncoder()
          const result = await this.embedTextsOnce(config, texts, owner, config.embeddingProvider === 'local' ? undefined : () => this.beforeProviderSend(undefined, owner, authorize))
          assertEncoder()
          return result
        }
        return config.embeddingProvider === 'local'
          ? await this.processingGate.run(undefined, signal, embed)
          : await this.processingGate.once(undefined, signal, embed)
      } catch (error) {
        // A provider input-count cap is handled by the caller, which retries
        // the same slice with a smaller batch; OOM is handled inside the local
        // batch fallback. Retrying either unchanged would only repeat it.
        signal?.throwIfAborted()
        if (error instanceof EmbeddingChangedError || this.shutdown.signal.aborted || (error as Error)?.name === 'AbortError' || isEmbeddingOutOfMemory(error) || isEmbeddingBatchLimitError(error)) throw error
        if (attempt >= EMBED_MAX_ATTEMPTS) throw error
        const delay = Math.min(EMBED_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1), EMBED_RETRY_MAX_DELAY_MS)
        attempt += 1
        this.ctx.logger.warn(`knowledge: embedding attempt ${attempt - 1}/${EMBED_MAX_ATTEMPTS} failed, retrying in ${delay}ms: ${error instanceof Error ? error.message : String(error)}`)
        await abortableDelay(delay, signal ? AbortSignal.any([signal, this.shutdown.signal]) : this.shutdown.signal)
      }
    }
  }

  /** Activity timestamps follow durable writes. A stale list timestamp must
   * never turn a published generation into a failed or deleted document. */
  private async touchBase(baseId: string): Promise<void> {
    try {
      await this.requireStore().patchBase(baseId, base => ({ ...base, updatedAt: nextPublicationTime(base.updatedAt) }))
    } catch (error) {
      throw Object.assign(new MetadataWriteError(new Error('Change saved, but the base timestamp could not be updated', { cause: error })), { published: true })
    }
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

function safeIndexingErrorMessage(message: string): string {
  // Status polling must remain useful without copying document text or a
  // potentially huge provider payload into the API response.
  const normalized = message.replace(/[\r\n]+/g, ' ')
  return normalized.slice(0, snapSliceEnd(normalized, 300))
}

/** A friendly base name from the first dropped file, or the generic fallback. */
function autoBaseName(fileName?: string): string {
  if (fileName === undefined || fileName.trim() === '') return AUTO_BASE_NAME
  const stem = basename(fileName, extname(fileName)).trim()
  const cleaned = stem.replace(/[\u0000-\u001f<>:"/\\|?*]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length > 0 ? cleaned.slice(0, 120) : AUTO_BASE_NAME
}

function matchesCitationRevision(doc: DocumentHeader, chunk: KnowledgeChunk): boolean {
  const revision = doc.processing?.revision
  return (chunk.processingRevision === undefined || chunk.processingRevision === revision)
    && !chunk.sourceSpans?.some(span => span.revision !== revision)
}

function requiresProcessorRecovery(error: unknown): boolean {
  return ['submission_unknown', 'result_not_saved', 'poll_interrupted', 'job_lost'].includes(processorErrorCode(error))
}

function isTransientProcessingError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false
  const code = processorErrorCode(error)
  if (TERMINAL_PROCESSING_CODES.has(code)) return false
  if (TRANSIENT_PROCESSING_CODES.has(code)) return true
  const message = error instanceof Error ? error.message : String(error)
  return /timeout|timed out|temporar|rate.?limit|overload|ECONNRESET|ECONNREFUSED|ETIMEDOUT|socket hang up|fetch failed|network/i.test(message)
}

/** Sleep that rejects promptly when the import is cancelled/deleted. */
function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
      return
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const onAbort = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'))
    }
    timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function estimateTokens(text: string): number {
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? []).length
  const latin = text.length - cjk
  return Math.max(1, Math.ceil(cjk / 1.5 + latin / 4))
}



/**
 * Clamp a caller-supplied `rawTextLimit` to `[0, MAX_RAW_TEXT_LIMIT]`.
 * `undefined` and non-finite values mean "no cap" (the caller did not ask for
 * one); anything else is truncated and bounded. Exported for tests.
 */
export function clampRawTextLimit(limit: number | undefined): number | undefined {
  if (limit === undefined || !Number.isFinite(limit)) return undefined
  return Math.min(MAX_RAW_TEXT_LIMIT, Math.max(0, Math.trunc(limit)))
}

/** Drop empty-string config fields so a base only stores real overrides. */
function compactBaseConfig(config: BaseConfig): BaseConfig {
  const next: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) {
    if (typeof value === 'string') {
      if (!clearsBaseSetting(key, value)) next[key] = value
    } else if (typeof value === 'boolean') {
      next[key] = value
    } else if (value != null && (Number.isFinite(value) || typeof value === 'object')) {
      next[key] = value
    }
  }
  return next as BaseConfig
}

/** Intersect a caller's metadata filter with the ACL allow-list. */
function intersectFilter(filter: SearchFilter | undefined, allowed: ReadonlySet<string>): SearchFilter {
  const requested = filter?.docIds
  const docIds = requested === undefined ? [...allowed] : requested.filter(id => allowed.has(id))
  return { ...(filter ?? {}), docIds }
}

/** Merge a per-base config patch; an empty string clears the override (inherit global). */
function mergeBaseConfig(existing: BaseConfig | undefined, patch: BaseConfig): BaseConfig | undefined {
  const merged: Record<string, unknown> = { ...(existing ?? {}) }
  for (const [key, value] of Object.entries(patch)) {
    if (clearsBaseSetting(key, value)) {
      delete merged[key]
    } else {
      merged[key] = value
    }
  }
  return compactBaseConfig(merged as BaseConfig)
}

/* Restore is a rebuild, never an implicit publication or ACL migration. */
function mergeRestoreConfig(source: BaseConfig | undefined, override: BaseConfig | undefined): BaseConfig | undefined {
  if (!override) return source
  const { ownerId: _owner, shared: _shared, smb: _smb, sharepoint: _drive, ...processing } = override
  return { ...source, ...processing }
}

/** Return `path` only when it is inside `root`; anything else is not a source. */
function withinLocalRoot(root: string, path: string | undefined): string | undefined {
  if (path === undefined || path.trim() === '') return undefined
  const relativePath = relative(resolve(root), resolve(path))
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    return undefined
  }
  return path
}

function withoutBaseOwnership(config: BaseConfig | undefined): BaseConfig | undefined {
  if (config === undefined || !('ownerId' in config)) return config
  const { ownerId: _ownerId, ...rest } = config
  return rest
}

scopeNativeMethods(KnowledgeService.prototype)

export default KnowledgeService
