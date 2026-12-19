/**
 * Embedding providers. `openai` targets any OpenAI-compatible `/embeddings`
 * endpoint; `ollama` targets a local Ollama server; `local` runs an embedding
 * model through transformers.js in a DEDICATED CHILD PROCESS: the ~600MB
 * model and every inference tensor live off the main process, so a large
 * import batch can never freeze the host and native failures are recoverable.
 * Every provider returns one L2-normalized vector per input text.
 * @module dsh-knowledge/knowledge/embed
 */

import { hasOnnxArtifacts } from './onnx-cache.js'
import { EmbeddingDimensionError } from './service-errors.js'
import { keepNativeOwner, nativeState } from './native-scope.js'
import { onnxPoolThreads } from './onnx-budget.js'
import { Capacity } from './shared-work.js'
import { LOCAL_MODEL_RUNTIME } from './local-model-runtime.js'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { modelArtifactFingerprint } from './model-fingerprint.js'
import { resolveModelCacheDir } from './model-cache.js'
export { expandHomePath } from './model-cache.js'
import { dirname, join } from 'node:path'
import { fork, type ChildProcess, type ForkOptions } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { applyGlobalProxy, errorBodyText, httpFetchPinnedNoRedirect, providerEndpoint } from './net.js'
import { MAX_PROVIDER_JSON_BYTES, readJsonResponse } from './response-body.js'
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
import type { EmbeddingRuntime } from './embedding-runtime.js'
import type { EmbeddingProvider } from './types.js'

// Route every global fetch (including transformers.js model downloads) through
// the system proxy when HTTP(S)_PROXY is configured. Safe no-op otherwise.
applyGlobalProxy()

/** Default in-process model — the ONNX repo Cherry Studio ships. */
export const DEFAULT_LOCAL_MODEL = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'

/**
 * Override the local-model cache root from deployment config. An empty or
 * unset value falls back to DSH's shared home resolution (`$DSH_HOME` → `~/.dsh`).
 */
export function setLocalModelCacheDir(dir: string | undefined): void {
  const ownerState = nativeState(EmbeddingWorkers)
  const previous = localModelCacheDir()
  ownerState.cacheDirOverride = dir !== undefined && dir.trim() !== ''
    ? resolveModelCacheDir(dir)
    : undefined
  if (previous !== localModelCacheDir()) ownerState.localModelStatus.clear()
}

/**
 * Override the Hugging Face endpoint from deployment/runtime config — the
 * mirror switch for networks that cannot reach huggingface.co directly
 * (e.g. `https://hf-mirror.com`). An empty value falls back to the
 * `HF_ENDPOINT` environment variable, then to the official hub.
 */
export function setHfEndpoint(url: string | undefined): void {
  const ownerState = nativeState(EmbeddingWorkers)
  ownerState.hfEndpointOverride = url !== undefined && url.trim() !== ''
    ? url.trim().replace(/\/+$/, '')
    : undefined
}

/** The effective HF endpoint override (mirror), or undefined (tests/telemetry). */
export function getHfEndpoint(): string | undefined {
  const ownerState = nativeState(EmbeddingWorkers)
  return ownerState.hfEndpointOverride
}

/** Persistent cache directory for downloaded local models (mirrors DSH's `resolveDshHome`). */
export function localModelCacheDir(): string {
  const ownerState = nativeState(EmbeddingWorkers)
  if (ownerState.cacheDirOverride !== undefined) return ownerState.cacheDirOverride
  return resolveModelCacheDir()
}

