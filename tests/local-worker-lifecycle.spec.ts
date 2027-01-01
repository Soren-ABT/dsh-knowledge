import { mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

interface ProcessDouble {
  readonly messages: unknown[]
  connected: boolean
  killed: boolean
}

type ProcessMode = 'success' | 'backpressure' | 'send_error' | 'crash_once' | 'mismatch' | 'invalid_vectors' | 'hang_download' | 'hang_embed' | 'runtime_error_once' | 'oom_once'
const processState = vi.hoisted(() => ({
  instances: [] as ProcessDouble[], mode: 'success' as ProcessMode,
  probe: vi.fn(async () => [[1, 0], [0, 1]]),
}))

/** Simulated Windows scanner lock on the staging promotion rename. */
const renameState = vi.hoisted(() => ({ attempts: 0, failCount: 0, code: 'EPERM', markerWrites: 0 }))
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
      if (to.endsWith('.dsh-embedding-ready.json')) renameState.markerWrites++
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

    send(message: unknown, callback?: (error: Error | null) => void): boolean {
      this.messages.push(message)
      const request = message as { protocolVersion?: number; id?: number; operation?: string; cacheDir?: string; modelId?: string; texts?: string[] }
      if (request.id !== undefined && request.operation !== undefined) {
        if (request.operation === 'embed' && processState.mode === 'hang_embed') return true
        if (request.operation === 'embed' && processState.mode === 'send_error') {
          processState.mode = 'success'
          queueMicrotask(() => callback?.(new Error('closed')))
          return false
        }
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
            type: 'progress', modelId: request.modelId, status: 'downloading', progress: 20, message: '',
          }))
          return true
        }
        if (request.operation === 'download' && request.cacheDir !== undefined && request.modelId !== undefined) {
          queueMicrotask(async () => {
            const root = join(request.cacheDir!, request.modelId!)
            await mkdir(join(root, 'onnx'), { recursive: true })
            await writeFile(join(root, 'config.json'), '{}')
            await writeFile(join(root, 'tokenizer.json'), '{}')
            await writeFile(join(root, 'onnx', 'model.onnx'), 'weights')
            this.emit('message', {
              type: 'progress', modelId: request.modelId, status: 'ready', progress: 100, message: '', runtimeState: 'loaded',
            })
            this.emit('message', { protocolVersion: request.protocolVersion, id: request.id, operation: request.operation, ok: true })
          })
          return true
        }
        queueMicrotask(async () => this.emit('message', {
          protocolVersion: request.protocolVersion,
          id: request.id,
          operation: processState.mode === 'mismatch' ? 'load' : request.operation,
          ok: true,
          ...(request.operation === 'embed'
            ? { vectors: processState.mode === 'invalid_vectors' ? [[Number.NaN]]
              : request.texts?.length === 2 ? await processState.probe() : [[1, 0]] }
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
  embedTexts,
  getLocalModelStatus,
  hasActiveLocalModelDownload,
  loadLocalModel,
  removeLocalModel,
  verifyLocalEmbedding,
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
    renameState.markerWrites = 0
    renameState.failCount = 0
    renameState.code = 'EPERM'
    promotionDelay.mockReset().mockResolvedValue(undefined)
    root = await mkdtemp(join(tmpdir(), 'dsh-local-embed-'))
    const model = join(root, 'test', 'model')
    await mkdir(join(model, 'onnx'), { recursive: true })
    await writeFile(join(model, 'config.json'), '{}')
    await writeFile(join(model, 'tokenizer.json'), '{}')
    await writeFile(join(model, 'onnx', 'model.onnx'), 'weights')
    setLocalModelCacheDir(root)
  })

  afterEach(async () => {
    await disposeLocalModelWorker()
    setLocalWorkerIdleTimeoutMs(60_000)
    setLocalModelCacheDir(undefined)
    await rm(root, { recursive: true, force: true })
    vi.useRealTimers()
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

  it('stops an abandoned unshared inference without restarting it during disposal', async () => {
    processState.mode = 'hang_embed'
    const controller = new AbortController()
    const pending = embedTexts('local', '', 'test/model', '', ['gone'], controller.signal)
    const rejected = expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    controller.abort()
    await Promise.all([disposeLocalModelWorker(), disposeLocalModelWorker(), rejected])
    expect(processState.instances).toHaveLength(1)
    expect(processState.instances[0].killed).toBe(true)
    expect(processState.instances[0].messages).toHaveLength(1)
    processState.mode = 'success'
    await expect(embedTexts('local', '', 'test/model', '', ['again'])).resolves.toEqual([[1, 0]])
  })

  it('evicts a previous model and releases the sole resident exactly once after inactivity', async () => {
    setLocalWorkerIdleTimeoutMs(100)
    await loadLocalModel('test/model')
    await loadLocalModel('switch/model')
    expect(getLocalModelStatus('test/model').runtimeState).toBe('unloaded')
    expect(getLocalModelStatus('switch/model').runtimeState).toBe('loaded')
    const worker = processState.instances[0]
    worker.messages.length = 0
    await vi.advanceTimersByTimeAsync(1000)
    expect(worker.messages).toEqual([expect.objectContaining({ operation: 'release', modelId: 'switch/model' })])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('writes readiness once for a warm model, then validates again when the session changes', async () => {
    setLocalWorkerIdleTimeoutMs(0)
    await loadLocalModel('test/model')
    for (let i = 0; i < 32; i++) await embedTexts('local', '', 'test/model', '', ['query'])
    await disposeLocalModelWorker()
    expect(renameState.markerWrites).toBe(1)
    await loadLocalModel('test/model')
    expect(renameState.markerWrites).toBe(2)
  })

  it('does not start an idle worker solely to delete an unloaded model', async () => {
    await removeLocalModel('test/model')
    expect(processState.instances).toHaveLength(0)
    await expect(stat(join(root, 'test', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('rejects a change between opening the model and publishing readiness', async () => {
    processState.probe.mockImplementationOnce(async () => {
      await writeFile(join(root, 'test/model/tokenizer.json'), '{"newer":true}')
      return [[1, 0], [0, 1]]
    })
    await expect(verifyLocalEmbedding('test/model')).rejects.toThrow('changed during validation')
    expect(renameState.markerWrites).toBe(0)
    await verifyLocalEmbedding('test/model')
    expect(renameState.markerWrites).toBe(1)
  })

  it('does not certify a constant encoder or a zero vector', async () => {
    processState.probe.mockResolvedValueOnce([[1, 0], [1, 0]]).mockResolvedValueOnce([[0, 0], [0, 1]])
    await expect(verifyLocalEmbedding('test/model')).rejects.toThrow('identical')
    await expect(verifyLocalEmbedding('test/model')).rejects.toThrow('zero vector')
    expect(renameState.markerWrites).toBe(0)
  })

  it('keeps an unrelated directory intact during download and removal', async () => {
    await mkdir(join(root, 'test/papers'))
    const paper = join(root, 'test/papers/notes.txt')
    await writeFile(paper, 'private notes')
    await expect(loadLocalModel('test/papers')).rejects.toThrow('incomplete model or other files')
    await expect(removeLocalModel('test/papers')).rejects.toThrow('unrelated files')
    expect(processState.instances).toHaveLength(0)
    expect((await stat(paper)).size).toBeGreaterThan(0)
  })

  it('drops interrupted transfers from staging only when the completed file exists', async () => {
    const stage = join(root, '.staging/new/model/onnx')
    await mkdir(stage, { recursive: true })
    await writeFile(join(stage, 'model.onnx.tmp.31415.7ae3bq'), 'partial')
    await writeFile(join(stage, 'other.onnx.tmp.31415.7ae3bq'), 'other')
    await loadLocalModel('new/model')
    await expect(stat(join(root, 'new/model/onnx/model.onnx.tmp.31415.7ae3bq'))).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await stat(join(root, 'new/model/onnx/other.onnx.tmp.31415.7ae3bq'))).size).toBe(5)
  })

  it('reopens the real cache on both explicit retry and self-test, even with a resident model', async () => {
    await loadLocalModel('test/model')
    const worker = processState.instances[0]
    for (const prepare of [loadLocalModel, verifyLocalEmbedding]) {
      worker.messages.length = 0
      await writeFile(join(root, 'test/model/tokenizer.json'), '{"changed":true}')
      await prepare('test/model')
      expect(worker.messages.map(message => (message as { operation: string }).operation)).toEqual(['release', 'load', 'embed'])
    }
  })

  it('refuses an offline self-test without cached weights before starting any child', async () => {
    await expect(verifyLocalEmbedding('missing/model')).rejects.toThrow('Download the model')
    expect(processState.instances).toHaveLength(0)
    expect(hasActiveLocalModelDownload()).toBe(false)
  })

  it('cancels queued inference while the model is downloading without a later embedding request', async () => {
    processState.mode = 'hang_download'
    const load = loadLocalModel('cancel-embed/model').catch(e => e)
    await vi.waitFor(() => expect(getLocalModelStatus('cancel-embed/model').status).toBe('downloading'))
    const controller = new AbortController()
    const pending = embedTexts('local', '', 'cancel-embed/model', '', ['gone'], controller.signal)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await cancelLocalModel('cancel-embed/model')
    await load
    expect(processState.instances[0].messages).not.toContainEqual(expect.objectContaining({ operation: 'embed' }))
  })

  it('clears every progress deadline instead of killing the next session after thirty minutes', async () => {
    setLocalWorkerIdleTimeoutMs(0)
    await loadLocalModel('progress/model')
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(31 * 60_000)
    expect(processState.instances[0].killed).toBe(false)
    await expect(embedTexts('local', '', 'progress/model', '', ['next'])).resolves.toEqual([[1, 0]])
    expect(processState.instances).toHaveLength(1)
  })

  it('waits for a backpressured message and retries only a real IPC error', async () => {
    processState.mode = 'backpressure'
    await expect(embedTexts('local', '', 'test/model', '', ['large'])).resolves.toEqual([[1, 0]])
    expect(processState.instances).toHaveLength(1)
    processState.mode = 'send_error'
    await expect(embedTexts('local', '', 'test/model', '', ['retry'])).resolves.toEqual([[1, 0]])
    expect(processState.instances[0].killed).toBe(true)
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

  it('promotes a fully probed staging download without overwriting the final cache mid-download', async () => {
    await loadLocalModel('new/model')
    await expect(stat(join(root, 'new', 'model', 'onnx', 'model.onnx'))).resolves.toBeDefined()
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
    await expect(stat(join(root, 'lock', 'model', 'onnx', 'model.onnx'))).resolves.toBeDefined()
    await expect(stat(join(root, '.staging', 'lock', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('propagates non-lock promotion failures without spending the retry budget', async () => {
    renameState.failCount = 100
    renameState.code = 'ENOENT'
    await expect(loadLocalModel('gone/model')).rejects.toThrow('ENOENT')
    expect(renameState.attempts).toBe(1)
    expect(promotionDelay).not.toHaveBeenCalled()
    // The staging directory is left intact for a clean manual retry.
    await expect(stat(join(root, '.staging', 'gone', 'model', 'onnx', 'model.onnx'))).resolves.toBeDefined()
    await expect(stat(join(root, 'gone', 'model'))).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('keeps the validated staging files when the lock outlasts the retry budget', async () => {
    renameState.failCount = 100
    await expect(loadLocalModel('locked/model')).rejects.toMatchObject({ code: 'EPERM' })
    expect(renameState.attempts).toBe(9)
    expect(promotionDelay.mock.calls.reduce((total, [ms]) => total + ms, 0)).toBe(9850)
    expect(getLocalModelStatus('locked/model').status).toBe('error')
    await expect(stat(join(root, '.staging', 'locked', 'model', 'onnx', 'model.onnx'))).resolves.toBeDefined()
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
    await expect(removeLocalModel('retry-cancel/model')).rejects.toThrow('模型正在下载')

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
