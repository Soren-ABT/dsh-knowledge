/**
 * Browser fetch client for the knowledge host service. Same-origin JSON calls
 * against `/knowledge/*`, with local types mirroring the host vocabulary (the
 * client bundle never imports host modules).
 * @module dsh-knowledge/client/api
 */

import { checkSession, sessionChanged } from './session-events.js'
import type { DocumentProcessingInfo, DocumentSourceSpan, MineruTier, ParsedAsset, ParsedBlock, ProcessingProgress, ProcessorCapabilities } from '../../knowledge/processing-types.js'
import type { MineruDeploymentPlan, MineruDeploymentStatus, MineruPythonDiscovery, MineruPythonEnvironment } from '../../knowledge/mineru-deployment-types.js'
import type { DirectoryScanProgress, DirectoryScanSnapshot, SharePointResolvedDrive, SharePointSyncItem, SharePointSyncResult, SharePointSyncRun } from '../../knowledge/types.js'
import type { OneDriveStatus, OneDriveSyncResult } from '../../knowledge/onedrive.js'
export type { DirectoryScanProgress, DirectoryScanSnapshot, SharePointResolvedDrive, SharePointSyncItem, SharePointSyncResult, SharePointSyncRun, OneDriveStatus, OneDriveSyncResult }
export type { MineruDeploymentPlan, MineruDeploymentStatus, MineruPythonDiscovery, MineruPythonEnvironment }
export type { DocumentProcessingInfo, DocumentSourceSpan, MineruTier, ParsedAsset, ParsedBlock, ProcessingProgress, ProcessorCapabilities }

export type AuthMode = 'none' | 'local' | 'ad'
export type Permission = 'read' | 'settings' | 'sync' | 'models' | 'policy'

export interface PublicSessionUser {
  id: string
  name: string
  kind: 'local' | 'ad'
  groups: string[]
  permissions: Permission[]
}

export interface AuthStatus {
  mode: AuthMode
  signedIn: boolean
  user?: PublicSessionUser
  canConfigure: boolean
  bootstrap: boolean
}

export interface SharePointSource {
  target: string
  siteId?: string
  driveId: string
  oneDrive?: boolean
  lastSync?: SharePointSyncRun
}

export interface SharePointStatus {
  configured: boolean
  source?: SharePointSource
  lastSync?: SharePointSyncRun
}

export interface KnowledgeAuthEvent {
  userId: string
  kind: string
  ok: boolean
  detail: string
  at: number
}

export type EmbeddingProvider = 'openai' | 'ollama' | 'local' | 'none'
export type SearchMode = 'auto' | 'hybrid' | 'vector' | 'lexical'

export interface BaseConfig {
  embeddingProvider?: EmbeddingProvider
  embeddingBaseUrl?: string
  embeddingModel?: string
  embeddingApiKey?: string
  /** Per-base opt-out. Omit to allow the configured or global reranker. */
  rerankEnabled?: boolean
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
  urlRefreshHours?: number
  imageCaptionProvider?: 'off' | 'openai' | 'ollama'
  imageCaptionModel?: string
  imageCaptionBaseUrl?: string
  imageCaptionApiKey?: string
  autoRetrieve?: boolean
  injectUsagePrompt?: boolean
  autoRetrieveWeight?: number
  resumeInterruptedOnStartup?: boolean
  shared?: boolean
  ownerId?: string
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
  /** Directory path / file name / URL / 'node'. */
  text: string
  /** Absolute tracked path when this source can be repointed. */
  sourcePath?: string
  /** True when backed by a tracked local path (preserved even when sourcePath is redacted). */
  bound?: boolean
}

export interface BaseSummary {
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
  createdAt: number
  updatedAt: number
}

/** One itemized outcome of a directory synchronization, mirroring the host. */
export interface DirectorySyncItem {
  relativePath: string
  kind: 'file' | 'directory'
  documentId?: string
  action: 'created' | 'updated' | 'unchanged' | 'deleted' | 'failed'
  error?: { code: string; message: string }
}

