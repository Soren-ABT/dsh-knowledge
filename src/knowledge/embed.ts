/**
 * Embedding providers. `openai` targets any OpenAI-compatible `/embeddings`
 * endpoint; `ollama` targets a local Ollama server; `local` runs an embedding
 * model through transformers.js in a DEDICATED CHILD PROCESS: the ~600MB
 * model and every inference tensor live off the main process, so a large
 * import batch can never freeze the host and native failures are recoverable.
 * Every provider returns one L2-normalized vector per input text.
 * @module dsh-knowledge/knowledge/embed
 */

import { rm } from 'node:fs/promises'
import { EmbeddingReadinessWriter, isDownloadedAt, localModelFingerprint, readEmbeddingReadiness, type LocalEmbeddingReadiness } from './embedding-readiness.js'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { fork, type ChildProcess } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { httpFetch } from './net.js'
import { validateHuggingFaceRepoId } from './hf-repo.js'
import { checkWeightDirectory, promoteDownload, removeWeightFiles, requireVacantWeightDirectory } from './local-weight-cache.js'
import {
  LOCAL_EMBED_PROTOCOL_VERSION,
  isLocalEmbedProgress,
  isLocalEmbedResponse,
  type LocalEmbedOperation,
  type LocalEmbedResponse,
} from './embed-protocol.js'
import { loadLocalReranker, rerankInLocalProcess } from './local-rerank.js'
import { ensureWellFormed } from './text-safety.js'
import { isEmbeddingOutOfMemory } from './embedding-batch.js'
import type { EmbeddingProvider } from './types.js'


/** Default in-process model — the ONNX repo Cherry Studio ships. */
export const DEFAULT_LOCAL_MODEL = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'

let cacheDirOverride: string | undefined
let hfEndpointOverride: string | undefined

/**
 * Override the local-model cache root from deployment config. An empty or
 * unset value falls back to DSH's shared home resolution (`$DSH_HOME` → `~/.dsh`).
 */
export function setLocalModelCacheDir(dir: string | undefined): void {
  const previous = localModelCacheDir()
  cacheDirOverride = dir !== undefined && dir.trim() !== ''
    ? resolve(expandHomePath(dir.trim()))
    : undefined
  if (previous !== localModelCacheDir()) {
    localModelStatus.clear()
    // Switching back without touching the child can reuse its original
    // runner. A different directory must never inherit that residency.
    if (localActiveModelId && localActiveCacheDir === localModelCacheDir()) {
      markRuntimeLoaded(localActiveModelId, localActiveCacheDir)
    }
  }
}

/**
 * Override the Hugging Face endpoint from deployment/runtime config — the
 * mirror switch for networks that cannot reach huggingface.co directly
 * (e.g. `https://hf-mirror.com`). An empty value falls back to the
 * `HF_ENDPOINT` environment variable, then to the official hub.
 */
export function setHfEndpoint(url: string | undefined): void {
  hfEndpointOverride = url !== undefined && url.trim() !== ''
    ? url.trim().replace(/\/+$/, '')
    : undefined
}

/** The effective HF endpoint override (mirror), or undefined (tests/telemetry). */
export function getHfEndpoint(): string | undefined {
  return hfEndpointOverride ?? (process.env.HF_ENDPOINT?.trim().replace(/\/+$/, '') || undefined)
}

export function expandHomePath(input: string): string {
  if (input === '~') return homedir()
  if (input.startsWith('~/') || input.startsWith('~\\')) return join(homedir(), input.slice(2))
  return input
}

/** Persistent cache directory for downloaded local models (mirrors DSH's `resolveDshHome`). */
export function localModelCacheDir(): string {
  return cacheDirOverride ?? defaultLocalModelCacheDir()
}

export function defaultLocalModelCacheDir(): string {
  const envHome = typeof process !== 'undefined' ? process.env.DSH_HOME : undefined
  const home = envHome !== undefined && envHome.trim() !== ''
    ? resolve(expandHomePath(envHome.trim()))
    : join(homedir(), '.dsh')
  return join(home, 'cache', 'dsh-knowledge', 'local-models')
}