/** Embed many texts into normalized vectors. Throws when the provider is `none` or the call fails. */
export async function embedTexts(
  provider: EmbeddingProvider,
  baseUrl: string,
  model: string,
  apiKey: string,
  texts: readonly string[],
  signal?: AbortSignal,
  redirect?: 'follow' | 'manual',
  runtime?: EmbeddingRuntime,
  priority: 'query' | 'bulk' = 'bulk',
  beforeSend?: () => void | Promise<void>,
): Promise<number[][]> {
  throwIfAborted(signal)
  if (texts.length === 0) return []
  if (provider === 'none') throw new Error('embedding provider is "none" — configure an endpoint or a local model, or keep lexical search')
  model = model.trim()
  const safeTexts = texts.map(ensureWellFormed)
  if (provider === 'local') {
    if (runtime) {
      if (!runtime.unchanged()) throw new Error('Embedding files changed. Reopen the local runtime and rebuild the affected base.')
      return await withAbortSignal(runtime.embed(safeTexts, priority, signal), signal)
    }
    // A caller can stop waiting even when another request shares the child.
    return await withAbortSignal(embedLocal(model || DEFAULT_LOCAL_MODEL, safeTexts, signal), signal)
  }
  if (!model) throw new Error('embedding model is empty')
  if (provider === 'openai') {
    if (baseUrl.trim() === '') throw new Error('embedding base URL is empty')
    return embedOpenAI(baseUrl, model, apiKey, safeTexts, signal, redirect, beforeSend)
  }
  // Ollama defaults an empty base URL to the well-known local endpoint, so a
  // base with an unset URL still embeds against http://127.0.0.1:11434.
  if (provider === 'ollama') return embedOllama(baseUrl, model, apiKey, safeTexts, signal, redirect, beforeSend)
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

/** Persistent evidence that a local embedding model was opened in the
 * isolated runtime and produced a validated vector. */
export interface LocalEmbeddingReadiness {
  readonly schemaVersion: 1
  readonly modelId: string
  readonly fingerprint: string
  readonly dimensions: number
  readonly validatedAt: number
  readonly runtime: typeof LOCAL_MODEL_RUNTIME & { readonly node: string }
}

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

const EMBEDDING_READY_FILE = '.dsh-embedding-ready.json'

export function getLocalModelStatus(modelId: string): LocalModelStatus {
  const ownerState = nativeState(EmbeddingWorkers)
  return ownerState.localModelStatus.get(modelId) ?? { model: modelId, status: 'idle', progress: 0, message: '', runtimeState: 'unloaded' }
}

/** Surface a background download/load failure so the settings poller can show it (never swallow). */
export function markLocalModelError(modelId: string, message: string): void {
  const ownerState = nativeState(EmbeddingWorkers)
  ownerState.localModelStatus.set(modelId, { ...getLocalModelStatus(modelId), status: 'error', progress: 0, message, runtimeState: 'error' })
}

/** Whether a model's cached weights are already on disk (a real `.onnx` weight file). */
export async function isLocalModelDownloaded(modelId: string): Promise<boolean> {
  return hasOnnxArtifacts(join(localModelCacheDir(), modelId))
}

function embeddingReadinessPath(modelId: string): string {
  return join(localModelCacheDir(), modelId, EMBEDDING_READY_FILE)
}

async function localModelFingerprint(modelId: string): Promise<string | undefined> {
  const result = await modelArtifactFingerprint(join(localModelCacheDir(), modelId), EMBEDDING_READY_FILE)
  return result.fingerprint || undefined
}

export async function getLocalEmbeddingReadiness(modelId: string): Promise<LocalEmbeddingReadiness | undefined> {
  try {
    const record = JSON.parse(await readFile(embeddingReadinessPath(modelId), 'utf8')) as Partial<LocalEmbeddingReadiness>
    const dimensions = record.dimensions
    if (record.schemaVersion !== 1 || record.modelId !== modelId || !Number.isInteger(dimensions) || dimensions === undefined || dimensions <= 0
      || typeof record.fingerprint !== 'string' || typeof record.validatedAt !== 'number' || typeof record.runtime?.node !== 'string'
      || record.runtime.transformers !== LOCAL_MODEL_RUNTIME.transformers || record.runtime.onnxruntime !== LOCAL_MODEL_RUNTIME.onnxruntime) return undefined
    const fingerprint = await localModelFingerprint(modelId)
    return fingerprint !== undefined && fingerprint === record.fingerprint ? record as LocalEmbeddingReadiness : undefined
  } catch {
    return undefined
  }
}

async function writeLocalEmbeddingReadiness(modelId: string, dimensions: number): Promise<void> {
  const fingerprint = await localModelFingerprint(modelId)
  if (fingerprint === undefined || dimensions <= 0) return
  const record: LocalEmbeddingReadiness = {
    schemaVersion: 1,
    modelId,
    fingerprint,
    dimensions,
    validatedAt: Date.now(),
    runtime: { node: process.versions.node, ...LOCAL_MODEL_RUNTIME },
  }
  const destination = embeddingReadinessPath(modelId)
  const temporary = `${destination}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, `${JSON.stringify(record)}\n`, 'utf8')
  await rename(temporary, destination)
}

// Embeddings run in a disposable child process rather than a worker thread.
// That gives a crashed or wedged native ONNX binding a genuinely fresh process
// on every recovery, while local reranking keeps its own independent child.
const LOCAL_WORKER_REQUEST_TIMEOUT_MS = 30 * 60_000
const LOCAL_RELEASE_ACK_TIMEOUT_MS = 3000
const LOCAL_PROCESS_MAX_PENDING = 16

/** Configure the local-model process idle release timeout (0 = never release). */
export function setLocalWorkerIdleTimeoutMs(ms: number): void {
  const ownerState = nativeState(EmbeddingWorkers)
  ownerState.localWorkerIdleTimeoutMs = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : 60_000
  clearIdleTimer()
  if (ownerState.localWorkerIdleTimeoutMs > 0 && ownerState.localWorker !== null) armIdleTimer()
}

function spawnEmbeddingWorker(): ChildProcess {
  const options: ForkOptions & { windowsHide: boolean } = {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: [],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
  }
  const worker = fork(fileURLToPath(new URL('./embed-process.mjs', import.meta.url)), [], options)
  worker.unref()
  return worker
}

function clearIdleTimer(): void {
  const ownerState = nativeState(EmbeddingWorkers)
  if (ownerState.localWorkerIdleTimer !== null) {
    clearTimeout(ownerState.localWorkerIdleTimer)
    ownerState.localWorkerIdleTimer = null
  }
}

function failAllPending(error: Error): void {
  const ownerState = nativeState(EmbeddingWorkers)
  for (const { reject } of ownerState.localPending.values()) reject(error)
  ownerState.localPending.clear()
}

function ensureLocalWorker(): ChildProcess {
  const ownerState = nativeState(EmbeddingWorkers)
  if (ownerState.localWorker !== null) return ownerState.localWorker
  const worker = spawnEmbeddingWorker()
  worker.on('message', keepNativeOwner((message: unknown): void => {
    if (ownerState.localWorker !== worker) return
    if (isLocalEmbedProgress(message)) {
      const pending = ownerState.localPending.get(message.id)
      if (!pending || pending.modelId !== message.modelId) return
      const current = getLocalModelStatus(message.modelId)
      // The child can report a loaded pipeline while it still points at staging.
      const staging = message.status !== 'error' && pending.operation === 'download'
      ownerState.localModelStatus.set(message.modelId, {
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
      armIdleTimer()
      pending.refresh?.()
      return
    }
    if (!isLocalEmbedResponse(message)) {
      const id = message !== null && typeof message === 'object' ? (message as { id?: unknown }).id : undefined
      if (typeof id !== 'number') return
      const pending = ownerState.localPending.get(id)
      if (pending !== undefined) {
        ownerState.localPending.delete(id)
        pending.reject(new Error('local embedding process returned an invalid response envelope'))
        void terminateLocalWorker(new Error('local embedding process returned an invalid response envelope')).catch(reportStopError)
      }
      return
    }
    const pending = ownerState.localPending.get(message.id)
    if (pending === undefined) return
    ownerState.localPending.delete(message.id)
    if (message.operation !== pending.operation) {
      pending.reject(new Error('local embedding process returned an invalid response operation'))
      void terminateLocalWorker(new Error('local embedding process returned an invalid response operation')).catch(reportStopError)
      return
    }
    if (message.ok === false) {
      if (typeof message.error?.code !== 'string' || typeof message.error.message !== 'string') {
        const error = new Error('local embedding process returned an invalid failure response')
        pending.reject(error)
        void terminateLocalWorker(error).catch(reportStopError)
        return
      }
      const failure = new Error(`${message.error.code}: ${message.error.message}`)
      // A failure the child reports about ITSELF is process-local state — an
      // ONNX session that failed to initialize cannot heal inside the same
      // process (a native binding that did not register stays unregistered, and
      // the child is deliberately kept alive across idle releases). Retrying in
      // the same child therefore cannot help, so replace it: that is what makes
      // embedLocal's "one clean restart" a real restart. A failed `download` is a
      // transport problem and keeps its child (and its resumable staging cache).
      if (pending.operation === 'load' || pending.operation === 'embed') {
        void terminateLocalWorker(failure).catch(reportStopError)
      }
      pending.reject(failure)
      return
    }
    try {
      if (pending.operation === 'embed') {
        const vectors = validateEmbeddingResponse(message, pending.expectedCount ?? 0)
        markRuntimeLoaded(pending.modelId)
        pending.resolve(vectors)
      } else {
        if (pending.operation === 'load') markRuntimeLoaded(pending.modelId)
        if (pending.operation === 'release') {
          ownerState.residentModels.delete(pending.modelId)
          ownerState.localModelStatus.set(pending.modelId, { ...getLocalModelStatus(pending.modelId), runtimeState: 'unloaded' })
        }
        pending.resolve(undefined)
      }
    } catch (error) {
      const invalid = error instanceof Error ? error : new Error(String(error))
      pending.reject(invalid)
      void terminateLocalWorker(invalid).catch(reportStopError)
    }
  }))
  const onWorkerFailure = (error: Error): void => {
    // Ignore a superseded worker's late error/exit — a newer worker may be live.
    if (ownerState.localWorker !== worker) return
    resetRuntimeStates(error)
    failAllPending(error)
    ownerState.localWorker = null
    ownerState.residentModels.clear()
    clearIdleTimer()
  }
  const failTransport = keepNativeOwner((error: Error) => {
    if (ownerState.localWorker === worker) void terminateLocalWorker(error).catch(reportStopError)
  })
  worker.on('error', failTransport)
  worker.on('disconnect', () => failTransport(new Error('local embedding process is not available (IPC disconnected)')))
  worker.on('exit', keepNativeOwner((code, signal) => onWorkerFailure(new Error(`local embedding process exited (${code ?? 'null'}${signal === null ? '' : `, ${signal}`})`))))
  ownerState.localWorker = worker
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
    else if (vector.length !== dimension) throw new EmbeddingDimensionError('local embedding process returned inconsistent vector dimensions')
  }
  return vectors
}

function markRuntimeLoaded(modelId: string): void {
  const ownerState = nativeState(EmbeddingWorkers)
  ownerState.residentModels.add(modelId)
  const current = getLocalModelStatus(modelId)
  ownerState.localModelStatus.set(modelId, {
    ...current, status: 'ready', progress: 100, message: '', runtimeState: 'loaded',
    loadDurationMs: current.runtimeState === 'loading' && current.loadStartedAt !== undefined
      ? Date.now() - current.loadStartedAt : current.loadDurationMs,
  })
}

function resetRuntimeStates(error?: Error): void {
  const ownerState = nativeState(EmbeddingWorkers)
  for (const [id, state] of ownerState.localModelStatus) {
    if (state.runtimeState !== undefined && state.runtimeState !== 'unloaded') {
      ownerState.localModelStatus.set(id, { ...state, runtimeState: error === undefined ? 'unloaded' : 'error',
        ...(error !== undefined ? { message: error.message } : {}) })
    }
  }
}

function armIdleTimer(): void {
  const ownerState = nativeState(EmbeddingWorkers)
  clearIdleTimer()
  if (ownerState.localWorkerIdleTimeoutMs <= 0) return
  ownerState.localWorkerIdleTimer = setTimeout(() => {
    ownerState.localWorkerIdleTimer = null
    // Never release while a request is in flight: the worker may be in the
    // middle of a long download/load/inference (>60s). Only release when
    // nothing is pending, mirroring Cherry's idle-release timer.
    if (ownerState.localPending.size > 0) {
      armIdleTimer()
      return
    }
    // The child caches more than one model. Drain serially so a large
    // inventory cannot fill the IPC queue. New work starts a fresh timer.
    const worker = ownerState.localWorker
    if (!worker) return
    const releaseIdle = async () => {
      for (const modelId of [...ownerState.residentModels]) {
        if (ownerState.localWorker !== worker || ownerState.localWorkerIdleTimer || ownerState.localPending.size) break
        await callWorker('release', { modelId })
      }
    }
    void releaseIdle().catch(reportStopError)
  }, ownerState.localWorkerIdleTimeoutMs)
  ownerState.localWorkerIdleTimer.unref?.()
}

// Interactive queries get their own worker so document-indexing batches can
// never queue ahead of a search's embedding request.

function ensureQueryWorker(): ChildProcess {
  const ownerState = nativeState(EmbeddingWorkers)
  if (ownerState.queryWorker !== null) return ownerState.queryWorker
  const child = spawnEmbeddingWorker()
  child.on('message', keepNativeOwner((message: unknown): void => {
    if (ownerState.queryWorker !== child || typeof message !== 'object' || message === null) return
    const record = message as { id?: number; operation?: string }
    if (isLocalEmbedProgress(message) || typeof record.id !== 'number') return
    const pending = ownerState.queryPending.get(record.id)
    if (pending === undefined) return
    ownerState.queryPending.delete(record.id)
    try {
      if (!isLocalEmbedResponse(message) || message.operation !== pending.operation) throw new Error('Invalid query worker reply')
      if (!message.ok) throw new Error(message.error?.message ?? 'Query embedding failed')
      pending.resolve(pending.operation === 'embed' ? validateEmbeddingResponse(message, pending.count) : undefined)
    } catch (error) {
      pending.reject(error instanceof Error ? error : new Error(String(error)))
      void disposeQueryWorker().catch(reportStopError)
    }
  }))
  const fail = (): void => {
    if (ownerState.queryWorker !== child) return
    for (const entry of ownerState.queryPending.values()) entry.reject(new Error('query embedding process exited'))
    ownerState.queryPending.clear()
    ownerState.queryWorker = null
    ownerState.queryWorkerModel = null
  }
  child.on('exit', keepNativeOwner(fail))
  const failTransport = keepNativeOwner(() => {
    if (ownerState.queryWorker === child) void disposeQueryWorker().catch(reportStopError)
  })
  child.on('error', failTransport)
  child.on('disconnect', failTransport)
  ownerState.queryWorker = child
  return child
}

function callQueryWorker(operation: 'load' | 'embed' | 'release', payload: { modelId: string; texts?: string[]; cacheDir?: string; pooling?: Pooling; revision?: string }): Promise<unknown> {
  const ownerState = nativeState(EmbeddingWorkers)
  return new Promise((resolve, reject) => {
    if (operation === 'release' && !ownerState.queryWorker) return resolve(undefined)
    if (ownerState.queryPending.size >= LOCAL_PROCESS_MAX_PENDING) { reject(new Error('query embedding process is busy')); return }
    const child = ensureQueryWorker()
    const id = ++ownerState.querySeq
    const timer = setTimeout(() => {
      ownerState.queryPending.delete(id)
      reject(new Error('query embedding timed out'))
      if (ownerState.queryWorker === child) void disposeQueryWorker().catch(reportStopError)
    }, 180_000)
    child.channel?.ref()
    const settle = (fn: (value: unknown) => void, value: unknown): void => {
      clearTimeout(timer)
      if (ownerState.queryPending.size === 0) child.channel?.unref()
      fn(value)
    }
    ownerState.queryPending.set(id, {
      operation, count: payload.texts?.length ?? 0,
      resolve: value => settle(resolve, value),
      reject: error => settle(reject, error),
    })
    try { child.send({
      protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION,
      cpuThreads: onnxPoolThreads(),
      id,
      operation,
      modelId: payload.modelId,
      cacheDir: payload.cacheDir ?? localModelCacheDir(),
      hfEndpoint: ownerState.hfEndpointOverride ?? process.env.HF_ENDPOINT,
      texts: payload.texts,
      pooling: payload.pooling,
      revision: payload.revision,
    }, error => {
      if (error && ownerState.queryWorker === child) void disposeQueryWorker().catch(reportStopError)
    }) } catch (error) {
      ownerState.queryPending.delete(id); clearTimeout(timer); reject(error)
      if (ownerState.queryWorker === child) void disposeQueryWorker().catch(reportStopError)
    }
  })
}

// Caller holds querySlots. Keep one warm runner across interactive requests.
// If native release stalls, retire the child before loading another model.
async function releaseQueryModel(modelId: string): Promise<void> {
  const state = nativeState(EmbeddingWorkers)
  if (!state.queryWorker || state.queryWorkerModel?.modelId !== modelId) return
  state.queryWorkerModel = null
  await withTimeout(callQueryWorker('release', { modelId }), LOCAL_RELEASE_ACK_TIMEOUT_MS)
    .catch(() => disposeQueryWorker())
}

/** Embed a search query on a dedicated worker (never queued behind indexing). */
export async function embedQueryTexts(modelId: string, texts: readonly string[], source?: { cacheDir: string; revision: string }, signal?: AbortSignal): Promise<number[][]> {
  const ownerState = nativeState(EmbeddingWorkers)
  const lifetime = ownerState.workerLifetime
  if (ownerState.disposing) throw new Error('query embedding process is shutting down')
  const release = await ownerState.querySlots.acquire(1, signal)
  try {
    signal?.throwIfAborted()
    const selected = JSON.stringify([modelId, source?.cacheDir, source?.revision])
    const previous = ownerState.queryWorkerModel
    if (previous && previous.key !== selected) {
      await releaseQueryModel(previous.modelId)
      signal?.throwIfAborted()
    }
    if (ownerState.workerLifetime !== lifetime) throw new Error('query embedding process disposed')
    const child = ensureQueryWorker()
    const abandon = keepNativeOwner(() => { if (ownerState.queryWorker === child) void disposeQueryWorker().catch(reportStopError) })
    signal?.addEventListener('abort', abandon, { once: true })
    try {
      if (ownerState.queryWorkerModel?.key !== selected) {
        await callQueryWorker('load', { modelId, ...source })
        signal?.throwIfAborted()
        if (ownerState.queryWorker !== child) throw new Error('query embedding process disposed')
        ownerState.queryWorkerModel = { modelId, key: selected }
      }
      return await callQueryWorker('embed', { modelId, ...source, texts: [...texts], pooling: poolingFor(modelId) }) as number[][]
    } catch (error) { signal?.throwIfAborted(); throw error }
    finally { signal?.removeEventListener('abort', abandon) }
  } finally { release() }
}

function callWorker(
  operation: LocalEmbedOperation,
  payload: { modelId: string; texts?: string[]; pooling?: Pooling; cacheDir?: string; revision?: string },
  signal?: AbortSignal,
): Promise<unknown> {
  const ownerState = nativeState(EmbeddingWorkers)
  return new Promise((resolve, reject) => {
    throwIfAborted(signal)
    if (ownerState.disposing && operation !== 'shutdown') throw new Error('local embedding process is shutting down')
    if ((operation === 'release' || operation === 'shutdown') && !ownerState.localWorker) return resolve(undefined)
    if (ownerState.localPending.size >= LOCAL_PROCESS_MAX_PENDING) {
      reject(new Error('local embedding process is busy'))
      return
    }
    const id = ++ownerState.localRequestSeq
    // A download or a first load legitimately runs for many minutes (585MB at
    // ~650KB/s is roughly 16 minutes). Their progress IS the liveness proof, so
    // those operations re-arm this budget on every progress event: it bounds a
    // STALL rather than the total transfer. Everything else keeps a flat
    // per-request ceiling.
    const worker = ensureLocalWorker()
    const requestTimer = setTimeout(() => {
      if (ownerState.localWorker !== worker || !ownerState.localPending.has(id)) return
      void terminateLocalWorker(new Error('local embedding process timed out')).catch(reportStopError)
    }, operation === 'release' || operation === 'shutdown' ? LOCAL_RELEASE_ACK_TIMEOUT_MS : LOCAL_WORKER_REQUEST_TIMEOUT_MS)
    const onAbort = keepNativeOwner(() => {
      // Never interrupt another request already queued on the same process.
      if (ownerState.localPending.size === 1 && ownerState.localPending.has(id)) {
        void terminateLocalWorker(new Error('local embedding inference cancelled'), true).catch(reportStopError)
      }
    })
    const cleanup = () => {
      clearTimeout(requestTimer)
      signal?.removeEventListener('abort', onAbort)
      if (ownerState.localPending.size === 0) worker.channel?.unref()
    }
    worker.channel?.ref()
    signal?.addEventListener('abort', onAbort, { once: true })
    ownerState.localPending.set(id, {
      operation,
      modelId: payload.modelId,
      expectedCount: payload.texts?.length,
      refresh: operation === 'download' || operation === 'load' ? () => { requestTimer.refresh() } : undefined,
      resolve: value => { cleanup(); resolve(value) },
      reject: error => { cleanup(); reject(error) },
    })
    const current = getLocalModelStatus(payload.modelId)
    if ((operation === 'embed' || operation === 'load') && current.runtimeState !== 'loaded' && current.runtimeState !== 'loading') {
      ownerState.localModelStatus.set(payload.modelId, { ...current, runtimeState: 'loading', loadStartedAt: Date.now(), message: '' })
    }
    const failSend = (error: Error | null): void => {
      if (error && ownerState.localWorker === worker && ownerState.localPending.has(id)) {
        void terminateLocalWorker(error).catch(reportStopError)
      }
    }
    try {
      if (operation !== 'release' && operation !== 'shutdown') armIdleTimer()
      if (!worker.connected) throw new Error('local embedding process is not available')
      // A false return means IPC is applying backpressure. The message is
      // already queued and the callback reports an actual transport failure.
      worker.send({
        protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION,
        cpuThreads: onnxPoolThreads(),
        id,
        operation,
        modelId: payload.modelId,
        cacheDir: payload.cacheDir ?? localModelCacheDir(),
        hfEndpoint: ownerState.hfEndpointOverride
          ?? (typeof process !== 'undefined' && process.env.HF_ENDPOINT !== undefined ? process.env.HF_ENDPOINT : undefined),
        texts: payload.texts,
        pooling: payload.pooling,
        revision: payload.revision,
      }, keepNativeOwner(failSend))
    } catch (error) {
      failSend(error instanceof Error ? error : new Error(String(error)))
    }
  })
}

export async function embedLocal(modelId: string, texts: readonly string[], signal?: AbortSignal, source?: { cacheDir: string; revision: string }): Promise<number[][]> {
  const ownerState = nativeState(EmbeddingWorkers)
  const lifetime = ownerState.workerLifetime
  const load = ownerState.localEmbeddingLoads.get(modelId)
  if (load !== undefined) await load.promise
  throwIfAborted(signal)
  if (ownerState.workerLifetime !== lifetime) throw new Error('local embedding process disposed')
  const embed = () => callWorker('embed', { modelId, ...source, texts: [...texts], pooling: poolingFor(modelId) }, signal) as Promise<number[][]>
  let vectors: number[][]
  try {
    vectors = await embed()
  } catch (error) {
    // One clean child restart is safe for a crashed/failed native session.
    throwIfAborted(signal)
    if (ownerState.disposing || ownerState.workerLifetime !== lifetime || !isRecoverableLocalProcessError(error)) throw error
    vectors = await embed()
  }
  throwIfAborted(signal)
  if (ownerState.workerLifetime !== lifetime) throw new Error('local embedding process disposed')
  // Concurrent batches share one readiness update. Removal and teardown
  // drain it before touching the cache or switching its location.
  const pending = ownerState.readinessWrites
  if (!pending.has(modelId)) {
    const write = writeLocalEmbeddingReadiness(modelId, vectors[0]?.length ?? 0)
      .catch(() => {}).finally(() => { pending.delete(modelId) })
    pending.set(modelId, write)
  }
  return vectors
}

/**
 * Local cross-encoder rerank (bge-reranker family): scores each candidate
 * text against the query, index-aligned. It deliberately uses the separate
 * rerank child process so its lifecycle can never disturb embeddings.
 */
export async function rerankLocal(modelId: string, query: string, texts: readonly string[]): Promise<number[]> {
  const ownerState = nativeState(EmbeddingWorkers)
  return await rerankInLocalProcess(
    modelId,
    localModelCacheDir(),
    ownerState.hfEndpointOverride ?? process.env.HF_ENDPOINT,
    query,
    texts,
    60_000,
  )
}

/** Prepare a local model in an isolated process and verify it with a probe. */
export async function loadLocalModel(modelId: string, task: 'feature-extraction' | 'reranking' = 'feature-extraction'): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  if (task === 'reranking') {
    await loadLocalReranker(modelId, localModelCacheDir(), ownerState.hfEndpointOverride ?? process.env.HF_ENDPOINT)
    return
  }
  if (ownerState.disposing) throw new Error('local embedding process is shutting down')
  const active = ownerState.localEmbeddingLoads.get(modelId)
  if (active !== undefined) return active.promise
  if (ownerState.localEmbeddingLoads.size >= LOCAL_PROCESS_MAX_PENDING) throw new Error('local embedding process is busy')
  const cacheDir = localModelCacheDir()
  const controller = new AbortController()
  const promise = prepareLocalEmbedding(modelId, cacheDir, controller.signal)
    .catch((error: unknown) => {
      if (!controller.signal.aborted) markLocalModelError(modelId, error instanceof Error ? error.message : String(error))
      throw error
    })
    .finally(() => {
      if (ownerState.localEmbeddingLoads.get(modelId)?.cancellation !== undefined) return
      ownerState.localEmbeddingLoads.delete(modelId)
      if (controller.signal.aborted && ownerState.localModelStatus.get(modelId)?.status === 'downloading') {
        ownerState.localModelStatus.delete(modelId)
      }
    })
  ownerState.localEmbeddingLoads.set(modelId, { controller, cacheDir, promise })
  return promise
}

async function prepareLocalEmbedding(modelId: string, cacheDir: string, signal: AbortSignal): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  const finalPath = join(cacheDir, modelId)
  const downloaded = await hasOnnxArtifacts(finalPath)
  signal.throwIfAborted()
  if (!downloaded) {
    const staging = join(cacheDir, '.staging')
    const stagingPath = join(staging, modelId)
    ownerState.localModelStatus.set(modelId, { model: modelId, status: 'downloading', progress: 0, message: '' })
    await callWorker('download', { modelId, cacheDir: staging })
    signal.throwIfAborted()
    if (!(await hasOnnxArtifacts(stagingPath))) {
      throw new Error('local embedding process completed without a valid model cache')
    }
    signal.throwIfAborted()
    // Close the staging pipeline before moving the validated weights.
    await callWorker('release', { modelId, cacheDir: staging })
    signal.throwIfAborted()
    await mkdir(dirname(finalPath), { recursive: true })
    await promoteDownload(stagingPath, finalPath, signal)
  }
  signal.throwIfAborted()
  await callWorker('load', { modelId, cacheDir })
  signal.throwIfAborted()
  const probe = await callWorker('embed', { modelId, cacheDir, texts: ['dsh local embedding readiness probe'], pooling: poolingFor(modelId) }) as number[][]
  signal.throwIfAborted()
  await writeLocalEmbeddingReadiness(modelId, probe[0]?.length ?? 0)
}

/** Promotion retry budget for a staged download. The delays sum to ~10s:
 * long enough for a Windows antivirus or search-indexer scan of freshly
 * written weights to finish, short enough that a genuinely stuck lock still
 * surfaces promptly. */
const PROMOTION_RETRY_DELAYS_MS = [100, 250, 500, 1000, 1000, 2000, 2000, 3000] as const

/** Locks that a scanner race produces on the promotion path; anything else
 * (a missing staging directory, a disk error) must not be retried. */
function isTransientPromotionLock(code: string | undefined): boolean {
  return code === 'EPERM' || code === 'EACCES' || code === 'EBUSY' || code === 'ENOTEMPTY'
}

/** Move a fully downloaded staging directory into its final cache location.
 * Windows can fail the rename with EPERM for a moment after every process
 * handle is closed, because antivirus or the search indexer is still holding
 * the fresh weights; retry those codes briefly instead of surfacing the scan
 * as a failed download. The staging directory is left intact on failure, so
 * a later retry starts from the same complete download. */
async function promoteDownload(stagingPath: string, finalPath: string, signal: AbortSignal): Promise<void> {
  let removedIncompleteCache = false
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted()
    try {
      if (!removedIncompleteCache) {
        if (await hasOnnxArtifacts(finalPath)) return
        signal.throwIfAborted()
        await rm(finalPath, { recursive: true, force: true })
        removedIncompleteCache = true
        signal.throwIfAborted()
      }
      await rename(stagingPath, finalPath)
      return
    } catch (error) {
      const wait = PROMOTION_RETRY_DELAYS_MS[attempt]
      const code = (error as NodeJS.ErrnoException | undefined)?.code
      if (wait === undefined || !isTransientPromotionLock(code)) throw error
      await delay(wait, undefined, { signal })
    }
  }
}

/** Cancel only an active download. A previously ready model is never removed. */
export async function cancelLocalModel(modelId: string): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  const load = ownerState.localEmbeddingLoads.get(modelId)
  if (load === undefined || ownerState.localModelStatus.get(modelId)?.status !== 'downloading') return
  if (load.cancellation === undefined) {
    const reason = new Error('local embedding download cancelled')
    load.controller.abort(reason)
    load.cancellation = (async () => {
      await terminateLocalWorker(reason, true)
      await load.promise.catch(() => {})
      await rm(join(load.cacheDir, '.staging', modelId), { recursive: true, force: true }).catch(() => {})
      ownerState.localModelStatus.set(modelId, { model: modelId, status: 'idle', progress: 0, message: '' })
      ownerState.localEmbeddingLoads.delete(modelId)
    })()
  }
  await load.cancellation
}

/** Drop a loaded extractor (frees its native sessions) and delete its cached weights. */
export async function removeLocalModel(modelId: string): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  if (ownerState.localEmbeddingLoads.has(modelId) || ownerState.localModelStatus.get(modelId)?.status === 'downloading') {
    throw new Error('Wait for the model download to finish or cancel it first')
  }
  const release = await ownerState.querySlots.acquire(1)
  try {
    // Serialize with model selection so a query cannot reopen deleted files
    // between the worker acknowledgement and removal from the cache.
    await releaseQueryModel(modelId)
    if (ownerState.localWorker) {
      await callWorker('release', { modelId }).catch(error => terminateLocalWorker(error))
    }
    await drainRetiringWorkers()
    await ownerState.readinessWrites.get(modelId)
    ownerState.localModelStatus.delete(modelId)
    await rm(join(localModelCacheDir(), modelId), { recursive: true, force: true })
  } finally { release() }
}

async function terminateLocalWorker(error: Error, intentional = false): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  const worker = ownerState.localWorker
  resetRuntimeStates(intentional ? undefined : error)
  ownerState.localWorker = null
  ownerState.residentModels.clear()
  clearIdleTimer()
  failAllPending(error)
  if (worker === null) return
  await stopChild(worker, 'SIGTERM')
}

function reportStopError(error: unknown): void { console.warn('knowledge: could not confirm embedding worker exit', String(error)) }

async function drainRetiringWorkers(): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  await Promise.all([...ownerState.retiring].map(child => stopChild(child, 'SIGKILL')))
}

function stopChild(worker: ChildProcess, initial: NodeJS.Signals): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  const previous = ownerState.stopAttempts.get(worker)
  if (previous) return previous
  ownerState.retiring.add(worker)
  const attempt = stopChildAndWait(worker, initial).then(() => { ownerState.retiring.delete(worker) }).finally(() => { ownerState.stopAttempts.delete(worker) })
  ownerState.stopAttempts.set(worker, attempt)
  return attempt
}

async function stopChildAndWait(worker: ChildProcess, initial: NodeJS.Signals): Promise<void> {
  if (worker.exitCode != null || worker.signalCode != null) return
  await new Promise<void>((resolve, reject) => {
    const escalate = setTimeout(() => { try { worker.kill('SIGKILL') } catch { /* final timer reports failure */ } }, LOCAL_RELEASE_ACK_TIMEOUT_MS)
    const timeout = setTimeout(() => { cleanup(); reject(new Error('Local embedding worker did not exit')) }, LOCAL_RELEASE_ACK_TIMEOUT_MS * 2)
    // Keep the final deadline referenced until the unrefed child actually exits.
    escalate.unref?.()
    const cleanup = () => { clearTimeout(escalate); clearTimeout(timeout); worker.removeListener('exit', done) }
    const done = () => { cleanup(); resolve() }
    worker.once('exit', done)
    try { worker.kill(initial) } catch (error) { cleanup(); reject(error) }
  })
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

/** Terminate the dedicated interactive-query process, if one was started. */
async function disposeQueryWorker(): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  const worker = ownerState.queryWorker
  ownerState.queryWorker = null
  ownerState.queryWorkerModel = null
  for (const entry of ownerState.queryPending.values()) entry.reject(new Error('query embedding process disposed'))
  ownerState.queryPending.clear()
  if (worker) await stopChild(worker, 'SIGKILL')
}

/** Gracefully terminate the isolated embedding process during plugin teardown. */
export function disposeLocalModelWorker(): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  if (!ownerState.disposing) {
    ownerState.workerLifetime++
    ownerState.disposing = closeEmbeddingWorkers().finally(() => { ownerState.disposing = undefined })
  }
  return ownerState.disposing
}

async function closeEmbeddingWorkers(): Promise<void> {
  const ownerState = nativeState(EmbeddingWorkers)
  clearIdleTimer()
  const reason = new Error('local embedding process disposed')
  const loads = [...ownerState.localEmbeddingLoads.values()]
  for (const load of loads) load.controller.abort(reason)
  // The query worker is a separate child that never idles out; without this it
  // survives plugin teardown (and cache migration) holding a loaded model.
  await disposeQueryWorker()
  const worker = ownerState.localWorker
  if (worker !== null) {
    await callWorker('shutdown', { modelId: '' }).catch(() => {})
    if (ownerState.localWorker === worker) await terminateLocalWorker(reason, true)
  }
  await Promise.allSettled(loads.map(load => load.cancellation ?? load.promise))
  await drainRetiringWorkers()
  await Promise.all(ownerState.readinessWrites.values())
  resetRuntimeStates()
}

/** Whether any local model download is currently in flight (migration guard). */
export function hasActiveLocalModelDownload(modelId?: string): boolean {
  const ownerState = nativeState(EmbeddingWorkers)
  if (modelId !== undefined) return ownerState.localEmbeddingLoads.has(modelId)
  if (ownerState.localEmbeddingLoads.size) return true
  for (const status of ownerState.localModelStatus.values()) {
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
  redirect?: 'follow' | 'manual',
  beforeSend?: () => void | Promise<void>,
): Promise<number[][]> {
  const url = providerEndpoint(baseUrl, 'embeddings')
  const response = await httpFetchPinnedNoRedirect(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ model, input: texts }),
    timeoutMs: 60000,
    beforeSend,
    ...(signal !== undefined ? { signal } : {}),
    ...(redirect !== undefined ? { redirect } : {}),
  })
  if (!response.ok) {
    throw new Error(`embedding request failed: HTTP ${response.status} ${await errorBodyText(response)}`)
  }
  const json = await readJsonResponse<{ data?: Array<{ index?: number; embedding?: number[] }> }>(response, MAX_PROVIDER_JSON_BYTES, signal)
  const entries = json.data
  if (!Array.isArray(entries) || entries.length !== texts.length) throw new Error('embedding response did not return one vector per input')
  const indexed = entries.some(entry => entry?.index !== undefined)
  const vectors: number[][] = []
  for (const [position, entry] of entries.entries()) {
    const index = indexed ? entry?.index : position
    if (index === undefined || !Number.isInteger(index) || index < 0 || index >= texts.length || vectors[index]) {
      throw new Error('embedding response has invalid or duplicate input indices')
    }
    vectors[index] = providerVector(entry?.embedding, entries[0]?.embedding?.length)
  }
  return vectors
}

async function embedOllama(
  baseUrl: string,
  model: string,
  _apiKey: string,
  texts: readonly string[],
  signal?: AbortSignal,
  redirect?: 'follow' | 'manual',
  beforeSend?: () => void | Promise<void>,
): Promise<number[][]> {
  const base = baseUrl.trim() || 'http://127.0.0.1:11434'
  // Modern Ollama: POST /api/embed { model, input: [..] } -> { embeddings: [[..]] }
  const response = await httpFetchPinnedNoRedirect(providerEndpoint(base, 'api/embed'), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, input: texts }),
    timeoutMs: 60000,
    beforeSend,
    ...(signal !== undefined ? { signal } : {}),
    ...(redirect !== undefined ? { redirect } : {}),
  })
  if (response.ok) {
    const json = await readJsonResponse<{ embeddings?: number[][] }>(response, MAX_PROVIDER_JSON_BYTES, signal)
    if (!Array.isArray(json.embeddings) || json.embeddings.length !== texts.length) throw new Error('ollama did not return one vector per input')
    const width = json.embeddings[0]?.length
    return json.embeddings.map(row => providerVector(row, width))
  } else if (response.status !== 404 && response.status !== 405) {
    // Only a missing modern endpoint justifies the legacy fallback. A 401,
    // 403, 429 or 5xx must surface instead of turning into N legacy calls that
    // fail with a less useful message.
    throw new Error(`ollama embedding failed: HTTP ${response.status} ${await errorBodyText(response)}`)
  }
  await response.body?.cancel().catch(() => {})
  // Legacy Ollama: one prompt at a time -> { embedding: [..] }
  const vectors: number[][] = []
  for (const text of texts) {
    const legacy = await httpFetchPinnedNoRedirect(providerEndpoint(base, 'api/embeddings'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt: text }),
      timeoutMs: 60000,
      beforeSend,
      ...(signal !== undefined ? { signal } : {}),
      ...(redirect !== undefined ? { redirect } : {}),
    })
    if (!legacy.ok) throw new Error(`ollama embedding failed: HTTP ${legacy.status} ${await errorBodyText(legacy)}`)
    const json = await readJsonResponse<{ embedding?: number[] }>(legacy, MAX_PROVIDER_JSON_BYTES, signal)
    vectors.push(providerVector(json.embedding, vectors[0]?.length))
  }
  return vectors
}

function providerVector(input: unknown, width?: number): number[] {
  if (!Array.isArray(input) || input.length === 0) throw new Error('embedding response missing a vector')
  if (width !== undefined && input.length !== width) throw new EmbeddingDimensionError('embedding returned mixed vector dimensions')
  let squared = 0
  for (const value of input) {
    if (!Number.isFinite(value)) throw new Error('embedding response contains a non-numeric vector')
    squared += value * value
  }
  if (!Number.isFinite(squared) || squared <= 0) throw new Error('embedding response contains an invalid vector norm')
  const norm = Math.sqrt(squared)
  return input.map(value => value / norm)
}

/** L2-normalize a vector in place. */
export function normalize(vector: number[]): number[] {
  let sum = 0
  for (const value of vector) sum += value * value
  const length = Math.sqrt(sum)
  if (length === 0) return vector
  return vector.map(value => value / length)
}

class EmbeddingWorkers {
  cacheDirOverride: string | undefined
  hfEndpointOverride: string | undefined
  /** Current load/download state for an isolated local model (for the settings panel). */
  readonly localModelStatus = new Map<string, LocalModelStatus>()
  localWorkerIdleTimeoutMs = 60_000
  readonly localEmbeddingLoads = new Map<string, {
    controller: AbortController
    cacheDir: string
    promise: Promise<void>
    cancellation?: Promise<void>
  }>()
  workerLifetime = 0
  disposing?: Promise<void>
  localWorker: ChildProcess | null = null
  localWorkerIdleTimer: ReturnType<typeof setTimeout> | null = null
  localRequestSeq = 0
  readonly residentModels = new Set<string>()
  readonly readinessWrites = new Map<string, Promise<void>>()
  readonly localPending = new Map<number, {
    operation: LocalEmbedOperation
    modelId: string
    expectedCount?: number
    refresh?: () => void
    resolve: (value: unknown) => void
    reject: (error: Error) => void
  }>()
  readonly querySlots = new Capacity(1, LOCAL_PROCESS_MAX_PENDING)
  queryWorker: ChildProcess | null = null
  queryWorkerModel: { modelId: string; key: string } | null = null
  readonly queryPending = new Map<number, { operation: 'embed' | 'load' | 'release'; count: number; resolve: (value: unknown) => void; reject: (error: Error) => void }>()
  querySeq = 0
  readonly retiring = new Set<ChildProcess>()
  readonly stopAttempts = new Map<ChildProcess, Promise<void>>()
}
