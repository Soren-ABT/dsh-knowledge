import { withNativeOwner } from '../src/knowledge/native-scope.js'
import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface ProcessDouble {
  readonly messages: unknown[]
  emit(event: string, ...args: unknown[]): boolean
  connected: boolean
  killed: boolean
}

type ProcessMode = 'hold_embed' | 'backpressure' | 'hold_load' | 'success' | 'crash_once' | 'mismatch' | 'invalid_vectors' | 'hang_download' | 'runtime_error_once' | 'oom_once'
const processState = vi.hoisted(() => ({ instances: [] as ProcessDouble[], mode: 'success' as ProcessMode }))

/** Simulated Windows scanner lock on the staging promotion rename. */
const renameState = vi.hoisted(() => ({ attempts: 0, failCount: 0, code: 'EPERM' }))
const promotionDelay = vi.hoisted(() => vi.fn<(ms: number, value: undefined, options: { signal: AbortSignal }) => Promise<void>>())

vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: promotionDelay,
}))

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      if (from.includes(`${sep}.staging${sep}`)) {
        renameState.attempts += 1
        if (renameState.attempts <= renameState.failCount) {
          throw Object.assign(new Error(`${renameState.code}: simulated promotion failure`), { code: renameState.code })
        }
      }
      return await actual.rename(from, to)
    },
  }
})

vi.mock('node:child_process', async () => {
  const { EventEmitter } = await import('node:events')

  class FakeProcess extends EventEmitter implements ProcessDouble {
    readonly messages: unknown[] = []
    connected = true
    killed = false

    unref(): this { return this }

    send(message: unknown): boolean {
      this.messages.push(message)
      const request = message as { protocolVersion?: number; id?: number; operation?: string; cacheDir?: string; modelId?: string }
      if (request.id !== undefined && request.operation !== undefined) {
        if (request.operation === 'load' && processState.mode === 'hold_load') return true
        if (request.operation === 'embed' && processState.mode === 'hold_embed') return true
        if (request.operation === 'embed' && processState.mode === 'crash_once') {
          processState.mode = 'success'
          queueMicrotask(() => this.emit('exit', 1, 'SIGKILL'))
          return true
        }
        if (request.operation === 'embed' && (processState.mode === 'runtime_error_once' || processState.mode === 'oom_once')) {
          // A failure the child reports about itself (ONNX session, invalid
          // response) is process-local: the runtime must replace the child
          // rather than retry inside the same one.
          const detail = processState.mode === 'oom_once' ? 'failed to allocate memory' : 'onnx failed'
          processState.mode = 'success'
          queueMicrotask(() => this.emit('message', {
            protocolVersion: request.protocolVersion,
            id: request.id,
            operation: request.operation,
            ok: false,
            error: { code: 'runtime_error', message: detail, retryable: true },
          }))
          return true
        }
        if (request.operation === 'download' && processState.mode === 'hang_download') {
          queueMicrotask(() => this.emit('message', {
            type: 'progress', id: request.id, modelId: request.modelId, status: 'downloading', progress: 20, message: '',
          }))
          return true
        }
        if (request.operation === 'download' && request.cacheDir !== undefined && request.modelId !== undefined) {
          queueMicrotask(async () => {
            const root = join(request.cacheDir!, request.modelId!)
            await mkdir(join(root, 'onnx'), { recursive: true })
            await writeFile(join(root, 'config.json'), '{}')
            await writeFile(join(root, 'tokenizer.json'), '{}')
            await writeFile(join(root, 'tokenizer_config.json'), '{}')
            await writeFile(join(root, 'onnx', 'model_quantized.onnx'), 'weights')
            this.emit('message', {
              type: 'progress', id: request.id, modelId: request.modelId, status: 'ready', progress: 100, message: '', runtimeState: 'loaded',
            })
            this.emit('message', { protocolVersion: request.protocolVersion, id: request.id, operation: request.operation, ok: true })
          })
          return true
        }
        queueMicrotask(() => this.emit('message', {
          protocolVersion: request.protocolVersion,
          id: request.id,
          operation: processState.mode === 'mismatch' ? 'load' : request.operation,
          ok: true,
          ...(request.operation === 'embed'
            ? { vectors: processState.mode === 'invalid_vectors' ? [[Number.NaN]] : [[1, 0]] }
            : {}),
        }))
      }
      return processState.mode !== 'backpressure'
    }

    kill(): boolean {
      this.killed = true
      this.connected = false
      queueMicrotask(() => this.emit('exit', 0, null))
      return true
    }
  }

  return {
    fork: () => {
      const child = new FakeProcess()
      processState.instances.push(child)
      return child
    },
  }
})