/** Embed many texts into normalized vectors. Throws when the provider is `none` or the call fails. */
export async function embedTexts(
  provider: EmbeddingProvider,
  baseUrl: string,
  model: string,
  apiKey: string,
  texts: readonly string[],
  signal?: AbortSignal,
  retryAllowed?: () => boolean,
): Promise<number[][]> {
  throwIfAborted(signal)
  if (texts.length === 0) return []
  if (provider === 'none') throw new Error('embedding provider is "none" — configure an endpoint or a local model, or keep lexical search')
  const safeTexts = texts.map(ensureWellFormed)
  if (provider === 'local') {
    // The owning search can stop waiting immediately while the isolated child
    // finishes its current job; only a hard fault terminates that child.
    const id = validateHuggingFaceRepoId(model.trim() || DEFAULT_LOCAL_MODEL)
    return await withAbortSignal(embedLocal(id, safeTexts, signal), signal)
  }
  if (model.trim() === '') throw new Error('embedding model is empty')
  if (provider === 'openai') {
    if (baseUrl.trim() === '') throw new Error('embedding base URL is empty')
    return embedOpenAI(baseUrl, model, apiKey, safeTexts, signal, retryAllowed)
  }
  // Ollama defaults an empty base URL to the well-known local endpoint, so a
  // base with an unset URL still embeds against http://127.0.0.1:11434.
  if (provider === 'ollama') return embedOllama(baseUrl, model, apiKey, safeTexts, signal, retryAllowed)
  throw new Error(`unknown embedding provider ${String(provider)}`)
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted !== true) return
  if (signal.reason instanceof Error) throw signal.reason
  throw new DOMException('The operation was aborted', 'AbortError')
}

