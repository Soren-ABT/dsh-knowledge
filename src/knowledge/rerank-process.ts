/** Dedicated local cross-encoder process. Never imported by the host. */

import { readdir, stat } from 'node:fs/promises'
import { resolveHuggingFaceEndpoint, validateHuggingFaceRepoId } from './hf-repo.js'
import { availableParallelism } from 'node:os'
import { basename, join } from 'node:path'
import { isEmbeddingOutOfMemory } from './embedding-batch.js'
import { NETWORK_HINT } from './net.js'
import { offlineHubFetch, startHubSnapshot } from './hf-snapshot.js'
import { weightProgress, type HubProgress } from './hf-transfer.js'
import { LOCAL_SESSION_OPTIONS } from './local-session-options.js'
import { CrossEncoderResponseError } from './rerank-adapter.js'
import { LocalRerankScorer } from './local-rerank-scorer.js'
import {
  LOCAL_RERANK_PROTOCOL_VERSION,
  WARM_RERANK_MODEL,
  type LocalRerankFailureResponse,
  type LocalRerankProgressEvent,
  type LocalRerankRequest,
  type LocalRerankSuccessResponse,
} from './rerank-protocol.js'

interface TransformersModule {
  env: { allowLocalModels: boolean; allowRemoteModels?: boolean; cacheDir?: string; remoteHost?: string; fetch: typeof offlineHubFetch }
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
  warm: boolean
  scorer: LocalRerankScorer
  dispose(): Promise<void>
}

let transformers: TransformersModule | null = null
let activeRunner: Runner | null = null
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
  transformers.env.allowRemoteModels = false
  transformers.env.fetch = offlineHubFetch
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
      // An offline load still has to pass ONNX and the scoring probe.
      if (total === undefined || total <= 0 || info.size === total) return true
    }
  } catch {
    return false
  }
  return false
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
  const modelId = validateHuggingFaceRepoId(request.modelId)
  // Only the explicit download operation may contact the Hub. Scoring and
  // self-tests can only open files already on disk.
  const expectedSizes = new Map<string, number>()
  const cached = await weightsAreComplete(modelId, request.cacheDir, expectedSizes)
  if (!cached && request.operation !== 'download') {
    throw new Error('Local reranker files missing. Download the model in Settings → Local Models.')
  }
  const tf = await loadTransformers()
  tf.env.cacheDir = request.cacheDir
  tf.env.allowLocalModels = true
  const endpoint = cached ? undefined : resolveHuggingFaceEndpoint(request.hfEndpoint)
  const snapshot = endpoint ? await startHubSnapshot(request.cacheDir, modelId, endpoint) : undefined
  if (endpoint && snapshot) {
    tf.env.remoteHost = endpoint
    tf.env.fetch = snapshot.fetch
  }
  tf.env.allowRemoteModels = !cached
  const source = cached ? join(request.cacheDir, modelId) : modelId
  if (!cached) progress(modelId, 'downloading', 0)
  let lastProgressAt = 0
  const progressCallback = (info: HubProgress): void => {
    if (typeof info.file === 'string' && typeof info.total === 'number' && info.total > 0) {
      expectedSizes.set(basename(info.file), info.total)
    }
    const percent = weightProgress(info)
    if (percent === undefined) return
    const now = Date.now()
    if (now - lastProgressAt < 250) return
    lastProgressAt = now
    progress(request.modelId, 'downloading', percent)
  }

  // A successful download has already initialized both runtime objects.
  // Validate the saved weights and reuse that session for the self-test.
  const options = cached
    ? { local_files_only: true, trust_remote_code: false }
    : { progress_callback: progressCallback, trust_remote_code: false }
  let loaded: Awaited<ReturnType<TransformersModule['AutoModel']['from_pretrained']>> | undefined
  let tokenizer: Awaited<ReturnType<TransformersModule['AutoTokenizer']['from_pretrained']>>
  try {
    // Bound thread fan-out for the bundled BGE model's short CPU batches.
    // Leave smaller machines and custom models on the runtime's default.
    const threads = request.modelId === WARM_RERANK_MODEL && availableParallelism() > 6
      ? { intraOpNumThreads: 6 } : {}
    loaded = await tf.AutoModel.from_pretrained(source, {
      ...options, dtype: 'q8', session_options: { ...LOCAL_SESSION_OPTIONS, ...threads },
    })
    tokenizer = await tf.AutoTokenizer.from_pretrained(source, options)
    if (!cached && !(await weightsAreComplete(request.modelId, request.cacheDir, expectedSizes))) {
      throw new Error('local rerank weights are incomplete after download (the transfer was truncated)')
    }
    await snapshot?.record()
  } catch (error) {
    // Tokenizer loading may fail after ONNX has opened the weights. Release
    // the session before any file operation, especially on Windows.
    await loaded?.dispose?.().catch(() => {})
    const detail = error instanceof Error ? error.message : String(error)
    if (transientLoadFailure(error)) {
      progress(request.modelId, 'error', 0, detail)
      throw error
    }
    // An offline check never deletes user-provided or previously working
    // files. Failed transfers are discarded by the parent in staging only.
    const message = cached
      ? 'Local reranker could not be opened. Check the cached files or remove and download again. ' + detail
      : `${detail} · ${NETWORK_HINT}`
    progress(request.modelId, 'error', 0, message)
    throw new Error(message)
  } finally {
    tf.env.allowRemoteModels = false
    tf.env.fetch = offlineHubFetch
    snapshot?.close()
  }
  const model = loaded
  const scorer = new LocalRerankScorer(request.modelId, tokenizer, model)
  return {
    modelId: request.modelId,
    cacheDir: request.cacheDir,
    warm: false,
    scorer,
    async dispose() {
      scorer.dispose()
      await model.dispose?.()
    },
  }
}