/** The truthful aggregate a directory import or rescan returns. */
export interface DirectorySyncResult {
  sourceId: string
  status: 'synced' | 'unchanged' | 'partial'
  created: number
  updated: number
  unchanged: number
  deleted: number
  failed: number
  items: DirectorySyncItem[]
}

export interface DirectorySyncRun {
  runId?: string
  startedAt: number
  finishedAt: number
  status: DirectorySyncResult['status'] | 'failed'
  created: number
  updated: number
  unchanged: number
  deleted: number
  failed: number
  error?: string
}

/** Read-only preview of what one delete would remove. The panel fetches this
 *  before a destructive call so a cascading directory delete is never silent. */
export interface DeleteImpact {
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
  /** True when backed by a tracked local path (preserved even when sourcePath is redacted). */
  bound?: boolean
  charCount: number
  tokenCount?: number
  chunkCount: number
  childCount?: number
  embedded: boolean
  embeddingProgress?: { completed: number; total: number }
  embeddingError?: string
  errorCode?: 'interrupted' | 'dimension_mismatch' | 'parse_failed' | 'embedding_provider'
  status?: 'pending' | 'processing' | 'completed' | 'failed'
  indexingProgress?: number
  indexingPhase?: 'parsing' | 'embedding'
  processing?: DocumentProcessingInfo
  processingProgress?: ProcessingProgress
  createdAt: number
  updatedAt?: number
}

export interface DirectoryRequest {
  parent?: string
  query: string
  page: number
  size: number
}

export interface DirectoryPage {
  documents: DocumentSummary[]
  context: DocumentSummary[]
  page: number
  count: number
  total: number
  scheduled: boolean
  scans: DirectoryScanProgress[]
  active: string[]
  failed: string[]
  importing: string[]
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
  embeddingApiKey: string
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
  vectorIndex?: 'exact' | 'int8' | 'compact'
  similarityThreshold: number
  mmrDiversity: number
  rrfVectorWeight: number
  embeddingBatchSize: number
  semanticChunk: boolean
  semanticChunkThreshold: number
  chunkTokenLimit: number
  conflictStrategy: 'keep' | 'replace' | 'rename'
  urlRefreshHours: number
  imageCaptionProvider: 'off' | 'openai' | 'ollama'
  imageCaptionModel: string
  imageCaptionBaseUrl: string
  imageCaptionApiKey: string
  localModelCacheDir: string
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
  /** Ask the model to cite auto-retrieve source labels (default true). */
  autoRetrieveCitation?: boolean
  injectUsagePrompt?: boolean
  autoRetrieveWeight: number
  /** Local-model worker idle timeout in ms (0 = never release; keeps the
   *  model hot and avoids an onnxruntime binding reload on respawn). */
  localWorkerIdleTimeoutMs: number
}

