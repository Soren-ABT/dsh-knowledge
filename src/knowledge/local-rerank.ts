/** Parent-side lifecycle, queue, timeout, and circuit breaker for local reranking. */

import { ChildShutdown } from './child-shutdown.js'
import { keepNativeOwner, nativeState } from './native-scope.js'
import { onnxPoolThreads } from './onnx-budget.js'
import { fork, type ChildProcess, type ForkOptions } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  LOCAL_RERANK_PROTOCOL_VERSION,
  isProgressEvent,
  isResponseEnvelope,
  type LocalRerankOperation,
  type LocalRerankProgressEvent,
  type LocalRerankRequest,
  type LocalRerankResponse,
} from './rerank-protocol.js'

export type LocalRerankFailureCode =
  | 'model_not_downloaded'
  | 'model_checking'
  | 'model_unhealthy'
  | 'unsupported_model'
  | 'timeout'
  | 'invalid_response'
  | 'runtime_error'
  | 'process_crash'
  | 'circuit_open'
  | 'busy'

export class LocalRerankError extends Error {
  constructor(
    readonly code: LocalRerankFailureCode,
    message: string,
    readonly retryable: boolean,
  ) {
    super(message)
    this.name = 'LocalRerankError'
  }
}

/** Intentional teardown must not count as a failed inference. */
class LifecycleError extends LocalRerankError {}

export interface LocalRerankHealthReport {
  healthy: true
  latencyMs: number
  scores: number[]
  batchSize: number
}

interface QueueEntry {
  id: number
  operation: LocalRerankOperation
  modelId: string
  request: LocalRerankRequest
  deadline: number
  timer: ReturnType<typeof setTimeout>
  cleanup(): void
  resolve(value: unknown): void
  reject(error: Error): void
}

interface CircuitState {
  failures: number
  openUntil: number
  halfOpenProbe: boolean
}

const MAX_QUEUE_SIZE = 16
const CIRCUIT_FAILURE_LIMIT = 3
const CIRCUIT_COOLDOWN_MS = 5 * 60_000
let progressListener: ((event: LocalRerankProgressEvent) => void) | undefined
/** Notified when the child that was serving a model is gone. Callers use it to
 *  drop per-child state that nothing else can clear — most importantly a latched
 *  `validating`, which otherwise makes the readiness gate refuse every later
 *  search while the model itself is fine (issue #18's self-lock). */
let childGoneListener: ((modelId: string) => void) | undefined

/** Whether a rerank request will pay a model load before it can score. */
export function localRerankChildIsWarm(modelId?: string): boolean {
  const ownerState = nativeState(RerankWorkers)
  return ownerState.child !== null && ownerState.served?.warm === true
    && (modelId === undefined || ownerState.served.modelId === modelId)
}

function notifyChildGone(modelId: string | undefined): void {
  if (modelId === undefined) return
  childGoneListener?.(modelId)
}

function abortError(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted', 'AbortError')
}

function processPath(): string {
  return fileURLToPath(new URL('./rerank-process.mjs', import.meta.url))
}

function clearIdleTimer(): void {
  const ownerState = nativeState(RerankWorkers)
  if (ownerState.idleTimer !== null) clearTimeout(ownerState.idleTimer)
  ownerState.idleTimer = null
}

function armIdleTimer(): void {
  const ownerState = nativeState(RerankWorkers)
  clearIdleTimer()
  if (ownerState.rerankIdleTimeoutMs <= 0 || ownerState.active !== null || ownerState.queue.length > 0 || ownerState.child === null) return
  ownerState.idleTimer = setTimeout(() => {
    ownerState.idleTimer = null
    terminateChild()
  }, ownerState.rerankIdleTimeoutMs)
  ownerState.idleTimer.unref?.()
}

function normalizeChildError(response: Extract<LocalRerankResponse, { ok: false }>): LocalRerankError {
  const supported: LocalRerankFailureCode[] = ['invalid_response', 'runtime_error']
  const code = supported.includes(response.error.code as LocalRerankFailureCode)
    ? response.error.code as LocalRerankFailureCode
    : 'runtime_error'
  return new LocalRerankError(code, response.error.message, response.error.retryable)
}

