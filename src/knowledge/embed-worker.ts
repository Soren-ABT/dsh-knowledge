/**
 * Local model inference process — Cherry Studio's isolated-runtime model:
 * transformers.js / onnxruntime run off the main process, so the ~600MB
 * embedding model plus every inference intermediate
 * tensor lives outside the host process and can never freeze it.
 *
 * Wire protocol (versioned IPC over a worker port or child-process IPC):
 *   main → process: { protocolVersion, id, operation, modelId, cacheDir, ... }
 *   process → main: { protocolVersion, id, operation, ok, vectors? | error }
 *                    { type: 'progress', modelId, status, progress, message }
 *
 * Inference is serialized inside the process (Cherry's inference queue has
 * concurrency 1 for the same reason: transformers.js gives no concurrency
 * guarantee for parallel runs on one pipeline instance).
 * @module dsh-knowledge/knowledge/embed-process
 */

import { parentPort } from 'node:worker_threads'
import { join } from 'node:path'
import { resolveHuggingFaceEndpoint, validateHuggingFaceRepoId } from './hf-repo.js'
import { isDownloadedAt } from './embedding-readiness.js'
import { NETWORK_HINT } from './net.js'
import { offlineHubFetch, startHubSnapshot } from './hf-snapshot.js'
import { weightProgress, type HubProgress } from './hf-transfer.js'
import { LOCAL_SESSION_OPTIONS } from './local-session-options.js'
import {
  LOCAL_EMBED_PROTOCOL_VERSION,
  isLocalEmbedRequest,
  type LocalEmbedOperation,
} from './embed-protocol.js'

type Pipeline = ((texts: string[], options?: Record<string, unknown>) => Promise<{ tolist(): unknown }>) & {
  dispose?(): Promise<void>
}

interface TransformersModule {
  env: { allowRemoteModels: boolean; cacheDir?: string; remoteHost?: string; fetch: typeof offlineHubFetch }
  pipeline(task: 'feature-extraction', modelId: string, options: Record<string, unknown>): Promise<Pipeline>
}

interface Runner {
  modelId: string
  cacheDir: string
  pipeline: Pipeline
}

let transformers: TransformersModule | null = null
let active: Runner | undefined
let operationChain: Promise<unknown> = Promise.resolve()

/** Serialize model loads, inference, and disposal. In particular, a request
 *  posted immediately after `release-models` must not create a new runner
 *  while the old runner's asynchronous `dispose()` is still in flight. */
function enqueueOperation<T>(operation: () => Promise<T>): Promise<T> {
  const run = operationChain.then(operation)
  operationChain = run.then(() => undefined, () => undefined)
  return run
}

function post(message: unknown): void {
  if (parentPort !== null) parentPort.postMessage(message)
  else if (process.connected) process.send?.(message)
}

async function loadTransformers(): Promise<TransformersModule> {
  if (transformers !== null) return transformers
  transformers = (await import('@huggingface/transformers')) as unknown as TransformersModule
  transformers.env.allowRemoteModels = false
  transformers.env.fetch = offlineHubFetch
  return transformers
}

