import { checkSession, sessionChanged } from './session-events.js'
/**
 * Browser fetch client for the knowledge host service. Same-origin JSON calls
 * against `/knowledge/*`, with local types mirroring the host vocabulary (the
 * client bundle never imports host modules).
 * @module dsh-knowledge/client/api
 */

import { SEARCH_RESPONSE_MS } from '../../knowledge/search-timeout.js'
import type { BaseScope } from './base-scope.js'
import type { DocumentProcessingInfo, DocumentSourceSpan, MineruTier, ParsedAsset, ParsedBlock, ProcessingProgress, ProcessingState, ProcessingStatus, ProcessorCapabilities } from '../../knowledge/processing-types.js'
import type { MineruDeploymentPlan, MineruDeploymentStatus, MineruPythonDiscovery, MineruPythonEnvironment } from '../../knowledge/mineru-deployment-types.js'
import type { ReaderKnowledgeConfig } from '../../knowledge/http.js'
export type KnowledgeConfigView = KnowledgeConfig | ReaderKnowledgeConfig
import type { AddFilesResult, DefaultImportResult, DirectoryScanProgress, DirectoryScanSnapshot, DirectorySyncItem, DirectorySyncResult, DirectorySyncRun, IndexingPhase } from '../../knowledge/types.js'
export type { DirectoryScanProgress, DirectoryScanSnapshot, DirectorySyncItem, DirectorySyncResult, DirectorySyncRun }
export type { MineruDeploymentPlan, MineruDeploymentStatus, MineruPythonDiscovery, MineruPythonEnvironment }
export type { DocumentProcessingInfo, DocumentSourceSpan, MineruTier, ParsedAsset, ParsedBlock, ProcessingProgress, ProcessingState, ProcessingStatus, ProcessorCapabilities }

export type EmbeddingProvider = 'openai' | 'ollama' | 'local' | 'none'
export type SearchMode = 'auto' | 'hybrid' | 'vector' | 'lexical'
export type AuthMode = 'none' | 'local' | 'ad'
export type Permission = 'read' | 'settings' | 'sync' | 'models' | 'policy'

/** Browser-visible principal and deployment auth mode. */
export interface AuthStatus {
  mode: AuthMode
  signedIn: boolean
  user?: {
    id: string
    name: string
    kind: 'local' | 'ad'
    groups: string[]
    permissions: Permission[]
  }
  canConfigure: boolean
  /** Local mode before the first admin password is set. */
  bootstrap: boolean
}

/** SMB coordinates attached to a folder/directory base for per-user ACLs. */
export interface SmbCoordinates {
  server: string
  share: string
  prefix?: string
  localRoot?: string
  verifyFiles?: boolean
}

import type { SharePointSyncResult, SharePointSyncRun } from '../../knowledge/types.js'
import type { OneDriveStatus, OneDriveSyncResult } from '../../knowledge/onedrive.js'
export type { SharePointSyncItem, SharePointSyncResult, SharePointSyncRun } from '../../knowledge/types.js'

/** Microsoft Graph drive identity attached to a SharePoint/OneDrive base. */
export interface SharePointSource {
  target: string
  siteId?: string
  driveId: string
  oneDrive?: boolean
  deltaToken?: string
  lastSync?: SharePointSyncRun
}

export interface SharePointStatus {
  configured: boolean
  documentCount: number
  source?: SharePointSource
  lastSync?: SharePointSyncRun
}

export interface BaseConfig {
  ownerId?: string
  embeddingProvider?: EmbeddingProvider
  embeddingBaseUrl?: string
  embeddingModel?: string
  localEmbeddingDevice?: 'auto' | 'npu' | 'igpu' | 'cpu'
  rerankCandidates?: number
  embeddingApiKey?: string
  /** Lane topology for local OpenVINO embeddings; empty disables the pool. */
  localEmbeddingLanes?: string
  /** Explicit CPU worker count; unset derives it from cores minus the reserve. */
  localEmbeddingCpuInstances?: number
  /** OpenVINO threads per CPU worker (2–64, default 4). */
  localEmbeddingCpuThreads?: number
  /** Cores reserved for system/interactive work (0–64, default 4). */
  localEmbeddingCpuReserve?: number
  /** Include the discrete GPU (GPU.1) embedding lane (default true). */
  localEmbeddingMainGpu?: boolean
  /** Minimum free GPU.1 memory in MiB before the main lane pulls work (0 disables). */
  localEmbeddingMainGpuMinFreeMiB?: number
  rerankModel?: string
  rerankBaseUrl?: string
  rerankApiKey?: string
  localRerankTimeoutMs?: number
  smartChunk?: boolean
  chunkSeparator?: string
  chunkSize?: number
  chunkOverlap?: number
  topK?: number
  searchMode?: SearchMode
  similarityThreshold?: number
  mmrDiversity?: number
  rrfVectorWeight?: number
  embeddingBatchSize?: number
  siblingChunks?: number
  documentProcessorProvider?: 'builtin' | 'mineru' | 'mineru-local'
  mineruApiKey?: string
  mineruApiHost?: string
  mineruLocalUrl?: string
  mineruLocalApiKey?: string
  mineruTier?: MineruTier
  documentProcessingTimeoutMs?: number
  structuredChunking?: boolean
  semanticChunk?: boolean
  semanticChunkThreshold?: number
  chunkTokenLimit?: number
  conflictStrategy?: 'keep' | 'replace' | 'rename'
  /** Documents one directory import processes at once (1–8). */
  importConcurrency?: number
  urlRefreshHours?: number
  imageCaptionProvider?: 'off' | 'openai' | 'ollama'
  imageCaptionModel?: string
  imageCaptionBaseUrl?: string
  imageCaptionApiKey?: string
  autoRetrieve?: boolean
  autoRetrieveMode?: 'first' | 'every' | 'manual'
  acknowledgeFirst?: boolean
  injectUsagePrompt?: boolean
  autoRetrieveWeight?: number
  resumeInterruptedOnStartup?: boolean
  /** Every authenticated reader may search this base (admin-managed). */
  shared?: boolean
  /** SMB coordinates used for per-user access checks. */
  smb?: SmbCoordinates
  /** Microsoft Graph drive backing a SharePoint/OneDrive base. */
  sharepoint?: SharePointSource
}

