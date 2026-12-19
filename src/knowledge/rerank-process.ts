/** Dedicated local cross-encoder process. Never imported by the host. */

import { readdir, rm, stat } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { isEmbeddingOutOfMemory } from './embedding-batch.js'
import { rerankArtifactKey } from './model-fingerprint.js'
import { applyModelHost } from './local-model-runtime.js'
import { localSessionOptions } from './local-session-options.js'
import { applyGlobalProxy, NETWORK_HINT } from './net.js'
import { CrossEncoderResponseError, scoreCrossEncoder } from './rerank-adapter.js'
import {
  LOCAL_RERANK_PROTOCOL_VERSION,
  type LocalRerankFailureResponse,
  type LocalRerankProgressEvent,
  type LocalRerankRequest,
  type LocalRerankSuccessResponse,
} from './rerank-protocol.js'

applyGlobalProxy()

interface TransformersModule {
  env: { allowLocalModels: boolean; allowRemoteModels?: boolean; cacheDir?: string; remoteHost?: string }
  AutoModel: {
    from_pretrained(modelId: string, options?: Record<string, unknown>): Promise<{
      (inputs: Record<string, unknown>): Promise<{ logits?: { data?: ArrayLike<number>; dims?: number[] } }>
      dispose?(): Promise<void>
    }>
  }
  AutoTokenizer: {
    from_pretrained(modelId: string, options?: Record<string, unknown>): Promise<
      (texts: string[], options: { text_pair: string[]; padding: true; truncation: true }) => Promise<Record<string, unknown>>
    >
  }
}

interface Runner {
  modelId: string
  cacheDir: string
  cpuThreads?: number
  rerank(query: string, texts: readonly string[]): Promise<number[]>
  dispose(): Promise<void>
  batchSize(): number
}

let transformers: TransformersModule | null = null
let activeRunner: Runner | null = null
let activeSource: string | undefined
let operationChain: Promise<unknown> = Promise.resolve()

function post(message: LocalRerankSuccessResponse | LocalRerankFailureResponse | LocalRerankProgressEvent): void {
  if (typeof process.send === 'function') process.send(message)
}

function progress(modelId: string, status: LocalRerankProgressEvent['status'], value: number, message = ''): void {
  post({
    protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION,
    event: 'progress',
    modelId,
    status,
    progress: value,
    message,
  })
}

async function loadTransformers(): Promise<TransformersModule> {
  if (transformers !== null) return transformers
  transformers = (await import('@huggingface/transformers')) as unknown as TransformersModule
  return transformers
}

/** Weights are complete only when the downloader reported an expected size for
 *  the weights file and the file on disk matches it. The previous test — "any
 *  non-empty `.onnx` exists" — accepted a truncated file, which then skipped the
 *  download branch forever while the local load kept failing: a permanent,
 *  self-concealing failure the user could only clear by hand. */
async function weightsAreComplete(modelId: string, cacheDir: string, expected: ReadonlyMap<string, number>): Promise<boolean> {
  try {
    const names = await readdir(join(cacheDir, modelId, 'onnx'))
    for (const name of names) {
      if (!name.endsWith('.onnx')) continue
      const info = await stat(join(cacheDir, modelId, 'onnx', name))
      if (!info.isFile() || info.size <= 0) continue
      const total = expected.get(name)
      // Without a recorded total the file can only be judged non-empty, which is
      // exactly the case that needs the quarantine path below.
      if (total === undefined || total <= 0 || info.size === total) return true
    }
  } catch {
    return false
  }
  return false
}

/** Drop a model directory whose weights cannot be loaded, so the next attempt
 *  downloads again instead of failing forever against a corrupt cache. */
async function quarantineModel(modelId: string, cacheDir: string): Promise<void> {
  await rm(join(cacheDir, modelId), { recursive: true, force: true }).catch(() => {})
}

function transientLoadFailure(error: unknown): boolean {
  const code = (error as { code?: string })?.code
  return isEmbeddingOutOfMemory(error)
    || (code !== undefined && ['EBUSY', 'EPERM', 'ENOSPC', 'ENOMEM', 'EACCES', 'EMFILE', 'ENFILE'].includes(code))
    || /permission denied|sharing violation|not enough memory|cannot allocate memory/i.test(String(error))
}

async function disposeRunner(): Promise<void> {
  const runner = activeRunner
  activeRunner = null
  await runner?.dispose().catch(() => {})
}

