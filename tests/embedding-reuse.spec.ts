import { cpuCache } from './helpers/cpu-cache.js'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { hashEmbeddingText } from '../src/knowledge/chunkdb.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeService as KnowledgeServiceType } from '../src/knowledge/index.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Store } from '../src/knowledge/store.js'
import type { EmbeddingProvider } from '../src/knowledge/types.js'

// Replace the embedding module with a deterministic stub so we can count how
// often the API would actually be called (the reuse path must not call it).
vi.mock('../src/knowledge/embed.js', () => ({
  DEFAULT_LOCAL_MODEL: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
  embedTexts: vi.fn(async (_provider: EmbeddingProvider, _baseUrl: string, _model: string, _apiKey: string, texts: readonly string[]) =>
    texts.map(text => {
      // Deterministic 4-dim vector from the text hash — same text → same vector.
      const hex = hashEmbeddingText(text)
      const parts = [0, 1, 2, 3].map(i => (parseInt(hex.slice(i * 2, i * 2 + 2), 16) ?? 0) / 255 + 0.1)
      const norm = Math.sqrt(parts.reduce((sum, v) => sum + v * v, 0))
      return parts.map(v => v / norm)
    }),
  ),
  getLocalModelStatus: vi.fn(() => ({ model: '', status: 'idle', progress: 0, message: '' })),
  markLocalModelError: vi.fn(),
  disposeLocalModelWorker: vi.fn(async () => {}),
  isLocalModelDownloaded: vi.fn(async () => false),
  loadLocalModel: vi.fn(async () => {}),
  removeLocalModel: vi.fn(async () => {}),
  cancelLocalModel: vi.fn(async () => {}),
  setLocalModelCacheDir: vi.fn(),
  localModelCacheDir: vi.fn(() => '/fixture'),
  hasActiveLocalModelDownload: vi.fn(() => false),
  setHfEndpoint: vi.fn(),
  setLocalWorkerIdleTimeoutMs: vi.fn(),
  setLocalEmbedOverride: vi.fn(),
  applyGlobalProxy: vi.fn(),
}))

import { localModelCacheDir } from '../src/knowledge/embed.js'
import { modelArtifactFingerprint } from '../src/knowledge/model-fingerprint.js'
import { embedTexts } from '../src/knowledge/embed.js'

const embedTextsMock = vi.mocked(embedTexts)
const normalEmbedding = embedTextsMock.getMockImplementation()!

const DEFAULT_CONFIG: Config = {
  embeddingProvider: 'none',
  embeddingBaseUrl: '',
  embeddingModel: '',
  embeddingApiKey: '',
  rerankModel: '',
  rerankBaseUrl: '',
  rerankApiKey: '',
  localRerankTimeoutMs: 60000,
  smartChunk: true,
  chunkSeparator: '\n\n',
  chunkSize: 800,
  chunkOverlap: 100,
  topK: 6,
  searchMode: 'auto',
  similarityThreshold: 0,
  mmrDiversity: 0,
  rrfVectorWeight: 1,
  embeddingBatchSize: 32,
  siblingChunks: 1,
  localModelCacheDir: '',
  hfEndpoint: '',
  chunkStorePath: '',
  documentProcessorProvider: 'builtin',
  mineruApiKey: '',
  mineruApiHost: '',
  semanticChunk: false,
  semanticChunkThreshold: 0.75,
  chunkTokenLimit: 0,
  conflictStrategy: 'rename',
  urlRefreshHours: 0,
  imageCaptionProvider: 'off',
  imageCaptionModel: '',
  imageCaptionBaseUrl: '',
  imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true,
  autoRetrieve: true,
  autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

function fakeWebServer() {
  const routes: unknown[] = []
  return {
    routes,
    register(route: unknown) {
      routes.push(route)
      return () => {}
    },
  }
}

async function mountService(): Promise<KnowledgeServiceType> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, localModelCacheDir: await cpuCache('test/embedding', 'test/limited', 'test/oom', 'test/unavailable') })
  return ctx.get('knowledge') as unknown as KnowledgeServiceType
}