async function createRunner(
  modelId: string, cacheDir: string, hfEndpoint: string | undefined, forceDownload: boolean,
): Promise<Runner> {
  const path = join(cacheDir, validateHuggingFaceRepoId(modelId))
  if (!forceDownload && !await isDownloadedAt(path)) {
    throw new MissingModelError('Local embedding files missing. Download the model in Settings → Local Models.')
  }
  const tf = await loadTransformers()
  tf.env.cacheDir = cacheDir

  // Only a dedicated download message may contact the Hub. A missing cache
  // during indexing, health checks or search must never start a transfer.
  if (forceDownload) {
    tf.env.remoteHost = resolveHuggingFaceEndpoint(hfEndpoint)
    const snapshot = await startHubSnapshot(cacheDir, modelId, tf.env.remoteHost)
    tf.env.fetch = snapshot.fetch
    tf.env.allowRemoteModels = true
    let lastProgressAt = 0
    post({ type: 'progress', modelId, status: 'downloading', progress: 0, message: '' })
    const progressCallback = (info: HubProgress): void => {
      const progress = weightProgress(info)
      if (progress === undefined) return
      const now = Date.now()
      if (now - lastProgressAt < 250) return
      lastProgressAt = now
      post({ type: 'progress', modelId, status: 'downloading', progress, message: '' })
    }
    try {
      const downloaded = await tf.pipeline('feature-extraction', modelId, {
        dtype: 'q8', progress_callback: progressCallback, trust_remote_code: false, session_options: LOCAL_SESSION_OPTIONS,
      })
      await downloaded.dispose?.()
      await snapshot.record()
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error)
      post({ type: 'progress', modelId, status: 'error', progress: 0, message: `${raw} · ${NETWORK_HINT}` })
      throw error
    } finally {
      tf.env.allowRemoteModels = false
      tf.env.fetch = offlineHubFetch
      snapshot.close()
    }
  }
  const loadStartedAt = Date.now()
  post({ type: 'progress', modelId, status: 'idle', progress: 0, message: '', runtimeState: 'loading', loadStartedAt })
  const pipeline = await tf.pipeline('feature-extraction', path, {
    dtype: 'q8', local_files_only: true, trust_remote_code: false, session_options: LOCAL_SESSION_OPTIONS,
  })
  post({ type: 'progress', modelId, status: 'ready', progress: 100, message: '',
    runtimeState: 'loaded', loadStartedAt, loadDurationMs: Date.now() - loadStartedAt })
  return { modelId, cacheDir, pipeline }
}

class MissingModelError extends Error {}

async function releaseRunner(): Promise<void> {
  const runner = active
  active = undefined
  if (runner) await runner.pipeline.dispose?.()
}

/** There is one serialized inference lane in this process. Reuse its single
 * native session until a different model or cache root must take its place. */
async function getRunner(modelId: string, cacheDir: string, hfEndpoint: string | undefined, forceDownload: boolean): Promise<Runner> {
  if (!forceDownload && active?.modelId === modelId && active.cacheDir === cacheDir) return active
  await releaseRunner()
  active = await createRunner(modelId, cacheDir, hfEndpoint, forceDownload)
  return active
}

function handleMessage(message: unknown): void {
  if (!isLocalEmbedRequest(message)) return
  const { id, operation, modelId, cacheDir, hfEndpoint } = message
  void enqueueOperation(async () => {
    if (operation === 'shutdown') {
      await releaseRunner()
      return { protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION, id, operation, ok: true as const }
    }
    if (operation === 'release') {
      if (active?.modelId === modelId) await releaseRunner()
      return { protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION, id, operation, ok: true as const }
    }
    // `download` intentionally follows the same load path: transformers.js
    // downloads missing artifacts and then verifies that the local pipeline
    // can actually be opened before the manager marks it ready.
    // Never pass a proactive request to the loader, even after an idle
    // release, a cache directory change, or a queued model switch.
    const runner = message.warmOnly
      ? (active?.modelId === modelId && active.cacheDir === cacheDir ? active : undefined)
      : await getRunner(modelId, cacheDir, hfEndpoint, operation === 'download')
    if (!runner) {
      return { protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION, id, operation, ok: false as const,
        error: { code: 'not_loaded' as const, message: 'local model is no longer loaded', retryable: false } }
    }
    if (operation === 'download' || operation === 'load') {
      return { protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION, id, operation, ok: true as const }
    }
    const output = await runner.pipeline(message.texts ?? [], { pooling: message.pooling ?? 'mean', normalize: true })
    const vectors = output.tolist() as number[][]
    return { protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION, id, operation, ok: true as const, vectors }
  })
    .then(response => {
      post(response)
      if (operation === 'shutdown') setImmediate(() => process.exit(0))
    })
    .catch((error: unknown) => {
      post({
        protocolVersion: LOCAL_EMBED_PROTOCOL_VERSION,
        id,
        operation: operation as LocalEmbedOperation,
        ok: false as const,
        error: {
          code: error instanceof MissingModelError ? 'not_loaded' : 'runtime_error',
          message: error instanceof Error ? error.message : String(error),
          retryable: !(error instanceof MissingModelError),
        },
      })
    })
}

if (parentPort !== null) parentPort.on('message', handleMessage)
else {
  process.on('disconnect', () => process.exit(0))
  process.on('message', handleMessage)
}