async function withAbortSignal<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return promise
  throwIfAborted(signal)
  return await new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      if (signal.reason instanceof Error) reject(signal.reason)
      else reject(new DOMException('The operation was aborted', 'AbortError'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      value => {
        signal.removeEventListener('abort', onAbort)
        resolve(value)
      },
      error => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

// ── local (isolated child process running transformers.js) ──────────────────

export interface LocalModelStatus {
  model: string
  status: 'idle' | 'downloading' | 'ready' | 'error'
  /** 0–100 download progress while `downloading`. */
  progress: number
  message: string
  /** Runtime residency, independent of downloaded/validated model files. */
  runtimeState?: 'unloaded' | 'loading' | 'loaded' | 'error'
  loadStartedAt?: number
  loadDurationMs?: number
}

export type { LocalEmbeddingReadiness } from './embedding-readiness.js'

type Pooling = 'last_token' | 'cls' | 'mean'

/**
 * Per-model pooling strategy, mirroring Cherry Studio's `pooling.ts`: the
 * model family decides how the token embeddings are collapsed into one vector.
 * - Qwen3-Embedding → last-token pooling
 * - BGE (small/base, zh/en) → CLS token pooling
 * - GTE / E5 → mean pooling (transformers.js default)
 * Unknown ids fall back to mean pooling, which is the safest general choice.
 */
export function poolingFor(modelId: string): Pooling {
  const id = modelId.toLowerCase()
  if (id.includes('qwen3')) return 'last_token'
  if (id.includes('bge') || id.includes('bce')) return 'cls'
  if (id.includes('e5')) return 'mean'
  if (id.includes('gte')) return 'mean'
  return 'mean'
}

/** Current load/download state for an isolated local model (for the settings panel). */
const localModelStatus = new Map<string, LocalModelStatus>()
const readiness = new EmbeddingReadinessWriter()

export function getLocalModelStatus(modelId: string): LocalModelStatus {
  return localModelStatus.get(modelId) ?? { model: modelId, status: 'idle', progress: 0, message: '', runtimeState: 'unloaded' }
}

/** Surface a background download/load failure so the settings poller can show it (never swallow). */
export function markLocalModelError(modelId: string, message: string): void {
  localModelStatus.set(modelId, { ...getLocalModelStatus(modelId), status: 'error', progress: 0, message, runtimeState: 'error' })
}

/** Whether a model's cached weights are already on disk (a real `.onnx` weight file). */
export async function isLocalModelDownloaded(modelId: string): Promise<boolean> {
  return isDownloadedAt(join(localModelCacheDir(), validateHuggingFaceRepoId(modelId)))
}

export function getLocalEmbeddingReadiness(modelId: string): Promise<LocalEmbeddingReadiness | undefined> {
  return readEmbeddingReadiness(localModelCacheDir(), validateHuggingFaceRepoId(modelId))
}

// Embeddings run in a disposable child process rather than a worker thread.
// That gives a crashed or wedged native ONNX binding a genuinely fresh process
// on every recovery, while local reranking keeps its own independent child.
let localWorkerIdleTimeoutMs = 60_000
const LOCAL_WORKER_REQUEST_TIMEOUT_MS = 30 * 60_000
const LOCAL_RELEASE_ACK_TIMEOUT_MS = 3000
const LOCAL_PROCESS_MAX_PENDING = 16
const localEmbeddingLoads = new Map<string, {
  controller: AbortController
  cacheDir: string
  promise: Promise<void>
  cancellation?: Promise<void>
}>()

/** Configure the local-model process idle release timeout (0 = never release). */
export function setLocalWorkerIdleTimeoutMs(ms: number): void {
  localWorkerIdleTimeoutMs = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : 60_000
  clearIdleTimer()
  if (localWorkerIdleTimeoutMs > 0 && localWorker !== null) armIdleTimer()
}

let localWorker: ChildProcess | null = null
let shutdown: Promise<void> | undefined
let workerLifetime = 0
const stoppingWorkers = new Set<Promise<void>>()
let localWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null
let localRequestSeq = 0
let localActiveModelId: string | null = null
let localActiveCacheDir: string | undefined
const localPending = new Map<number, {
  operation: LocalEmbedOperation
  modelId: string
  cacheDir: string
  expectedCount?: number
  refreshTimeout?: () => void
  resolve: (value: unknown) => void
  reject: (error: Error) => void
}>()

function localWorkerPath(): string {
  return fileURLToPath(new URL('./embed-process.mjs', import.meta.url))
}

function clearIdleTimer(): void {
  if (localWorkerIdleTimer !== null) {
    clearTimeout(localWorkerIdleTimer)
    localWorkerIdleTimer = null
  }
}

function failAllPending(error: Error): void {
  for (const { reject } of localPending.values()) reject(error)
  localPending.clear()
}

function ensureLocalWorker(): ChildProcess {
  if (localWorker !== null) return localWorker
  const worker = fork(localWorkerPath(), [], {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    // Test runners and `--input-type` cannot be forwarded to a child that
    // executes an ESM file. The process needs no debugger inheritance either.
    execArgv: [],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  })
  worker.unref()
  worker.on('message', (message: unknown): void => {
    if (localWorker !== worker) return
    if (isLocalEmbedProgress(message)) {
      // The child releases its previous session before reporting progress
      // on the next model, even if that new download ultimately fails.
      if (localActiveModelId && localActiveModelId !== message.modelId) markRuntimeUnloaded(localActiveModelId)
      const current = getLocalModelStatus(message.modelId)
      // The child can report a loaded pipeline while it still points at staging.
      const staging = message.status !== 'error' && [...localPending.values()].some(
        request => request.modelId === message.modelId && request.operation === 'download',
      )
      localModelStatus.set(message.modelId, {
        ...current,
        model: message.modelId,
        status: staging ? 'downloading' : message.status,
        progress: staging && message.status === 'idle' ? current.progress : message.progress,
        message: message.message,
        ...(message.runtimeState !== undefined ? { runtimeState: message.runtimeState } : {}),
        ...(message.loadStartedAt !== undefined ? { loadStartedAt: message.loadStartedAt } : {}),
        ...(message.loadDurationMs !== undefined ? { loadDurationMs: message.loadDurationMs } : {}),
      })
      // A download/load can run for minutes (585MB model); each progress
      // report is proof the worker is alive, so keep the idle-release timer
      // from firing mid-download (it would terminate the worker and kill the
      // request) and re-arm the request budget too, so a slow-but-progressing
      // transfer is never killed for taking long.
      for (const request of localPending.values()) {
        if (request.modelId === message.modelId) request.refreshTimeout?.()
      }
      return
    }
    if (!isLocalEmbedResponse(message)) {
      const id = message !== null && typeof message === 'object' ? (message as { id?: unknown }).id : undefined
      if (typeof id !== 'number') return
      const pending = localPending.get(id)
      if (pending !== undefined) {
        localPending.delete(id)
        pending.reject(new Error('local embedding process returned an invalid response envelope'))
        void terminateLocalWorker(new Error('local embedding process returned an invalid response envelope'))
      }
      return
    }
    const pending = localPending.get(message.id)
    if (pending === undefined) return
    localPending.delete(message.id)
    if (message.operation !== pending.operation) {
      pending.reject(new Error('local embedding process returned an invalid response operation'))
      void terminateLocalWorker(new Error('local embedding process returned an invalid response operation'))
      return
    }
    if (message.ok === false) {
      const failure = new Error(`${message.error.code}: ${message.error.message}`)
      if (message.error.code === 'not_loaded' && getLocalModelStatus(pending.modelId).runtimeState === 'loading') {
        localModelStatus.delete(pending.modelId)
      }
      // A failure the child reports about ITSELF is process-local state — an
      // ONNX session that failed to initialize cannot heal inside the same
      // process (a native binding that did not register stays unregistered, and
      // the child is deliberately kept alive across idle releases). Retrying in
      // the same child therefore cannot help, so replace it: that is what makes
      // embedLocal's "one clean restart" a real restart. A failed `download` is a
      // transport problem and keeps its child (and its resumable staging cache).
      if (pending.operation === 'load' || (pending.operation === 'embed' && message.error.code !== 'not_loaded')) {
        void terminateLocalWorker(failure)
      }
      pending.reject(failure)
      return
    }
    try {
      if (pending.operation === 'embed') {
        const vectors = validateEmbeddingResponse(message, pending.expectedCount ?? 0)
        markRuntimeLoaded(pending.modelId, pending.cacheDir)
        pending.resolve(vectors)
      } else {
        if (pending.operation === 'load') markRuntimeLoaded(pending.modelId, pending.cacheDir)
        if (pending.operation === 'release') {
          markRuntimeUnloaded(pending.modelId)
        }
        pending.resolve(undefined)
      }
    } catch (error) {
      const invalid = error instanceof Error ? error : new Error(String(error))
      pending.reject(invalid)
      void terminateLocalWorker(invalid)
    }
  })
  const onWorkerFailure = (error: Error): void => {
    // Ignore a superseded worker's late error/exit — a newer worker may be live.
    if (localWorker !== worker) return
    resetRuntimeStates(error)
    failAllPending(error)
    localWorker = null
    clearIdleTimer()
  }
  worker.on('error', (error) => onWorkerFailure(error instanceof Error ? error : new Error(String(error))))
  worker.on('disconnect', () => {
    if (localWorker !== worker) return
    onWorkerFailure(new Error('local embedding process is not available (IPC disconnected)'))
    try { worker.kill('SIGKILL') } catch { /* already gone */ }
  })
  worker.on('exit', (code, signal) => onWorkerFailure(new Error(`local embedding process exited (${code ?? 'null'}${signal === null ? '' : `, ${signal}`})`)))
  localWorker = worker
  return worker
}

function validateEmbeddingResponse(response: LocalEmbedResponse, expectedCount: number): number[][] {
  const vectors = response.ok === true ? response.vectors : undefined
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error('local embedding process returned an invalid vector count')
  }
  let dimension: number | undefined
  for (const vector of vectors) {
    if (!Array.isArray(vector) || vector.length === 0 || vector.some(value => !Number.isFinite(value))) {
      throw new Error('local embedding process returned an invalid vector')
    }
    if (dimension === undefined) dimension = vector.length
    else if (vector.length !== dimension) throw new Error('local embedding process returned inconsistent vector dimensions')
  }
  return vectors
}

function markRuntimeUnloaded(modelId: string): void {
  if (modelId === localActiveModelId) {
    localActiveModelId = null
    localActiveCacheDir = undefined
    void readiness.reset()
  }
  localModelStatus.set(modelId, { ...getLocalModelStatus(modelId), runtimeState: 'unloaded' })
}

function markRuntimeLoaded(modelId: string, cacheDir: string): void {
  if (localActiveModelId !== null && localActiveModelId !== modelId) markRuntimeUnloaded(localActiveModelId)
  localActiveModelId = modelId
  localActiveCacheDir = cacheDir
  const current = getLocalModelStatus(modelId)
  localModelStatus.set(modelId, {
    ...current, status: 'ready', progress: 100, message: '', runtimeState: 'loaded',
    loadDurationMs: current.runtimeState === 'loading' && current.loadStartedAt !== undefined
      ? Date.now() - current.loadStartedAt : current.loadDurationMs,
  })
}

function resetRuntimeStates(error?: Error): void {
  localActiveModelId = null
  localActiveCacheDir = undefined
  void readiness.reset()
  for (const [id, state] of localModelStatus) {
    if (state.runtimeState !== undefined && state.runtimeState !== 'unloaded') {
      localModelStatus.set(id, { ...state, runtimeState: error === undefined ? 'unloaded' : 'error',
        ...(error !== undefined ? { message: error.message } : {}) })
    }
  }
}

function armIdleTimer(): void {
  clearIdleTimer()
  if (localWorkerIdleTimeoutMs <= 0 || localActiveModelId === null || !localWorker || localPending.size > 0 || shutdown) return
  localWorkerIdleTimer = setTimeout(() => {
    localWorkerIdleTimer = null
    if (localWorker === null || localActiveModelId === null || localPending.size > 0) return
    // Release native sessions while retaining the isolated process. A later
    // hard failure can still terminate the process and start from a clean
    // ONNX runtime, without ever touching the host process.
    void callWorker('release', { modelId: localActiveModelId }).catch(() => {})
  }, localWorkerIdleTimeoutMs)
  localWorkerIdleTimer.unref?.()
}

function postToWorker(id: number, message: unknown): void {
  const worker = ensureLocalWorker()
  clearIdleTimer()
  if (!worker.connected) throw new Error('local embedding process is not available')
  worker.channel?.ref()
  // send() returning false can mean the IPC queue is full. The callback
  // distinguishes an actual send error from backpressure on a large batch.
  worker.send(message as never, error => {
    if (error && localWorker === worker && localPending.has(id)) {
      void terminateLocalWorker(new Error('local embedding process is not available'))
    }
  })
}

function callWorker(
  operation: LocalEmbedOperation,
  payload: { modelId: string; texts?: string[]; pooling?: Pooling; cacheDir?: string; warmOnly?: boolean },
  signal?: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    throwIfAborted(signal)
    if (shutdown && operation !== 'shutdown') {
      reject(new Error('local embedding process is shutting down'))
      return
    }
    if (localPending.size >= LOCAL_PROCESS_MAX_PENDING) {
      reject(new Error('local embedding process is busy'))
      return
    }
    const id = ++localRequestSeq
    // A download or a first load legitimately runs for many minutes (585MB at
    // ~650KB/s is roughly 16 minutes). Their progress IS the liveness proof, so
    // those operations re-arm this budget on every progress event: it bounds a
    // STALL rather than the total transfer. Everything else keeps a flat
    // per-request ceiling.
    const progressAware = operation === 'download' || operation === 'load'
    let requestTimer: ReturnType<typeof setTimeout> | undefined
    // This deadline can be the only referenced handle for an awaited
    // inference in a CLI. Only the idle-release timer is unreferenced.
    const armRequestTimer = (): void => {
      // A progress event replaces the old deadline. A stale timer must
      // never kill another request or a replacement worker 30 minutes later.
      clearTimeout(requestTimer)
      requestTimer = setTimeout(() => {
        if (!localPending.delete(id)) return
        // An expired active inference could be holding a native session in an
        // unknown state. Destroy only the child, never the DSH host process.
        void terminateLocalWorker(new Error('local embedding process timed out'))
        reject(new Error('local embedding process timed out'))
      }, operation === 'release' || operation === 'shutdown' ? LOCAL_RELEASE_ACK_TIMEOUT_MS : LOCAL_WORKER_REQUEST_TIMEOUT_MS)
    }
    const onAbort = (): void => {
      // A shared child may still be serving other requests. Only stop an
      // unshared inference. Its caller stops waiting in either case.
      if (localPending.size === 1 && localPending.has(id)) {
        void terminateLocalWorker(new Error('local embedding inference cancelled'))
      }
    }
    const clearRequestTimer = (): void => {
      clearTimeout(requestTimer)
      signal?.removeEventListener('abort', onAbort)
      if (localPending.size === 0) localWorker?.channel?.unref()
      armIdleTimer()
    }
    armRequestTimer()
    signal?.addEventListener('abort', onAbort, { once: true })
    const cacheDir = payload.cacheDir ?? localModelCacheDir()
    localPending.set(id, {
      cacheDir,
      operation,
      ...(progressAware ? { refreshTimeout: armRequestTimer } : {}),
      modelId: payload.modelId,
      expectedCount: payload.texts?.length,
      resolve: (value) => { clearRequestTimer(); resolve(value) },
      reject: (error) => { clearRequestTimer(); reject(error) },
    })
    const current = getLocalModelStatus(payload.modelId)
    if ((operation === 'embed' || operation === 'load') && current.runtimeState !== 'loaded' && current.runtimeState !== 'loading') {
      localModelStatus.set(payload.modelId, { ...current, runtimeState: 'loading', loadStartedAt: Date.now(), message: '' })
    }
    try {
      postToWorker(id, {
        protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION,
        id,
        operation,
        modelId: payload.modelId,
        cacheDir,
        hfEndpoint: operation === 'download' ? getHfEndpoint() : undefined,
        texts: payload.texts,
        pooling: payload.pooling,
        ...(payload.warmOnly ? { warmOnly: true } : {}),
      })
    } catch (error) {
      localPending.delete(id)
      clearRequestTimer()
      reject(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

/** Best effort for automatic retrieval. Skip a busy worker and never retry,
 * launch, switch or load a model. A caller timeout only detaches its wait. */
export async function embedWarmLocal(
  modelId: string, texts: readonly string[], signal?: AbortSignal,
): Promise<number[][] | undefined> {
  throwIfAborted(signal)
  const cacheDir = localModelCacheDir()
  if (shutdown || !localWorker?.connected || localActiveModelId !== modelId || localPending.size
    || localActiveCacheDir !== cacheDir
    || localEmbeddingLoads.size || getLocalModelStatus(modelId).runtimeState !== 'loaded') return undefined
  try {
    const result = callWorker('embed', {
      modelId, cacheDir, texts: texts.map(ensureWellFormed), pooling: poolingFor(modelId), warmOnly: true,
    }) as Promise<number[][]>
    const vectors = await withAbortSignal(result, signal)
    return localActiveCacheDir === cacheDir && localModelCacheDir() === cacheDir && localActiveModelId === modelId
      ? vectors : undefined
  } catch {
    throwIfAborted(signal)
    return undefined
  }
}

async function embedLocal(modelId: string, texts: readonly string[], signal?: AbortSignal): Promise<number[][]> {
  const lifetime = workerLifetime
  const load = localEmbeddingLoads.get(modelId)
  if (load !== undefined) await load.promise
  throwIfAborted(signal)
  if (lifetime !== workerLifetime) throw new Error('local embedding process disposed')
  const cacheDir = localModelCacheDir()
  const run = () => callWorker('embed', { modelId, cacheDir, texts: [...texts], pooling: poolingFor(modelId) }, signal) as Promise<number[][]>
  let vectors: number[][]
  try {
    vectors = await run()
  } catch (error) {
    // One clean child restart is safe for a crashed/failed native session.
    // Do not retry malformed input or a repeatedly failing model indefinitely.
    throwIfAborted(signal)
    if (shutdown || lifetime !== workerLifetime || !isRecoverableLocalProcessError(error)) throw error
    vectors = await run()
  }
  throwIfAborted(signal)
  if (lifetime === workerLifetime) await readiness.publish(cacheDir, modelId, vectors[0]?.length ?? 0).catch(() => {})
  return vectors
}

/**
 * Local cross-encoder rerank (bge-reranker family): scores each candidate
 * text against the query, index-aligned. It deliberately uses the separate
 * rerank child process so its lifecycle can never disturb embeddings.
 */
export async function rerankLocal(modelId: string, query: string, texts: readonly string[]): Promise<number[]> {
  return await rerankInLocalProcess(
    modelId,
    localModelCacheDir(),
    undefined,
    query,
    texts,
    60_000,
  )
}

/** Prepare a local model in an isolated process and verify it with a probe. */
export async function loadLocalModel(modelId: string, task: 'feature-extraction' | 'reranking' = 'feature-extraction'): Promise<void> {
  modelId = validateHuggingFaceRepoId(modelId)
  if (task === 'reranking') {
    await loadLocalReranker(modelId, localModelCacheDir(), getHfEndpoint())
    return
  }
  return startEmbeddingPreparation(modelId, true)
}

/** An explicit offline check must reopen the actual files, even if a
 * previously loaded session still works after the cache was replaced. */
export async function verifyLocalEmbedding(modelId: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  await startEmbeddingPreparation(validateHuggingFaceRepoId(modelId), false, signal)
}

async function startEmbeddingPreparation(modelId: string, allowDownload: boolean, signal?: AbortSignal): Promise<void> {
  const active = localEmbeddingLoads.get(modelId)
  if (active !== undefined) {
    if (active.cacheDir !== localModelCacheDir()) throw new Error('A model operation is still using the previous cache')
    return active.promise
  }
  if (shutdown) throw new Error('local embedding process is shutting down')
  if (localEmbeddingLoads.size >= LOCAL_PROCESS_MAX_PENDING) throw new Error('local embedding process is busy')
  const cacheDir = localModelCacheDir()
  const controller = new AbortController()
  const combined = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal
  localModelStatus.set(modelId, { model: modelId, status: 'idle', progress: 0, message: '',
    runtimeState: 'loading', loadStartedAt: Date.now() })
  const promise = prepareLocalEmbedding(modelId, cacheDir, combined, allowDownload)
    .catch((error: unknown) => {
      if (!combined.aborted && cacheDir === localModelCacheDir()) markLocalModelError(modelId, error instanceof Error ? error.message : String(error))
      throw error
    })
    .finally(() => {
      if (localEmbeddingLoads.get(modelId)?.cancellation !== undefined) return
      localEmbeddingLoads.delete(modelId)
      if (combined.aborted || cacheDir !== localModelCacheDir()) {
        localModelStatus.delete(modelId)
      }
    })
  localEmbeddingLoads.set(modelId, { controller, cacheDir, promise })
  return promise
}

async function prepareLocalEmbedding(modelId: string, cacheDir: string, signal: AbortSignal, allowDownload: boolean): Promise<void> {
  const finalPath = await checkWeightDirectory(cacheDir, modelId)
  const downloaded = await isDownloadedAt(finalPath)
  signal.throwIfAborted()
  if (!downloaded) {
    if (!allowDownload) throw new Error('Local embedding files missing. Download the model in Settings → Local Models.')
    await requireVacantWeightDirectory(finalPath)
    const staging = join(cacheDir, '.staging')
    const stagingPath = await checkWeightDirectory(cacheDir, modelId, '.staging')
    signal.throwIfAborted()
    localModelStatus.set(modelId, { model: modelId, status: 'downloading', progress: 0, message: '' })
    try {
      await callWorker('download', { modelId, cacheDir: staging })
    } catch (error) {
      // An incomplete file in the Transformers.js cache would poison every retry.
      if (!signal.aborted) await rm(stagingPath, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    signal.throwIfAborted()
    if (!(await isDownloadedAt(stagingPath))) {
      throw new Error('local embedding process completed without a valid model cache')
    }
    signal.throwIfAborted()
    // Close the staging pipeline before moving the validated weights.
    await callWorker('release', { modelId, cacheDir: staging })
    signal.throwIfAborted()
    await promoteDownload(stagingPath, finalPath, signal)
  } else if (localActiveModelId === modelId) {
    // A changed tokenizer or weights file invalidates the in-memory runner.
    // Download / retry and offline self-test must both reopen the disk copy.
    await callWorker('release', { modelId, cacheDir })
  }
  signal.throwIfAborted()
  if (localModelCacheDir() !== cacheDir) throw new Error('Local model cache changed')
  const fingerprint = await localModelFingerprint(finalPath)
  if (fingerprint === undefined) throw new Error('Cannot inspect local embedding files')
  signal.throwIfAborted()
  await callWorker('load', { modelId, cacheDir })
  signal.throwIfAborted()
  const probe = await callWorker('embed', { modelId, cacheDir,
    texts: ['Expense receipts 报销发票', 'Winter weather 冬季天气'], pooling: poolingFor(modelId) }) as number[][]
  signal.throwIfAborted()
  if (localModelCacheDir() !== cacheDir) throw new Error('Local model cache changed')
  // validateEmbeddingResponse has already checked count, dimensions and finiteness.
  if (probe.some(vector => vector.every(value => value === 0))) throw new Error('Embedding probe produced a zero vector')
  if (probe[0].every((value, index) => value === probe[1][index])) throw new Error('Embedding probe produced identical vectors for different texts')
  await readiness.publish(cacheDir, modelId, probe[0].length, fingerprint)
}

/** Cancel only an active download. A previously ready model is never removed. */
export async function cancelLocalModel(modelId: string): Promise<void> {
  const load = localEmbeddingLoads.get(modelId)
  if (load === undefined || localModelStatus.get(modelId)?.status !== 'downloading') return
  if (load.cancellation === undefined) {
    const reason = new Error('local embedding download cancelled')
    load.controller.abort(reason)
    load.cancellation = (async () => {
      await terminateLocalWorker(reason)
      await load.promise.catch(() => {})
      await rm(join(load.cacheDir, '.staging', modelId), { recursive: true, force: true }).catch(() => {})
      localModelStatus.set(modelId, { model: modelId, status: 'idle', progress: 0, message: '' })
      localEmbeddingLoads.delete(modelId)
    })()
  }
  await load.cancellation
}

/** Drop a loaded extractor (frees its native sessions) and delete its cached weights. */
export async function removeLocalModel(modelId: string): Promise<void> {
  if (localEmbeddingLoads.has(modelId) || localModelStatus.get(modelId)?.status === 'downloading') {
    throw new Error('模型正在下载，完成后才能删除')
  }
  const root = localModelCacheDir()
  if (localWorker !== null && (localActiveModelId === modelId || getLocalModelStatus(modelId).runtimeState === 'loading')) {
    await callWorker('release', { modelId })
  }
  await readiness.reset()
  localModelStatus.delete(modelId)
  await removeWeightFiles(root, modelId, '.staging')
}

async function terminateLocalWorker(error: Error): Promise<void> {
  const worker = localWorker
  resetRuntimeStates(error)
  localWorker = null
  localActiveModelId = null
  clearIdleTimer()
  failAllPending(error)
  if (worker === null) return
  const processToStop = worker
  const exit = new Promise<void>(resolve => {
    const timer = setTimeout(done, LOCAL_RELEASE_ACK_TIMEOUT_MS)
    function done(): void {
      clearTimeout(timer)
      processToStop.removeListener('exit', done)
      resolve()
    }
    processToStop.once('exit', done)
    try { processToStop.kill('SIGTERM') } catch { done() }
  })
  stoppingWorkers.add(exit)
  try { await exit } finally { stoppingWorkers.delete(exit) }
}

function isRecoverableLocalProcessError(error: unknown): boolean {
  if (isEmbeddingOutOfMemory(error)) return false
  const message = error instanceof Error ? error.message : String(error)
  return /process (?:exited|timed out|is not available)|process_crash|runtime_error/i.test(message)
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('local embedding operation timed out')), timeoutMs)
    promise.then(value => { clearTimeout(timer); resolve(value) }, error => { clearTimeout(timer); reject(error) })
  })
}

/** Gracefully terminate the isolated embedding process during plugin teardown. */
export function disposeLocalModelWorker(): Promise<void> {
  if (!shutdown) shutdown = closeEmbeddingWorker().finally(() => { shutdown = undefined })
  return shutdown
}

async function closeEmbeddingWorker(): Promise<void> {
  workerLifetime++
  clearIdleTimer()
  const reason = new Error('local embedding process disposed')
  const loads = [...localEmbeddingLoads.values()]
  for (const load of loads) load.controller.abort(reason)
  const worker = localWorker
  if (worker !== null) {
    await withTimeout(callWorker('shutdown', { modelId: localActiveModelId ?? '' }), LOCAL_RELEASE_ACK_TIMEOUT_MS).catch(() => {})
    if (localWorker === worker) await terminateLocalWorker(reason)
  }
  await Promise.allSettled(loads.map(load => load.cancellation ?? load.promise))
  await Promise.all(stoppingWorkers)
  await readiness.reset()
  resetRuntimeStates()
}

/** Whether any local model download is currently in flight (migration guard). */
export function hasActiveLocalModelDownload(modelId?: string): boolean {
  if (modelId !== undefined) return localEmbeddingLoads.has(modelId)
  if (localEmbeddingLoads.size) return true
  for (const status of localModelStatus.values()) {
    if (status.status === 'downloading') return true
  }
  return false
}

// ── remote providers ─────────────────────────────────────────────────────────

async function embedOpenAI(
  baseUrl: string,
  model: string,
  apiKey: string,
  texts: readonly string[],
  signal?: AbortSignal,
  retryAllowed?: () => boolean,
): Promise<number[][]> {
  const url = `${trimBase(baseUrl)}/embeddings`
  const loopback = /^https?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::\d+)?\//i.test(url)
  const response = await httpFetch(url, {
    ...(loopback ? { loopback: true, redirect: 'manual' as const } : {}),
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ model, input: texts }),
    timeoutMs: 60000,
    ...(retryAllowed && { retryAllowed }),
    ...(signal !== undefined ? { signal } : {}),
  })
  if (!response.ok) {
    throw new Error(`embedding request failed: HTTP ${response.status} ${await response.text()}`)
  }
  const json = (await response.json()) as { data?: Array<{ index?: number; embedding?: number[] }> }
  if (!Array.isArray(json.data) || json.data.length !== texts.length) {
    throw new Error('embedding response did not return one vector per input')
  }
  // Some compatible endpoints send items in completion order. Accept an
  // entirely positional response, or require a full permutation of indices.
  const indexed = json.data.some(row => row?.index !== undefined)
  const vectors = new Array<number[]>(texts.length)
  for (const [i, row] of json.data.entries()) {
    const index = indexed ? row?.index : i
    if (index === undefined || !Number.isInteger(index) || index < 0 || index >= texts.length || vectors[index]) {
      throw new Error('embedding response has invalid input indices')
    }
    vectors[index] = checkedVector(row?.embedding, json.data[0]?.embedding?.length)
  }
  return vectors
}