import {
  disposeLocalModelWorker,
  cancelLocalModel,
  embedQueryTexts,
  embedTexts,
  getLocalModelStatus,
  hasActiveLocalModelDownload,
  loadLocalModel,
  removeLocalModel,
  setLocalModelCacheDir,
  setLocalWorkerIdleTimeoutMs,
} from '../src/knowledge/embed.js'

describe('local embedding process lifecycle', () => {
  let root = ''

  beforeEach(async () => {
    vi.useFakeTimers()
    processState.instances.length = 0
    processState.mode = 'success'
    renameState.attempts = 0
    renameState.failCount = 0
    renameState.code = 'EPERM'
    promotionDelay.mockReset().mockResolvedValue(undefined)
    root = await mkdtemp(join(tmpdir(), 'dsh-local-embed-'))
    const model = join(root, 'test', 'model')
    await mkdir(join(model, 'onnx'), { recursive: true })
    await writeFile(join(model, 'config.json'), '{}')
    await writeFile(join(model, 'tokenizer.json'), '{}')
    await writeFile(join(model, 'tokenizer_config.json'), '{}')
    await writeFile(join(model, 'onnx', 'model_quantized.onnx'), 'weights')
    setLocalModelCacheDir(root)
  })

  afterEach(async () => {
    await disposeLocalModelWorker()
    setLocalWorkerIdleTimeoutMs(60_000)
    setLocalModelCacheDir(undefined)
    await rm(root, { recursive: true, force: true })
    vi.useRealTimers()
  })

  it('isolates CPU index and query subprocesses across owners', async () => {
    const first = new Map(), second = new Map()
    try {
      for (const scope of [first, second]) {
        await withNativeOwner(scope, async () => {
          setLocalModelCacheDir(root)
          await embedTexts('local', '', 'test/model', '', ['document'])
          await embedQueryTexts('test/model', ['question'])
        })
      }
      expect(processState.instances).toHaveLength(4)
      await withNativeOwner(first, disposeLocalModelWorker)
      expect(processState.instances.map(child => child.killed)).toEqual([true, true, false, false])
      await expect(withNativeOwner(second, () => embedQueryTexts('test/model', ['again']))).resolves.toEqual([[1, 0]])
      expect(processState.instances).toHaveLength(4)
    } finally {
      await Promise.all([first, second].map(scope => withNativeOwner(scope, disposeLocalModelWorker)))
    }
    expect(processState.instances.every(child => child.killed)).toBe(true)
  })

  it('releases an idle model without restarting the embedding process', async () => {
    setLocalWorkerIdleTimeoutMs(100)
    expect(processState.instances).toHaveLength(0)
    expect(getLocalModelStatus('test/model').runtimeState).toBe('unloaded')
    await loadLocalModel('test/model')
    expect(getLocalModelStatus('test/model').runtimeState).toBe('loaded')

    const child = processState.instances[0]
    expect(child).toBeDefined()
    await vi.advanceTimersByTimeAsync(100)
    expect(child.messages).toContainEqual(expect.objectContaining({ operation: 'release', modelId: 'test/model' }))
    expect(child.killed).toBe(false)
    expect(getLocalModelStatus('test/model').runtimeState).toBe('unloaded')

    await loadLocalModel('test/model')
    expect(processState.instances).toHaveLength(1)
    expect(child.killed).toBe(false)
    expect(getLocalModelStatus('test/model').runtimeState).toBe('loaded')
  })

  it('releases all indexing models once at idle and does not rearm itself', async () => {
    setLocalWorkerIdleTimeoutMs(100)
    for (const model of ['test/model', 'test/second']) await embedTexts('local', '', model, '', ['data'])
    const worker = processState.instances[0]!
    await vi.advanceTimersByTimeAsync(1000)
    const releases = worker.messages.filter(m => (m as { operation: string }).operation === 'release')
    expect(releases).toMatchObject([{ modelId: 'test/model' }, { modelId: 'test/second' }])
    expect(getLocalModelStatus('test/model').runtimeState).toBe('unloaded')
    expect(getLocalModelStatus('test/second').runtimeState).toBe('unloaded')
  })

  it('releases a removed model in both workers without starting an absent one', async () => {
    await embedQueryTexts('test/model', ['query'])
    await embedTexts('local', '', 'test/model', '', ['data'])
    await removeLocalModel('test/model')
    expect(processState.instances).toHaveLength(2)
    for (const worker of processState.instances) {
      expect(worker.messages.at(-1)).toMatchObject({ operation: 'release', modelId: 'test/model' })
    }
    await disposeLocalModelWorker()
    await removeLocalModel('test/model')
    await disposeLocalModelWorker()
    expect(processState.instances).toHaveLength(2)
  })

  it('returns memory errors to the batch policy without retrying the same oversized request', async () => {
    processState.mode = 'oom_once'
    await expect(embedTexts('local', '', 'test/model', '', ['a', 'b'])).rejects.toThrow('failed to allocate')
    expect(processState.instances).toHaveLength(1)
    expect(processState.instances[0].killed).toBe(true)
    expect(getLocalModelStatus('test/model').runtimeState).toBe('error')
  })

  it('repairs malformed text before passing it to the local embedding process', async () => {
    const texts = Object.freeze(['before\uD83Dafter📝\uDCDDtail'])
    await expect(embedTexts('local', '', 'test/model', '', texts)).resolves.toEqual([[1, 0]])
    expect(processState.instances[0]?.messages).toContainEqual(expect.objectContaining({
      operation: 'embed', modelId: 'test/model', texts: ['before\uFFFDafter📝\uFFFDtail'],
    }))
    expect(texts).toEqual(['before\uD83Dafter📝\uDCDDtail'])
  })

  it('rearms a live positive timeout and cancels it when set to zero', async () => {
    setLocalWorkerIdleTimeoutMs(1_000)
    await loadLocalModel('test/model')
    const child = processState.instances[0]

    await vi.advanceTimersByTimeAsync(500)
    setLocalWorkerIdleTimeoutMs(2_000)
    await vi.advanceTimersByTimeAsync(1_999)
    expect(child.messages.filter(message => (message as { operation?: string }).operation === 'release')).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(1)
    expect(child.messages.filter(message => (message as { operation?: string }).operation === 'release')).toHaveLength(1)

    setLocalWorkerIdleTimeoutMs(0)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(child.messages.filter(message => (message as { operation?: string }).operation === 'release')).toHaveLength(1)
  })

  it('rejects mismatched or malformed process responses instead of accepting weakly typed data', async () => {
    processState.mode = 'mismatch'
    await expect(embedTexts('local', '', 'test/model', '', ['evidence'])).rejects.toThrow(/invalid response operation/)

    await disposeLocalModelWorker()
    processState.mode = 'invalid_vectors'
    await expect(embedTexts('local', '', 'test/model', '', ['evidence'])).rejects.toThrow(/invalid vector/)
  })

  it('stops an abandoned inference only when the child is unshared', async () => {
    processState.mode = 'hold_embed'
    const first = new AbortController()
    const unshared = embedTexts('local', '', 'test/model', '', ['abandoned'], first.signal)
    first.abort()
    await expect(unshared).rejects.toMatchObject({ name: 'AbortError' })
    expect(processState.instances[0].killed).toBe(true)
    expect(getLocalModelStatus('test/model').runtimeState).toBe('unloaded')

    const second = new AbortController()
    const abandoned = embedTexts('local', '', 'test/model', '', ['abandoned'], second.signal)
    const live = embedTexts('local', '', 'test/model', '', ['live'])
    second.abort()
    await expect(abandoned).rejects.toMatchObject({ name: 'AbortError' })
    const child = processState.instances[1]
    expect(child.killed).toBe(false)
    for (const request of child.messages) child.emit('message', { ...request as object, ok: true, vectors: [[1, 0]] })
    await expect(live).resolves.toEqual([[1, 0]])
  })

  it('handles a lost IPC channel and a malformed failure reply without waiting for a timeout', async () => {
    processState.mode = 'hold_embed'
    const request = embedTexts('local', '', 'test/model', '', ['evidence'])
    processState.mode = 'success'
    processState.instances[0].emit('disconnect')
    await expect(request).resolves.toEqual([[1, 0]])
    expect(processState.instances[0].killed).toBe(true)

    processState.mode = 'hold_embed'
    const malformed = embedTexts('local', '', 'test/model', '', ['evidence'])
    const child = processState.instances[1]
    child.emit('message', { ...child.messages.at(-1) as object, ok: false })
    await expect(malformed).rejects.toThrow('invalid failure response')
    expect(child.killed).toBe(true)
  })

  it('prevents pending queries and a failed batch from restarting disposed workers', async () => {
    processState.mode = 'hold_load'
    const first = embedQueryTexts('test/model', ['first'])
    const waiting = embedQueryTexts('test/model', ['queued'])
    await vi.waitFor(() => expect(processState.instances[0]?.messages).toHaveLength(1))
    processState.mode = 'crash_once'
    const batch = embedTexts('local', '', 'test/model', '', ['document'])
    const finished = Promise.allSettled([first, waiting, batch])
    const closing = disposeLocalModelWorker()
    expect(disposeLocalModelWorker()).toBe(closing)
    await closing
    expect((await finished).every(result => result.status === 'rejected')).toBe(true)
    expect(processState.instances).toHaveLength(2)
    await expect(embedQueryTexts('test/model', ['fresh'])).resolves.toEqual([[1, 0]])
  })

  it('recovers once from a crashed embedding child without restarting the host', async () => {
    processState.mode = 'crash_once'
    await expect(embedTexts('local', '', 'test/model', '', ['evidence'])).resolves.toEqual([[1, 0]])
    expect(processState.instances).toHaveLength(2)
    expect(processState.instances[0]?.killed).toBe(false)
  })

  it('replaces the child when it reports a runtime error, so the retry is a real restart', async () => {
    processState.mode = 'runtime_error_once'
    await expect(embedTexts('local', '', 'test/model', '', ['evidence'])).resolves.toEqual([[1, 0]])
    // Retrying inside the SAME child cannot heal an ONNX failure — the binding
    // that failed to register stays failed for the life of that process — so the
    // runtime must replace it for the single retry to mean anything (issue #17c).
    expect(processState.instances).toHaveLength(2)
    expect(processState.instances[0]?.killed).toBe(true)
  })

  it('keeps one warm query runner and releases it before a model switch', async () => {
    await embedQueryTexts('test/model', ['first'])
    await embedQueryTexts('test/model', ['warm'])
    await embedQueryTexts('test/second', ['another base'])
    await embedQueryTexts('test/model', ['return'])
    expect(processState.instances).toHaveLength(1)
    expect(processState.instances[0]!.messages.map(item => {
      const request = item as { operation: string; modelId: string }
      return `${request.operation} ${request.modelId}`
    })).toEqual([
      'load test/model', 'embed test/model', 'embed test/model', 'release test/model',
      'load test/second', 'embed test/second', 'release test/second',
      'load test/model', 'embed test/model',
    ])
  })

  it('disposes the dedicated interactive-query process with the model worker', async () => {
    await expect(embedQueryTexts('test/model', ['query'])).resolves.toEqual([[1, 0]])
    expect(processState.instances).toHaveLength(1)
    await disposeLocalModelWorker()
    expect(processState.instances[0]?.killed).toBe(true)
  })

  it('rejects a malformed query vector and recovers on the next request', async () => {
    processState.mode = 'invalid_vectors'
    await expect(embedQueryTexts('test/model', ['query'])).rejects.toThrow(/invalid vector/)
    processState.mode = 'success'
    await expect(embedQueryTexts('test/model', ['again'])).resolves.toEqual([[1, 0]])
    expect(processState.instances).toHaveLength(2)
  })

  it('cancels queued and cold queries without submitting abandoned inference', async () => {
    processState.mode = 'hold_load'
    const first = new AbortController(), waiting = new AbortController()
    const a = embedQueryTexts('test/model', ['cold'], undefined, first.signal)
    await vi.waitFor(() => expect(processState.instances[0]?.messages).toHaveLength(1))
    const b = embedQueryTexts('test/model', ['waiting'], undefined, waiting.signal)
    waiting.abort()
    await expect(b).rejects.toMatchObject({ name: 'AbortError' })
    first.abort()
    await expect(a).rejects.toMatchObject({ name: 'AbortError' })
    expect(processState.instances[0]!.messages.map(item => (item as { operation: string }).operation)).toEqual(['load'])
    processState.mode = 'success'
    await expect(embedQueryTexts('test/model', ['live'])).resolves.toEqual([[1, 0]])
  })

  it('protects cached weights until the active validation finishes', async () => {
    processState.mode = 'hold_load'
    const validation = loadLocalModel('test/model')
    await vi.waitFor(() => expect(processState.instances[0]?.messages).toHaveLength(1))
    const child = processState.instances[0]
    const request = child.messages[0] as { operation: string }
    expect(request.operation).toBe('load')
    await expect(removeLocalModel('test/model')).rejects.toThrow(/Wait for the model download/)
    await expect(stat(join(root, 'test/model/onnx/model_quantized.onnx'))).resolves.toBeDefined()
    child.emit('message', { ...request, ok: true })
    await validation
    await removeLocalModel('test/model')
    await expect(stat(join(root, 'test/model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refreshes only the active load watchdog and clears it before a replacement child starts', async () => {
    setLocalWorkerIdleTimeoutMs(0)
    processState.mode = 'hold_load'
    const result = loadLocalModel('test/model').then(() => 'ready', error => String(error))
    await vi.waitFor(() => expect(processState.instances[0]?.messages).toHaveLength(1))
    const child = processState.instances[0]!
    const request = child.messages[0] as { id: number; modelId: string; operation: string; protocolVersion: number }
    const heartbeat = { type: 'progress', id: request.id, modelId: request.modelId, status: 'idle', progress: 0, message: '' }
    await vi.advanceTimersByTimeAsync(29 * 60_000)
    child.emit('message', heartbeat)
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(child.killed).toBe(false)
    child.emit('message', { ...request, ok: true })
    expect(await result).toBe('ready')
    await disposeLocalModelWorker()
    processState.mode = 'backpressure'
    await expect(embedTexts('local', '', 'test/model', '', ['next'])).resolves.toEqual([[1, 0]])
    child.emit('message', heartbeat)
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(processState.instances[1]?.killed).toBe(false)
  })

  it('times out a stalled request despite unrelated progress on the same child', async () => {
    setLocalWorkerIdleTimeoutMs(0)
    processState.mode = 'hold_load'
    const result = loadLocalModel('test/model').then(() => 'ready', error => String(error))
    await vi.waitFor(() => expect(processState.instances[0]?.messages).toHaveLength(1))
    const child = processState.instances[0]!
    const { id, modelId } = child.messages[0] as { id: number; modelId: string }
    await vi.advanceTimersByTimeAsync(29 * 60_000)
    child.emit('message', { type: 'progress', id: id + 1, modelId, status: 'ready', progress: 100, message: '' })
    await vi.advanceTimersByTimeAsync(2 * 60_000)
    expect(await result).toContain('timed out')
    expect(child.killed).toBe(true)
  })

  it.each(['empty weights', 'missing vocabulary', 'unrelated weights'])('repairs %s only through a staged download', async damage => {
    const weights = join(root, 'test/model/onnx/model_quantized.onnx')
    if (damage === 'empty weights') await writeFile(weights, '')
    else if (damage === 'missing vocabulary') await rm(join(root, 'test/model/tokenizer.json'))
    else {
      await rm(weights)
      await writeFile(join(root, 'test/model/onnx/other.onnx'), 'unrelated')
    }
    await loadLocalModel('test/model')
    const messages = processState.instances[0].messages
    expect(messages[0]).toMatchObject({ operation: 'download', cacheDir: join(root, '.staging') })
    expect(messages.slice(-2)).toMatchObject([
      { operation: 'load', cacheDir: root },
      { operation: 'embed', cacheDir: root },
    ])
    expect((await stat(weights)).size).toBeGreaterThan(0)
  })

  it('promotes a fully probed staging download without overwriting the final cache mid-download', async () => {
    await loadLocalModel('new/model')
    await expect(stat(join(root, 'new', 'model', 'onnx', 'model_quantized.onnx'))).resolves.toBeDefined()
    await expect(stat(join(root, '.staging', 'new', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('retries the staging promotion through a transient Windows scanner lock', async () => {
    renameState.failCount = 2
    await Promise.all([loadLocalModel('lock/model'), loadLocalModel('lock/model')])
    expect(renameState.attempts).toBe(3)
    expect(promotionDelay.mock.calls.map(([ms]) => ms)).toEqual([100, 250])
    const stagingRequests = processState.instances[0].messages.filter(message =>
      (message as { operation?: string }).operation === 'download',
    )
    expect(stagingRequests).toHaveLength(1)
    expect(getLocalModelStatus('lock/model').status).toBe('ready')
    await expect(stat(join(root, 'lock', 'model', 'onnx', 'model_quantized.onnx'))).resolves.toBeDefined()
    await expect(stat(join(root, '.staging', 'lock', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('propagates non-lock promotion failures without spending the retry budget', async () => {
    renameState.failCount = 100
    renameState.code = 'ENOENT'
    await expect(loadLocalModel('gone/model')).rejects.toThrow('ENOENT')
    expect(renameState.attempts).toBe(1)
    expect(promotionDelay).not.toHaveBeenCalled()
    // The staging directory is left intact for a clean manual retry.
    await expect(stat(join(root, '.staging', 'gone', 'model', 'onnx', 'model_quantized.onnx'))).resolves.toBeDefined()
    await expect(stat(join(root, 'gone', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps the validated staging files when the lock outlasts the retry budget', async () => {
    renameState.failCount = 100
    await expect(loadLocalModel('locked/model')).rejects.toMatchObject({ code: 'EPERM' })
    expect(renameState.attempts).toBe(9)
    expect(promotionDelay.mock.calls.reduce((total, [ms]) => total + ms, 0)).toBe(9850)
    expect(getLocalModelStatus('locked/model').status).toBe('error')
    await expect(stat(join(root, '.staging', 'locked', 'model', 'onnx', 'model_quantized.onnx'))).resolves.toBeDefined()
    await expect(stat(join(root, 'locked', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('can cancel during promotion backoff even after the staging pipeline reports ready', async () => {
    vi.useRealTimers()
    renameState.failCount = 1
    promotionDelay.mockImplementationOnce((_ms, _value, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const loading = loadLocalModel('retry-cancel/model').catch(error => error)
    await vi.waitFor(() => expect(promotionDelay).toHaveBeenCalledOnce())
    expect(getLocalModelStatus('retry-cancel/model')).toMatchObject({ status: 'downloading', progress: 100 })
    expect(hasActiveLocalModelDownload()).toBe(true)
    await expect(removeLocalModel('retry-cancel/model')).rejects.toThrow('Wait for the model download to finish or cancel it first')

    await cancelLocalModel('retry-cancel/model')
    expect(await loading).toBeInstanceOf(Error)
    expect(renameState.attempts).toBe(1)
    expect(getLocalModelStatus('retry-cancel/model').status).toBe('idle')
    expect(hasActiveLocalModelDownload()).toBe(false)
    await expect(stat(join(root, '.staging', 'retry-cancel', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(stat(join(root, 'retry-cancel', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('cancels only the staging download and leaves a ready final model untouched', async () => {
    processState.mode = 'hang_download'
    const loading = loadLocalModel('cancel/model').catch(error => error)
    // The status flips only after the real "is this model already cached?"
    // filesystem probe settles, so wait on a wall-clock deadline rather than a
    // fixed iteration budget: a contended CI runner can need far more
    // event-loop turns than any small constant allows, and this assertion used
    // to fail intermittently with 'idle' on the Node 24 quality job. hrtime is
    // never faked by the timer mock, and advanceTimersByTimeAsync still yields
    // to the real event loop so the pending fs callbacks can complete.
    const deadline = process.hrtime.bigint() + 5_000_000_000n
    while (getLocalModelStatus('cancel/model').status !== 'downloading' && process.hrtime.bigint() < deadline) {
      await vi.advanceTimersByTimeAsync(1)
    }
    expect(getLocalModelStatus('cancel/model').status).toBe('downloading')
    await cancelLocalModel('cancel/model')
    expect(getLocalModelStatus('cancel/model').status).toBe('idle')
    await expect(stat(join(root, 'cancel', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(await loading).toBeInstanceOf(Error)
  })
})