/** One origin line for a base: where its content came from (shown under the
 *  base name in the detail header — path for directories/files, link for URLs,
 *  "node" for manually added text). */
export interface BaseSourceInfo {
  syncIntervalMinutes?: number
  lastDirectorySync?: DirectorySyncRun
  /** Top-level document/container that owns this source. */
  sourceId: string
  kind: 'text' | 'file' | 'url' | 'directory' | 'sharepoint'
  /** Directory path / file name / URL / 'node' / Graph drive target. */
  text: string
  /** Absolute tracked path when this source can be repointed. */
  sourcePath?: string
  /** Presence of a tracked source when its absolute path is redacted. */
  sourceBound?: boolean
}

export interface BaseSummary {
  /** UI hints derived before path and credential redaction. Writes recheck authorization. */
  readonly canImportPath?: boolean
  readonly canUploadFiles?: boolean
  readonly canSyncDrive?: boolean
  readonly managedByOneDrive?: boolean
  id: string
  name: string
  description: string
  group?: string
  documentCount: number
  /** Documents with a persisted raw source copy (actually imported & stored). */
  storedDocCount: number
  chunkCount: number
  charCount: number
  tokenCount: number
  config?: BaseConfig
  /** Top-level sources of the base's content, for display (bounded). */
  sourceInfo?: BaseSourceInfo[]
  /** True for the base that receives imports made without an explicit base. */
  isDefault?: boolean
  createdAt: number
  updatedAt: number
}

/** Read-only preview of what one delete would remove. The panel fetches this
 *  before a destructive call so a cascading directory delete is never silent. */
export interface DeleteImpact {
  revision: string
  documentId: string
  baseId: string
  directories: number
  files: number
  chunks: number
  rawSnapshots: number
  /** True only when the target is a non-empty directory that needs an explicit
   *  recursive confirmation before the host will accept the delete. */
  requiresRecursive: boolean
}

export interface DocumentSummary {
  publication?: string
  directoryScan?: DirectoryScanProgress
  syncIntervalMinutes?: number
  lastDirectorySync?: DirectorySyncRun
  id: string
  baseId: string
  title: string
  sourceType: 'text' | 'file' | 'url' | 'directory'
  fileName?: string
  url?: string
  parentDirectoryId?: string
  /** Absolute tracked path for a local-path source (administrative view only). */
  sourcePath?: string
  /** Presence of a tracked source when its absolute path is redacted. */
  sourceBound?: boolean
  charCount: number
  tokenCount?: number
  chunkCount: number
  childCount?: number
  embedded: boolean
  embeddingError?: string
  errorCode?: 'interrupted' | 'dimension_mismatch' | 'parse_failed' | 'embedding_provider'
  status?: 'pending' | 'processing' | 'completed' | 'failed'
  indexingProgress?: number
  indexingPhase?: IndexingPhase
  processing?: DocumentProcessingInfo
  processingProgress?: ProcessingProgress
  createdAt: number
  updatedAt?: number
}

export interface LocalModelStatus {
  model: string
  status: 'idle' | 'downloading' | 'ready' | 'error'
  progress: number
  message: string
  runtimeState?: 'unloaded' | 'loading' | 'loaded' | 'error'
  loadStartedAt?: number
  loadDurationMs?: number
}

import type { OcrInstallStatus } from '../../knowledge/ocr3-installer.js'
export type { OcrInstallState, OcrInstallStatus } from '../../knowledge/ocr3-installer.js'

export interface ModelSuggestions {
  embedding: string[]
  local: string[]
  rerank: string[]
  /** Ollama registry embedding recommendations (for provider `ollama`). */
  ollamaEmbedding: string[]
  /** Ollama registry vision-model recommendations (for image captioning). */
  ollamaVision: string[]
}

export interface LocalModelSummary {
  id: string
  name: string
  kind: 'embedding' | 'reranking'
  support?: 'official' | 'experimental'
  subtitle: string
  status: 'ready' | 'not_downloaded' | 'downloading' | 'validating' | 'unhealthy' | 'error'
  health: 'unchecked' | 'checking' | 'healthy' | 'unhealthy'
  runtimeState?: LocalModelStatus['runtimeState']
  loadStartedAt?: number
  loadDurationMs?: number
  progress: number
  message: string
  lastCheckedAt?: number
  latencyMs?: number
}

export interface ChunkView {
  id: string
  docId: string
  baseId: string
  index: number
  text: string
  heading?: string
  context?: string
  sourceSpans?: readonly DocumentSourceSpan[]
}