async function embedOllama(
  baseUrl: string,
  model: string,
  _apiKey: string,
  texts: readonly string[],
  signal?: AbortSignal,
  retryAllowed?: () => boolean,
): Promise<number[][]> {
  const base = trimBase(baseUrl.trim() === '' ? 'http://127.0.0.1:11434' : baseUrl)
  // Modern Ollama: POST /api/embed { model, input: [..] } -> { embeddings: [[..]] }
  const response = await httpFetch(`${base}/api/embed`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, input: texts }),
    timeoutMs: 60000,
    ...(retryAllowed && { retryAllowed }),
    ...(signal !== undefined ? { signal } : {}),
  })
  if (response.ok) {
    const json = (await response.json()) as { embeddings?: number[][] }
    if (Array.isArray(json.embeddings) && json.embeddings.length === texts.length) {
      const width = json.embeddings[0]?.length
      return json.embeddings.map(row => checkedVector(row, width))
    }
  }
  // Legacy Ollama: one prompt at a time -> { embedding: [..] }
  const vectors: number[][] = []
  for (const text of texts) {
    if (retryAllowed && !retryAllowed()) throw new Error('embedding request no longer permitted')
    const legacy = await httpFetch(`${base}/api/embeddings`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt: text }),
      timeoutMs: 60000,
      ...(retryAllowed && { retryAllowed }),
      ...(signal !== undefined ? { signal } : {}),
    })
    if (!legacy.ok) throw new Error(`ollama embedding failed: HTTP ${legacy.status} ${await legacy.text()}`)
    const json = (await legacy.json()) as { embedding?: number[] }
    if (json.embedding === undefined || json.embedding.length === 0) {
      throw new Error('ollama embedding response missing a vector')
    }
    vectors.push(checkedVector(json.embedding, vectors[0]?.length))
  }
  return vectors
}

function checkedVector(values: unknown, width?: number): number[] {
  if (!Array.isArray(values) || !values.length || (width !== undefined && values.length !== width)
    || !values.every(Number.isFinite)) throw new Error('embedding response has invalid values or dimensions')
  return normalize(values)
}

/** L2-normalize a vector. */
export function normalize(vector: number[]): number[] {
  let sum = 0
  for (const value of vector) sum += value * value
  const length = Math.sqrt(sum)
  if (length === 0) return vector
  return vector.map(value => value / length)
}

function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}
