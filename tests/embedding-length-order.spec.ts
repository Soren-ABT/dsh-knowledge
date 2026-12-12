import { cpuCache } from './helpers/cpu-cache.js'
/**
 * Local embedding batches are padding-bound: the GPU worker pads every text in
 * a batch to the longest one. The importer therefore orders the pending chunks
 * by estimated token length before batching, and must still attach each vector
 * to the chunk whose text produced it. This test guards both halves of that
 * contract.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { hashEmbeddingText } from '../src/knowledge/chunkdb.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeService as KnowledgeServiceType } from '../src/knowledge/index.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { searchTextOf } from '../src/knowledge/retrieval.js'
import type { EmbeddingProvider } from '../src/knowledge/types.js'

vi.mock('../src/knowledge/embed.js', () => ({
  DEFAULT_LOCAL_MODEL: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
  embedTexts: vi.fn(async (_provider: EmbeddingProvider, _baseUrl: string, _model: string, _apiKey: string, texts: readonly string[]) =>
    texts.map(text => {
      const hex = hashEmbeddingText(text)
      const parts = [0, 1, 2, 3].map(index => (parseInt(hex.slice(index * 2, index * 2 + 2), 16) ?? 0) / 255 + 0.1)
      const norm = Math.sqrt(parts.reduce((sum, value) => sum + value * value, 0))
      return parts.map(value => value / norm)
    }),
  ),
  getLocalModelStatus: vi.fn(() => ({ model: '', status: 'idle', progress: 0, message: '' })),
  markLocalModelError: vi.fn(),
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
  return { routes, register(route: unknown) { routes.push(route); return () => {} } }
}

async function mountService(): Promise<KnowledgeServiceType> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, localModelCacheDir: await cpuCache('test/length-order') })
  return ctx.get('knowledge') as unknown as KnowledgeServiceType
}

/** 20 headings whose bodies differ enough in length to make padding visible. */
function variedDocument(): string {
  const lengths = [120, 1900, 260, 1450, 520, 2300, 780, 1650, 340, 1100, 2050, 460, 1350, 620, 2500, 900, 1750, 300, 1200, 150]
  let content = '# Varied\n\n'
  for (const [index, length] of lengths.entries()) {
    content += `## Section ${index + 1}\n\n${('word' + (index + 1) + ' ').repeat(Math.ceil(length / 6)).trim()}\n\n`
  }
  return content
}

/** Mirrors the service's token estimate, so the expected order is exact. */
function estimatedTokens(text: string): number {
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? []).length
  return Math.max(1, Math.ceil(cjk / 1.5 + (text.length - cjk) / 4))
}

describe('local embedding batch length ordering', () => {
  afterEach(() => {
    embedTextsMock.mockImplementation(normalEmbedding)
  })

  it('groups similar-length chunks and maps every vector back to its own chunk', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'length-order',
      config: { embeddingProvider: 'local', embeddingModel: 'test/length-order', embeddingBatchSize: 32 },
    })
    embedTextsMock.mockClear()
    const doc = await service.addTextDocument({ baseId: base.id, title: 'varied document', content: variedDocument() })
    await service.waitForIdle()
    expect(doc.embeddingError).toBeUndefined()

    const chunks = service.listChunks(doc.id)
    expect(chunks.length).toBe(20)
    expect(chunks.every(chunk => chunk.embedding !== undefined)).toBe(true)

    // Every chunk's vector is the one produced from that chunk's own search
    // text, even though batches were reordered.
    for (const chunk of chunks) {
      const hex = hashEmbeddingText(searchTextOf(chunk))
      const expected = [0, 1, 2, 3].map(index =>
        ((parseInt(hex.slice(index * 2, index * 2 + 2), 16) ?? 0) / 255 + 0.1))
      const norm = Math.sqrt(expected.reduce((sum, value) => sum + value * value, 0))
      expect(chunk.embedding).toEqual(expected.map(value => value / norm))
    }

    const calls = embedTextsMock.mock.calls.map(call => call[4])
    expect(calls.length).toBeGreaterThan(1)
    expect(calls.every(texts => texts.length <= Math.min(32, 8))).toBe(true)
    expect(calls.flat().sort()).toEqual(chunks.map(chunk => searchTextOf(chunk)).sort())

    // Each batch's heaviest input is no heavier than the next batch's lightest.
    const ranges = calls.map(texts => ({
      low: Math.min(...texts.map(estimatedTokens)),
      high: Math.max(...texts.map(estimatedTokens)),
    }))
    for (let index = 1; index < ranges.length; index += 1) {
      expect(ranges[index]!.low).toBeGreaterThanOrEqual(ranges[index - 1]!.high)
    }

    // Sorting actually happened: the embedding order differs from chunk order.
    const embeddedOrder = calls.flat()
    const originalOrder = chunks.map(chunk => searchTextOf(chunk))
    expect(embeddedOrder).not.toEqual(originalOrder)
  })
})