function validateSuccess(entry: QueueEntry, response: Extract<LocalRerankResponse, { ok: true }>): unknown {
  if (response.operation === 'rerank') {
    if (!Array.isArray(response.scores) || response.scores.some(score => typeof score !== 'number' || !Number.isFinite(score))) {
      throw new LocalRerankError('invalid_response', 'local rerank response contained invalid scores', false)
    }
    const expected = entry.request.operation === 'rerank' ? entry.request.texts.length : -1
    if (response.scores.length !== expected) {
      throw new LocalRerankError('invalid_response', `local rerank score count mismatch: expected ${expected}, received ${response.scores.length}`, false)
    }
    return response.scores
  }
  if (response.operation === 'self_test') {
    const health = response.health
    if (health?.healthy !== true || !Number.isFinite(health.latencyMs) || !Array.isArray(health.scores)
      || health.scores.length !== 2 || health.scores.some(score => !Number.isFinite(score))) {
      throw new LocalRerankError('invalid_response', 'local rerank self-test returned an invalid health report', false)
    }
    return health
  }
  return undefined
}

function finishActive(error: Error | undefined, value?: unknown): void {
  const ownerState = nativeState(RerankWorkers)
  const entry = ownerState.active
  if (entry === null) return
  ownerState.active = null
  entry.cleanup()
  if (error !== undefined) entry.reject(error)
  else entry.resolve(value)
  queueMicrotask(pump)
}

function onMessage(message: unknown, generation: number): void {
  const ownerState = nativeState(RerankWorkers)
  // Child IPC can deliver a final progress event after a timeout or idle
  // teardown. Never let an obsolete child overwrite the status of its newer
  // replacement (#18).
  if (generation !== ownerState.childGeneration) return
  if (isProgressEvent(message)) {
    if (message.modelId === ownerState.active?.modelId) progressListener?.(message)
    return
  }
  const entry = ownerState.active
  if (entry === null) return
  if (!isResponseEnvelope(message)) {
    finishActive(new LocalRerankError('invalid_response', 'local rerank process returned an invalid response envelope', false))
    terminateChild()
    return
  }
  // A response may arrive after its caller timed out and the next request was
  // dispatched. It belongs to the old id and must never poison the new one.
  if (message.id !== entry.id) return
  if (message.operation !== entry.operation || (!message.ok && (typeof message.error?.code !== 'string'
    || typeof message.error.message !== 'string' || typeof message.error.retryable !== 'boolean'))) {
    finishActive(new LocalRerankError('invalid_response', 'invalid local rerank response', false))
    terminateChild()
    return
  }
  if (message.ok === false) {
    if (ownerState.served) ownerState.served.warm = false
    finishActive(normalizeChildError(message))
    return
  }
  try {
    const value = validateSuccess(entry, message)
    if (entry.operation === 'dispose') {
      ownerState.served = undefined
      notifyChildGone(entry.modelId)
    } else if (ownerState.served && (entry.operation === 'rerank' || entry.operation === 'self_test')) {
      ownerState.served.warm = true
    }
    finishActive(undefined, value)
  } catch (error) {
    finishActive(error instanceof Error ? error : new Error(String(error)))
    terminateChild()
  }
}

function spawnChild(): ChildProcess {
  const ownerState = nativeState(RerankWorkers)
  if (ownerState.child !== null) return ownerState.child
  const generation = ++ownerState.childGeneration
  const options: ForkOptions & { windowsHide: boolean } = {
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    execArgv: [],
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    windowsHide: true,
  }
  const spawned = fork(processPath(), [], options)
  ownerState.shutdown.observe(spawned)
  spawned.on('message', keepNativeOwner(message => onMessage(message, generation)))
  spawned.unref()
  const fail = (detail: string): void => {
    if (ownerState.child !== spawned) return
    terminateChild()
    finishActive(new LocalRerankError('process_crash', 'local rerank process ' + detail, true))
  }
  spawned.on('error', keepNativeOwner(error => fail('failed: ' + error.message)))
  spawned.on('disconnect', keepNativeOwner(() => fail('disconnected')))
  spawned.on('exit', keepNativeOwner((code, signal) => fail('exited (' + (signal ?? code ?? 'unknown') + ')')))
  ownerState.child = spawned
  return spawned
}

