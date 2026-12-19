/** Local embedding/reranker registry, downloads, health, and readiness records. */

import { nativeState } from './native-scope.js'
import { modelArtifactFingerprint, RERANK_READY_FILE as READY_FILE } from './model-fingerprint.js'
import { LOCAL_MODEL_RUNTIME } from './local-model-runtime.js'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import {
  cancelLocalModel,
  getLocalEmbeddingReadiness,
  getHfEndpoint,
  getLocalModelStatus,
  isLocalModelDownloaded,
  hasActiveLocalModelDownload,
  loadLocalModel,
  localModelCacheDir,
  removeLocalModel,
} from './embed.js'
import {
  LocalRerankError,
  cancelLocalReranker,
  loadLocalReranker,
  releaseLocalReranker,
  selfTestLocalReranker,
  setLocalRerankChildGoneListener,
  setLocalRerankProgressListener,
  type LocalRerankFailureCode,
} from './local-rerank.js'

export interface LocalModelDescriptor {
  readonly id: string
  readonly name: string
  readonly kind: 'embedding' | 'reranking'
  readonly subtitle: string
  readonly support?: 'official' | 'experimental'
  readonly dimensions?: number
  readonly maxTokens?: number
  readonly recommendedBatchSize?: number
}

export interface LocalModelSummary extends LocalModelDescriptor {
  readonly status: 'ready' | 'not_downloaded' | 'downloading' | 'validating' | 'unhealthy' | 'error'
  readonly health: 'unchecked' | 'checking' | 'healthy' | 'unhealthy'
  readonly progress: number
  readonly message: string
  readonly lastCheckedAt?: number
  readonly latencyMs?: number
  readonly runtimeState?: 'unloaded' | 'loading' | 'loaded' | 'error'
  readonly loadStartedAt?: number
  readonly loadDurationMs?: number
}

interface ReadinessRecord {
  schemaVersion: 1
  modelId: string
  kind: 'reranking'
  support: 'official' | 'experimental'
  fingerprint: string
  validatedAt: number
  latencyMs: number
  runtime: typeof LOCAL_MODEL_RUNTIME
}

interface CustomRegistry {
  schemaVersion: 1
  rerankers: Array<{ id: string; addedAt: number }>
}

interface LiveRerankStatus {
  status: LocalModelSummary['status']
  health: LocalModelSummary['health']
  progress: number
  message: string
  lastCheckedAt?: number
  latencyMs?: number
  /** When `status` was last published, so a flag whose owner is gone cannot
   *  veto the readiness gate forever (see RERANK_STATUS_STALE_MS). */
  statusChangedAt?: number
}

const REGISTRY_FILE = '.dsh-rerank-models.json'
/** How long a displayed `downloading`/`validating` may veto the readiness gate
 *  without a refresh from its owner. Comfortably longer than a self-test or a
 *  cache load, and far shorter than "forever", which is what a latched flag used
 *  to mean. */
const RERANK_STATUS_STALE_MS = 2 * 60_000
/** A cross-encoder ONNX below this size is a truncated download, not a model. */
const MIN_RERANK_WEIGHTS_BYTES = 1_000_000
let registryWriteChain: Promise<void> = Promise.resolve()

export const LOCAL_MODELS: readonly LocalModelDescriptor[] = [
  { id: 'onnx-community/Qwen3-Embedding-0.6B-ONNX', name: 'Qwen3 Embedding 0.6B', kind: 'embedding', subtitle: '1024 维 · 中文强 · last-token 池化', dimensions: 1024, maxTokens: 32768 },
  { id: 'Xenova/bge-small-zh-v1.5', name: 'BGE Small zh v1.5', kind: 'embedding', subtitle: '512 维 · 中文检索 · CLS 池化', dimensions: 512, maxTokens: 512 },
  { id: 'Xenova/bge-small-en-v1.5', name: 'BGE Small en v1.5', kind: 'embedding', subtitle: '384 维 · 英文检索 · CLS 池化', dimensions: 384, maxTokens: 512 },
  { id: 'Xenova/gte-small', name: 'GTE Small', kind: 'embedding', subtitle: '384 维 · 多语言 · mean 池化', dimensions: 384, maxTokens: 512 },
  { id: 'Xenova/multilingual-e5-small', name: 'Multilingual E5 Small', kind: 'embedding', subtitle: '384 维 · 多语言 · mean 池化', dimensions: 384, maxTokens: 512 },
  {
    id: 'Xenova/bge-reranker-base', name: 'BGE Reranker Base', kind: 'reranking', support: 'official',
    subtitle: '本地重排 · 单 logit 跨编码器 · sigmoid · 双语（约 280MB）', maxTokens: 512, recommendedBatchSize: 16,
  },
]