export interface SearchHit {
  hop?: { viaChunkId: string; kind: 'identifier' | 'quote' | 'name' | 'terms'; scoreKind: 'lexical_relevance'; focus: string }
  semanticFocus?: number
  semanticFocusEnd?: number
  semanticChunkId?: string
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
  semanticRoute?: 'base' | 'focus' | 'forced'
  pairRanked?: boolean
  graphRanked?: boolean
  graphReader?: boolean
  graphContextual?: boolean
  evidenceReader?: boolean
  evidenceStatus?: 'candidate' | 'insufficient' | 'unavailable'
  query: string
  mode: SearchMode
  scoreKind?: 'lexical_relevance' | 'vector_similarity' | 'rrf' | 'adaptive_fusion' | 'graph_fusion' | 'rerank'
  retrieval?: {
    requestedMode: SearchMode
    effectiveMode: SearchMode
    lexical: { attempted: boolean; succeeded: boolean; returnedCount: number; errorCode?: string }
    vector: {
      attempted: boolean; succeeded: boolean; returnedCount: number; errorCode?: string
      vectorMode?: 'exact' | 'int8' | 'mixed'; rescored?: number
    }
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
  staleEmbeddings?: boolean
  staleChunkCount?: number
}

export interface DocumentDetail {
  embeddingProgress?: { completed: number; total: number }
  embeddingError?: string
  errorCode?: string
  id: string
  baseId: string
  title: string
  sourceType: 'text' | 'file' | 'url' | 'directory'
  fileName?: string
  url?: string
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

export class KnowledgeApi {
  private async request(method: string, path: string, body?: unknown, timeoutMs = 60_000, signal?: AbortSignal, etag?: string): Promise<Response> {
    const timeout = AbortSignal.timeout(timeoutMs)
    const response = await fetch(`/knowledge${path}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(method !== 'GET' ? { 'x-dsh-knowledge-management': '1' } : {}),
        ...(path.startsWith('/processors/managed/') ? { 'x-dsh-mineru-management': '1' } : {}),
        ...(etag ? { 'If-None-Match': etag } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // A hung host must not pin the panel's busy state forever: fail the
      // call with a clear error instead of an indefinite spinner. Long-running
      // jobs (reindex of a whole base) pass a larger budget so a slow sweep is
      // not cut short while the server is still working.
      signal: signal && typeof AbortSignal.any === 'function' ? AbortSignal.any([signal, timeout]) : timeout,
    })
    if (!path.startsWith('/auth/')) checkSession(response)
    return response
  }

  private async call<T>(method: string, path: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    const response = await this.request(method, path, body, timeoutMs, signal)
    const value = await this.readEnvelope<T>(response)
    if (path === '/auth/logout') sessionChanged('clear', response)
    if (path === '/auth/login' || path === '/auth/password') sessionChanged('refresh', response)
    return value
  }

  private async readEnvelope<T>(response: Response): Promise<T> {
    let envelope: Envelope<T>
    try {
      envelope = (await response.json()) as Envelope<T>
    } catch {
      // A gateway/proxy may answer with a non-JSON error page.
      throw new Error(`knowledge request failed (HTTP ${response.status})`)
    }
    if (!response.ok || envelope.ok !== true || envelope.value === undefined) {
      throw new Error(envelope.error?.message ?? `knowledge request failed (HTTP ${response.status})`)
    }
    return envelope.value
  }

  getConfig(signal?: AbortSignal): Promise<KnowledgeConfig> {
    return this.call('GET', '/config', undefined, undefined, signal)
  }

  authStatus(signal?: AbortSignal): Promise<AuthStatus> {
    return this.call('GET', '/auth/status', undefined, undefined, signal)
  }

  login(credentials: { username?: string; password: string }): Promise<AuthStatus> {
    return this.call('POST', '/auth/login', credentials)
  }

  logout(): Promise<{ signedOut: boolean }> {
    return this.call('POST', '/auth/logout', {})
  }

  setAdminPassword(password: string, setupToken?: string): Promise<AuthStatus> {
    return this.call('POST', '/auth/password', {
      password,
      ...(setupToken !== undefined ? { setupToken } : {}),
    })
  }

  authEvents(limit = 100): Promise<KnowledgeAuthEvent[]> {
    return this.call('GET', `/admin/auth-events?limit=${Math.max(1, Math.min(1_000, limit))}`)
  }

  resolveSharePoint(target: string): Promise<SharePointResolvedDrive> {
    return this.call('POST', '/sharepoint/resolve', { target })
  }

  getSharePointStatus(baseId: string): Promise<SharePointStatus> {
    return this.call('GET', `/bases/${encodeURIComponent(baseId)}/sharepoint/status`)
  }

  syncSharePoint(baseId: string): Promise<SharePointSyncResult> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/sharepoint/sync`, {}, 16 * 60_000)
  }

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

  planMineruDeployment(root: string, existingModels?: string, pythonExecutable?: string): Promise<MineruDeploymentPlan> {
    return this.call('POST', '/processors/managed/plan', { root, existingModels, pythonExecutable }, 310_000)
  }
  detectMineruPython(executable?: string): Promise<MineruPythonDiscovery> { return this.call('POST', '/processors/managed/python', { executable }, 70_000) }