function terminateChild(): void {
  const ownerState = nativeState(RerankWorkers)
  clearIdleTimer()
  const running = ownerState.child
  if (running === null) return
  const served = ownerState.served?.modelId
  ownerState.child = null
  ownerState.served = undefined
  ownerState.childGeneration += 1
  running.removeAllListeners('message')
  void ownerState.shutdown.stop(running, 'SIGKILL').catch(error => console.warn('knowledge: rerank shutdown failed', error))
  notifyChildGone(served)
}

function pump(): void {
  const ownerState = nativeState(RerankWorkers)
  if (ownerState.active !== null) return
  if (ownerState.shutdown.pending && ownerState.queue.length) {
    if (!ownerState.waitingForExit) {
      ownerState.waitingForExit = true
      void ownerState.shutdown.drain().then(() => { ownerState.waitingForExit = false; pump() }, error => {
        ownerState.waitingForExit = false
        for (const entry of ownerState.queue.splice(0)) entry.reject(error)
      })
    }
    return
  }
  while (ownerState.queue.length > 0) {
    const next = ownerState.queue.shift()!
    const served = ownerState.served
    const sameModel = served?.modelId === next.modelId && served.cacheDir === next.request.cacheDir
    // A different model may have taken over while this release was queued.
    if (next.operation === 'dispose' && !sameModel) {
      next.resolve(undefined)
      continue
    }
    if (Date.now() >= next.deadline) {
      next.cleanup()
      next.reject(new LocalRerankError('timeout', 'local rerank request timed out while queued', true))
      continue
    }
    ownerState.active = next
    clearIdleTimer()
    try {
      const running = spawnChild()
      if (!sameModel) {
        notifyChildGone(served?.modelId)
        ownerState.served = { modelId: next.modelId, cacheDir: next.request.cacheDir, warm: false }
      }
      running.channel?.ref()
      running.send(next.request, keepNativeOwner((error: Error | null) => {
        if (!error || ownerState.child !== running || ownerState.active !== next) return
        finishActive(new LocalRerankError('process_crash', error.message, true))
        terminateChild()
      }))
    } catch (error) {
      finishActive(new LocalRerankError('process_crash', error instanceof Error ? error.message : String(error), true))
      terminateChild()
    }
    return
  }
  ownerState.child?.channel?.unref()
  armIdleTimer()
}