describe('embedding hash reuse (Cherry decision A4)', () => {
  it.each(['openai', 'ollama'] as const)('rejects a blank %s model without disabling inherited or local defaults', async embeddingProvider => {
    const service = await mountService()
    const remote = { embeddingProvider, embeddingBaseUrl: 'http://example.test', embeddingModel: '  ' }
    await expect(service.setConfig(remote)).rejects.toMatchObject({ code: 'invalid_request' })
    expect(service.getConfig().embeddingProvider).toBe('none')
    await expect(service.createBase({ name: 'invalid', config: remote })).rejects.toMatchObject({ code: 'invalid_request' })
    await service.setConfig({ ...remote, embeddingModel: 'inherited' })
    const base = await service.createBase({ name: 'valid', config: { ...remote, embeddingModel: 'override' } })
    await service.renameBase(base.id, { config: { embeddingModel: '' } })
    expect(service.getConfigFor(base.id).embeddingModel).toBe('inherited')
    const local = await service.createBase({ name: 'local default', config: { embeddingProvider: 'local', embeddingModel: '' } })
    expect(service.getConfigFor(local.id).embeddingProvider).toBe('local')
  })

  it('explains a parked main-only query without diagnosing the CPU model cache', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'parked' })
    await service.addTextDocument({ baseId: base.id, title: 'sample', content: 'matched' })
    const warnings: string[] = []
    const engine = new KnowledgeSearch(() => (service as unknown as { store: Store }).store,
      id => ({ ...service.getConfigFor(id), embeddingProvider: 'local' }), message => warnings.push(message),
      () => ({ identity: 'accelerator', settings: '', unchanged: () => true, embed: async () => [] }))
    vi.mocked(embedTexts).mockRejectedValueOnce(Object.assign(new Error('parked'), { code: 'main_gpu_parked' }))
    const result = await engine.search({ baseId: base.id, query: 'matched', mode: 'hybrid' })
    expect(result.hits).toHaveLength(1)
    expect(warnings.join(' ')).toContain('main GPU to resume')
    expect(warnings.join(' ')).not.toMatch(/download|restart/i)
  })

  it.each([false, true])('rejects a replacement encoder after grouping, including cached queries (%s)', async cached => {
    const service = await mountService()
    const bases = await Promise.all(['one', 'two'].map(name => service.createBase({ name })))
    for (const base of bases) await service.addTextDocument({ baseId: base.id, title: base.name, content: 'matched' })
    const [first, second] = bases.map(row => row.id)
    const store = (service as unknown as { store: Store }).store
    let identity = 'replacement'
    const warnings: string[] = []
    const engine = new KnowledgeSearch(() => store, id => ({
      ...service.getConfigFor(id), embeddingProvider: 'local', embeddingModel: id === second ? 'test/limited' : 'test/embedding',
    }), message => warnings.push(message), config => ({
      identity: config.embeddingModel === 'test/limited' ? 'stable' : identity, settings: '',
      unchanged: () => true, embed: async () => [],
    }), undefined, async config => {
      if (config.embeddingModel === 'test/limited') identity = 'replacement'
    })
    const query = 'matched'
    if (cached) await engine.search({ baseId: first, query, mode: 'hybrid' })
    identity = 'original'
    vi.mocked(embedTexts).mockClear()
    await engine.search({ baseIds: [first!, second!], query, mode: 'hybrid' })
    expect(vi.mocked(embedTexts).mock.calls.map(call => call[2])).toEqual(['test/limited'])
    expect(warnings.join(' ')).toMatch(/changed/i)
  })

  it('prepares both local routes after a cache restore in either base order', async () => {
    const service = await mountService()
    const a = await service.createBase({ name: 'accelerator' })
    const b = await service.createBase({ name: 'CPU fallback' })
    for (const base of [a, b]) await service.addTextDocument({ baseId: base.id, title: base.name, content: 'cache restore' })
    const store = (service as unknown as { store: Store }).store
    for (const baseIds of [[a.id, b.id], [b.id, a.id]]) {
      const prepared = new Set<string>()
      const engine = new KnowledgeSearch(() => store, id => ({
        ...service.getConfigFor(id), embeddingProvider: 'local', embeddingModel: 'test/embedding',
        localEmbeddingDevice: 'auto', localEmbeddingLanes: id === b.id ? 'cpu:1' : 'gpu.1,cpu:1',
      }), () => {}, undefined, undefined, async config => { prepared.add(config.localEmbeddingLanes!) })
      await engine.search({ baseIds, query: 'cache restore', mode: 'vector', filter: { docIds: [] } })
      expect(prepared.size).toBe(0)
      await engine.search({ baseIds, query: 'cache restore', mode: 'vector' })
      expect(prepared).toEqual(new Set(['cpu:1', 'gpu.1,cpu:1']))
    }
  })

  it('shares query embeddings across library policies and checks thresholds per library', async () => {
    const service = await mountService()
    const create = async (name: string, searchMode: 'auto' | 'vector', similarityThreshold: number) => {
      const base = await service.createBase({ name, config: {
        searchMode, similarityThreshold, embeddingProvider: 'openai', embeddingModel: 'shared', embeddingBaseUrl: 'https://same.invalid/v1',
      } })
      await service.addTextDocument({ baseId: base.id, title: 'same', content: 'quarterly report' })
      return base.id
    }
    const a = await create('Automatic', 'auto', 0)
    const b = await create('Vector', 'vector', 0)
    const c = await create('Strict', 'vector', 1)
    embedTextsMock.mockClear()
    const result = await service.search({ query: 'quarterly', baseIds: [a, b, c] })
    expect(new Set(result.hits.map(hit => hit.baseId))).toEqual(new Set([a, b]))
    expect(embedTextsMock).toHaveBeenCalledTimes(1)
    const all = await service.search({ query: 'quarterly', baseIds: [a, b, c], threshold: 0 })
    expect(new Set(all.hits.map(hit => hit.baseId))).toEqual(new Set([a, b, c]))
    expect(embedTextsMock).toHaveBeenCalledTimes(1)
  })

  it('isolates equal-width remote encoders by endpoint for checkpoint reuse and multi-base queries', async () => {
    const service = await mountService()
    const create = (url: string) => service.createBase({ name: url, config: {
      embeddingProvider: 'openai', embeddingModel: 'same-name', embeddingBaseUrl: url,
    } })
    const first = await create('https://first.invalid/v1')
    const second = await create('https://second.invalid/v1')
    const add = (baseId: string) => service.addTextDocument({ baseId, title: 'same', content: 'identical bytes' })
    const a = await add(first.id)
    embedTextsMock.mockClear()
    const b = await add(second.id)
    expect(embedTextsMock).toHaveBeenCalledTimes(1)
    expect(service.listChunks(a.id)[0]?.embeddingModel).not.toBe(service.listChunks(b.id)[0]?.embeddingModel)
    await expect(service.renameBase(first.id, { config: { embeddingBaseUrl: 'https://second.invalid/v1' } })).rejects.toThrow()
    embedTextsMock.mockClear()
    const single = await service.search({ query: 'only first', baseIds: [first.id], mode: 'vector' })
    expect(single.hits.map(hit => hit.docId)).toEqual([a.id])
    expect(embedTextsMock.mock.calls[0]?.[1]).toBe('https://first.invalid/v1')
    embedTextsMock.mockClear()
    const both = await service.search({ query: 'both encoders', baseIds: [first.id, second.id], mode: 'vector' })
    expect(new Set(both.hits.map(hit => hit.docId))).toEqual(new Set([a.id, b.id]))
    expect(embedTextsMock.mock.calls.map(call => call[1]).sort()).toEqual(['https://first.invalid/v1', 'https://second.invalid/v1'])
    expect(both.hits.map(hit => hit.score)).toEqual([1, 1])
    const variants = await service.search({
      query: 'both encoders', queries: ['another phrasing'], baseIds: [first.id, second.id], mode: 'vector',
    })
    expect(variants.hits.map(hit => hit.score)).toEqual([1, 1])
    const words = await service.createBase({ name: 'no encoder', config: { embeddingProvider: 'none' } })
    await add(words.id)
    for (const mode of ['hybrid', 'vector'] as const) {
      const mixed = await service.search({ query: 'identical bytes', baseIds: [first.id, words.id], mode })
      expect(mixed.retrieval?.vector).toMatchObject({ succeeded: true, errorCode: 'embedding_unconfigured' })
      embedTextsMock.mockRejectedValueOnce(new Error('provider offline'))
      const degraded = await service.search({ query: 'identical ' + mode, baseIds: [first.id, second.id], mode })
      expect(degraded.retrieval?.vector).toMatchObject({ succeeded: true, errorCode: 'embedding_unavailable' })
    }
  })

  it.each([false, true])('rebuilds markup-only documents without embedding discarded text (semantic=%s)', async semanticChunk => {
    const service = await mountService()
    const base = await service.createBase({ name: 'markup', config: {
      embeddingProvider: 'openai', embeddingModel: 'test', embeddingBaseUrl: 'http://x', semanticChunk,
      chunkSeparator: semanticChunk ? '||' : '\n\n',
    } })
    embedTextsMock.mockClear()
    const content = semanticChunk ? '---||***' : '---\n\n***'
    const doc = await service.addTextDocument({ baseId: base.id, title: 'rules', content })
    expect(doc).toMatchObject({ rawText: content, chunkCount: 0 })

    // Reproduce a generation stored by 0.5.3, including its obsolete vector.
    const store = (service as unknown as { store: Store }).store
    expect(await store.recoverInterruptedImports(Date.now() + 1)).toEqual({ removed: 0, resume: [] })
    await store.commitDocumentGeneration({ ...doc, chunkCount: 1 }, [
      { id: 'old-rule', docId: doc.id, baseId: base.id, index: 0, text: '---', embedding: [1, 0] },
    ])
    expect(service.stats(base.id)).toMatchObject({ staleEmbeddings: true, staleChunkCount: 1 })
    const rebuilt = await service.reindexDocument(doc.id)
    expect(rebuilt).toMatchObject({ rawText: content, chunkCount: 0 })
    expect(service.listChunks(doc.id)).toEqual([])
    expect(service.listDocuments(base.id)[0]).toMatchObject({ status: 'completed', embedded: false })
    expect(await store.recoverInterruptedImports(Date.now() + 1)).toEqual({ removed: 0, resume: [] })
    expect(embedTextsMock).not.toHaveBeenCalled()
  })

  it.each([[false, 1], [true, 1], [false, 32], [true, 32]] as const)('applies the local batch policy to semanticChunk=%s, size=%s', async (semanticChunk, batchSize) => {
    embedTextsMock.mockClear()
    const service = await mountService()
    const base = await service.createBase({ name: 'batch limit', config: {
      embeddingProvider: 'local', embeddingModel: 'test/embedding', embeddingBatchSize: batchSize,
      semanticChunk, chunkSize: 64, smartChunk: false,
    } })
    const content = Array.from({ length: 24 }, (_, index) => `Paragraph ${index}: ${'research evidence '.repeat(15)}`).join('\n\n')
    const doc = await service.addTextDocument({ baseId: base.id, title: 'batch note', content })
    expect(doc.embeddingError).toBeUndefined()
    expect(embedTextsMock.mock.calls.length).toBeGreaterThan(1)
    expect(embedTextsMock.mock.calls.every(call => call[4].length <= Math.min(batchSize, 8))).toBe(true)
  })

  it('allows identical CPU model bytes at a new cache root and blocks changed same-width weights', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'pinned CPU encoder', config: { embeddingProvider: 'local', embeddingModel: 'test/embedding' } })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'pinned', content: 'native model identity' })
    const original = service.listChunks(doc.id)[0]!.embeddingModel
    expect(original).toMatch(/^local:test\/embedding@[a-f0-9]{64}$/)
    const identical = await cpuCache('test/embedding')
    await service.setConfig({ localModelCacheDir: identical })
    expect(service.stats(base.id).staleEmbeddings).not.toBe(true)
    const changed = await cpuCache('test/embedding')
    await writeFile(join(changed, 'test/embedding/onnx/model_quantized.onnx'), 'changed weights')
    await expect(service.setConfig({ localModelCacheDir: changed })).rejects.toThrow(/differs from published vectors/)
    expect(service.getConfig().localModelCacheDir).toBe(identical)
    expect(service.listChunks(doc.id)[0]!.embeddingModel).toBe(original)
  })

  it('keeps published CPU vectors usable when migration would omit a fingerprinted artifact', async () => {
    const service = await mountService()
    const from = service.getConfig().localModelCacheDir
    const target = await cpuCache()
    const root = join(from, 'test/embedding')
    const extra = join(root, 'private.txt')
    const marker = '.dsh-embedding-ready.json'
    await writeFile(extra, 'unrelated')
    await writeFile(join(root, marker), JSON.stringify(await modelArtifactFingerprint(root, marker)))
    const base = await service.createBase({ name: 'migration', config: { embeddingProvider: 'local', embeddingModel: 'test/embedding' } })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'pinned', content: 'published identity' })
    expect(service.listChunks(doc.id)[0]!.embeddingModel).toMatch(/^local:test\/embedding@/)
    await utimes(extra, 1, 1)
    vi.mocked(localModelCacheDir).mockReturnValue(from)
    try {
      await expect(service.migrateLocalModels(target)).rejects.toThrow(/differs from published vectors/)
      expect(service.getConfig().localModelCacheDir).toBe(from)
      expect(await readFile(join(root, 'onnx/model_quantized.onnx'), 'utf8')).toBe('fixture weights')
      await expect(readFile(join(target, 'test/embedding/config.json'))).rejects.toMatchObject({ code: 'ENOENT' })
      expect(service.stats(base.id).staleEmbeddings).not.toBe(true)
    } finally {
      vi.mocked(localModelCacheDir).mockReturnValue('/fixture')
    }
  })

  it('learns a smaller local batch after OOM and does not repeat oversized batches on the next document', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'memory limit', config: {
      embeddingProvider: 'local', embeddingModel: 'test/limited', embeddingBatchSize: 32,
      chunkSize: 64, smartChunk: false,
    } })
    embedTextsMock.mockClear()
    embedTextsMock.mockImplementation(async (...args) => {
      if (args[4].length > 2) throw new Error('runtime_error: failed to allocate memory')
      return normalEmbedding(...args)
    })
    onTestFinished(() => { embedTextsMock.mockImplementation(normalEmbedding) })
    const first = await service.addTextDocument({ baseId: base.id, title: 'first', content: 'first research sample '.repeat(150) })
    expect(first.embeddingError).toBeUndefined()
    expect(embedTextsMock.mock.calls.slice(0, 3).map(call => call[4].length)).toEqual([8, 4, 2])
    embedTextsMock.mockClear()
    const second = await service.addTextDocument({ baseId: base.id, title: 'second', content: 'second unrelated sample '.repeat(150) })
    expect(second.embeddingError).toBeUndefined()
    expect(embedTextsMock.mock.calls.every(call => call[4].length <= 2)).toBe(true)
  })

  it.each(['missing', 'empty', 'vocab-only', 'metadata-only', 'unrelated-onnx'])('reports an incomplete local cache (%s) even alongside a healthy remote encoder', async damage => {
    const service = await mountService()
    const local = await service.createBase({ name: 'local', config: { embeddingProvider: 'local', embeddingModel: 'test/unavailable' } })
    const remote = await service.createBase({ name: 'remote', config: { embeddingProvider: 'openai', embeddingModel: 'active', embeddingBaseUrl: 'http://x' } })
    const first = await service.addTextDocument({ baseId: local.id, title: local.name, content: 'mountain ridge' })
    const second = await service.addTextDocument({ baseId: remote.id, title: remote.name, content: 'mountain ridge' })
    const root = join(service.getConfig().localModelCacheDir!, 'test/unavailable')
    const weights = join(root, 'onnx/model_quantized.onnx')
    if (damage === 'missing') await rm(weights)
    else if (damage === 'empty') await writeFile(weights, '')
    else if (damage === 'unrelated-onnx') {
      await rm(weights)
      await writeFile(join(root, 'onnx/other.onnx'), 'unrelated')
    } else {
      await rm(join(root, 'tokenizer.json'))
      if (damage === 'vocab-only') await writeFile(join(root, 'vocab.json'), '{}')
    }
    for (const filter of [{ docIds: [] }, { sourceTypes: [] }, { titleIncludes: 'absent' }, { excludeDocIds: [first.id] }]) {
      const empty = await service.search({ query: 'mountain', baseId: local.id, mode: 'vector', filter })
      expect(empty.retrieval?.vector.attempted).toBe(false)
      expect(empty.retrieval?.vector.errorCode).toBeUndefined()
    }
    const filtered = await service.search({ query: 'mountain', baseIds: [local.id, remote.id], mode: 'hybrid',
      threshold: 0, filter: { docIds: [second.id] } })
    expect(filtered.hits.map(hit => hit.baseId)).toEqual([remote.id])
    expect(filtered.retrieval?.vector.errorCode).toBeUndefined()
    const vector = await service.search({ query: 'mountain', baseId: local.id, mode: 'vector' })
    expect(vector.hits).toHaveLength(0)
    expect(vector.retrieval?.vector).toMatchObject({ attempted: true, succeeded: false, errorCode: 'embedding_unavailable' })
    const hybrid = await service.search({ query: 'mountain', baseIds: [local.id, remote.id], threshold: 0, mode: 'hybrid' })
    expect(new Set(hybrid.hits.map(hit => hit.baseId))).toEqual(new Set([local.id, remote.id]))
    expect(hybrid.retrieval?.vector).toMatchObject({ succeeded: true, errorCode: 'embedding_unavailable' })
    const words = await service.search({ query: 'mountain', baseId: local.id, mode: 'lexical' })
    expect(words.retrieval?.vector.errorCode).toBeUndefined()
  })

  it('preserves lexical and healthy remote matches when a local model becomes unavailable', async () => {
    const service = await mountService()
    const local = await service.createBase({ name: 'local', config: { embeddingProvider: 'local', embeddingModel: 'test/unavailable' } })
    const remote = await service.createBase({ name: 'remote', config: { embeddingProvider: 'openai', embeddingModel: 'active', embeddingBaseUrl: 'http://x' } })
    for (const base of [local, remote]) await service.addTextDocument({ baseId: base.id, title: base.name, content: 'mountain ridge' })
    embedTextsMock.mockImplementation(async (...args) => {
      if (args[0] === 'local') throw new Error('local worker stopped')
      return normalEmbedding(...args)
    })
    onTestFinished(() => { embedTextsMock.mockImplementation(normalEmbedding) })
    const result = await service.search({ query: 'mountain', baseIds: [local.id, remote.id], threshold: 0, mode: 'hybrid' })
    expect(new Set(result.hits.map(hit => hit.baseId))).toEqual(new Set([local.id, remote.id]))
    const vector = await service.search({ query: 'mountain', baseId: local.id, mode: 'vector' })
    expect(vector.hits).toHaveLength(0)
    expect(vector.retrieval).toMatchObject({ effectiveMode: 'vector', lexical: { attempted: false, succeeded: false },
      vector: { succeeded: false, errorCode: 'embedding_unavailable' } })
  })

  it.each([0, Number.MAX_VALUE])('discards a local query with invalid norm (%s) before caching or scoring', async value => {
    const service = await mountService()
    const base = await service.createBase({ name: 'invalid query', config: { embeddingProvider: 'local', embeddingModel: 'test/embedding' } })
    for (const text of ['mountain ridge', 'ocean waves']) {
      await service.addTextDocument({ baseId: base.id, title: text, content: text })
    }
    const request = { query: 'mountain', baseId: base.id, threshold: 0 }
    embedTextsMock.mockClear()
    for (let attempt = 0; attempt < 2; attempt++) embedTextsMock.mockResolvedValueOnce([[value, value, value, value]])
    const vector = await service.search({ ...request, mode: 'vector' })
    expect(vector.hits).toEqual([])
    expect(vector.retrieval?.vector).toMatchObject({ succeeded: false, errorCode: 'embedding_unavailable' })
    const hybrid = await service.search({ ...request, mode: 'hybrid' })
    expect(hybrid.hits.map(hit => service.getDocument(hit.docId).title)).toEqual(['mountain ridge'])
    expect(hybrid.retrieval?.vector.succeeded).toBe(false)
    const retry = await service.search({ ...request, mode: 'vector' })
    expect(retry.retrieval?.vector.succeeded).toBe(true)
    expect(embedTextsMock).toHaveBeenCalledTimes(3)
  })

  it('rejects a remote width change before a cached rebuild can publish', async () => {
    const service = await mountService()
    const config = { embeddingProvider: 'openai' as const, embeddingBaseUrl: 'http://x', embeddingModel: 'resize' }
    const base = await service.createBase({ name: 'dimensions', config })
    await service.addTextDocument({ baseId: base.id, title: 'one', content: 'first body' })
    embedTextsMock.mockResolvedValueOnce([[1, 0]]).mockResolvedValueOnce([[1, 0]])
    await expect(service.probeEmbeddingDimensions({ baseId: base.id })).rejects.toThrow(/dimension 2 does not match 4/)
    await expect(service.restoreBase(base.id, 'invalid copy', config)).rejects.toThrow(/dimension 2 does not match 4/)
    expect(service.listBases().some(b => b.name === 'invalid copy')).toBe(false)
    expect((await service.restoreBase(base.id, 'correct copy', config)).name).toBe('correct copy')
  })

  it('never reports an upload cancelled during embedding as complete', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'cancel', config: {
      embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'remote',
    } })
    let id = ''
    embedTextsMock.mockImplementationOnce(async () => {
      id = service.indexingStatus().find(s => s.baseId === base.id)!.docId
      await service.cancelProcessing(id)
      return [[1, 0]]
    })
    await expect(service.addTextDocument({ baseId: base.id, title: 'new', content: 'new text' })).rejects.toBeDefined()
    await service.waitForIdle()
    expect((service as unknown as { store: Store }).store.getDocument(id)?.errorCode).toBe('interrupted')
    expect(service.indexingStatus().some(row => row.docId === id && row.status === 'completed')).toBe(false)
  })

  it('checks encoder width even for a new document with no overlapping chunks', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'dimensions', config: {
      embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'resize',
    } })
    await service.addTextDocument({ baseId, title: 'one', content: 'first body' })
    embedTextsMock.mockResolvedValueOnce([[1, 0]])
    const next = await service.addTextDocument({ baseId, title: 'two', content: 'unrelated body' })
    expect(next.errorCode).toBe('dimension_mismatch')
    expect(service.listChunks(next.id)[0]?.embedding).toBeUndefined()
  })

  it('retires the last width and cached query when a replacement encoder has different dimensions', async () => {
    const service = await mountService()
    const config = { embeddingProvider: 'openai' as const, embeddingBaseUrl: 'http://x', embeddingModel: 'resize' }
    const first = await service.createBase({ name: 'old', config })
    await service.addTextDocument({ baseId: first.id, title: 'one', content: 'ridge' })
    const query = { query: 'ridge', mode: 'vector' as const, threshold: 0 }
    await service.search({ ...query, baseId: first.id })
    await service.deleteBase(first.id)
    const next = await service.createBase({ name: 'new', config })
    embedTextsMock.mockResolvedValueOnce([[1, 0]]).mockResolvedValueOnce([[1, 0]])
    const doc = await service.addTextDocument({ baseId: next.id, title: 'two', content: 'ridge' })
    expect(doc.errorCode).toBeUndefined()
    expect((await service.search({ ...query, baseId: next.id })).hits[0]?.docId).toBe(doc.id)
  })

  it.each([1, 2])('rejects mismatched widths with no partial vectors for batch size %i', async batchSize => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'partial', config: {
      embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'resize',
      embeddingBatchSize: batchSize, chunkSize: 128, chunkOverlap: 0,
    } })
    if (batchSize === 1) embedTextsMock.mockResolvedValueOnce([[1, 0]]).mockResolvedValueOnce([[1, 0, 0]])
    else embedTextsMock.mockResolvedValueOnce([[1, 0], [1, 0, 0]])
    const doc = await service.addTextDocument({ baseId, title: 'article', content: 'one '.repeat(400) + '\n\n' + 'two '.repeat(400) })
    expect(doc.chunkCount).toBeGreaterThan(1)
    expect(doc.errorCode).toBe('dimension_mismatch')
    expect(service.indexingStatus().find(entry => entry.docId === doc.id && entry.status === 'failed'))
      .toMatchObject({ phase: 'embedding', error: { code: 'dimension_mismatch' } })
    expect(service.listChunks(doc.id).every(c => !c.embedding && !c.embeddingModel)).toBe(true)
    expect((await service.search({ query: 'one', mode: 'vector', threshold: 0, baseId })).hits).toEqual([])
  })

  it('uses segment means only for boundaries and embeds the final semantic context', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'semantic', config: {
      embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'semantic', semanticChunk: true,
    } })
    embedTextsMock.mockClear()
    await service.addTextDocument({ baseId, title: 'Distinct title', content: 'A paragraph of evidence.\n\nSecond paragraph.' })
    expect(embedTextsMock.mock.calls.flatMap(call => call[4]).some(text => text.includes('Distinct title'))).toBe(true)
  })

  it('rebuilds identical bound leaves under new chunk settings on a full reindex', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-rebuild-'))
    onTestFinished(() => rm(path, { recursive: true, force: true }))
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'tree', config: { chunkSize: 800, chunkOverlap: 0 } })
    await writeFile(join(path, 'note.md'), 'longer article about geography '.repeat(200))
    const first = await service.importDirectoryTree(baseId, path)
    const leaf = service.listDocuments(baseId).find(doc => doc.fileName === 'note.md')!
    await service.renameBase(baseId, { config: { chunkSize: 100 } })
    const sync = (await service.reindexDocument(first.sourceId)).sync!
    expect(sync.items).toEqual([
      expect.objectContaining({ documentId: first.sourceId, action: 'unchanged' }),
      expect.objectContaining({ documentId: leaf.id, action: 'unchanged' }),
    ])
    const { jobId } = await service.startReindexBase(baseId)
    await vi.waitFor(() => expect(service.reindexJobStatus(jobId)?.done).toBe(true))
    expect(service.reindexJobStatus(jobId)?.errors).toEqual([])
    expect(service.getDocument(leaf.id).chunkCount).toBeGreaterThan(leaf.chunkCount)
  })

  it('reports newly imported files with failed embeddings as partial sync and retries unchanged bytes', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-embedding-sync-'))
    onTestFinished(() => rm(path, { recursive: true, force: true }))
    const service = await mountService()
    const base = await service.createBase({ name: 'published wiki', config: {
      embeddingProvider: 'local', embeddingModel: 'test/oom', embeddingBatchSize: 1,
    } })
    await writeFile(join(path, 'note.md'), 'Research evidence with $E=mc^2$.')
    embedTextsMock.mockImplementation(async () => { throw new Error('out of memory') })
    onTestFinished(() => { embedTextsMock.mockImplementation(normalEmbedding) })
    const first = await service.importDirectoryTree(base.id, path)
    expect(first.sync).toMatchObject({ status: 'partial', failed: 1 })
    expect(first.sync.items.find(item => item.kind === 'file')).toMatchObject({ action: 'failed', error: { code: 'embedding_provider' } })
    expect(service.getDocument(first.sourceId).lastDirectorySync).toMatchObject({ status: 'partial', failed: 1 })
    embedTextsMock.mockImplementation(normalEmbedding)
    const retried = await service.reindexDocument(first.sourceId)
    expect(retried.sync).toMatchObject({ status: 'synced', updated: 1, failed: 0 })
    expect(service.listDocuments(base.id).find(doc => doc.fileName === 'note.md')).toMatchObject({ embedded: true })
  })

  it('keeps the inherited encoder stable between documents of an unpublished rebuild', async () => {
    const service = await mountService()
    const source = await service.createBase({ name: 'lexical', config: { embeddingProvider: 'none' } })
    for (const title of ['first', 'second']) {
      await service.addTextDocument({ baseId: source.id, title, content: `${title} source text` })
    }
    await service.waitForIdle()
    await service.setConfig({ embeddingModel: 'm1', embeddingBaseUrl: 'http://x', embeddingApiKey: 'k' })
    const internal = service as unknown as { rebuildText(doc: unknown): Promise<string> }
    const read = internal.rebuildText.bind(service)
    let copies = 0
    const spy = vi.spyOn(internal, 'rebuildText').mockImplementation(async doc => {
      if (++copies === 2) {
        await expect(service.setConfig({ embeddingModel: 'm2' })).rejects.toThrow(/rebuild/)
      }
      return read(doc)
    })
    const copy = await service.restoreBase(source.id, 'copy', { embeddingProvider: 'openai' })
    spy.mockRestore()
    expect(copies).toBe(2)
    const chunks = service.listDocuments(copy.id).flatMap(doc => service.listChunks(doc.id))
    expect(chunks).toHaveLength(2)
    for (const chunk of chunks) expect(chunk.embeddingModel).toMatch(/^openai:m1@/)
    await service.deleteBase(copy.id)
    await service.setConfig({ embeddingModel: 'm2' })
  })

  it('reindexes without re-embedding unchanged chunk text', async () => {
    embedTextsMock.mockClear()
    const service = await mountService()
    const base = await service.createBase({
      name: 'reuse',
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm1', embeddingApiKey: 'k' },
    })
    // Long enough that the 800-token and 300-token budgets slice differently
    // (≈4600 latin chars ≈ 1150 tokens: 800t → 3 chunks, 300t → 5 chunks).
    const content = 'word '.repeat(200) + '\n\n' + 'another paragraph '.repeat(200)
    const doc = await service.addTextDocument({ baseId: base.id, title: 't', content })
    const firstCalls = embedTextsMock.mock.calls.length
    expect(firstCalls).toBeGreaterThan(0)

    // Reindex with identical content: every chunk's search text hashes to a
    // stored vector, so the embedding API must not be called again.
    embedTextsMock.mockClear()
    await service.reindexDocument(doc.id)
    expect(embedTextsMock).not.toHaveBeenCalled()

    expect(service.indexingStatus().find(entry => entry.docId === doc.id)).toMatchObject({ status: 'completed', progress: 100 })

    // A chunk-size change re-embeds only the newly sliced chunks.
    embedTextsMock.mockClear()
    await service.renameBase(base.id, { config: { chunkSize: 300 } })
    await service.reindexDocument(doc.id)
    expect(embedTextsMock).toHaveBeenCalled()

    // A different embedding model invalidates every hash → full re-embed.
    // Direct switching on a non-empty base is refused (Cherry's restore route);
    // rebuilding with the new model is the sanctioned path.
    embedTextsMock.mockClear()
    await expect(service.renameBase(base.id, { config: { embeddingModel: 'm2' } }))
      .rejects.toThrow(/切换嵌入模型|rebuild/i)
    const rebuilt = await service.restoreBase(base.id, 'reuse-m2', {
      embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm2', embeddingApiKey: 'k',
    })
    const rebuiltDoc = service.listDocuments(rebuilt.id)[0]
    await service.reindexDocument(rebuiltDoc.id)
    const modelSwitchTexts = embedTextsMock.mock.calls.flatMap(call => call[4])
    expect(modelSwitchTexts.length).toBeGreaterThan(0)
    // The rebuilt base indexes with the new model key.
    const chunk = service.listChunks(rebuiltDoc.id)[0]
    expect(chunk.embeddingModel).toMatch(/^openai:m2@[\da-f]{64}$/)
  })

  it('enables a model on a BM25-only base in place (Cherry enable-in-place backfill)', async () => {
    embedTextsMock.mockClear()
    const service = await mountService()
    const base = await service.createBase({ name: 'enable-in-place' })
    await service.addTextDocument({ baseId: base.id, title: 'd', content: 'backfill content here' })
    await service.waitForIdle()
    // No model was configured → the change is allowed and backfills vectors.
    await service.renameBase(base.id, {
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm9', embeddingApiKey: 'k' },
    })
    await service.waitForIdle()
    expect(embedTextsMock).toHaveBeenCalled()
    const doc = service.listDocuments(base.id)[0]
    const chunk = service.listChunks(doc.id)[0]
    expect(chunk.embeddingModel).toMatch(/^openai:m9@[\da-f]{64}$/)
  })

  it('rejects paused backfill before persistence and embeds the stored leaves of an offline tree', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'offline tree' })
    const dir = await mkdtemp(join(tmpdir(), 'kb-backfill-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'article.md'), 'offline text')
    await service.importDirectoryTree(base.id, dir)
    const doc = service.listDocuments(base.id).find(row => row.sourceType === 'file')!
    const patch = { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm9' } as const
    await service.pauseAllProcessing()
    await expect(service.renameBase(base.id, { config: patch })).rejects.toMatchObject({ code: 'processing_paused' })
    await expect(service.setConfig(patch)).rejects.toMatchObject({ code: 'processing_paused' })
    expect(service.getConfigFor(base.id).embeddingProvider).toBe('none')
    await rm(dir, { recursive: true, force: true })
    await service.resumeAllProcessing()
    await service.renameBase(base.id, { config: patch })
    await service.waitForIdle()
    expect(service.listChunks(doc.id)[0]?.embeddingModel).toMatch(/^openai:m9@[\da-f]{64}$/)
  })

  it('reuses vectors across documents with identical chunk text', async () => {
    embedTextsMock.mockClear()
    const service = await mountService()
    const base = await service.createBase({
      name: 'cross',
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm1', embeddingApiKey: 'k' },
    })
    // The shared paragraph is its own block, so it slices into identical
    // chunks in both documents (same title → same context → same search text).
    // The prefixes stay above the short-block merge threshold so they do not
    // get folded into the shared paragraph.
    const shared = 'shared paragraph text '.repeat(60)
    const docA = await service.addTextDocument({ baseId: base.id, title: 'A', content: `AAA ${'a'.repeat(60)}\n\n${shared}` })
    expect(embedTextsMock).toHaveBeenCalled()

    // Doc B reuses A's vectors for the shared paragraph; only the 'BBB' block
    // is embedded.
    embedTextsMock.mockClear()
    const docB = await service.addTextDocument({ baseId: base.id, title: 'A', content: `BBB ${'b'.repeat(60)}\n\n${shared}` })
    expect(embedTextsMock).toHaveBeenCalled()
    const bTexts = embedTextsMock.mock.calls.flatMap(call => call[4])
    expect(bTexts.some(text => text.includes('shared paragraph'))).toBe(false)
    expect(bTexts.some(text => text.includes('BBB'))).toBe(true)

    // The reused chunks carry the same embedding model tag and vectors as A's.
    const chunksB = service.listChunks(docB.id)
    const chunksA = service.listChunks(docA.id)
    const sharedB = chunksB.find(c => c.text.includes('shared paragraph'))
    const sharedA = chunksA.find(c => c.text.includes('shared paragraph'))
    expect(sharedB?.embedding).toEqual(sharedA?.embedding)
    expect(sharedB?.embeddingModel).toMatch(/^openai:m1@[\da-f]{64}$/)
  })

  it('reuses across bases when the model matches', async () => {
    embedTextsMock.mockClear()
    const service = await mountService()
    const cfg = { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm1', embeddingApiKey: 'k' } as const
    const base1 = await service.createBase({ name: 'b1', config: cfg })
    const base2 = await service.createBase({ name: 'b2', config: cfg })
    const content = 'identical corpus text '.repeat(80)
    await service.addTextDocument({ baseId: base1.id, title: 'one', content })
    embedTextsMock.mockClear()
    await service.addTextDocument({ baseId: base2.id, title: 'one', content })
    // Everything already embedded in base1 → nothing re-embedded.
    expect(embedTextsMock).not.toHaveBeenCalled()
  })

  it('resumes a crashed mid-embedding document by re-embedding only missing batches', async () => {
    embedTextsMock.mockClear()
    const service = await mountService()
    const base = await service.createBase({
      name: 'resume',
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm1', embeddingApiKey: 'k', embeddingBatchSize: 1 },
    })
    // Enough text for several chunks (batchSize 1 → one API call per chunk).
    // Each paragraph stays above the short-block merge threshold.
    const content = ['alpha paragraph', 'beta paragraph', 'gamma paragraph', 'delta paragraph']
      .map(paragraph => `${paragraph} ${'x'.repeat(60)}`)
      .join('\n\n')
    await service.addTextDocument({ baseId: base.id, title: 'doc', content })
    const firstEmbeddings = embedTextsMock.mock.calls.flatMap(call => call[4])
    expect(firstEmbeddings.length).toBeGreaterThan(2)

    // Simulate a crash mid-embedding: keep the document record (rawText +
    // incomplete) and only the FIRST chunk batch on disk — as if the process
    // died after the first putChunkBatch. The remaining chunks are gone.
    const store = (service as unknown as { store: { getDocument(id: string): unknown; putDocument(d: unknown): Promise<void>; deleteChunks(docId: string): Promise<void>; listChunksByDoc(id: string): unknown[] } }).store
    const doc = store.getDocument('placeholder') // unused; fetch the real one below
    void doc
    const summary = service.listDocuments(base.id)[0]
    const fullChunks = service.listChunks(summary.id)
    const surviving = fullChunks.slice(0, 1)
    await store.deleteChunks(summary.id)
    await store.putDocument({
      ...summary,
      chunkCount: 0,
      incomplete: true,
      rawText: content,
      updatedAt: Date.now(),
    })
    // Re-add only the first chunk's embedding via the store so the resume
    // path has something to reuse.
    const first = surviving[0]
    const store2 = store as unknown as { putChunkBatch(chunks: unknown[]): Promise<void> }
    await store2.putChunkBatch([{
      id: first.id,
      docId: summary.id,
      baseId: base.id,
      index: first.index,
      text: first.text,
      context: first.context,
      embedding: first.embedding,
      embeddingModel: first.embeddingModel,
    }])

    // "Restart": recovery reports the document for resume; re-indexing it
    // must reuse the surviving chunk's vector and embed only the missing ones.
    const recovery = await (store as unknown as { recoverInterruptedImports(t: number): Promise<{ resume: string[] }> }).recoverInterruptedImports(Date.now())
    expect(recovery.resume).toContain(summary.id)

    embedTextsMock.mockClear()
    const resumed = await service.reindexDocument(summary.id)
    expect(resumed.chunkCount).toBe(fullChunks.length)
    // Only the missing chunks were embedded — the surviving one was reused.
    const resumedEmbeddings = embedTextsMock.mock.calls.flatMap(call => call[4])
    expect(resumedEmbeddings.length).toBe(fullChunks.length - 1)
    expect(resumedEmbeddings.some(text => text.includes('alpha'))).toBe(false)
    expect(resumedEmbeddings.some(text => text.includes('beta'))).toBe(true)
  })
})