async function ensureRunner(request: LocalRerankRequest): Promise<Runner> {
  if (activeRunner?.modelId === request.modelId && activeRunner.cacheDir === request.cacheDir) return activeRunner
  await disposeRunner()
  activeRunner = await createRunner(request)
  return activeRunner
}

async function selfTest(request: LocalRerankRequest): Promise<{ healthy: true; latencyMs: number; scores: number[]; batchSize: number }> {
  const runner = await ensureRunner(request)
  runner.warm = false
  const startedAt = Date.now()
  const scores = await runner.scorer.score('如何申请费用报销？', [
    '费用报销需要提交发票并经过负责人审批。',
    '今天的天气晴朗，适合户外散步。',
  ], 'self_test')
  if (scores.length !== 2 || scores.some(score => !Number.isFinite(score))) {
    throw new CrossEncoderResponseError('rerank self-test returned invalid scores')
  }
  if (!(scores[0]! > scores[1]!) || Math.abs(scores[0]! - scores[1]!) < 1e-6) {
    throw new CrossEncoderResponseError('rerank self-test did not distinguish relevant and irrelevant text')
  }
  const health = { healthy: true as const, latencyMs: Date.now() - startedAt, scores, batchSize: runner.scorer.batchSize }
  runner.warm = true
  progress(request.modelId, 'ready', 100)
  return health
}

async function handle(request: LocalRerankRequest): Promise<LocalRerankSuccessResponse | LocalRerankFailureResponse> {
  if (request.protocolVersion !== LOCAL_RERANK_PROTOCOL_VERSION) throw new CrossEncoderResponseError('unsupported local rerank protocol version')
  if ('warmOnly' in request && (request.operation !== 'rerank' || request.warmOnly !== true)) {
    throw new CrossEncoderResponseError('invalid warm-only rerank request')
  }
  if (request.operation === 'shutdown') {
    await disposeRunner()
    return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'shutdown', ok: true }
  }
  if (request.operation === 'dispose') {
    if (activeRunner?.modelId === request.modelId && activeRunner.cacheDir === request.cacheDir) await disposeRunner()
    return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'dispose', ok: true }
  }
  if (request.operation === 'download' || request.operation === 'load') {
    await ensureRunner(request)
    progress(request.modelId, 'ready', 100)
    return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: request.operation, ok: true }
  }
  if (request.operation === 'self_test') {
    return { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'self_test', ok: true, health: await selfTest(request) }
  }
  // Check in the serialized operation, after any preceding disposal or
  // switch. A proactive request cannot enter the session loading path.
  const runner = request.warmOnly ? activeRunner : await ensureRunner(request)
  if (!runner || (request.warmOnly && (!runner.warm || request.modelId !== WARM_RERANK_MODEL
    || runner.modelId !== request.modelId || runner.cacheDir !== request.cacheDir))) {
    return {
      protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id: request.id, operation: 'rerank', ok: false,
      error: { code: 'not_loaded', message: 'local reranker is not resident', retryable: false },
    }
  }
  runner.warm = false
  const scores = await runner.scorer.score(request.query, request.texts, 'rerank')
  runner.warm = scores.length > 0
  // A rerank can be the first operation after an idle child restart. Mark it
  // ready only after scoring completed, so readiness reflects a usable model
  // rather than a merely spawned process.
  if (!request.warmOnly) progress(request.modelId, 'ready', 100)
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
