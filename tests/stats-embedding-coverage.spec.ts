import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { hashEmbeddingText } from '../src/knowledge/chunkdb.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeService as KnowledgeServiceType } from '../src/knowledge/index.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Store } from '../src/knowledge/store.js'
import type { EmbeddingProvider } from '../src/knowledge/types.js'
import { registerLibraryTools } from '../src/tool-knowledge/library-tools.js'

vi.mock('../src/knowledge/embed.js', () => ({
  DEFAULT_LOCAL_MODEL: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
  embedTexts: vi.fn(async (_provider: EmbeddingProvider, _baseUrl: string, _model: string, _apiKey: string, texts: readonly string[]) =>
    texts.map(text => {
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

function storeOf(service: KnowledgeServiceType): Store {
  return (service as unknown as { store: Store }).store
}

const openaiConfig = (model: string) => ({
  embeddingProvider: 'openai' as const,
  embeddingBaseUrl: 'http://embed.invalid',
  embeddingModel: model,
})

describe('BaseStats embedding document coverage', () => {
  it('reports partial coverage on a lexical directory base after reindexing one file', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'partial' })
    const directory = await service.createDirectory(base.id, 'folder')
    const first = await service.addTextDocument({ baseId: base.id, title: 'first', content: 'alpha document body', parentDirectoryId: directory.id })
    await service.addTextDocument({ baseId: base.id, title: 'second', content: 'beta document body', parentDirectoryId: directory.id })

    const lexical = service.stats(base.id)
    expect(lexical.documentCount).toBe(3)
    expect(lexical.embeddableDocCount).toBe(2)
    expect(lexical.embeddedDocCount).toBe(0)
    expect(lexical.embedded).toBe(false)

    const store = storeOf(service)
    const current = store.getBase(base.id)!
    await store.putBase({ ...current, config: openaiConfig('m1') })
    await service.reindexDocument(first.id)

    const partial = service.stats(base.id)
    expect(partial.documentCount).toBe(3)
    expect(partial.embeddableDocCount).toBe(2)
    expect(partial.embeddedDocCount).toBe(1)
    expect(partial.embedded).toBe(true)
  })

  it('reports coverage fields and ratio text from the knowledge_stats model tool', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'tool coverage' })
    await service.addTextDocument({ baseId: base.id, title: 'first', content: 'alpha document body' })

    interface CapturedTool {
      name: string
      execute(args: Record<string, unknown>, exec?: unknown): Promise<Record<string, unknown>>
      output: { render(args: Record<string, unknown>, value: Record<string, unknown>): Array<{ type: string; text: string }> }
    }
    const tools: CapturedTool[] = []
    registerLibraryTools({
      knowledge: service,
      tools: { register: (tool: CapturedTool) => tools.push(tool) },
    } as unknown as Parameters<typeof registerLibraryTools>[0])
    const statsTool = tools.find(tool => tool.name === 'knowledge_stats')!
    expect(statsTool).toBeDefined()

    const single = await statsTool.execute({ baseId: base.id })
    expect(single).toMatchObject({ documentCount: 1, embeddableDocCount: 1, embeddedDocCount: 0, embedded: false })
    expect(statsTool.output.render({ baseId: base.id }, single)[0]?.text).toContain('embedded: false (0/1 docs)')

    const aggregate = await statsTool.execute({})
    expect(aggregate).toMatchObject({ embeddableDocCount: 1, embeddedDocCount: 0 })
  })

  it('counts full coverage and ignores stale vectors from a different model', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'stale', config: openaiConfig('m1') })
    const first = await service.addTextDocument({ baseId: base.id, title: 'first', content: 'alpha document body' })
    const second = await service.addTextDocument({ baseId: base.id, title: 'second', content: 'beta document body' })

    const full = service.stats(base.id)
    expect(full.embeddableDocCount).toBe(2)
    expect(full.embeddedDocCount).toBe(2)
    expect(full.staleEmbeddings).toBeUndefined()

    const store = storeOf(service)
    const current = store.getBase(base.id)!
    await store.putBase({ ...current, config: openaiConfig('m2') })

    const stale = service.stats(base.id)
    expect(stale.embeddableDocCount).toBe(2)
    expect(stale.embeddedDocCount).toBe(0)
    expect(stale.embedded).toBe(true)
    expect(stale.staleEmbeddings).toBe(true)
    expect(stale.staleChunkCount).toBeGreaterThan(0)

    // Re-embedding one document under the new model counts only that document.
    await service.reindexDocument(first.id)
    expect(service.stats(base.id).embeddedDocCount).toBe(1)
    await service.reindexDocument(second.id)
    expect(service.stats(base.id).embeddedDocCount).toBe(2)
  })

  it('excludes zero-chunk documents from embeddable coverage', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'zero chunk' })
    const real = await service.addTextDocument({ baseId: base.id, title: 'real', content: 'alpha document body' })
    const store = storeOf(service)
    // An empty or failed-parse document has no chunks and can never be embedded.
    await store.putDocument({
      id: 'empty-document',
      baseId: base.id,
      title: 'empty',
      sourceType: 'text',
      charCount: 0,
      chunkCount: 0,
      incomplete: false,
      contentHash: 'empty-hash',
      createdAt: Date.now(),
    })

    const lexical = service.stats(base.id)
    expect(lexical.documentCount).toBe(2)
    expect(lexical.embeddableDocCount).toBe(1)
    expect(lexical.embeddedDocCount).toBe(0)
    expect(lexical.embedded).toBe(false)

    const current = store.getBase(base.id)!
    await store.putBase({ ...current, config: openaiConfig('m1') })
    await service.reindexDocument(real.id)

    const full = service.stats(base.id)
    expect(full.documentCount).toBe(2)
    expect(full.embeddableDocCount).toBe(1)
    expect(full.embeddedDocCount).toBe(1)
    expect(full.embedded).toBe(true)
  })
})