export interface KnowledgeConfig {
  embeddingProvider: EmbeddingProvider
  embeddingBaseUrl: string
  embeddingModel: string
  localEmbeddingDevice?: 'auto' | 'npu' | 'igpu' | 'cpu'
  rerankCandidates?: number
  embeddingApiKey: string
  /** Lane topology for local OpenVINO embeddings; empty disables the pool. */
  localEmbeddingLanes?: string
  /** Explicit CPU worker count; unset derives it from cores minus the reserve. */
  localEmbeddingCpuInstances?: number
  /** OpenVINO threads per CPU worker (2–64, default 4). */
  localEmbeddingCpuThreads?: number
  /** Cores reserved for system/interactive work (0–64, default 4). */
  localEmbeddingCpuReserve?: number
  /** Include the discrete GPU (GPU.1) embedding lane (default true). */
  localEmbeddingMainGpu?: boolean
  /** Minimum free GPU.1 memory in MiB before the main lane pulls work (0 disables). */
  localEmbeddingMainGpuMinFreeMiB?: number
  rerankModel: string
  rerankBaseUrl: string
  rerankApiKey: string
  localRerankTimeoutMs: number
  smartChunk: boolean
  chunkSeparator: string
  chunkSize: number
  chunkOverlap: number
  topK: number
  searchMode: SearchMode
  similarityThreshold: number
  mmrDiversity: number
  rrfVectorWeight: number
  embeddingBatchSize: number
  semanticChunk: boolean
  semanticChunkThreshold: number
  chunkTokenLimit: number
  conflictStrategy: 'keep' | 'replace' | 'rename'
  /** Documents one directory import processes at once (1–8, default 2). */
  importConcurrency?: number
  urlRefreshHours: number
  imageCaptionProvider: 'off' | 'openai' | 'ollama'
  imageCaptionModel: string
  imageCaptionBaseUrl: string
  imageCaptionApiKey: string
  localModelCacheDir: string
  ocrInstallDir: string
  siblingChunks: number
  hfEndpoint: string
  mineruPythonIndexUrl?: string
  documentProcessorProvider: 'builtin' | 'mineru' | 'mineru-local'
  mineruApiKey: string
  mineruApiHost: string
  mineruLocalUrl?: string
  mineruLocalApiKey?: string
  mineruTier?: MineruTier
  documentProcessingTimeoutMs?: number
  structuredChunking?: boolean
  resumeInterruptedOnStartup: boolean
  autoRetrieve: boolean
  autoRetrieveMode?: 'first' | 'every' | 'manual'
  acknowledgeFirst?: boolean
  /** Ask the model to cite auto-retrieve source labels (default true). */
  autoRetrieveCitation?: boolean
  researchIndexerOnly?: boolean
  researchPlacement?: 'indexer' | 'harness'
  researchDisconnectSeconds?: number
  injectUsagePrompt?: boolean
  /**
   * Fold each turn's context injections, thinking, tool calls and progress
   * lines into one small non-expandable `Working` row (default false).
   */
  collapseWorking?: boolean
  autoRetrieveWeight: number
  /** Local-model worker idle timeout in ms (0 = never release; keeps the
   *  model hot and avoids an onnxruntime binding reload on respawn). */
  localWorkerIdleTimeoutMs: number
  /** Microsoft Graph app registration for SharePoint/OneDrive bases. */
  sharepointTenantId: string
  sharepointClientId: string
  /** Only the full settings response includes this field. */
  sharepointClientSecret: string
  sharepointBaseUrl: string
  sharepointTokenUrl: string
}

export interface SearchHit {
  citationPath?: string
  processingRevision?: string
  chunkId: string
  docId: string
  baseId: string
  documentTitle: string
  heading?: string
  index: number
  text: string
  /** Ordered, token-bounded evidence around the canonical hit. Optional for
   * compatibility with 0.3.7 servers and persisted responses. */
  contextWindow?: ContextWindow
  /** @deprecated Prefer contextWindow; retained throughout 0.3.x. */
  siblingContext?: string
  score: number
  vectorScore?: number
  lexicalScore?: number
  sourceSpans?: readonly DocumentSourceSpan[]
}

export interface ContextChunkExcerpt {
  chunkId: string
  index: number
  heading?: string
  text: string
  /** UTF-16 offsets relative to this chunk's canonical text. */
  textStart: number
  textEnd: number
  truncatedStart: boolean
  truncatedEnd: boolean
  sourceSpans?: readonly DocumentSourceSpan[]
}

export interface ContextWindow {
  anchorChunkId: string
  anchorIndex: number
  before: ContextChunkExcerpt[]
  anchor: ContextChunkExcerpt
  after: ContextChunkExcerpt[]
  estimatedTokens: number
  hasMoreBefore: boolean
  hasMoreAfter: boolean
}

export interface SearchResult {
  query: string
  mode: SearchMode
  scoreKind?: 'lexical_relevance' | 'vector_similarity' | 'rrf' | 'rerank'
  retrieval?: {
    requestedMode: SearchMode
    effectiveMode: SearchMode
    lexical: { attempted: boolean; succeeded: boolean; returnedCount: number; errorCode?: string }
    vector: { attempted: boolean; succeeded: boolean; returnedCount: number; errorCode?: string }
  }
  total: number
  reranked: boolean
  rerank?: RerankStatus
  elapsedMs: number
  hits: SearchHit[]
}

export interface RerankStatus {
  configured: true
  provider: 'local' | 'remote'
  model: string
  status: 'applied' | 'not_needed' | 'skipped' | 'degraded'
  attempted: boolean
  applied: boolean
  candidateCount: number
  elapsedMs?: number
  error?: {
    code: 'model_not_downloaded' | 'model_checking' | 'model_unhealthy' | 'unsupported_model' | 'timeout' | 'invalid_response' | 'runtime_error' | 'process_crash' | 'circuit_open' | 'busy' | 'provider_error'
    message: string
    retryable: boolean
    action?: 'download_model' | 'run_self_test' | 'check_config' | 'retry_later'
  }
}

export interface BaseStats {
  baseId?: string
  documentCount: number
  /** Documents with a persisted raw source copy (actually imported & stored). */
  storedDocCount: number
  chunkCount: number
  charCount: number
  tokenCount: number
  embedded: boolean
  embeddingDimensions?: number
  encoderIssue?: 'unavailable' | 'changed'
  staleEmbeddings?: boolean
  staleChunkCount?: number
}

/** One principal's metered searches and estimated storage (admin dashboard). */
export interface UsageOverviewUser {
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
  disabled?: boolean
  storageLimitBytes?: number
}

export interface UsageOverviewTotals {
  users: number
  searches: number
  tokens: number
  totalMs: number
  storageBytes: number
  bases: number
  documents: number
  chunks: number
}

export interface UsageOverview {
  research?: { completed: number; uniqueUsers: number; unattributed: number; users: Array<{ userId: string; runs: number; lastAt: number }>; work?: import('../../knowledge/research-work.js').ResearchTotals[] }
  users: UsageOverviewUser[]
  totals: UsageOverviewTotals
}

/** One UTC day of search metering from `/usage/timeseries`. */
export interface KnowledgeNotification { id: string; userId: string; kind: string; title: string; body: string; at: number; read: boolean }

export interface KnowledgeAuthEvent { userId: string; kind: string; ok: boolean; detail: string; at: number }

export interface UsageTimeseriesPoint {
  date: string
  searches: number
  tokens: number
  totalMs: number
}