async function createRunner(request: LocalRerankRequest): Promise<Runner> {
  // Validate before the load catch blocks. An invalid operator setting
  // should never quarantine a good copy of the model.
  const session_options = localSessionOptions(request.cpuThreads)
  const tf = await loadTransformers()
  applyModelHost(tf.env, request.hfEndpoint)
  tf.env.cacheDir = request.cacheDir
  tf.env.allowLocalModels = true

  // Expected byte size per weights file, straight from the downloader's own
  // progress events — no extra registry call, and it is what lets a truncated
  // file be told apart from a complete one.
  const expectedSizes = new Map<string, number>()
  const cached = await weightsAreComplete(request.modelId, request.cacheDir, expectedSizes)
  tf.env.allowRemoteModels = !cached
  const source = cached ? join(request.cacheDir, request.modelId) : request.modelId
  if (!cached) progress(request.modelId, 'downloading', 0)
  let lastProgressAt = 0
  const progressCallback = (info: { status?: string; progress?: number; file?: string; total?: number }): void => {
    if (typeof info.file === 'string' && typeof info.total === 'number' && info.total > 0) {
      expectedSizes.set(basename(info.file), info.total)
    }
    if (info.status !== 'progress' || typeof info.progress !== 'number') return
    const now = Date.now()
    if (now - lastProgressAt < 250) return
    lastProgressAt = now
    progress(request.modelId, 'downloading', info.progress)
  }

  // A successful download has already initialized both runtime objects.
  // Validate the saved weights and reuse that session for the self-test.
  const options = cached
    ? { local_files_only: true, trust_remote_code: false }
    : { progress_callback: progressCallback, trust_remote_code: false }
  let loaded: Awaited<ReturnType<TransformersModule['AutoModel']['from_pretrained']>> | undefined
  let tokenizer: Awaited<ReturnType<TransformersModule['AutoTokenizer']['from_pretrained']>>
  try {
    loaded = await tf.AutoModel.from_pretrained(source, { ...options, dtype: 'q8', session_options })
    tokenizer = await tf.AutoTokenizer.from_pretrained(source, options)
    if (!cached && !(await weightsAreComplete(request.modelId, request.cacheDir, expectedSizes))) {
      throw new Error('local rerank weights are incomplete after download (the transfer was truncated)')
    }
  } catch (error) {
    // Tokenizer loading may fail after ONNX has opened the weights. Release
    // the session before any file operation, especially on Windows.
    await loaded?.dispose?.().catch(() => {})
    const detail = error instanceof Error ? error.message : String(error)
    if (transientLoadFailure(error)) {
      progress(request.modelId, 'error', 0, detail)
      throw error
    }
    await quarantineModel(request.modelId, request.cacheDir)
    const message = cached
      ? `local rerank model could not be loaded from the cache (${detail}); the cache was removed, retry to download it again`
      : `${detail} · ${NETWORK_HINT}`
    progress(request.modelId, 'error', 0, message)
    throw new Error(message)
  } finally {
    tf.env.allowRemoteModels = false
  }
  const model = loaded
  let safeBatchSize = 16
  return {
    modelId: request.modelId,
    cacheDir: request.cacheDir,
    cpuThreads: request.cpuThreads,
    async rerank(query, texts) {
      const result = await scoreCrossEncoder(tokenizer, model, query, texts, safeBatchSize)
      safeBatchSize = result.batchSize
      return result.scores
    },
    async dispose() { await model.dispose?.() },
    batchSize: () => safeBatchSize,
  }
}

async function ensureRunner(request: LocalRerankRequest): Promise<Runner> {
  const source = () => rerankArtifactKey(request.cacheDir, request.modelId)
  if (activeRunner?.modelId === request.modelId && activeRunner.cacheDir === request.cacheDir && activeRunner.cpuThreads === request.cpuThreads &&
      activeSource && activeSource === await source()) return activeRunner
  await disposeRunner()
  activeSource = undefined
  activeRunner = await createRunner(request)
  // Downloads populate the cache during createRunner.
  activeSource = await source()
  return activeRunner
}

async function selfTest(request: LocalRerankRequest): Promise<{ healthy: true; latencyMs: number; scores: number[]; batchSize: number }> {
  const runner = await ensureRunner(request)
  const startedAt = Date.now()
  const scores = await runner.rerank('如何申请费用报销？', [
    '费用报销需要提交发票并经过负责人审批。',
    '今天的天气晴朗，适合户外散步。',
  ])
  if (scores.length !== 2 || scores.some(score => !Number.isFinite(score))) {
    throw new CrossEncoderResponseError('rerank self-test returned invalid scores')
  }
  if (!(scores[0]! > scores[1]!) || Math.abs(scores[0]! - scores[1]!) < 1e-6) {
    throw new CrossEncoderResponseError('rerank self-test did not distinguish relevant and irrelevant text')
  }
  const health = { healthy: true as const, latencyMs: Date.now() - startedAt, scores, batchSize: runner.batchSize() }
  progress(request.modelId, 'ready', 100)
  return health
}

async function handle(request: LocalRerankRequest): Promise<LocalRerankSuccessResponse> {
  if (request.protocolVersion !== LOCAL_RERANK_PROTOCOL_VERSION) throw new CrossEncoderResponseError('unsupported local rerank protocol version')
  if (request.operation === 'shutdown') {
    await disposeRunner()
    return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'shutdown', ok: true }
  }
  if (request.operation === 'dispose') {
    if (activeRunner?.modelId === request.modelId && activeRunner.cacheDir === request.cacheDir) await disposeRunner()
    return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'dispose', ok: true }
  }
  if (request.operation === 'load') {
    await ensureRunner(request)
    progress(request.modelId, 'ready', 100)
    return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'load', ok: true }
  }
  if (request.operation === 'self_test') {
    return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'self_test', ok: true, health: await selfTest(request) }
  }
  const runner = await ensureRunner(request)
  const scores = await runner.rerank(request.query, request.texts)
  // A rerank can be the first operation after an idle child restart. Mark it
  // ready only after scoring completed, so readiness reflects a usable model
  // rather than a merely spawned process.
  progress(request.modelId, 'ready', 100)
  return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'rerank', ok: true, scores }
}

function failure(request: LocalRerankRequest, error: unknown): LocalRerankFailureResponse {
  const code = error instanceof CrossEncoderResponseError ? 'invalid_response' : 'runtime_error'
  return {
    protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION,
    id: request.id,
    operation: request.operation,
    ok: false,
    error: { code, message: error instanceof Error ? error.message : String(error), retryable: code !== 'invalid_response' },
  }
}

process.on('message', (message: LocalRerankRequest) => {
  operationChain = operationChain
    .then(async () => {
      try {
        const response = await handle(message)
        post(response)
        if (message.operation === 'shutdown') process.exit(0)
      } catch (error) {
        post(failure(message, error))
      }
    })
    .catch(() => {})
})

process.on('disconnect', () => {
  void disposeRunner().finally(() => process.exit(0))
})