function callProcess(
  operation: LocalRerankOperation,
  modelId: string,
  cacheDir: string,
  hfEndpoint: string | undefined,
  timeoutMs: number,
  input?: { query: string; texts: string[] },
  signal?: AbortSignal,
): Promise<unknown> {
  const ownerState = nativeState(RerankWorkers)
  if (signal?.aborted === true) return Promise.reject(abortError(signal))
  if (ownerState.disposing) return Promise.reject(new LifecycleError('process_crash', 'local rerank process is shutting down', true))
  if ((ownerState.active === null ? 0 : 1) + ownerState.queue.length >= MAX_QUEUE_SIZE) {
    return Promise.reject(new LocalRerankError('busy', 'local rerank queue is full', true))
  }
  const id = ++ownerState.requestSequence
  const base = { protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id, operation, modelId, cacheDir, hfEndpoint, cpuThreads: onnxPoolThreads() }
  const request = operation === 'rerank'
    ? { ...base, operation, query: input?.query ?? '', texts: input?.texts ?? [] } as LocalRerankRequest
    : { ...base, operation } as LocalRerankRequest
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs
    let settled = false
    let entry = {} as QueueEntry
    const cleanup = (): void => {
      clearTimeout(entry.timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const settleResolve = (value: unknown): void => {
      if (settled) return
      settled = true
      cleanup()
      resolve(value)
    }
    const settleReject = (error: Error): void => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }
    const onAbort = keepNativeOwner((): void => {
      const error = abortError(signal!)
      if (ownerState.active === entry) {
        ownerState.active = null
        entry.reject(error)
        // Active ONNX inference cannot be interrupted safely in-process. Kill
        // only the isolated rerank child; embedding's worker is independent.
        terminateChild()
        queueMicrotask(pump)
        return
      }
      const index = ownerState.queue.indexOf(entry)
      if (index >= 0) ownerState.queue.splice(index, 1)
      entry.reject(error)
    })
    const timer = setTimeout(() => {
      if (ownerState.active === entry) {
        ownerState.active = null
        entry.reject(new LocalRerankError('timeout', 'local rerank inference timed out', true))
        terminateChild()
        queueMicrotask(pump)
        return
      }
      const index = ownerState.queue.indexOf(entry)
      if (index >= 0) ownerState.queue.splice(index, 1)
      entry.reject(new LocalRerankError('timeout', 'local rerank request timed out while queued', true))
    }, timeoutMs)
    // Keep the CLI alive while awaiting a request on a detached child.
    entry = { id, operation, modelId, request, deadline, timer, cleanup, resolve: settleResolve, reject: settleReject }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) {
      onAbort()
      return
    }
    ownerState.queue.push(entry)
    pump()
  })
}

function circuitFor(modelId: string): CircuitState {
  const ownerState = nativeState(RerankWorkers)
  const existing = ownerState.circuits.get(modelId)
  if (existing !== undefined) return existing
  const created = { failures: 0, openUntil: 0, halfOpenProbe: false }
  if (ownerState.circuits.size >= 64) ownerState.circuits.delete(ownerState.circuits.keys().next().value!)
  ownerState.circuits.set(modelId, created)
  return created
}

function enterCircuit(modelId: string): void {
  const state = nativeState(RerankWorkers).circuits.get(modelId)
  if (!state) return
  const now = Date.now()
  if (state.openUntil > now) throw new LocalRerankError('circuit_open', 'local rerank is temporarily disabled after repeated failures', true)
  if (state.openUntil > 0) {
    if (state.halfOpenProbe) throw new LocalRerankError('circuit_open', 'local rerank recovery probe is already running', true)
    state.halfOpenProbe = true
  }
}

function circuitSuccess(modelId: string): void {
  nativeState(RerankWorkers).circuits.delete(modelId)
}

function circuitFailure(modelId: string, error: unknown): void {
  if (!(error instanceof LocalRerankError) || error instanceof LifecycleError
    || !['timeout', 'process_crash', 'runtime_error', 'invalid_response'].includes(error.code)) {
    const state = nativeState(RerankWorkers).circuits.get(modelId)
    if (state) state.halfOpenProbe = false
    return
  }
  const state = circuitFor(modelId)
  state.halfOpenProbe = false
  state.failures += 1
  if (state.failures >= CIRCUIT_FAILURE_LIMIT) state.openUntil = Date.now() + CIRCUIT_COOLDOWN_MS
}

export function setLocalRerankIdleTimeoutMs(ms: number): void {
  const ownerState = nativeState(RerankWorkers)
  ownerState.rerankIdleTimeoutMs = Number.isFinite(ms) && ms >= 0 ? Math.trunc(ms) : 60_000
  armIdleTimer()
}

export function setLocalRerankProgressListener(listener: ((event: LocalRerankProgressEvent) => void) | undefined): void {
  progressListener = listener
}

/** Observe child teardown (idle release, timeout, crash, abort, dispose) so the
 *  caller can drop the state that only that child could have cleared. */
export function setLocalRerankChildGoneListener(listener: ((modelId: string) => void) | undefined): void {
  childGoneListener = listener
}