export interface DocumentDetail {
  id: string
  baseId: string
  title: string
  sourceType: 'text' | 'file' | 'url' | 'directory'
  fileName?: string
  url?: string
  /** Microsoft Graph permission snapshot for a graph-backed document. */
  acl?: Array<{ kind: 'user' | 'group'; principal: string; permission: 'read' | 'write' | 'full' }>
  rawText?: string
  rawTextTruncated?: boolean
  charCount: number
  tokenCount?: number
  chunkCount: number
  createdAt: number
  chunks?: ChunkView[]
  processing?: DocumentProcessingInfo
}

export interface DocumentEvidence {
  documentId: string
  title: string
  processing?: DocumentProcessingInfo
  blocks: ParsedBlock[]
  assets: ParsedAsset[]
  estimatedTokens: number
  truncated: boolean
  next?: { blockId: string; blockOffset: number }
}

export interface DirectoryImportStatus {
  countsRedacted?: boolean
  cancelCleanupPending?: boolean
  suspended?: boolean
  partial?: boolean
  unprocessed?: number
  baseId: string
  cancelled: boolean
  imported: number
  skipped: number
  total: number
  current: string
  errors: Array<{ file: string; error: string }>
  done: boolean
}

interface Envelope<T> {
  ok: boolean
  value?: T
  error?: { code: string; message: string }
}

// URL imports, refreshes and file rebuilds wait for indexing on the server.
const DOCUMENT_INDEX_TIMEOUT_MS = 2 * 60 * 60_000 + 30_000

export class OperationUnconfirmed extends Error {
  constructor(readonly operationId?: string) {
    super('Could not confirm completion. Check processing status and the document list before retrying.')
    this.name = 'OperationUnconfirmed'
  }
}

export class KnowledgeApiError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message)
    this.name = 'KnowledgeApiError'
  }
}

export function permanentRequestFailure(error: unknown): boolean {
  return error instanceof KnowledgeApiError && error.status >= 400 && error.status < 500
    && ![408, 425, 429].includes(error.status)
}

// One request at a time, including on slow hosts. A scope change cancels
// the request and invalidates late replies even if the transport ignores abort.
export function watchLocalModel(
  api: Pick<KnowledgeApi, 'getLocalModelStatus'>, model: string, baseId: string | undefined,
  update: (status: LocalModelStatus) => void,
): () => void {
  const controller = new AbortController()
  const { signal } = controller
  let timer: ReturnType<typeof setTimeout> | undefined
  const poll = async (): Promise<void> => {
    try {
      const status = await api.getLocalModelStatus(model, baseId, signal)
      if (!signal.aborted) update(status)
    } catch (error) {
      if (permanentRequestFailure(error)) return
    }
    if (!signal.aborted) timer = setTimeout(() => { void poll() }, 800)
  }
  void poll()
  return () => { controller.abort(); clearTimeout(timer) }
}

export interface InvocationSettings {
  enabled: boolean
  enabledBaseIds: BaseScope
  /** True even if permission filtering hides every pinned base. */
  hasSelection: boolean
}

export type InvocationPatch = { enabled?: boolean; enabledBaseIds?: BaseScope } | { baseId: string; selected: boolean }

export class KnowledgeApi {
  oneDriveStatus(signal?: AbortSignal): Promise<OneDriveStatus> {
    return this.call('GET', '/onedrive/status', undefined, 10_000, signal)
  }

  oneDriveStart(): Promise<{ url: string }> {
    return this.call('POST', '/onedrive/start', {})
  }

  oneDrivePreview(path: string): Promise<OneDriveStatus> {
    return this.call('POST', '/onedrive/preview', { path })
  }

  oneDriveBind(): Promise<OneDriveStatus> {
    return this.call('POST', '/onedrive/bind', {})
  }

  oneDriveSync(): Promise<OneDriveSyncResult> {
    return this.call('POST', '/onedrive/sync', {}, 16 * 60_000)
  }

  oneDriveDisconnect(): Promise<{ disconnected: boolean }> {
    return this.call('POST', '/onedrive/disconnect', {})
  }