  mineruDeploymentStatus(signal?: AbortSignal): Promise<MineruDeploymentStatus> { return this.call('GET', '/processors/managed/status', undefined, undefined, signal) }
  prepareMineruDeployment(planId: string): Promise<MineruDeploymentStatus> { return this.call('POST', '/processors/managed/prepare', { planId, confirm: true }) }
  mineruDeploymentAction(action: 'start' | 'stop' | 'cancel'): Promise<MineruDeploymentStatus> { return this.call('POST', `/processors/managed/${action}`, {}) }
  useManagedMineru(): Promise<{ applied: boolean }> { return this.call('POST', '/processors/managed/use', {}) }

  checkProcessor(baseId?: string): Promise<ProcessorCapabilities> {
    return this.call('POST', '/processors/check', baseId === undefined ? {} : { baseId })
  }

  getLocalModelStatus(model?: string, signal?: AbortSignal): Promise<LocalModelStatus> {
    const query = model !== undefined ? `?model=${encodeURIComponent(model)}` : ''
    return this.call('GET', `/local-model-status${query}`, undefined, undefined, signal)
  }

  getModelSuggestions(signal?: AbortSignal): Promise<ModelSuggestions> {
    return this.call('GET', '/model-suggestions', undefined, undefined, signal)
  }

  listLocalModels(signal?: AbortSignal): Promise<LocalModelSummary[]> {
    return this.call('GET', '/local-models', undefined, undefined, signal)
  }

  downloadLocalModel(id: string): Promise<LocalModelSummary> {
    return this.call('POST', `/local-models/download?model=${encodeURIComponent(id)}`)
  }

  registerCustomLocalReranker(id: string): Promise<LocalModelSummary> {
    return this.call('POST', '/local-models/custom', { id })
  }

  selfTestLocalModel(id: string): Promise<LocalModelSummary> {
    return this.call('POST', '/local-models/self-test', { id })
  }

  cancelLocalModel(id: string): Promise<LocalModelSummary> {
    return this.call('POST', `/local-models/cancel?model=${encodeURIComponent(id)}`)
  }

  removeLocalModel(id: string): Promise<LocalModelSummary> {
    return this.call('DELETE', `/local-models/remove?model=${encodeURIComponent(id)}`)
  }

  getOcrStatus(signal?: AbortSignal): Promise<{ status: string; progress: number; message: string }> {
    return this.call('GET', '/local-ocr', undefined, undefined, signal)
  }

  downloadOcr(): Promise<{ status: string; progress: number; message: string }> {
    return this.call('POST', '/local-ocr/download', {})
  }

  removeOcr(): Promise<{ deleted: boolean }> {
    return this.call('DELETE', '/local-ocr/remove')
  }

  migrateLocalModels(to: string): Promise<{ moved: number; from: string; to: string }> {
    return this.call('POST', '/local-models/migrate', { to })
  }

  /** Prepare the selected/default cache directory without saving or moving models. */
  prepareLocalModelCacheDirectory(path = ''): Promise<{ path: string }> {
    return this.call('POST', '/local-models/cache-directory', { path })
  }

  listOllamaModels(baseUrl: string, signal?: AbortSignal): Promise<{ models: Array<{ name: string; size?: number }> }> {
    return this.call('GET', `/local-ollama/tags?baseUrl=${encodeURIComponent(baseUrl)}`, undefined, undefined, signal)
  }

  pullOllamaModel(model: string, baseUrl: string): Promise<{ started: boolean }> {
    return this.call('POST', '/local-ollama/pull', { model, baseUrl })
  }

  cancelOllamaPull(model: string): Promise<{ cancelled: boolean }> {
    return this.call('DELETE', `/local-ollama/pull?model=${encodeURIComponent(model)}`)
  }

  deleteOllamaModel(model: string, baseUrl: string): Promise<{ deleted: boolean }> {
    return this.call('DELETE', '/local-ollama/delete', { model, baseUrl })
  }

  getOllamaPullStatus(model: string, signal?: AbortSignal): Promise<{ status: string; progress: number; message: string }> {
    return this.call('GET', `/local-ollama/status?model=${encodeURIComponent(model)}`, undefined, undefined, signal)
  }

