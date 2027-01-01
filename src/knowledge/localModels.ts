/** Local Hub downloads, health checks, and readiness records. */
import { createHash } from 'node:crypto'
import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { LOCAL_MODEL_RUNTIME } from './local-model-runtime.js'
import { readHubRevision } from './hf-snapshot.js'
import { checkWeightDirectory, promoteDownload, removeWeightFiles, requireVacantWeightDirectory } from './local-weight-cache.js'
import {
  descriptors, findModel, registerModel, unregisterModel, writeJsonAtomic,
  type LocalModelDescriptor, type LocalModelKind,
} from './local-model-registry.js'
import {
  cancelLocalTokenizerDownload, deleteLocalTokenizer, downloadLocalTokenizer, inspectLocalTokenizer,
  selfTestLocalTokenizer, tokenizeLocalText,
} from './local-tokenizer.js'
export { LOCAL_MODELS, type LocalModelDescriptor, type LocalModelKind } from './local-model-registry.js'
export { validateHuggingFaceRepoId } from './hf-repo.js'
import {
  cancelLocalModel,
  getLocalEmbeddingReadiness,
  getHfEndpoint,
  getLocalModelStatus,
  hasActiveLocalModelDownload,
  isLocalModelDownloaded,
  loadLocalModel,
  localModelCacheDir,
  poolingFor,
  verifyLocalEmbedding,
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
  readonly tokenizerDir?: string
  readonly revision?: string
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

const READY_FILE = '.dsh-rerank-ready.json'
/** How long a displayed `downloading`/`validating` may veto the readiness gate
 *  without a refresh from its owner. Comfortably longer than a self-test or a
 *  cache load, and far shorter than "forever", which is what a latched flag used
 *  to mean. */
const RERANK_STATUS_STALE_MS = 2 * 60_000
const liveRerankStatus = new Map<string, { cacheDir: string; status: LiveRerankStatus }>()
const rerankDownloads = new Map<string, { root: string; controller: AbortController; done: Promise<void> }>()

function liveStatus(modelId: string, cacheDir: string): LiveRerankStatus | undefined {
  const live = liveRerankStatus.get(modelId)
  return live?.cacheDir === cacheDir ? live.status : undefined
}

function publishStatus(modelId: string, cacheDir: string, status: LiveRerankStatus): void {
  if (cacheDir === localModelCacheDir()) liveRerankStatus.set(modelId, { cacheDir, status })
  else if (liveRerankStatus.get(modelId)?.cacheDir === cacheDir) liveRerankStatus.delete(modelId)
}


setLocalRerankProgressListener((event, cacheDir) => {
  const download = rerankDownloads.get(event.modelId)
  if (download && join(download.root, '.rerank-staging') === cacheDir) {
    if (event.status === 'downloading') publishStatus(event.modelId, download.root, {
      status: 'downloading', health: 'unchecked', progress: event.progress, message: '', statusChangedAt: Date.now(),
    })
    return
  }
  publishStatus(event.modelId, cacheDir, {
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
  if (!rerankDownloads.has(modelId)) liveRerankStatus.delete(modelId)
})

function readinessPath(modelId: string, cacheDir: string): string { return join(cacheDir, modelId, READY_FILE) }

async function modelFingerprint(modelId: string, cacheDir: string): Promise<{ fingerprint: string; complete: boolean }> {
  const root = join(cacheDir, modelId)
  const entries: Array<{ path: string; size: number; mtimeMs: number }> = []
  let hasConfig = false
  let hasTokenizer = false
  let hasWeights = false
  async function walk(dir: string): Promise<void> {
    const children = await readdir(dir, { withFileTypes: true })
    for (const child of children) {
      if (child.name === READY_FILE || child.name.startsWith(READY_FILE + '.tmp-')) continue
      const path = join(dir, child.name)
      if (child.isDirectory()) await walk(path)
      else if (child.isFile()) {
        const info = await stat(path)
        const rel = relative(root, path).replaceAll('\\', '/')
        entries.push({ path: rel, size: info.size, mtimeMs: Math.trunc(info.mtimeMs) })
        if (rel === 'config.json') hasConfig = info.size > 0
        if (/^(?:tokenizer\.json|vocab\.(?:txt|json)|(?:sentencepiece|spiece)\.model)$/i.test(rel)) hasTokenizer ||= info.size > 0
        if (/^onnx\/[^/]+\.onnx$/.test(rel)) hasWeights ||= info.size > 0
      }
    }
  }
  try { await walk(root) } catch { return { fingerprint: '', complete: false } }
  entries.sort((a, b) => a.path.localeCompare(b.path))
  return { fingerprint: createHash('sha256').update(JSON.stringify(entries)).digest('hex'), complete: hasConfig && hasTokenizer && hasWeights }
}

async function readReadiness(modelId: string, cacheDir: string): Promise<ReadinessRecord | undefined> {
  try {
    const record = JSON.parse(await readFile(readinessPath(modelId, cacheDir), 'utf8')) as ReadinessRecord
    if (record.schemaVersion !== 1 || record.modelId !== modelId || record.kind !== 'reranking'
      || record.runtime?.transformers !== LOCAL_MODEL_RUNTIME.transformers || record.runtime?.onnxruntime !== LOCAL_MODEL_RUNTIME.onnxruntime) return undefined
    return record
  } catch { return undefined }
}

/** Read the small marker alongside the one required directory walk. Both
 * files and marker may have been replaced since the last successful call. */
async function inspectReranker(modelId: string, cacheDir: string) {
  const [files, marker] = await Promise.all([modelFingerprint(modelId, cacheDir), readReadiness(modelId, cacheDir)])
  const ready = files.complete && marker?.fingerprint === files.fingerprint && cacheDir === localModelCacheDir()
    ? marker : undefined
  return { files, ready }
}

async function writeReadiness(
  descriptor: LocalModelDescriptor, latencyMs: number, cacheDir: string, expectedFingerprint?: string,
): Promise<ReadinessRecord> {
  const files = await modelFingerprint(descriptor.id, cacheDir)
  if (!files.complete) throw new Error('local rerank model cache is incomplete')
  if (cacheDir !== localModelCacheDir() || (expectedFingerprint !== undefined && files.fingerprint !== expectedFingerprint)) {
    throw new Error('local rerank model cache changed during validation')
  }
  const record: ReadinessRecord = {
    schemaVersion: 1, modelId: descriptor.id, kind: 'reranking', support: descriptor.support ?? 'experimental',
    fingerprint: files.fingerprint, validatedAt: Date.now(), latencyMs,
    runtime: LOCAL_MODEL_RUNTIME,
  }
  await writeJsonAtomic(readinessPath(descriptor.id, cacheDir), record)
  return record
}

async function summarize(descriptor: LocalModelDescriptor): Promise<LocalModelSummary> {
  if (descriptor.kind === 'tokenizer') return { ...descriptor, ...await inspectLocalTokenizer(descriptor.id) }
  if (descriptor.kind === 'embedding') {
    const live = getLocalModelStatus(descriptor.id)
    const runtimeDescriptor = { ...descriptor, pooling: poolingFor(descriptor.id),
      runtimeState: live.runtimeState ?? 'unloaded', loadStartedAt: live.loadStartedAt,
      loadDurationMs: live.loadDurationMs }
    if (live.status === 'downloading' || live.status === 'error') {
      return { ...runtimeDescriptor, status: live.status, health: live.status === 'error' ? 'unhealthy' : 'unchecked', progress: live.progress, message: live.message }
    }
    if (hasActiveLocalModelDownload(descriptor.id)) {
      return { ...runtimeDescriptor, status: 'validating', health: 'checking', progress: live.progress, message: '' }
    }
    const downloaded = await isLocalModelDownloaded(descriptor.id)
    if (!downloaded) return { ...runtimeDescriptor, status: live.runtimeState === 'loading' ? 'validating' : 'not_downloaded',
      health: live.runtimeState === 'loading' ? 'checking' : 'unchecked', progress: 0, message: '' }
    const ready = await getLocalEmbeddingReadiness(descriptor.id)
    if (ready === undefined) {
      return {
        ...runtimeDescriptor,
        status: live.runtimeState === 'loading' ? 'validating' : 'unhealthy',
        health: live.runtimeState === 'loading' ? 'checking' : 'unchecked',
        progress: 100,
        message: '模型已下载，正在或等待隔离运行时兼容性验证',
      }
    }
    return { ...runtimeDescriptor, dimensions: ready.dimensions, revision: await readHubRevision(localModelCacheDir(), descriptor.id), status: 'ready', health: 'healthy',
      progress: 100, message: live.message, lastCheckedAt: ready.validatedAt }
  }
  const cacheDir = localModelCacheDir()
  const live = liveStatus(descriptor.id, cacheDir)
  if (live !== undefined && live.status !== 'ready') return { ...descriptor, ...live }
  const { files, ready } = await inspectReranker(descriptor.id, cacheDir)
  if (!files.complete) return { ...descriptor, status: 'not_downloaded', health: 'unchecked', progress: 0, message: '' }
  if (ready === undefined) return { ...descriptor, status: 'unhealthy', health: 'unchecked', progress: 100, message: '模型已下载，使用前需要完成兼容性验证' }
  return { ...descriptor, status: 'ready', health: 'healthy', progress: 100, message: '', lastCheckedAt: ready.validatedAt, latencyMs: ready.latencyMs,
    revision: await readHubRevision(cacheDir, descriptor.id) }
}

export async function listLocalModels(ids?: ReadonlySet<string>): Promise<LocalModelSummary[]> {
  const models = await descriptors(localModelCacheDir())
  return Promise.all(models.filter(model => ids === undefined || ids.has(model.id)).map(summarize))
}

export function hasActiveLocalRerankDownload(): boolean {
  if (rerankDownloads.size) return true
  for (const { status } of liveRerankStatus.values()) if (status.status === 'downloading' || status.status === 'validating') return true
  return false
}

async function validateReranker(descriptor: LocalModelDescriptor, cacheDir: string): Promise<LocalModelSummary> {
  publishStatus(descriptor.id, cacheDir, { status: 'validating', health: 'checking', progress: 100, message: '', statusChangedAt: Date.now() })
  try {
    const { files, ready } = await inspectReranker(descriptor.id, cacheDir)
    if (cacheDir !== localModelCacheDir()) throw new Error('local rerank cache directory changed')
    if (!files.complete) throw new Error('Local reranker files missing. Download the model in Settings → Local Models.')
    const report = await selfTestLocalReranker(descriptor.id, cacheDir, undefined, !ready)
    const record = await writeReadiness(descriptor, report.latencyMs, cacheDir, files.fingerprint)
    publishStatus(descriptor.id, cacheDir, { status: 'ready', health: 'healthy', progress: 100, message: '', lastCheckedAt: record.validatedAt, latencyMs: record.latencyMs, statusChangedAt: Date.now() })
  } catch (error) {
    publishStatus(descriptor.id, cacheDir, { status: 'unhealthy', health: 'unhealthy', progress: 100, message: error instanceof Error ? error.message : String(error), statusChangedAt: Date.now() })
  }
  return summarize(descriptor)
}

export async function selfTestLocalModel(id: string, signal?: AbortSignal, kind?: LocalModelKind): Promise<LocalModelSummary> {
  const cacheDir = localModelCacheDir()
  const descriptor = await findModel(cacheDir, id, kind)
  signal?.throwIfAborted()
  if (cacheDir !== localModelCacheDir()) throw new Error('Local model cache changed')
  if (descriptor.kind === 'tokenizer') return { ...descriptor, ...await selfTestLocalTokenizer(id, signal) }
  if (descriptor.kind === 'embedding') {
    await verifyLocalEmbedding(id, signal)
    return summarize(descriptor)
  }
  return validateReranker(descriptor, cacheDir)
}

export async function tokenizeWithLocalModel(id: string, text: string, signal?: AbortSignal) {
  const root = localModelCacheDir()
  await findModel(root, id, 'tokenizer')
  if (root !== localModelCacheDir()) throw new Error('Local model cache changed')
  return tokenizeLocalText(id, text, signal)
}

export async function downloadLocalModel(id: string, kind?: LocalModelKind): Promise<LocalModelSummary> {
  const root = localModelCacheDir()
  const descriptor = await findModel(root, id, kind)
  if (root !== localModelCacheDir()) throw new Error('Local model cache changed')
  if (descriptor.kind === 'tokenizer') return { ...descriptor, ...await downloadLocalTokenizer(id) }
  if (descriptor.kind === 'embedding') {
    void loadLocalModel(id, 'feature-extraction').catch(() => {})
    return summarize(descriptor)
  }
  if (rerankDownloads.has(id)) return summarize(descriptor)
  const controller = new AbortController()
  publishStatus(id, root, { status: 'validating', health: 'checking', progress: 0, message: '', statusChangedAt: Date.now() })
  const done = prepareReranker(descriptor, root, controller.signal).catch((error: unknown) => {
    if (!controller.signal.aborted) publishStatus(id, root, { status: 'error', health: 'unhealthy',
      progress: 0, message: error instanceof Error ? error.message : String(error), statusChangedAt: Date.now() })
  }).finally(() => rerankDownloads.delete(id))
  rerankDownloads.set(id, { root, controller, done })
  return summarize(descriptor)
}

async function prepareReranker(descriptor: LocalModelDescriptor, root: string, signal: AbortSignal) {
  const id = descriptor.id
  const final = await checkWeightDirectory(root, id)
  const cached = await modelFingerprint(id, root)
  signal.throwIfAborted()
  if (root !== localModelCacheDir()) throw new Error('Local model cache changed')
  if (!cached.complete) {
    await requireVacantWeightDirectory(final)
    const staging = join(root, '.rerank-staging')
    const source = await checkWeightDirectory(root, id, '.rerank-staging')
    signal.throwIfAborted()
    publishStatus(id, root, { status: 'downloading', health: 'unchecked', progress: 0, message: '', statusChangedAt: Date.now() })
    try {
      await loadLocalReranker(id, staging, getHfEndpoint())
      signal.throwIfAborted()
      if (!(await modelFingerprint(id, staging)).complete) throw new Error('Local rerank model download is incomplete')
      await releaseLocalReranker(id, staging)
    } catch (error) {
      await releaseLocalReranker(id, staging).catch(() => {})
      await rm(source, { recursive: true, force: true }).catch(() => {})
      throw error
    }
    if (root !== localModelCacheDir()) throw new Error('Local model cache changed')
    await promoteDownload(source, final, signal)
  }
  signal.throwIfAborted()
  await validateReranker(descriptor, root)
}

export async function stopLocalRerankDownloads(): Promise<void> {
  await Promise.all([...rerankDownloads.keys()].map(stopRerankDownload))
}

async function stopRerankDownload(id: string): Promise<void> {
  const download = rerankDownloads.get(id)
  if (!download) return
  download.controller.abort()
  await cancelLocalReranker(id)
  await download.done
  liveRerankStatus.delete(id)
}

export async function registerCustomLocalModel(id: string, kind: LocalModelKind): Promise<LocalModelSummary> {
  const root = localModelCacheDir()
  const normalized = await registerModel(root, id, kind)
  if (root !== localModelCacheDir()) throw new Error('Local model cache changed')
  return downloadLocalModel(normalized, kind)
}

export function registerCustomLocalReranker(id: string): Promise<LocalModelSummary> {
  return registerCustomLocalModel(id, 'reranking')
}

export async function cancelLocalModelDownload(id: string, kind?: LocalModelKind): Promise<LocalModelSummary> {
  const root = localModelCacheDir()
  const descriptor = await findModel(root, id, kind)
  if (root !== localModelCacheDir()) throw new Error('Local model cache changed')
  if (descriptor.kind === 'tokenizer') return { ...descriptor, ...await cancelLocalTokenizerDownload(id) }
  if (descriptor.kind === 'embedding') await cancelLocalModel(id)
  else await stopRerankDownload(id)
  return summarize(descriptor)
}

export async function deleteLocalModel(id: string, kind?: LocalModelKind): Promise<LocalModelSummary> {
  const cacheDir = localModelCacheDir()
  const descriptor = await findModel(cacheDir, id, kind)
  if (cacheDir !== localModelCacheDir()) throw new Error('Local model cache changed')
  if (descriptor.kind === 'tokenizer') await deleteLocalTokenizer(id)
  else if (descriptor.kind === 'embedding') await removeLocalModel(id)
  else {
    await stopRerankDownload(id)
    await releaseLocalReranker(id, cacheDir)
    await removeWeightFiles(cacheDir, id, '.rerank-staging')
    liveRerankStatus.delete(id)
  }
  if (descriptor.support === 'experimental') await unregisterModel(cacheDir, id, descriptor.kind)
  return { ...descriptor, status: 'not_downloaded', health: 'unchecked', progress: 0, message: '' }
}

export async function assertLocalRerankerReady(modelId: string): Promise<void> {
  const cacheDir = localModelCacheDir()
  let descriptor: LocalModelDescriptor
  try { descriptor = await findModel(cacheDir, modelId, 'reranking') } catch {
    throw new LocalRerankError('unsupported_model', '本地重排模型尚未登记，请在设置 → 本地模型中添加并验证', false)
  }
  if (descriptor.kind !== 'reranking') throw new LocalRerankError('unsupported_model', '所选本地模型不是重排模型', false)
  const live = liveStatus(modelId, cacheDir)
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
  const { files, ready } = await inspectReranker(modelId, cacheDir)
  if (!files.complete) throw new LocalRerankError('model_not_downloaded', '本地重排模型尚未下载，请在设置 → 本地模型中下载', false)
  if (!ready || cacheDir !== localModelCacheDir()) throw new LocalRerankError('model_unhealthy', '本地重排模型尚未通过兼容性验证，请在设置中运行自检', false)
}

export function localRerankActionFor(code: LocalRerankFailureCode): 'download_model' | 'run_self_test' | 'check_config' | 'retry_later' {
  if (code === 'model_not_downloaded') return 'download_model'
  if (code === 'model_checking' || code === 'model_unhealthy') return 'run_self_test'
  if (code === 'unsupported_model') return 'check_config'
  return 'retry_later'
}