  private async call<T>(method: string, path: string, body?: unknown, timeoutMs = 60_000, signal?: AbortSignal): Promise<T> {
    const response = await fetch(`/knowledge${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        // A custom header forces cross-origin calls through a preflight.
        ...(method !== 'GET' ? { 'x-dsh-knowledge-management': '1' } : {}),
        ...(path.startsWith('/processors/managed/') ? { 'x-dsh-mineru-management': '1' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // A hung host must not pin the panel's busy state forever: fail the
      // call with a clear error instead of an indefinite spinner. Long-running
      // jobs (reindex of a whole base) pass a larger budget so a slow sweep is
      // not cut short while the server is still working.
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
    })
    signal?.throwIfAborted()
    if (!path.startsWith('/auth/')) checkSession(response)
    let envelope: Envelope<T>
    try {
      envelope = (await response.json()) as Envelope<T>
    } catch {
      // A gateway/proxy may answer with a non-JSON error page.
      throw new KnowledgeApiError(`knowledge request failed (HTTP ${response.status})`, response.status)
    }
    if (!response.ok || envelope.ok !== true || envelope.value === undefined) {
      throw new KnowledgeApiError(envelope.error?.message ?? `knowledge request failed (HTTP ${response.status})`, response.status, envelope.error?.code)
    }
    if (path === '/auth/logout') sessionChanged('clear', response)
    if (path === '/auth/login' || path === '/auth/password') sessionChanged('refresh', response)
    if (method !== 'GET' && /^\/(?:config|local-models|ocr)(?:\/|\?|$)/.test(path) && typeof document !== 'undefined') {
      document.dispatchEvent(new Event('knowledge-setup-refresh'))
    }
    return envelope.value
  }

  /** A lost response is ambiguous. Read the original result without resubmitting work. */
  private async tracked<T>(path: string, body: Record<string, unknown>, scope: 'maintenance' | 'operations' = 'operations', method: 'POST' | 'PATCH' | 'DELETE' = 'POST'): Promise<T> {
    const operationId = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('')
    try {
      return await this.call<T>(method, path, { ...body, operationId }, DOCUMENT_INDEX_TIMEOUT_MS)
    } catch (error) {
      if (error instanceof KnowledgeApiError && ((error.code && error.code !== 'timeout') || permanentRequestFailure(error))) throw error
    }
    return this.followReceipt<T>(path, operationId, scope, method === 'DELETE')
  }

  private async followReceipt<T>(path: string, operationId: string, scope: 'maintenance' | 'operations', deletion = false): Promise<T> {
    type Status = { state: 'running' | 'unknown' } | { state: 'failed' | 'cancelled'; message: string; status?: number; code?: string } | { state: 'completed'; result: T }
    // A directory walk can outlast the normal request budget, especially
    // across a pause. Keep following its live receipt while the host replies.
    const followOperation = deletion || path.endsWith('/import-path') || path.endsWith('/restore') || path.endsWith('/export') || path === '/documents/reindex'
    const deadline = Date.now() + DOCUMENT_INDEX_TIMEOUT_MS
    let failures = 0
    while (followOperation || Date.now() < deadline) {
      const status = await this.call<Status>('GET', '/' + scope + '/' + operationId, undefined, 10_000).catch(error => {
        if (permanentRequestFailure(error)) {
          if (scope === 'operations') throw new OperationUnconfirmed(operationId)
          throw error
        }
        return undefined
      })
      if (status?.state === 'completed') return status.result
      if (status?.state === 'failed' || status?.state === 'cancelled') {
        if (status.status !== undefined) throw new KnowledgeApiError(status.message, status.status, status.code)
        throw new Error(status.message)
      }
      if (status?.state === 'running') failures = 0
      else if (++failures >= 3) break
      await new Promise(resolve => setTimeout(resolve, 2000))
    }
    if (scope === 'operations') throw new OperationUnconfirmed(operationId)
    throw new Error('Could not confirm the move. It may still be running. Check the saved location before retrying.')
  }

  authStatus(): Promise<AuthStatus> {
    return this.call('GET', '/auth/status')
  }

  login(credentials: { username?: string; password: string }): Promise<AuthStatus> {
    return this.call('POST', '/auth/login', credentials)
  }

  logout(): Promise<{ signedOut: boolean }> {
    return this.call('POST', '/auth/logout', {})
  }

  /** First-run local password setup (also used to replace it when signed in). */
  setAdminPassword(password: string, setupToken?: string): Promise<AuthStatus> {
    return this.call('POST', '/auth/password', {
      password,
      ...(setupToken !== undefined && setupToken.trim() !== '' ? { setupToken: setupToken.trim() } : {}),
    })
  }

  getConfig(): Promise<KnowledgeConfigView> {
    return this.call('GET', '/config')
  }

  planMineruDeployment(root: string, existingModels?: string, pythonExecutable?: string): Promise<MineruDeploymentPlan> {
    return this.call('POST', '/processors/managed/plan', { root, existingModels, pythonExecutable }, 310_000)
  }
  detectMineruPython(executable?: string): Promise<MineruPythonDiscovery> { return this.call('POST', '/processors/managed/python', { executable }, 70_000) }

  mineruDeploymentStatus(): Promise<MineruDeploymentStatus> { return this.call('GET', '/processors/managed/status') }
  prepareMineruDeployment(planId: string): Promise<MineruDeploymentStatus> { return this.call('POST', '/processors/managed/prepare', { planId, confirm: true }) }
  mineruDeploymentAction(action: 'start' | 'stop' | 'cancel'): Promise<MineruDeploymentStatus> { return this.call('POST', `/processors/managed/${action}`, {}) }
  useManagedMineru(): Promise<{ applied: boolean }> { return this.call('POST', '/processors/managed/use', {}) }

  checkProcessor(baseId?: string): Promise<ProcessorCapabilities> {
    return this.call('POST', '/processors/check', baseId === undefined ? {} : { baseId })
  }

  getLocalModelStatus(model?: string, baseId?: string, signal?: AbortSignal): Promise<LocalModelStatus> {
    const query = new URLSearchParams()
    if (model) query.set('model', model)
    if (baseId) query.set('baseId', baseId)
    return this.call('GET', `/local-model-status${query.size ? '?' + query : ''}`, undefined, undefined, signal)
  }

  getModelSuggestions(): Promise<ModelSuggestions> {
    return this.call('GET', '/model-suggestions')
  }

  listLocalModels(): Promise<LocalModelSummary[]> {
    return this.call('GET', '/local-models')
  }

  downloadLocalModel(id: string): Promise<LocalModelSummary> {
    return this.call('POST', `/local-models/download?model=${encodeURIComponent(id)}`)
  }

  registerCustomLocalReranker(id: string): Promise<LocalModelSummary> {
    return this.call('POST', '/local-models/custom', { id })
  }

  selfTestLocalModel(id: string): Promise<LocalModelSummary> {
    // Allow the five-minute worker deadline plus delivery and persistence.
    return this.call('POST', '/local-models/self-test', { id }, 330_000)
  }

  cancelLocalModel(id: string): Promise<LocalModelSummary> {
    return this.call('POST', `/local-models/cancel?model=${encodeURIComponent(id)}`)
  }

  removeLocalModel(id: string): Promise<LocalModelSummary> {
    return this.call('DELETE', `/local-models/remove?model=${encodeURIComponent(id)}`)
  }

  getOcrStatus(): Promise<{ status: string; progress: number; message: string }> {
    return this.call('GET', '/local-ocr')
  }

  /** Managed OvisOCR3 installer API (settings permission on the host). */
  getOcrInstallStatus(): Promise<OcrInstallStatus> {
    return this.call('GET', '/ocr/install-status')
  }

  installOcr(): Promise<OcrInstallStatus> {
    return this.call('POST', '/ocr/install', {})
  }

  cancelOcrInstall(): Promise<OcrInstallStatus> {
    return this.call('POST', '/ocr/install/cancel', {})
  }

  removeOcrInstall(expected: { root: string; revision: string }): Promise<{ removed: boolean; root: string }> {
    // Deleting ~1.8 GB can take a while on a cold filesystem.
    return this.call('DELETE', '/ocr/remove', expected, 120_000)
  }

  downloadOcr(): Promise<{ status: string; progress: number; message: string }> {
    return this.call('POST', '/local-ocr/download', {})
  }

  removeOcr(): Promise<{ deleted: boolean }> {
    return this.call('DELETE', '/local-ocr/remove')
  }

  migrateLocalModels(to: string): Promise<{ moved: number; from: string; to: string; samePath?: boolean }> {
    return this.tracked('/local-models/migrate', { to }, 'maintenance')
  }

  /** Prepare the selected/default cache directory without saving or moving models. */
  prepareLocalModelCacheDirectory(path = ''): Promise<{ path: string }> {
    return this.call('POST', '/local-models/cache-directory', { path })
  }

  listOllamaModels(baseUrl: string): Promise<{ models: Array<{ name: string; size?: number }> }> {
    return this.call('GET', `/local-ollama/tags?baseUrl=${encodeURIComponent(baseUrl)}`)
  }

  pullOllamaModel(model: string, baseUrl: string): Promise<{ started: boolean; jobId: string; endpoint: string }> {
    return this.call('POST', '/local-ollama/pull', { model, baseUrl })
  }

  cancelOllamaPull(model: string, jobId: string): Promise<{ cancelled: boolean }> {
    return this.call('DELETE', `/local-ollama/pull?model=${encodeURIComponent(model)}&jobId=${encodeURIComponent(jobId)}`)
  }

  deleteOllamaModel(model: string, baseUrl: string): Promise<{ deleted: boolean }> {
    return this.call('DELETE', '/local-ollama/delete', { model, baseUrl })
  }

  getOllamaPullStatus(model: string, jobId: string): Promise<{ status: string; progress: number; message: string }> {
    return this.call('GET', `/local-ollama/status?model=${encodeURIComponent(model)}&jobId=${encodeURIComponent(jobId)}`)
  }

  /** In-flight pulls, so the settings panel restores its cards after close/reopen. */
  listActiveOllamaPulls(): Promise<{ pulls: Array<{ jobId: string; model: string; endpoint: string; status: string; progress: number; message: string }> }> {
    return this.call('GET', '/local-ollama/pulls')
  }

  setConfig(overrides: Partial<KnowledgeConfig>): Promise<KnowledgeConfig> {
    return this.call('PUT', '/config', overrides)
  }

  /**
   * Embed one probe text through the given (or current) embedding config and
   * return the vector width (Cherry's dimension probe, run before a save).
   */
  probeEmbeddingDimensions(options: {
    baseId?: string
    provider?: EmbeddingProvider
    baseUrl?: string
    model?: string
    apiKey?: string
    inheritApiKey?: boolean
  } = {}): Promise<number> {
    return this.call('POST', '/probe-embedding-dimensions', options)
  }

  listBases(): Promise<BaseSummary[]> {
    return this.call('GET', '/bases')
  }

  createBase(
    name: string,
    description: string,
    group: string,
    config?: BaseConfig,
    sharepoint?: { target: string },
    forUpload = false,
  ): Promise<{ id: string; name: string }> {
    return this.call('POST', '/bases', {
      name,
      description,
      group,
      config,
      ...(sharepoint !== undefined ? { sharepoint } : {}),
      ...(forUpload ? { forUpload } : {}),
    })
  }

  updateBase(id: string, patch: { name?: string; description?: string; group?: string; config?: BaseConfig }): Promise<{ id: string; name: string }> {
    return this.call('PATCH', `/bases/${encodeURIComponent(id)}`, patch)
  }

  /** Run one Microsoft Graph delta sync for a SharePoint/OneDrive base. */
  syncSharePoint(baseId: string): Promise<SharePointSyncResult | { completed: true }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/sharepoint/sync`, {})
  }