  /** In-flight pulls, so the settings panel restores its cards after close/reopen. */
  listActiveOllamaPulls(signal?: AbortSignal): Promise<{ pulls: Array<{ model: string; status: string; progress: number; message: string }> }> {
    return this.call('GET', '/local-ollama/pulls', undefined, undefined, signal)
  }

  setConfig(overrides: Partial<KnowledgeConfig>): Promise<KnowledgeConfig> {
    return this.call('PUT', '/config', overrides)
  }

  /**
   * Embed one probe text through the given (or current) embedding config and
   * return the vector width (Cherry's dimension probe, run before a save).
   */
  probeEmbeddingDimensions(options: {
    provider?: EmbeddingProvider
    baseUrl?: string
    model?: string
    apiKey?: string
  } = {}): Promise<number> {
    return this.call('POST', '/probe-embedding-dimensions', options)
  }

  listBases(signal?: AbortSignal): Promise<BaseSummary[]> {
    return this.call('GET', '/bases', undefined, undefined, signal)
  }

  createBase(name: string, description: string, group: string, config?: BaseConfig): Promise<{ id: string; name: string }> {
    return this.call('POST', '/bases', { name, description, group, config })
  }

  updateBase(id: string, patch: { name?: string; description?: string; group?: string; config?: BaseConfig }): Promise<{ id: string; name: string }> {
    return this.call('PATCH', `/bases/${encodeURIComponent(id)}`, patch)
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
  ): Promise<
    { status: 'conflicts'; conflicts: string[] }
    | { status: 'clean' }
    | { status: 'added'; accepted: Array<{ id: string; title: string; fileName: string; skipped?: boolean }> }
  > {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/files-batch`, { files, conflict, parentDirectoryId })
  }

  deleteBase(id: string): Promise<{ deleted: boolean }> {
    return this.call('DELETE', `/bases/${encodeURIComponent(id)}`)
  }

  listGroups(signal?: AbortSignal): Promise<string[]> {
    return this.call('GET', '/groups', undefined, undefined, signal)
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

  getKnowledgeToggle(signal?: AbortSignal): Promise<{ enabled: boolean; enabledBaseIds: string[] | null }> {
    return this.call('GET', '/knowledge-toggle', undefined, undefined, signal)
  }

  setKnowledgeToggle(patch: { enabled?: boolean; enabledBaseIds?: string[] | null }): Promise<{ enabled: boolean; enabledBaseIds: string[] | null }> {
    return this.call('PUT', '/knowledge-toggle', patch)
  }

  stats(baseId?: string, signal?: AbortSignal): Promise<BaseStats> {
    return this.call('GET', baseId !== undefined ? `/bases/${encodeURIComponent(baseId)}/stats` : '/stats', undefined, undefined, signal)
  }

  startReindexBase(baseId: string): Promise<{ jobId: string; total: number }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/reindex`)
  }

  restoreBase(baseId: string, name: string, config?: BaseConfig): Promise<{ id: string; name: string }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/restore`, { name, config })
  }

  getReindexJob(jobId: string): Promise<DirectoryImportStatus> {
    return this.call('GET', `/reindex/${encodeURIComponent(jobId)}`)
  }

  cancelReindexJob(jobId: string): Promise<{ cancelled: boolean }> {
    return this.call('POST', `/reindex/${encodeURIComponent(jobId)}/cancel`)
  }

  listDocuments(baseId: string, signal?: AbortSignal): Promise<DocumentSummary[]> {
    return this.call('GET', `/bases/${encodeURIComponent(baseId)}/documents`, undefined, undefined, signal)
  }

  async documentPage(baseId: string, page: DirectoryRequest, signal: AbortSignal): Promise<DirectoryPage | undefined> {
    const params = new URLSearchParams({ page: String(page.page), size: String(page.size) })
    if (page.parent !== undefined) params.set('parent', page.parent)
    if (page.query) params.set('query', page.query)
    const response = await this.request('GET', `/bases/${encodeURIComponent(baseId)}/document-page?${params}`, undefined, undefined, signal)
    // Older hosts expose only the original snapshot endpoint.
    if (response.status === 404) return undefined
    return this.readEnvelope<DirectoryPage>(response)
  }

  /** A validator belongs to the panel's current inventory. It is never
   * shared across panels or persisted in a browser cache. */
  async listDocumentSnapshot(baseId: string, signal?: AbortSignal, previous?: string): Promise<{
    documents?: DocumentSummary[]; etag?: string
  }> {
    const response = await this.request('GET', `/bases/${encodeURIComponent(baseId)}/documents`, undefined, undefined, signal, previous)
    const etag = response.headers.get('etag') ?? undefined
    if (response.status === 304 && previous && etag === previous) return { etag }
    return { documents: await this.readEnvelope<DocumentSummary[]>(response), etag }
  }

  addTextDocument(baseId: string, title: string, content: string, parentDirectoryId?: string): Promise<{ id: string; title: string; chunkCount: number }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/documents`, {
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
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/documents`, {
      baseId, fileName, mimeType, contentBase64, conflict,
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
    })
  }

  createDirectory(baseId: string, title: string, parentDirectoryId?: string): Promise<{ id: string; title: string }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/directories`, {
      baseId, title,
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
    })
  }

