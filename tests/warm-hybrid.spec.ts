import { EventEmitter } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import {
  disposeLocalModelWorker, embedTexts, embedWarmLocal, getLocalModelStatus,
  setLocalModelCacheDir, setLocalWorkerIdleTimeoutMs,
} from '../src/knowledge/embed.js'
import type { LocalEmbedRequest } from '../src/knowledge/embed-protocol.js'
import type { KnowledgeService } from '../src/knowledge/index.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import type { KnowledgeConfig, SearchRequest } from '../src/knowledge/types.js'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/auto-retrieve.js'

const model = 'Xenova/bge-small-zh-v1.5'
const query = 'invoice approval'
const processes: Child[] = []
let cache: string

// Exercise the host's real IPC bookkeeping, including a late response after
// cancellation. The worker-side no-load guarantee has a separate contract test.
class Child extends EventEmitter {
  connected = true
  readonly messages: LocalEmbedRequest[] = []
  hold = false
  resume?: () => void
  failure?: 'not_loaded' | 'runtime_error'

  unref() { return this }
  kill() {
    this.connected = false
    queueMicrotask(() => this.emit('exit', 0, null))
    return true
  }
  send(request: LocalEmbedRequest) {
    this.messages.push(request)
    const { protocolVersion, id, operation, texts } = request
    const reply = () => {
      const code = operation === 'embed' && this.failure
      this.emit('message', { protocolVersion, id, operation, ...(code
        ? { ok: false, error: { code, message: 'test', retryable: code === 'runtime_error' } }
        : { ok: true, vectors: texts?.map(() => [1, 0]) }) })
    }
    if (this.hold && operation === 'embed') this.resume = reply
    else queueMicrotask(reply)
    return true
  }
}

vi.mock('node:child_process', async importOriginal => ({
  ...await importOriginal<typeof import('node:child_process')>(),
  fork: (path: string) => {
    if (!path.endsWith('embed-process.mjs')) throw new Error('unexpected child')
    const child = new Child()
    processes.push(child)
    return child
  },
}))

beforeEach(async () => {
  cache = await mkdtemp(join(tmpdir(), 'dsh-warm-hybrid-'))
  setLocalModelCacheDir(cache)
  setLocalWorkerIdleTimeoutMs(0)
  vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected network call'))
})

afterEach(async () => {
  vi.useRealTimers()
  await disposeLocalModelWorker()
  setLocalModelCacheDir(undefined)
  setLocalWorkerIdleTimeoutMs(60_000)
  processes.length = 0
  await rm(cache, { recursive: true, force: true })
  try { expect(fetch).not.toHaveBeenCalled() } finally { vi.restoreAllMocks() }
})

async function prime() {
  await embedTexts('local', '', model, '', ['seed'])
  expect(getLocalModelStatus(model).runtimeState).toBe('loaded')
  expect(processes).toHaveLength(1)
  return processes[0]
}

async function fixture() {
  const store = new MemoryStore()
  const db = new ChunkDatabase(':memory:', null)
  onTestFinished(() => db.close())
  Object.assign(store, { retrievalLane: db })
  for (const id of ['north', 'south']) {
    await store.putBase({ id, name: id, description: '', createdAt: 1, updatedAt: 1 })
  }
  for (const [id, baseId, text] of [
    ['literal', 'north', 'Invoice approval policy'],
    ['semantic', 'north', 'Billing authorisation'],
    ['other', 'south', 'Invoice approval memo'],
  ]) {
    await store.putDocument({
      id, baseId, title: id, sourceType: 'text', chunkCount: 1, charCount: text.length, createdAt: 1, updatedAt: 1,
    })
    const chunk = { id: 'c-' + id, docId: id, baseId, index: 0, text, embedding: [1, 0], embeddingModel: 'local:' + model }
    await store.putChunkBatch([chunk])
    db.putChunkBatch([chunk])
  }
  const global = resolveConfig(Config({} as Config), {
    searchMode: 'hybrid', embeddingProvider: 'local', embeddingModel: model, embeddingBatchSize: 8,
    autoRetrieve: true, autoRetrieveWeight: 3,
    rerankBaseUrl: 'https://rerank.invalid', rerankModel: 'remote', mmrDiversity: 0,
  })
  const overrides = new Map<string, Partial<KnowledgeConfig>>()
  const config = (id = '') => ({ ...global, ...overrides.get(id) })
  const engine = new KnowledgeSearch(() => store, config, () => {})
  const search = (request: Partial<SearchRequest> = {}, signal?: AbortSignal) => engine.search(
    { query, mode: 'hybrid', baseIds: ['north'], ...request },
    { warmLocalModel: model, rerank: 'configured', signal },
  )
  return { store, db, overrides, search, engine, config }
}