  /** Origin, configured state and last delta run of a graph-backed base. */
  getSharePointStatus(baseId: string): Promise<SharePointStatus> {
    return this.call('GET', `/bases/${encodeURIComponent(baseId)}/sharepoint/status`)
  }

  /**
   * Batch file add with server-authoritative conflict detection: 'detect'
   * returns {status:'conflicts'} listing every collision (or 'clean'), and
   * 'rename'/'replace' add the whole batch under that strategy.
   */
  addFiles(
    baseId: string,
    files: Array<{ fileName: string; mimeType?: string; contentBase64?: string }>,
    conflict: 'detect' | 'rename' | 'replace',
    parentDirectoryId?: string,
  ): Promise<AddFilesResult> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/files-batch`, { files, conflict, parentDirectoryId })
  }

  /** Base that receives imports made without an explicit base selection. */
  getDefaultBase(): Promise<{ baseId: string | null; base: BaseSummary | null }> {
    return this.call('GET', '/default-base')
  }

  /** Set (or clear, with `null`) the default import base. */
  setDefaultBase(baseId: string | null): Promise<{ baseId: string | null; base: BaseSummary | null }> {
    return this.call('PUT', '/default-base', { baseId })
  }

  /** Resolve (and if needed create) the default base for a base-less import. */
  ensureDefaultBase(nameHint?: string): Promise<{
    baseId: string
    baseName: string
    baseCreated: boolean
    base: BaseSummary | null
  }> {
    return this.call('POST', '/default-base/ensure', nameHint === undefined ? {} : { nameHint })
  }

  /** Base-less batch import; returns the base that received the batch. */
  importFiles(
    files: Array<{ fileName: string; mimeType?: string; contentBase64?: string }>,
    conflict: 'detect' | 'rename' | 'replace',
    parentDirectoryId?: string,
    baseId?: string,
  ): Promise<DefaultImportResult> {
    return this.tracked('/import', {
      files,
      conflict,
      parentDirectoryId,
      ...(baseId !== undefined ? { baseId } : {}),
    })
  }

  deleteBase(id: string): Promise<{ deleted: boolean }> {
    return this.tracked(`/bases/${encodeURIComponent(id)}`, {}, 'operations', 'DELETE')
  }

  listGroups(): Promise<string[]> {
    return this.call('GET', '/groups')
  }

  createGroup(name: string): Promise<string[]> {
    return this.call('POST', '/groups', { name })
  }

  renameGroup(from: string, to: string): Promise<string[]> {
    return this.call('PATCH', '/groups', { from, to })
  }

  deleteGroup(name: string): Promise<{ deleted: boolean }> {
    return this.call('DELETE', '/groups', { name })
  }

  getKnowledgeToggle(): Promise<InvocationSettings> {
    return this.call('GET', '/knowledge-toggle')
  }

  setKnowledgeToggle(patch: InvocationPatch): Promise<InvocationSettings> {
    return this.call('PUT', '/knowledge-toggle', patch)
  }

  stats(baseId?: string): Promise<BaseStats> {
    return this.call('GET', baseId !== undefined ? `/bases/${encodeURIComponent(baseId)}/stats` : '/stats')
  }

  /** Admin metering overview (users, searches, tokens, storage estimate). */
  notifications(): Promise<KnowledgeNotification[]> {
    return this.call('GET', '/notifications')
  }

  authEvents(limit = 100): Promise<KnowledgeAuthEvent[]> {
    return this.call('GET', `/admin/auth-events?limit=${Math.max(1, Math.min(1_000, limit))}`)
  }

  markNotificationRead(id: string): Promise<{ read: boolean }> {
    return this.call('POST', `/notifications/${encodeURIComponent(id)}/read`)
  }

  usage(): Promise<UsageOverview> {
    return this.call('GET', '/usage')
  }

  researchRuns(userId: string, before?: string, signal?: AbortSignal): Promise<import('../../knowledge/research-work.js').ResearchPage> {
    const params = new URLSearchParams({ userId })
    if (before) params.set('before', before)
    return this.call('GET', '/usage/research?' + params, undefined, 60_000, signal)
  }

  setUserControls(userId: string, controls: { disabled?: boolean; storageLimitBytes?: number | null }): Promise<unknown> {
    return this.call('PATCH', `/admin/users/${encodeURIComponent(userId)}`, controls)
  }

  /** Admin daily search buckets for the last `days` UTC days. */
  usageTimeseries(days = 30): Promise<UsageTimeseriesPoint[]> {
    return this.call('GET', `/usage/timeseries?days=${encodeURIComponent(String(days))}`)
  }

  startReindexBase(baseId: string): Promise<{ jobId: string; total: number }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/reindex`)
  }

  estimateBaseExport(baseId: string): Promise<{ bytes: number; external: number }> {
    return this.call('POST', '/bases/' + encodeURIComponent(baseId) + '/export/estimate', {}, DOCUMENT_INDEX_TIMEOUT_MS)
  }

  exportBase(baseId: string, directory: string, exportId: string): Promise<{ path: string; bytes: number; documents: number; external: number; incomplete: number; resumeFailed: boolean; cleanupPending: boolean }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/export`, { directory, exportId })
  }

  followBaseExport(operationId: string): ReturnType<KnowledgeApi['exportBase']> {
    return this.followReceipt('/export', operationId, 'operations')
  }

  cancelBaseExport(baseId: string, exportId: string): Promise<{ cancelled: boolean }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/export/cancel`, { exportId })
  }

  restoreBase(baseId: string, name: string, config?: BaseConfig): Promise<{ id: string; name: string }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/restore`, { name, config })
  }

  getReindexJob(jobId: string): Promise<DirectoryImportStatus> {
    return this.call('GET', `/reindex/${encodeURIComponent(jobId)}`)
  }

  cancelReindexJob(jobId: string): Promise<{ cancelled: boolean }> {
    return this.call('POST', `/reindex/${encodeURIComponent(jobId)}/cancel`)
  }

  listDocuments(baseId: string): Promise<DocumentSummary[]> {
    return this.call('GET', `/bases/${encodeURIComponent(baseId)}/documents`)
  }

  addTextDocument(baseId: string, title: string, content: string, parentDirectoryId?: string): Promise<{ id: string; title: string; chunkCount: number }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/documents`, {
      baseId, title, content,
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
    })
  }

  addFileDocument(
    baseId: string,
    fileName: string,
    mimeType: string,
    contentBase64: string,
    conflict?: 'keep' | 'replace' | 'rename' | 'detect',
    parentDirectoryId?: string,
  ): Promise<{ id: string; title: string; chunkCount: number; skipped?: boolean }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/documents`, {
      baseId, fileName, mimeType, contentBase64, conflict,
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
    })
  }

  createDirectory(baseId: string, title: string, parentDirectoryId?: string): Promise<{ id: string; title: string }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/directories`, {
      baseId, title,
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
    })
  }

  addUrlDocument(baseId: string, url: string, parentDirectoryId?: string): Promise<{ id: string; title: string; chunkCount: number }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/documents`, {
      baseId, url,
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
    })
  }

  startDirectoryImport(baseId: string, path: string): Promise<{ jobId: string; total: number }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/import-directory`, { baseId, path })
  }

  importDirectoryTree(baseId: string, path: string): Promise<{
    imported: number
    directories: number
    errors: Array<{ file: string; error: string }>
    jobId?: string
    sourceId: string
    mode: 'created' | 'synced'
    sync: DirectorySyncResult
  }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/import-directory-tree`, { baseId, path }, DOCUMENT_INDEX_TIMEOUT_MS)
  }

  /** Import a local directory or single file by its absolute path (validated server-side). */
  importFromPath(baseId: string, path: string): Promise<{
    kind: 'directory' | 'file'
    imported: number
    errors: Array<{ file: string; error: string }>
    directories?: number
    jobId?: string
    sourceId?: string
    mode?: 'created' | 'synced'
    sync?: DirectorySyncResult
  }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/import-path`, { baseId, path })
  }

  /** Repoint the base's source path (validated server-side). */
  setBaseSourcePath(baseId: string, sourceId: string, path: string): Promise<{ set: number }> {
    return this.tracked(`/bases/${encodeURIComponent(baseId)}/source-path`, { baseId, sourceId, path }, 'maintenance')
  }

  getDirectoryImport(jobId: string): Promise<DirectoryImportStatus> {
    return this.call('GET', `/import-directory/${encodeURIComponent(jobId)}`)
  }

  cancelDirectoryImport(jobId: string): Promise<{ cancelled: boolean }> {
    return this.call('POST', `/import-directory/${encodeURIComponent(jobId)}/cancel`)
  }

  /** Global pause state. Requires the settings permission. */
  getProcessingStatus(): Promise<ProcessingStatus> {
    return this.call('GET', '/processing')
  }

  /** Stop admitting imports/uploads/reindexes and release accelerator workers. */
  pauseProcessing(): Promise<{ paused: boolean; disposedEmbedder: boolean }> {
    return this.call('POST', '/processing/pause')
  }

  /** Clear the pause, restore the embedding pool and wake parked tasks. */
  resumeProcessing(): Promise<{ paused: boolean; embedderRestored: boolean }> {
    return this.call('POST', '/processing/resume')
  }

  getIndexingStatus(): Promise<Array<{
    docId: string
    baseId: string
    title: string
    phase: IndexingPhase
    progress: number
    status?: 'running' | 'completed' | 'failed'
    processingProgress?: ProcessingProgress
    error?: { code: string; message: string }
  }>> {
    return this.call('GET', '/indexing-status')
  }

  getDocument(documentId: string, opts?: { rawTextLimit?: number; publication?: string; signal?: AbortSignal }): Promise<DocumentDetail> {
    const params = new URLSearchParams()
    if (opts?.rawTextLimit !== undefined) {
      params.set('rawTextLimit', String(opts.rawTextLimit))
      params.set('includeChunks', 'false')
    }
    if (opts?.publication) params.set('publication', opts.publication)
    return this.call('GET', `/documents/${encodeURIComponent(documentId)}${params.size ? '?' + params : ''}`, undefined, undefined, opts?.signal)
  }

  renameDocument(documentId: string, title: string): Promise<{ id: string; title: string }> {
    return this.tracked(`/documents/${encodeURIComponent(documentId)}`, { title }, 'operations', 'PATCH')
  }

  reindexDocument(documentId: string, mode?: 'reparse' | 'rechunk'): Promise<{ id: string; chunkCount: number; embeddingError?: string; sync?: DirectorySyncResult }> {
    return this.call('POST', `/documents/${encodeURIComponent(documentId)}/reindex`, mode === undefined ? undefined : { mode }, DOCUMENT_INDEX_TIMEOUT_MS)
  }

  setDirectorySyncInterval(sourceId: string, intervalMinutes: number): Promise<{ intervalMinutes: number }> {
    return this.call('PUT', `/documents/${encodeURIComponent(sourceId)}/sync-settings`, { intervalMinutes })
  }

  startDirectoryRescan(sourceId: string, runId: string): Promise<DirectoryScanSnapshot> {
    return this.call('POST', `/documents/${encodeURIComponent(sourceId)}/rescan`, { runId })
  }

  getDirectoryRescan(sourceId: string): Promise<DirectoryScanSnapshot> {
    return this.call('GET', `/documents/${encodeURIComponent(sourceId)}/rescan`)
  }

  cancelProcessing(documentId: string): Promise<{ cancelled: boolean }> {
    return this.call('POST', `/documents/${encodeURIComponent(documentId)}/cancel`)
  }

  readDocumentEvidence(documentId: string, options: { revision?: string; pageIndex?: number; blockId?: string; blockOffset?: number; maxTokens?: number } = {}): Promise<DocumentEvidence> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(options)) if (value !== undefined) params.set(key, String(value))
    return this.call('GET', `/documents/${encodeURIComponent(documentId)}/evidence?${params}`)
  }

  refreshUrlDocument(documentId: string): Promise<{ changed: boolean; title: string; chunkCount: number }> {
    return this.call('POST', `/documents/${encodeURIComponent(documentId)}/refresh`, undefined, DOCUMENT_INDEX_TIMEOUT_MS)
  }

  reindexDocuments(ids: string[]): Promise<{ reindexed: number; skipped: number; failed: number; items: DirectorySyncItem[] }> {
    return this.tracked('/documents/reindex', { ids })
  }

  /** Preview the subtree and durable snapshots a delete would remove. */
  getDeleteImpact(documentId: string): Promise<DeleteImpact> {
    return this.call('GET', `/documents/${encodeURIComponent(documentId)}/delete-impact`)
  }

  getDeleteImpacts(ids: string[]): Promise<DeleteImpact[]> {
    return this.call('POST', '/documents/delete-impact', { ids })
  }

  deleteDocument(id: string, impact?: DeleteImpact): Promise<{ deleted: boolean }> {
    return this.tracked(`/documents/${encodeURIComponent(id)}`, impact ? {
      recursive: impact.requiresRecursive, revisions: { [id]: impact.revision },
    } : {}, 'operations', 'DELETE')
  }

  /** Delete a selection. `deleted` is the number of documents removed (including
   *  the descendants of a selected directory); `roots` is the folded count. */
  deleteDocuments(ids: string[], impacts?: DeleteImpact[]): Promise<{ deleted: number; roots: number }> {
    const revisions = impacts && Object.fromEntries(impacts.map(item => [item.documentId, item.revision]))
    return this.tracked('/documents', {
      ids, recursive: impacts?.some(item => item.requiresRecursive) ?? false, revisions,
    }, 'operations', 'DELETE')
  }

  listChunks(documentId: string, limit?: number, offset = 0, publication?: string, signal?: AbortSignal): Promise<ChunkView[]> {
    const params = new URLSearchParams()
    if (limit !== undefined) params.set('limit', String(limit))
    if (offset) params.set('offset', String(offset))
    params.set('includeEmbeddings', 'false')
    if (publication) params.set('publication', publication)
    return this.call('GET', `/documents/${encodeURIComponent(documentId)}/chunks?${params.toString()}`, undefined, undefined, signal)
  }

  search(request: {
    query: string
    baseId?: string
    baseIds?: string[]
    topK?: number
    mode?: SearchMode
    threshold?: number
    filter?: {
      docIds?: string[]
      excludeDocIds?: string[]
      titleIncludes?: string
      titleExcludes?: string[]
      sourceTypes?: string[]
      updatedAfter?: number
      updatedBefore?: number
    }
  }): Promise<SearchResult> {
    return this.call('POST', '/search', request, SEARCH_RESPONSE_MS)
  }
}