setLocalRerankProgressListener(event => {
  const ownerState = nativeState(LocalModelInventory)
  ownerState.liveRerankStatus.set(event.modelId, {
    status: event.status === 'ready' ? 'ready' : event.status,
    health: event.status === 'ready' ? 'healthy' : event.status === 'validating' ? 'checking' : event.status === 'error' ? 'unhealthy' : 'unchecked',
    progress: event.progress,
    message: event.message,
    statusChangedAt: Date.now(),
  })
})

// The child that published a status is the only thing that could clear it, so its
// teardown drops the entry. Without this a `validating` published before a crash,
// timeout or idle release stayed latched forever: GET /local-models showed
// "validating / checking / 100" and every search was refused with model_checking
// for a model a self-test answers in milliseconds (issue #18).
setLocalRerankChildGoneListener(modelId => {
  const ownerState = nativeState(LocalModelInventory)
  ownerState.liveRerankStatus.delete(modelId)
})

export function validateHuggingFaceRepoId(id: string): string {
  const normalized = id.trim()
  if (normalized.length < 3 || normalized.length > 200 || normalized.includes('..') || normalized.includes('\\')
    || normalized.startsWith('/') || normalized.endsWith('/')
    || !/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)?$/.test(normalized)) {
    throw new Error('invalid Hugging Face repository id; expected "owner/model" without paths or ".."')
  }
  return normalized
}

function customRegistryPath(): string { return join(localModelCacheDir(), REGISTRY_FILE) }
function readinessPath(modelId: string): string { return join(localModelCacheDir(), modelId, READY_FILE) }

