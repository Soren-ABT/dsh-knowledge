import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setLocalModelCacheDir } from '../src/knowledge/embed.js'
import {
  disposeLocalRerankProcess, loadLocalReranker, localRerankChildIsWarm, localRerankRuntimeSnapshot,
  rerankInLocalProcess, rerankWarmLocal,
} from '../src/knowledge/local-rerank.js'
import {
  assertLocalRerankerReady, hasActiveLocalRerankDownload, listLocalModels, selfTestLocalModel,
} from '../src/knowledge/localModels.js'
import type { LocalRerankRequest } from '../src/knowledge/rerank-protocol.js'

const model = 'Xenova/bge-reranker-base'
const marker = '.dsh-rerank-ready.json'
let root: string
let cache: string
let rotated: string
const requests: LocalRerankRequest[] = []
let duringTest: (() => Promise<void>) | undefined
let hold = false
let resume: (() => void) | undefined
let miss = false
let forks = 0

// The manager writes and reads real markers, but all self-tests run on
// synthetic metadata and a simulated child. No network or native model.
class Child extends EventEmitter {
  connected = true
  unref() { return this }
  kill() { this.connected = false; return true }
  send(request: LocalRerankRequest) {
    const { operation, id, protocolVersion } = request
    requests.push(request)
    if (request.operation === 'rerank') {
      const reply = () => this.emit('message', {
        operation, id, protocolVersion,
        ...(miss ? { ok: false, error: { code: 'not_loaded', message: 'evicted', retryable: false } }
          : { ok: true, scores: request.texts.map((_, i) => 0.9 - i * 0.5) }),
      })
      if (hold) resume = reply
      else queueMicrotask(reply)
      return true
    }
    queueMicrotask(async () => {
      if (operation === 'self_test') await duringTest?.()
      this.emit('message', {
        operation, id, protocolVersion, ok: true,
        health: { healthy: true, latencyMs: 1, scores: [0.9, 0.1], batchSize: 16 },
      })
    })
    return true
  }
}

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  fork: () => { forks++; return new Child() },
}))

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'dsh-rerank-binding-'))
  cache = join(root, 'a')
  rotated = join(root, 'b')
  for (const dir of [cache, rotated]) {
    await mkdir(join(dir, model, 'onnx'), { recursive: true })
    await writeFile(join(dir, model, 'config.json'), '{}')
    await writeFile(join(dir, model, 'tokenizer.json'), '{}')
    await writeFile(join(dir, model, 'onnx', 'model.onnx'), 'weights')
  }
  setLocalModelCacheDir(cache)
  requests.length = 0
  duringTest = undefined
  forks = 0
  miss = hold = false
  resume = undefined
})

afterEach(async () => {
  vi.useRealTimers()
  await disposeLocalRerankProcess()
  setLocalModelCacheDir(undefined)
  await rm(root, { recursive: true, force: true })
})

async function verify() {
  expect(await selfTestLocalModel(model)).toMatchObject({ status: 'ready', health: 'healthy' })
  await expect(assertLocalRerankerReady(model)).resolves.toBeUndefined()
}

describe('local rerank cache binding', () => {
  it.each(['onnx/model.onnx', 'tokenizer.json', 'config.json', marker])('revalidates after %s changes', async path => {
    await verify()
    const count = requests.length
    await writeFile(join(cache, model, path), 'changed on disk')
    await expect(assertLocalRerankerReady(model)).rejects.toMatchObject({ code: 'model_unhealthy' })
    expect(await listLocalModels(new Set([model]))).toMatchObject([{ status: 'unhealthy', health: 'unchecked' }])
    expect(requests).toHaveLength(count)
    await verify()
    expect(requests.map(request => request.operation)).toEqual(['self_test', 'dispose', 'self_test'])
  })

  it('only treats a model as warm in the checked cache directory', async () => {
    await verify()
    expect(localRerankChildIsWarm(model)).toBe(true)
    expect(localRerankChildIsWarm(model, cache)).toBe(true)
    expect(localRerankChildIsWarm(model, rotated)).toBe(false)
    setLocalModelCacheDir(rotated)
    await expect(assertLocalRerankerReady(model)).rejects.toMatchObject({ code: 'model_unhealthy' })
    await verify()
    expect(localRerankChildIsWarm(model, cache)).toBe(false)
    expect(localRerankChildIsWarm(model, rotated)).toBe(true)
  })

  it('never writes a proof from a running self-test into a newly selected cache', async () => {
    duringTest = async () => { setLocalModelCacheDir(rotated) }
    expect((await selfTestLocalModel(model)).status).not.toBe('ready')
    await expect(readFile(join(rotated, model, marker))).rejects.toMatchObject({ code: 'ENOENT' })
    expect(hasActiveLocalRerankDownload()).toBe(false)
    await expect(assertLocalRerankerReady(model)).rejects.toMatchObject({ code: 'model_unhealthy' })
  })

  it('rejects a file replacement while the child is testing the old model', async () => {
    duringTest = () => writeFile(join(cache, model, 'onnx', 'model.onnx'), 'replacement')
    expect((await selfTestLocalModel(model)).status).not.toBe('ready')
    await expect(readFile(join(cache, model, marker))).rejects.toMatchObject({ code: 'ENOENT' })
  })
})