describe('resident-only hybrid search', () => {
  it('falls back to lexical when cold, under load or after idle release, without scheduling another request', async () => {
    const { search } = await fixture()
    const lexical = async () => {
      const result = await search()
      expect(result).toMatchObject({ mode: 'lexical', reranked: false, retrieval: {
        lexical: { succeeded: true }, vector: { succeeded: false, errorCode: 'embedding_unavailable' },
      } })
      expect(result.hits.map(hit => hit.docId)).toEqual(['literal'])
    }
    await lexical()
    expect(processes).toHaveLength(0)
    const worker = await prime()
    expect(await embedWarmLocal('different', [query])).toBeUndefined()
    worker.hold = true
    const foreground = embedTexts('local', '', model, '', ['in progress'])
    await lexical()
    expect(worker.messages).toHaveLength(2)
    worker.hold = false
    worker.resume!()
    expect(await foreground).toEqual([[1, 0]])
    vi.useFakeTimers()
    setLocalWorkerIdleTimeoutMs(40)
    await vi.advanceTimersByTimeAsync(50)
    expect(getLocalModelStatus(model).runtimeState).toBe('unloaded')
    await lexical()
    expect(worker.messages.map(m => m.operation)).toEqual(['embed', 'embed', 'release'])
    expect(processes).toHaveLength(1)
  })

  it('skips a rotated cache root before IPC and drops vectors from a root changed during inference', async () => {
    const { db, search } = await fixture()
    const scan = vi.spyOn(db, 'vectorMany')
    const worker = await prime()
    const other = join(cache, 'other')
    setLocalModelCacheDir(other)
    expect((await search()).mode).toBe('lexical')
    expect(worker.messages).toHaveLength(1)
    setLocalModelCacheDir(cache)
    worker.hold = true
    const pending = search()
    expect(worker.messages[1]).toMatchObject({ cacheDir: cache, warmOnly: true })
    setLocalModelCacheDir(other)
    worker.hold = false
    worker.resume!()
    expect((await pending).mode).toBe('lexical')
    expect(scan).not.toHaveBeenCalled()
    expect(worker.messages).toHaveLength(2)
    setLocalModelCacheDir(cache)
    expect((await search()).mode).toBe('hybrid')
    expect(processes).toHaveLength(1)
  })

  it('reuses one process and one batched vector scan per search, with no reranker even when configured', async () => {
    const { db, search } = await fixture()
    const worker = await prime()
    const scans = vi.spyOn(db, 'vectorMany')
    for (const queries of [undefined, ['approval']]) {
      const result = await search({ queries })
      expect(result).toMatchObject({ mode: 'hybrid', scoreKind: 'rrf', reranked: false, retrieval: {
        lexical: { attempted: true, succeeded: true }, vector: { attempted: true, succeeded: true },
      } })
      expect(result.rerank).toBeUndefined()
      expect(result.hits.map(hit => hit.docId)).toEqual(['literal', 'semantic'])
    }
    expect(scans.mock.calls.map(([vectors]) => vectors.length)).toEqual([1, 2])
    expect(worker.messages.slice(1)).toMatchObject([
      { operation: 'embed', warmOnly: true, modelId: model, texts: [query] },
      { operation: 'embed', warmOnly: true, modelId: model, texts: [query, 'approval'] },
    ])
    expect(processes).toHaveLength(1)
    expect(worker.connected).toBe(true)
  })

  it('delivers grounded citations through the automatic path, including a busy-worker fallback', async () => {
    const { store, engine, config } = await fixture()
    const worker = await prime()
    const all = store.listBases()
    const rerankSettings = vi.fn(() => ({ model: 'remote', baseUrl: 'https://rerank.invalid', apiKey: '' }))
    const service = {
      isEnabled: () => store.getEnabled(), getConfig: config, getConfigFor: config,
      resolveInvocationScope: () => ({ all, enabled: all }),
      getLocalModelStatus: async (id: string) => getLocalModelStatus(id),
      search: engine.search.bind(engine), rerankSettings, warn: vi.fn(),
    } as unknown as KnowledgeService
    const ask = async (id: string) => {
      const result = await buildAutoRetrieveMessage(service, { id, inject() {} }, query)
      const text = result?.message.content[0].text
      expect(text).toContain('c-literal')
      expect(text).not.toContain('c-semantic')
    }
    await ask('first')
    expect(worker.messages[1]).toMatchObject({ operation: 'embed', warmOnly: true })
    worker.hold = true
    const pending = embedTexts('local', '', model, '', ['foreground'])
    await ask('second')
    worker.hold = false
    worker.resume!()
    await pending
    expect(worker.messages).toHaveLength(3)
    expect(rerankSettings).not.toHaveBeenCalled()
  })

  it('rejects remote, mixed and non-hybrid scopes before embedding', async () => {
    const { overrides, search } = await fixture()
    const worker = await prime()
    for (const [id, changes] of [
      ['', { embeddingProvider: 'openai' }],
      ['south', { embeddingProvider: 'ollama' }],
      ['south', { embeddingModel: 'another' }],
      ['south', { embeddingApiKey: 'different' }],
      ['south', { searchMode: 'auto' }],
    ] as const) {
      overrides.clear()
      overrides.set(id, changes)
      await expect(search({ baseIds: ['north', 'south'] })).rejects.toThrow(/invocation scope changed/)
    }
    overrides.clear()
    await expect(search({ mode: 'vector' })).rejects.toThrow(/invocation scope changed/)
    expect(worker.messages).toHaveLength(1)
  })

  it('checks the live invocation selection before IPC and after the final scan', async () => {
    const { store, db, search } = await fixture()
    const worker = await prime()
    for (const enabledBaseIds of [null, ['south']]) {
      await store.setInvocationSettings({ enabledBaseIds })
      await expect(search()).rejects.toThrow(/invocation scope changed/)
    }
    expect(worker.messages).toHaveLength(1)
    await store.setInvocationSettings({ enabledBaseIds: ['north'] })
    const lexical = db.lexical.bind(db)
    vi.spyOn(db, 'lexical').mockImplementationOnce(async (...args) => {
      const result = await lexical(...args)
      await store.setInvocationSettings({ enabled: false })
      return result
    })
    await expect(search()).rejects.toThrow(/invocation scope changed/)
    expect(worker.messages).toHaveLength(2)
  })

  it.each([false, true])('rejects changes during embedding before any SQLite reads (batch=%s)', async batch => {
    const { store, db, search, overrides } = await fixture()
    const worker = await prime()
    worker.hold = true
    const scan = vi.spyOn(db, 'vectorMany')
    const lexical = vi.spyOn(db, 'lexical')
    const pending = search(batch ? { queries: ['approval'] } : {})
    if (batch) overrides.set('north', { embeddingProvider: 'openai' })
    else await store.setInvocationSettings({ enabledBaseIds: ['south'] })
    worker.resume!()
    await expect(pending).rejects.toThrow(/invocation scope changed/)
    expect(scan).not.toHaveBeenCalled()
    expect(lexical).not.toHaveBeenCalled()
  })

  it('detaches an aborted caller, leaves the worker busy until its late reply, and then reuses it', async () => {
    const { search } = await fixture()
    const worker = await prime()
    const reason = new Error('cancelled')
    await expect(search({}, AbortSignal.abort(reason))).rejects.toBe(reason)
    expect(worker.messages).toHaveLength(1)
    const controller = new AbortController()
    worker.hold = true
    const pending = search({}, controller.signal)
    controller.abort(reason)
    await expect(pending).rejects.toBe(reason)
    expect(await embedWarmLocal(model, [query])).toBeUndefined()
    expect(worker.messages).toHaveLength(2)
    worker.hold = false
    worker.resume!()
    expect((await search()).mode).toBe('hybrid')
    expect(worker.connected).toBe(true)
    expect(processes).toHaveLength(1)
  })

  it('keeps a stale-residency miss nonfatal and never retries a failed warm inference', async () => {
    const worker = await prime()
    worker.failure = 'not_loaded'
    expect(await embedWarmLocal(model, [query])).toBeUndefined()
    expect(worker.connected).toBe(true)
    worker.failure = 'runtime_error'
    expect(await embedWarmLocal(model, [query])).toBeUndefined()
    expect(worker.connected).toBe(false)
    expect(worker.messages).toHaveLength(3)
    expect(processes).toHaveLength(1)
  })
})