async function readRegistry(): Promise<CustomRegistry> {
  try {
    const parsed = JSON.parse(await readFile(customRegistryPath(), 'utf8')) as Partial<CustomRegistry>
    if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.rerankers)) return { schemaVersion: 1, rerankers: [] }
    return {
      schemaVersion: 1,
      rerankers: parsed.rerankers.filter(entry => entry !== null && typeof entry === 'object'
        && typeof entry.id === 'string' && typeof entry.addedAt === 'number'),
    }
  } catch {
    return { schemaVersion: 1, rerankers: [] }
  }
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.tmp-${process.pid}-${Date.now()}`
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
  await rename(temporary, path)
}

function writeRegistry(update: (registry: CustomRegistry) => void): Promise<void> {
  const run = registryWriteChain.then(async () => {
    const registry = await readRegistry()
    update(registry)
    await writeJsonAtomic(customRegistryPath(), registry)
  })
  registryWriteChain = run.catch(() => {})
  return run
}

async function descriptors(): Promise<LocalModelDescriptor[]> {
  const registry = await readRegistry()
  const custom = registry.rerankers
    .filter(entry => !LOCAL_MODELS.some(model => model.id === entry.id))
    .map(entry => ({
      id: entry.id, name: basename(entry.id), kind: 'reranking' as const, support: 'experimental' as const,
      subtitle: '自定义本地重排 · 实验性 · 需要兼容性验证', maxTokens: 512, recommendedBatchSize: 16,
    }))
  return [...LOCAL_MODELS, ...custom]
}

async function findModel(id: string): Promise<LocalModelDescriptor> {
  const descriptor = (await descriptors()).find(model => model.id === id)
  if (descriptor === undefined) throw new Error(`unknown local model: ${id}`)
  return descriptor
}

const modelFingerprint = (model: string, minWeightsBytes = 0) =>
  modelArtifactFingerprint(join(localModelCacheDir(), model), READY_FILE, minWeightsBytes)

async function readReadiness(modelId: string, minWeightsBytes = 0, files?: Awaited<ReturnType<typeof modelFingerprint>>): Promise<ReadinessRecord | undefined> {
  const current = files ?? await modelFingerprint(modelId, minWeightsBytes)
  if (!current.complete) return undefined
  try {
    const record = JSON.parse(await readFile(readinessPath(modelId), 'utf8')) as ReadinessRecord
    if (record.schemaVersion !== 1 || record.modelId !== modelId || record.kind !== 'reranking'
      || record.runtime?.transformers !== LOCAL_MODEL_RUNTIME.transformers || record.runtime?.onnxruntime !== LOCAL_MODEL_RUNTIME.onnxruntime) return undefined
    if (current.fingerprint !== record.fingerprint) return undefined
    return record
  } catch { return undefined }
}

async function writeReadiness(descriptor: LocalModelDescriptor, latencyMs: number): Promise<ReadinessRecord> {
  const files = await modelFingerprint(descriptor.id, MIN_RERANK_WEIGHTS_BYTES)
  if (!files.complete) throw new Error('local rerank model cache is incomplete')
  const record: ReadinessRecord = {
    schemaVersion: 1, modelId: descriptor.id, kind: 'reranking', support: descriptor.support ?? 'experimental',
    fingerprint: files.fingerprint, validatedAt: Date.now(), latencyMs,
    runtime: LOCAL_MODEL_RUNTIME,
  }
  await writeJsonAtomic(readinessPath(descriptor.id), record)
  return record
}

async function summarize(descriptor: LocalModelDescriptor): Promise<LocalModelSummary> {
  const ownerState = nativeState(LocalModelInventory)
  if (descriptor.kind === 'embedding') {
    const live = getLocalModelStatus(descriptor.id)
    const runtimeDescriptor = { ...descriptor, runtimeState: live.runtimeState ?? 'unloaded', loadStartedAt: live.loadStartedAt,
      loadDurationMs: live.loadDurationMs }
    if (live.status === 'downloading' || live.status === 'error') {
      return { ...runtimeDescriptor, status: live.status, health: live.status === 'error' ? 'unhealthy' : 'unchecked', progress: live.progress, message: live.message }
    }
    const validating = hasActiveLocalModelDownload(descriptor.id)
    const downloaded = await isLocalModelDownloaded(descriptor.id)
    if (!downloaded) return { ...runtimeDescriptor, status: validating ? 'validating' : 'not_downloaded',
      health: validating ? 'checking' : 'unchecked', progress: 0, message: '' }
    const ready = await getLocalEmbeddingReadiness(descriptor.id)
    if (ready === undefined) {
      return {
        ...runtimeDescriptor,
        status: validating ? 'validating' : 'unhealthy',
        health: validating ? 'checking' : 'unchecked',
        progress: 100,
        message: '模型已下载，正在或等待隔离运行时兼容性验证',
      }
    }
    return { ...runtimeDescriptor, status: 'ready', health: 'healthy', progress: 100, message: live.message, lastCheckedAt: ready.validatedAt }
  }
  const live = ownerState.liveRerankStatus.get(descriptor.id)
  if (live !== undefined && live.status !== 'ready') return { ...descriptor, ...live }
  const files = await modelFingerprint(descriptor.id)
  if (!files.complete) return { ...descriptor, status: 'not_downloaded', health: 'unchecked', progress: 0, message: '' }
  const ready = await readReadiness(descriptor.id, 0, files)
  if (ready === undefined) return { ...descriptor, status: 'unhealthy', health: 'unchecked', progress: 100, message: '模型已下载，使用前需要完成兼容性验证' }
  return { ...descriptor, status: 'ready', health: 'healthy', progress: 100, message: '', lastCheckedAt: ready.validatedAt, latencyMs: ready.latencyMs }
}

export async function listLocalModels(ids?: ReadonlySet<string>): Promise<LocalModelSummary[]> {
  const models = await descriptors()
  return Promise.all(models.filter(model => ids === undefined || ids.has(model.id)).map(summarize))
}

export function resetRerankCacheStatus(): void {
  nativeState(LocalModelInventory).liveRerankStatus.clear()
}

export function hasActiveLocalRerankDownload(): boolean {
  const ownerState = nativeState(LocalModelInventory)
  if (ownerState.transfers.size) return true
  for (const status of ownerState.liveRerankStatus.values()) if (status.status === 'downloading' || status.status === 'validating') return true
  return false
}

// Clear transient state synchronously on pause. A rejected worker promise
// can arrive after resume and must not overwrite the next worker's status.
function clearOnPause(id: string, signal?: AbortSignal): () => void {
  const inventory = nativeState(LocalModelInventory)
  const clear = () => inventory.liveRerankStatus.delete(id)
  signal?.addEventListener('abort', clear, { once: true })
  return () => signal?.removeEventListener('abort', clear)
}

async function validateReranker(descriptor: LocalModelDescriptor, signal?: AbortSignal): Promise<LocalModelSummary> {
  const ownerState = nativeState(LocalModelInventory)
  const root = localModelCacheDir()
  const detach = clearOnPause(descriptor.id, signal)
  ownerState.liveRerankStatus.set(descriptor.id, { status: 'validating', health: 'checking', progress: 100, message: '', statusChangedAt: Date.now() })
  try {
    const report = await selfTestLocalReranker(descriptor.id, root, getHfEndpoint())
    signal?.throwIfAborted()
    if (localModelCacheDir() !== root) throw new Error('Model cache changed during validation.')
    const record = await writeReadiness(descriptor, report.latencyMs)
    signal?.throwIfAborted()
    ownerState.liveRerankStatus.set(descriptor.id, { status: 'ready', health: 'healthy', progress: 100, message: '', lastCheckedAt: record.validatedAt, latencyMs: record.latencyMs, statusChangedAt: Date.now() })
  } catch (error) {
    signal?.throwIfAborted()
    // A failed retest supersedes an older success even if the files
    // did not change. Pausing above leaves the previous result intact.
    await rm(join(root, descriptor.id, READY_FILE), { force: true })
    signal?.throwIfAborted()
    if (localModelCacheDir() !== root) throw error
    ownerState.liveRerankStatus.set(descriptor.id, { status: 'unhealthy', health: 'unhealthy', progress: 100, message: error instanceof Error ? error.message : String(error), statusChangedAt: Date.now() })
  } finally { detach() }
  return summarize(descriptor)
}

export async function selfTestLocalModel(id: string, signal?: AbortSignal): Promise<LocalModelSummary> {
  const descriptor = await findModel(id)
  signal?.throwIfAborted()
  if (descriptor.kind !== 'reranking') throw new Error('self-test is available only for local rerankers')
  return validateReranker(descriptor, signal)
}

export async function downloadLocalModel(id: string, signal?: AbortSignal): Promise<LocalModelSummary> {
  const ownerState = nativeState(LocalModelInventory)
  const descriptor = await findModel(id)
  signal?.throwIfAborted()
  if (descriptor.kind === 'embedding') {
    void loadLocalModel(id, 'feature-extraction').catch(() => {})
    return summarize(descriptor)
  }
  // Report `downloading` only when a transfer will actually happen. Writing it
  // unconditionally made a plain re-validate of a complete model look like an
  // active download (and made a cancel look like it had something in flight to
  // discard — which would have deleted the finished model).
  const root = localModelCacheDir()
  const cached = await modelFingerprint(id)
  signal?.throwIfAborted()
  if (root !== localModelCacheDir()) throw new Error('Model cache changed. Retry the download.')
  if (ownerState.transfers.has(id)) return summarize(descriptor)
  const transfer: { root: string; cancellation?: Promise<void> } = { root }
  ownerState.transfers.set(id, transfer)
  ownerState.liveRerankStatus.set(id, {
    status: cached.complete ? 'validating' : 'downloading',
    health: cached.complete ? 'checking' : 'unchecked',
    progress: cached.complete ? 100 : 0,
    message: '',
    statusChangedAt: Date.now(),
  })
  const detach = clearOnPause(id, signal)
  void loadLocalReranker(id, root, getHfEndpoint())
    .then(() => {
      signal?.throwIfAborted()
      if (transfer.cancellation || root !== localModelCacheDir()) return
      return validateReranker(descriptor, signal)
    })
    .catch((error: unknown) => {
      if (signal?.aborted || transfer.cancellation || root !== localModelCacheDir()) return
      ownerState.liveRerankStatus.set(id, { status: 'error', health: 'unhealthy', progress: 0, message: error instanceof Error ? error.message : String(error), statusChangedAt: Date.now() })
    })
    .finally(() => {
      detach()
      if (!transfer.cancellation && ownerState.transfers.get(id) === transfer) ownerState.transfers.delete(id)
    })
  return summarize(descriptor)
}

export async function registerCustomLocalReranker(id: string, signal?: AbortSignal): Promise<LocalModelSummary> {
  const normalized = validateHuggingFaceRepoId(id)
  signal?.throwIfAborted()
  const builtIn = LOCAL_MODELS.find(model => model.id.toLowerCase() === normalized.toLowerCase())
  if (builtIn?.kind === 'embedding') throw new Error('An embedding model cannot be registered as a reranker.')
  if (builtIn) return downloadLocalModel(builtIn.id, signal)
  await writeRegistry(registry => {
    if (!registry.rerankers.some(entry => entry.id === normalized)) registry.rerankers.push({ id: normalized, addedAt: Date.now() })
  })
  return downloadLocalModel(normalized, signal)
}

export async function cancelLocalModelDownload(id: string): Promise<LocalModelSummary> {
  const ownerState = nativeState(LocalModelInventory)
  const descriptor = await findModel(id)
  if (descriptor.kind === 'embedding') await cancelLocalModel(id)
  else {
    // Mirror the embedding policy (`cancelLocalModel`): cancelling a DOWNLOAD
    // must never delete a complete, validated model, because that costs the user
    // the whole re-download (the reporter's ~585MB case) and the model was the
    // only way to clear a stuck worker. Cancel is a no-op once nothing is in
    // flight — use `deleteLocalModel` to remove a finished model.
    const live = ownerState.liveRerankStatus.get(id)
    if (live?.status !== 'downloading') {
      return summarize(descriptor)
    }
    // Progress from an ordinary query is not ownership of a download.
    // Never resolve the cleanup path from settings after awaiting the worker.
    const transfer = ownerState.transfers.get(id)
    if (!transfer) return summarize(descriptor)
    transfer.cancellation ??= (async () => {
      try {
        await cancelLocalReranker(id)
        const path = join(transfer.root, id)
        if (!(await modelArtifactFingerprint(path, READY_FILE, MIN_RERANK_WEIGHTS_BYTES)).complete) {
          await rm(path, { recursive: true, force: true })
        }
      } finally {
        if (ownerState.transfers.get(id) === transfer) {
          ownerState.liveRerankStatus.delete(id)
          ownerState.transfers.delete(id)
        }
      }
    })()
    await transfer.cancellation
  }
  return summarize(descriptor)
}

export async function deleteLocalModel(id: string): Promise<LocalModelSummary> {
  const ownerState = nativeState(LocalModelInventory)
  const descriptor = await findModel(id)
  if (descriptor.kind === 'embedding') await removeLocalModel(id)
  else {
    if (ownerState.transfers.has(id)) throw new Error('Wait for the model download to finish or cancel it first')
    await releaseLocalReranker(id, localModelCacheDir(), getHfEndpoint())
    await rm(join(localModelCacheDir(), id), { recursive: true, force: true })
    ownerState.liveRerankStatus.delete(id)
    if (descriptor.support === 'experimental') await writeRegistry(registry => { registry.rerankers = registry.rerankers.filter(entry => entry.id !== id) })
  }
  return { ...descriptor, status: 'not_downloaded', health: 'unchecked', progress: 0, message: '' }
}

export async function assertLocalRerankerReady(modelId: string): Promise<void> {
  const ownerState = nativeState(LocalModelInventory)
  let descriptor: LocalModelDescriptor
  try { descriptor = await findModel(modelId) } catch {
    throw new LocalRerankError('unsupported_model', '本地重排模型尚未登记，请在设置 → 本地模型中添加并验证', false)
  }
  if (descriptor.kind !== 'reranking') throw new LocalRerankError('unsupported_model', '所选本地模型不是重排模型', false)
  const live = ownerState.liveRerankStatus.get(modelId)
  // A `downloading`/`validating` flag is only trusted while it is fresh. Its
  // owner is the rerank child, and a child that died without publishing a final
  // status used to veto this gate forever — refusing the very search that would
  // have produced the `ready` that clears it. Stale flags now fall through to the
  // real checks below (weights fingerprint + persisted readiness marker).
  const liveIsFresh = live?.statusChangedAt === undefined || Date.now() - live.statusChangedAt < RERANK_STATUS_STALE_MS
  if (liveIsFresh && (live?.status === 'downloading' || live?.status === 'validating')) {
    throw new LocalRerankError('model_checking', '本地重排模型正在下载或验证，请稍后重试', true)
  }
  if (live?.status === 'unhealthy' || live?.status === 'error') throw new LocalRerankError('model_unhealthy', '本地重排模型验证失败，请在设置中重新验证', false)
  const files = await modelFingerprint(modelId, MIN_RERANK_WEIGHTS_BYTES)
  if (!files.complete) throw new LocalRerankError('model_not_downloaded', '本地重排模型尚未下载，请在设置 → 本地模型中下载', false)
  if (await readReadiness(modelId, MIN_RERANK_WEIGHTS_BYTES, files) === undefined) throw new LocalRerankError('model_unhealthy', '本地重排模型尚未通过兼容性验证，请在设置中运行自检', false)
}

export function localRerankActionFor(code: LocalRerankFailureCode): 'download_model' | 'run_self_test' | 'check_config' | 'retry_later' {
  if (code === 'model_not_downloaded') return 'download_model'
  if (code === 'model_checking' || code === 'model_unhealthy') return 'run_self_test'
  if (code === 'unsupported_model') return 'check_config'
  return 'retry_later'
}

class LocalModelInventory {
  readonly liveRerankStatus = new Map<string, LiveRerankStatus>()
  readonly transfers = new Map<string, { root: string; cancellation?: Promise<void> }>()
}