export async function rerankInLocalProcess(
  modelId: string,
  cacheDir: string,
  hfEndpoint: string | undefined,
  query: string,
  texts: readonly string[],
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<number[]> {
  enterCircuit(modelId)
  try {
    const scores = await callProcess('rerank', modelId, cacheDir, hfEndpoint, timeoutMs, { query, texts: [...texts] }, signal) as number[]
    circuitSuccess(modelId)
    return scores
  } catch (error) {
    circuitFailure(modelId, error)
    throw error
  }
}

export async function loadLocalReranker(modelId: string, cacheDir: string, hfEndpoint?: string): Promise<void> {
  await callProcess('load', modelId, cacheDir, hfEndpoint, 30 * 60_000)
}

export async function selfTestLocalReranker(modelId: string, cacheDir: string, hfEndpoint?: string): Promise<LocalRerankHealthReport> {
  const health = await callProcess('self_test', modelId, cacheDir, hfEndpoint, 5 * 60_000) as LocalRerankHealthReport
  circuitSuccess(modelId)
  return health
}

export async function releaseLocalReranker(modelId: string, cacheDir: string, hfEndpoint?: string): Promise<void> {
  const ownerState = nativeState(RerankWorkers)
  await cancelLocalReranker(modelId, cacheDir)
  if (ownerState.served?.modelId === modelId && ownerState.served.cacheDir === cacheDir) {
    await callProcess('dispose', modelId, cacheDir, hfEndpoint, 3000)
  }
  await ownerState.shutdown.drain()
}

export async function cancelLocalReranker(modelId: string, cacheDir?: string): Promise<void> {
  const ownerState = nativeState(RerankWorkers)
  const matches = (entry: QueueEntry) => entry.modelId === modelId && (cacheDir === undefined || entry.request.cacheDir === cacheDir)
  const cancelled = new LifecycleError('runtime_error', 'local rerank operation cancelled', true)
  ownerState.queue = ownerState.queue.filter(entry => {
    if (!matches(entry)) return true
    clearTimeout(entry.timer)
    entry.reject(cancelled)
    return false
  })
  if (ownerState.active && matches(ownerState.active)) {
    const entry = ownerState.active
    ownerState.active = null
    clearTimeout(entry.timer)
    entry.reject(cancelled)
    terminateChild()
    queueMicrotask(pump)
  }
  await ownerState.shutdown.drain()
}

export function disposeLocalRerankProcess(): Promise<void> {
  const ownerState = nativeState(RerankWorkers)
  if (ownerState.disposing) return ownerState.disposing
  clearIdleTimer()
  const error = new LifecycleError('process_crash', 'local rerank process disposed', true)
  if (ownerState.active !== null) {
    clearTimeout(ownerState.active.timer)
    ownerState.active.reject(error)
    ownerState.active = null
  }
  for (const entry of ownerState.queue) {
    clearTimeout(entry.timer)
    entry.reject(error)
  }
  ownerState.queue = []
  terminateChild()
  ownerState.circuits.clear()
  ownerState.disposing = ownerState.shutdown.drain().finally(() => { ownerState.disposing = undefined })
  return ownerState.disposing
}

/** Test-only visibility without exposing process handles. */
export function localRerankRuntimeSnapshot(): { active: boolean; queued: number; process: boolean } {
  const ownerState = nativeState(RerankWorkers)
  return { active: ownerState.active !== null, queued: ownerState.queue.length, process: ownerState.child !== null }
}

class RerankWorkers {
  readonly shutdown = new ChildShutdown('Rerank')
  waitingForExit = false
  readonly circuits = new Map<string, CircuitState>()
  rerankIdleTimeoutMs = 60_000
  child: ChildProcess | null = null
  active: QueueEntry | null = null
  queue: QueueEntry[] = []
  requestSequence = 0
  idleTimer: ReturnType<typeof setTimeout> | null = null
  disposing: Promise<void> | undefined
  childGeneration = 0
  /** True once the current child has scored a request, i.e. its model is loaded.
   *  A cold child must read ~280MB before it can score anything, and that load
   *  shares one deadline with the inference it precedes (issue #18). */
  served: { modelId: string; cacheDir: string; warm: boolean } | undefined
}