describe('resident-only local rerank', () => {
  const warm = (ms = 500, signal?: AbortSignal) => rerankWarmLocal(model, cache, 'invoice', ['a', 'b'], ms, signal)
  const foreground = () => rerankInLocalProcess(model, cache, undefined, 'query', ['text'], 5000)

  it('never starts a child and does not treat a load acknowledgement as proof of inference', async () => {
    expect(await warm()).toBeUndefined()
    expect(forks).toBe(0)
    await loadLocalReranker(model, cache)
    expect(await warm()).toBeUndefined()
    expect(requests).toHaveLength(1)
    await foreground()
    expect(await warm()).toEqual([0.9, 0.4])
    expect(requests.at(-1)).toMatchObject({ operation: 'rerank', warmOnly: true, query: 'invoice', texts: ['a', 'b'] })
    expect(forks).toBe(1)
  })

  it('requires the exact official model, directory and a live budget', async () => {
    await verify()
    expect(await rerankWarmLocal(model, rotated, 'q', ['a'], 200)).toBeUndefined()
    expect(await warm(0)).toBeUndefined()
    expect(await warm(Number.NaN)).toBeUndefined()
    const reason = new Error('cancelled')
    await expect(warm(100, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(requests).toHaveLength(1)
    expect(await warm()).toEqual([0.9, 0.4])
    await rerankInLocalProcess('custom/model', cache, undefined, 'q', ['a'], 1000)
    expect(await rerankWarmLocal('custom/model', cache, 'q', ['a'], 200)).toBeUndefined()
    expect(await warm()).toBeUndefined()
    expect(requests).toHaveLength(3)
  })

  it('skips both a running foreground call and its waiting successor without joining the queue', async () => {
    await verify()
    hold = true
    const first = foreground()
    expect(await warm()).toBeUndefined()
    const second = foreground()
    expect(await warm()).toBeUndefined()
    expect(localRerankRuntimeSnapshot()).toMatchObject({ active: true, queued: 1 })
    hold = false
    resume!()
    expect(await Promise.all([first, second])).toEqual([[0.9], [0.9]])
    expect(requests).toHaveLength(3)
    expect(forks).toBe(1)
  })

  it.each(['timeout', 'abort'])('detaches on %s without killing the session or consuming a late response', async kind => {
    await verify()
    vi.useFakeTimers()
    hold = true
    const controller = new AbortController()
    const pending = warm(50, controller.signal)
    const next = foreground()
    if (kind === 'abort') {
      controller.abort(new Error('cancelled'))
      await expect(pending).rejects.toThrow('cancelled')
    } else {
      await vi.advanceTimersByTimeAsync(51)
      expect(await pending).toBeUndefined()
    }
    expect(localRerankRuntimeSnapshot()).toMatchObject({ active: true, queued: 1 })
    expect(await warm()).toBeUndefined()
    hold = false
    resume!()
    expect(await next).toEqual([0.9])
    expect(await warm()).toEqual([0.9, 0.4])
    expect(forks).toBe(1)
  })

  it('does not retry a child-side miss until foreground work proves residency again', async () => {
    await verify()
    miss = true
    expect(await warm()).toBeUndefined()
    miss = false
    expect(await warm()).toBeUndefined()
    expect(requests).toHaveLength(2)
    await foreground()
    expect(await warm()).toEqual([0.9, 0.4])
    expect(forks).toBe(1)
  })
})