  addUrlDocument(baseId: string, url: string, parentDirectoryId?: string): Promise<{ id: string; title: string; chunkCount: number }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/documents`, {
      baseId, url,
      ...(parentDirectoryId !== undefined ? { parentDirectoryId } : {}),
    }, DOCUMENT_INDEX_TIMEOUT_MS)
  }

  startDirectoryImport(baseId: string, path: string): Promise<{ jobId: string; total: number }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/import-directory`, { baseId, path })
  }

  importDirectoryTree(baseId: string, path: string): Promise<{
    imported: number
    directories: number
    errors: Array<{ file: string; error: string }>
    sourceId: string
    mode: 'created' | 'synced'
    sync: DirectorySyncResult
  }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/import-directory-tree`, { baseId, path })
  }

  /** Import a local directory or single file by its absolute path (validated server-side). */
  importFromPath(baseId: string, path: string): Promise<{
    kind: 'directory' | 'file'
    imported: number
    errors: Array<{ file: string; error: string }>
    directories?: number
    sourceId?: string
    mode?: 'created' | 'synced'
    sync?: DirectorySyncResult
  }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/import-path`, { baseId, path }, 30 * 60_000)
  }

  /** Repoint the base's source path (validated server-side). */
  setBaseSourcePath(baseId: string, sourceId: string, path: string): Promise<{ set: number }> {
    return this.call('POST', `/bases/${encodeURIComponent(baseId)}/source-path`, { baseId, sourceId, path })
  }

  getDirectoryImport(jobId: string): Promise<DirectoryImportStatus> {
    return this.call('GET', `/import-directory/${encodeURIComponent(jobId)}`)
  }

  cancelDirectoryImport(jobId: string): Promise<{ cancelled: boolean }> {
    return this.call('POST', `/import-directory/${encodeURIComponent(jobId)}/cancel`)
  }

  getIndexingStatus(signal?: AbortSignal): Promise<Array<{
    docId: string
    baseId: string
    title: string
    phase: 'parsing' | 'embedding'
    progress: number
    status?: 'running' | 'failed'
    processingProgress?: ProcessingProgress
    error?: { code: string; message: string }
  }>> {
    return this.call('GET', '/indexing-status', undefined, undefined, signal)
  }

  getDocument(documentId: string, opts?: { rawTextLimit?: number }, signal?: AbortSignal): Promise<DocumentDetail> {
    const query = opts?.rawTextLimit !== undefined
      ? `?rawTextLimit=${encodeURIComponent(String(opts.rawTextLimit))}&includeChunks=false`
      : ''
    return this.call('GET', `/documents/${encodeURIComponent(documentId)}${query}`, undefined, undefined, signal)
  }

  renameDocument(documentId: string, title: string): Promise<{ id: string; title: string }> {
    return this.call('PATCH', `/documents/${encodeURIComponent(documentId)}`, { title })
  }

  reindexDocument(documentId: string, mode?: 'reparse' | 'rechunk'): Promise<{ id: string; chunkCount: number; sync?: DirectorySyncResult }> {
    return this.call('POST', `/documents/${encodeURIComponent(documentId)}/reindex`, mode === undefined ? undefined : { mode }, DOCUMENT_INDEX_TIMEOUT_MS)
  }

  setDirectorySyncInterval(sourceId: string, intervalMinutes: number): Promise<{ intervalMinutes: number }> {
    return this.call('PUT', `/documents/${encodeURIComponent(sourceId)}/sync-settings`, { intervalMinutes })
  }

  startDirectoryRescan(sourceId: string, runId: string): Promise<DirectoryScanSnapshot> {
    return this.call('POST', `/documents/${encodeURIComponent(sourceId)}/rescan`, { runId })
  }

  getDirectoryRescan(sourceId: string, signal?: AbortSignal): Promise<DirectoryScanSnapshot> {
    return this.call('GET', `/documents/${encodeURIComponent(sourceId)}/rescan`, undefined, undefined, signal)
  }

  cancelProcessing(documentId: string): Promise<{ cancelled: boolean }> {
    return this.call('POST', `/documents/${encodeURIComponent(documentId)}/cancel`)
  }

  readDocumentEvidence(documentId: string, options: { revision?: string; pageIndex?: number; blockId?: string; blockOffset?: number; maxTokens?: number } = {}, signal?: AbortSignal): Promise<DocumentEvidence> {
    const params = new URLSearchParams()
    for (const [key, value] of Object.entries(options)) if (value !== undefined) params.set(key, String(value))
    return this.call('GET', `/documents/${encodeURIComponent(documentId)}/evidence?${params}`, undefined, undefined, signal)
  }

  refreshUrlDocument(documentId: string): Promise<{ changed: boolean; title: string; chunkCount: number }> {
    return this.call('POST', `/documents/${encodeURIComponent(documentId)}/refresh`, undefined, DOCUMENT_INDEX_TIMEOUT_MS)
  }

  reindexDocuments(ids: string[], mode?: 'reparse' | 'rechunk'): Promise<{ reindexed: number; skipped: number; failed: number; items: DirectorySyncItem[] }> {
    return this.call('POST', '/documents/reindex', { ids, ...(mode !== undefined ? { mode } : {}) }, 30 * 60_000)
  }

  /** Preview the subtree and durable snapshots a delete would remove. */
  getDeleteImpact(documentId: string): Promise<DeleteImpact> {
    return this.call('GET', `/documents/${encodeURIComponent(documentId)}/delete-impact`)
  }

  deleteDocument(id: string, recursive = false): Promise<{ deleted: boolean }> {
    const query = recursive ? '?recursive=true' : ''
    return this.call('DELETE', `/documents/${encodeURIComponent(id)}${query}`)
  }

  /** Delete a selection. `deleted` is the number of documents removed (including
   *  the descendants of a selected directory); `roots` is the folded count. */
  deleteDocuments(ids: string[], recursive = false): Promise<{ deleted: number; roots: number }> {
    return this.call('DELETE', '/documents', { ids, recursive })
  }

  listChunks(documentId: string, limit?: number, offset?: number, signal?: AbortSignal): Promise<ChunkView[]> {
    const params = new URLSearchParams()
    if (limit !== undefined) params.set('limit', String(limit))
    if (offset !== undefined) params.set('offset', String(offset))
    // The route returns every stored vector unless told otherwise; the preview
    // never reads them, and they are the bulk of the payload on a large document.
    params.set('includeEmbeddings', 'false')
    return this.call('GET', `/documents/${encodeURIComponent(documentId)}/chunks?${params.toString()}`, undefined, undefined, signal)
  }

  search(request: {
    query: string
    baseId?: string
    baseIds?: string[]
    topK?: number
    groupByDocument?: boolean
    semantic?: boolean
    adaptive?: boolean
    requireEvidence?: boolean
    multiHop?: boolean
    exactVector?: boolean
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
  }, signal?: AbortSignal): Promise<SearchResult> {
    return this.call('POST', '/search', request, undefined, signal)
  }
}
