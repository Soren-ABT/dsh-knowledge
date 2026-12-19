import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { hashEmbeddingText } from '../src/knowledge/chunkdb.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeService as KnowledgeServiceType } from '../src/knowledge/index.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Store } from '../src/knowledge/store.js'
import type { EmbeddingProvider } from '../src/knowledge/types.js'
import { FakeTable } from './helpers/memory-kv-table.js'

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
  isLocalModelDownloaded: vi.fn(async () => false),
  loadLocalModel: vi.fn(async () => {}),
  removeLocalModel: vi.fn(async () => {}),
  cancelLocalModel: vi.fn(async () => {}),
  setLocalModelCacheDir: vi.fn(),
  setHfEndpoint: vi.fn(),
  setLocalWorkerIdleTimeoutMs: vi.fn(),
  applyGlobalProxy: vi.fn(),
}))

import { embedTexts, markLocalModelError } from '../src/knowledge/embed.js'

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
  await ctx.plugin(KnowledgeService, DEFAULT_CONFIG)
  return ctx.get('knowledge') as unknown as KnowledgeServiceType
}

describe('embedding hash reuse (Cherry decision A4)', () => {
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
    expect(markLocalModelError).not.toHaveBeenCalled()
    expect(first.sync.items.find(item => item.kind === 'file')).toMatchObject({ action: 'failed', error: { code: 'embedding_provider' } })
    expect(service.getDocument(first.sourceId).lastDirectorySync).toMatchObject({ status: 'partial', failed: 1 })
    embedTextsMock.mockImplementation(normalEmbedding)
    const retried = await service.reindexDocument(first.sourceId)
    expect(retried.sync).toMatchObject({ status: 'synced', updated: 1, failed: 0 })
    expect(service.listDocuments(base.id).find(doc => doc.fileName === 'note.md')).toMatchObject({ embedded: true })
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
    expect(chunk.embeddingModel).toBe('openai:m2')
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
    expect(chunk.embeddingModel).toBe('openai:m9')
  })

  it('backfills unchanged directory files when embeddings are enabled', async () => {
    // A durable store is required: the unchanged-bytes check compares against
    // the persisted raw snapshot, which the in-memory store does not keep.
    const root = await mkdtemp(join(tmpdir(), 'kb-directory-backfill-'))
    const path = join(root, 'source')
    await mkdir(path)
    let dispose = async (): Promise<void> => {}
    onTestFinished(async () => { await dispose(); await rm(root, { recursive: true, force: true }) })
    vi.stubEnv('DSH_HOME', root)
    embedTextsMock.mockClear()
    const ctx = new Context()
    ctx.provide('webServer', fakeWebServer())
    const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
    let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
    ctx.provide('storageDomain', { open: async () => ({
      name: 'knowledge',
      global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
      table: (name: string) => tables[name as keyof typeof tables],
      close: async () => {},
    }) })
    const fiber = await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, chunkStorePath: join(root, 'chunks.sqlite') })
    const service = ctx.get('knowledge') as unknown as KnowledgeServiceType
    dispose = async () => { await service.waitForIdle(); await fiber.dispose() }
    const base = await service.createBase({ name: 'directory-backfill' })
    await writeFile(join(path, 'note.md'), 'Research evidence with a formula: $E=mc^2$.')
    const imported = await service.importDirectoryTree(base.id, path)
    await service.waitForIdle()
    const store = (service as unknown as { store: Store }).store
    const file = service.listDocuments(base.id).find(doc => doc.fileName === 'note.md')
    expect(store.getDocument(file!.id)?.rawFilePath).toBeDefined()
    expect(file?.embedded).toBe(false)
    expect(embedTextsMock).not.toHaveBeenCalled()

    // Assign the model straight in the store: renameBase would schedule an
    // automatic reindexBase backfill of its own, hiding whether this directory
    // rescan rebuilds the unchanged file. A rescan with no model change sees
    // identical bytes and must still rebuild files whose chunks have no vectors.
    const savedBase = store.getBase(base.id)
    expect(savedBase).toBeDefined()
    await store.putBase({
      ...savedBase!,
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm9', embeddingApiKey: 'k' },
      updatedAt: Date.now(),
    })
    await service.waitForIdle()
    expect(embedTextsMock).not.toHaveBeenCalled()

    await service.reindexDocument(imported.sourceId)
    expect(embedTextsMock).toHaveBeenCalled()
    const vectorized = service.listDocuments(base.id).find(doc => doc.fileName === 'note.md')
    expect(vectorized?.embedded).toBe(true)
    expect(service.listChunks(vectorized!.id)[0].embeddingModel).toBe('openai:m9')

    // Now that the file carries vectors, an unchanged rescan is a no-op again.
    embedTextsMock.mockClear()
    await service.reindexDocument(imported.sourceId)
    expect(embedTextsMock).not.toHaveBeenCalled()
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
    expect(sharedB?.embeddingModel).toBe('openai:m1')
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
