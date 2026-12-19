/**
 * Multi-query scoring regression (issue #59). Variants are fused with RRF, so
 * the fused score is a rank value, not a vector similarity. The vector
 * similarityThreshold must only filter the per-variant cosine scores (applied
 * inside finishSearch) and rerank relevance scores — never the fused score.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'

const rerankMock = vi.hoisted(() => vi.fn())

vi.mock('../src/knowledge/rerank.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/knowledge/rerank.js')>()
  return { ...actual, rerankCandidates: rerankMock }
})

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

const TEST_CONFIG: Config = {
  embeddingProvider: 'openai', embeddingBaseUrl: 'http://embed.invalid', embeddingModel: 'test-embed', embeddingApiKey: 'k',
  rerankModel: '', rerankBaseUrl: '', rerankApiKey: '', localRerankTimeoutMs: 60000,
  smartChunk: true, chunkSeparator: '\n\n', chunkSize: 800, chunkOverlap: 100,
  topK: 6, searchMode: 'vector', similarityThreshold: 0.5, mmrDiversity: 0,
  rrfVectorWeight: 1, embeddingBatchSize: 32, siblingChunks: 1,
  localModelCacheDir: '', hfEndpoint: '', chunkStorePath: '',
  documentProcessorProvider: 'builtin', mineruApiKey: '', mineruApiHost: '',
  semanticChunk: false, semanticChunkThreshold: 0.75, chunkTokenLimit: 0,
  conflictStrategy: 'rename', urlRefreshHours: 0,
  imageCaptionProvider: 'off', imageCaptionModel: '', imageCaptionBaseUrl: '', imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true, autoRetrieve: true, autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

const homes: Array<{ dispose(): Promise<void>; dir: string }> = []

afterEach(async () => {
  rerankMock.mockReset()
  vi.unstubAllGlobals()
  for (const { dispose, dir } of homes.splice(0)) {
    await dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

/** Embeddings are marker-driven one-hot vectors, so cosine is exactly 1 for a
 *  matching marker and 0 otherwise — no model, no network, no flakiness. */
function vectorFor(text: string): number[] {
  if (text.includes('alpha')) return [1, 0, 0]
  if (text.includes('beta')) return [0, 1, 0]
  if (text.includes('gamma')) return [0, 0, 1]
  return [1, 1, 1]
}

async function mountWithEmbeddings(): Promise<KnowledgeService> {
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: unknown }
    const inputs = Array.isArray(body.input) ? body.input.map(String) : [String(body.input ?? '')]
    return new Response(JSON.stringify({ data: inputs.map(text => ({ embedding: vectorFor(text) })) }), {
      status: 200, headers: { 'content-type': 'application/json' },
    })
  }))
  const dir = await mkdtemp(join(tmpdir(), 'kb-i59-'))
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  homes.push({ dispose: () => fiber.dispose(), dir })
  return ctx.get('knowledge') as KnowledgeService
}

async function seed(service: KnowledgeService): Promise<string> {
  const base = await service.createBase({ name: 'issue59' })
  for (const marker of ['alpha', 'beta', 'gamma']) {
    await service.addTextDocument({
      baseId: base.id,
      title: `${marker} 文档`,
      content: `${marker} 主题内容：这是 ${marker} 的说明。`,
    })
  }
  await service.waitForIdle()
  return base.id
}

describe('multi-query relevance thresholds (issue #59)', () => {
  it.each(['auto', 'hybrid'] as const)('thresholds cosine when the lexical lane fails in %s', async mode => {
    const service = await mountWithEmbeddings()
    const baseId = await seed(service)
    const store = (service as unknown as { store: { retrievalLane: { lexical(): Promise<unknown> } } }).store
    vi.spyOn(store.retrievalLane, 'lexical').mockRejectedValue(new Error('lane unavailable'))
    const result = await service.search({ query: 'alpha', baseId, mode, threshold: 0.9 })
    expect(result.mode).toBe('vector')
    expect(result.scoreKind).toBe('vector_similarity')
    expect(result.hits.map(hit => hit.documentTitle)).toEqual(['alpha 文档'])
  })

  it('keeps chunks whose own vector similarity passed the threshold', async () => {
    const service = await mountWithEmbeddings()
    const baseId = await seed(service)

    const single = await service.search({ query: 'alpha 是什么', baseId, mode: 'vector', topK: 5, threshold: 0.5 })
    expect(single.mode).toBe('vector')
    expect(single.scoreKind).toBe('vector_similarity')
    expect(single.hits.map(hit => hit.documentTitle)).toEqual(['alpha 文档'])
    expect(single.hits[0]!.score).toBeGreaterThanOrEqual(0.5)

    // Each variant matches exactly one chunk (cosine 1.0, above the threshold),
    // but that chunk appears in only one of three fused rankings, so its
    // normalized RRF score is 1/3. The vector threshold must not drop it.
    const multi = await service.search({
      query: 'alpha 是什么',
      queries: ['beta 是什么', 'gamma 是什么'],
      baseId,
      mode: 'vector',
      topK: 5,
      threshold: 0.5,
    })
    expect(multi.mode).toBe('vector')
    expect(multi.scoreKind).toBe('rrf')
    expect(multi.hits).toHaveLength(3)
    expect(multi.hits.every(hit => hit.score < 0.5)).toBe(true)
    expect(multi.hits.map(hit => hit.documentTitle).sort()).toEqual(['alpha 文档', 'beta 文档', 'gamma 文档'])
  }, 120_000)

  it('keeps eligible vectors past the rerank limit when reranking is off or fails', async () => {
    const service = await mountWithEmbeddings()
    const baseId = await seed(service)
    await service.addTextDocument({ baseId, title: 'alpha second', content: 'alpha additional details' })
    await service.waitForIdle()
    await service.setConfig({ mmrDiversity: 0.1, rerankCandidates: 2 })
    // Diversification moves an orthogonal hit between the two exact matches.
    const search = () => service.search({ query: 'alpha', mode: 'vector', baseId, topK: 2, threshold: .8 })
    const expected = ['alpha second', 'alpha 文档']
    expect((await search()).hits.map(hit => hit.documentTitle).sort()).toEqual(expected)
    expect(rerankMock).not.toHaveBeenCalled()

    await service.setConfig({ rerankModel: 'test-rerank', rerankBaseUrl: 'http://rerank.invalid', rerankApiKey: 'k' })
    rerankMock.mockRejectedValueOnce(new Error('unavailable'))
    const fallback = await search()
    expect(rerankMock.mock.calls[0]?.[4]).toHaveLength(2)
    expect(fallback.reranked).toBe(false)
    expect(fallback.hits.map(hit => hit.documentTitle).sort()).toEqual(expected)
  })

  it.each([false, true])('leaves time for the original ranking when reranking expires (multi %s)', async multi => {
    const service = await mountWithEmbeddings()
    const baseId = await seed(service)
    await service.setConfig({ rerankModel: 'test-rerank', rerankBaseUrl: 'http://rerank.invalid', rerankApiKey: 'k' })
    const request = { query: 'alpha', queries: multi ? ['beta'] : undefined, baseId, mode: 'vector' as const, topK: 5, threshold: 0 }
    const deadlineAt = Date.now() + 20_000
    rerankMock.mockRejectedValueOnce(new Error('Timeout'))
    const result = await service.search(request, { deadlineAt })
    expect(rerankMock.mock.calls[0]?.[5].deadlineAt).toBe(deadlineAt - 2_000)
    expect(result.hits.length).toBeGreaterThan(0)
    const short = await service.search(request, { deadlineAt: Date.now() + 1500 })
    expect(short.rerank).toMatchObject({ status: 'skipped', attempted: false, error: { code: 'timeout' } })
    expect(short.rerank).not.toHaveProperty('elapsedMs')
    expect(short.hits.map(h => h.chunkId)).toEqual(result.hits.map(h => h.chunkId))
    expect(rerankMock).toHaveBeenCalledTimes(1)
  })

  it.each([false, true])('uses the shared reranker before applying individual thresholds (variants %s)', async variants => {
    const service = await mountWithEmbeddings()
    const ids = []
    for (const threshold of [0.95, 0.5]) {
      const base = await service.createBase({ name: 'rules' + threshold, config: {
        searchMode: 'lexical', rerankModel: 'common', rerankCandidates: 2, rerankBaseUrl: 'https://example.invalid',
        similarityThreshold: threshold, siblingChunks: ids.length,
      } })
      await service.addTextDocument({ baseId: base.id, title: 'Rule', content: 'rule ' + threshold })
      ids.push(base.id)
    }
    rerankMock.mockImplementation(async (_url, _model, _key, _query, items, options) =>
      new Map(items.map((item: { id: string; text: string }) => [item.id, item.text.includes('0.95') ? 0.9 : 0.8])
        .sort((a: number[], b: number[]) => b[1] - a[1]).slice(0, options.topN)))
    const result = await service.search({ query: 'rule', queries: variants ? ['rules'] : undefined, baseIds: ids, topK: 1 })
    expect(rerankMock).toHaveBeenCalledTimes(1)
    expect(rerankMock.mock.calls[0]![1]).toBe('common')
    expect(rerankMock.mock.calls[0]![5].topN).toBe(2)
    expect(result.hits.map(hit => hit.baseId)).toEqual([ids[1]])
  })

  it('keeps the best lexical match when only the context radius differs', async () => {
    const service = await mountWithEmbeddings()
    const ids = []
    for (const content of ['alpha ' + 'noise '.repeat(50), 'alpha beta']) {
      const base = await service.createBase({ name: 'library' + ids.length, config: { siblingChunks: ids.length } })
      await service.addTextDocument({ baseId: base.id, title: 'Policy', content })
      ids.push(base.id)
    }
    for (const baseIds of [ids, [...ids].reverse()]) {
      const result = await service.search({ query: 'alpha beta', mode: 'lexical', baseIds, topK: 1 })
      expect(result.hits.map(hit => hit.baseId)).toEqual([ids[1]])
    }
  })

  it('still applies the threshold to rerank relevance scores', async () => {
    const service = await mountWithEmbeddings()
    const baseId = await seed(service)
    await service.setConfig({ rerankModel: 'test-rerank', rerankBaseUrl: 'http://rerank.invalid', rerankApiKey: 'k' })

    rerankMock.mockImplementation(async (
      _baseUrl: string, _model: string, _apiKey: string, _query: string,
      candidates: ReadonlyArray<{ id: string }>,
    ) => new Map(candidates.map(candidate => [candidate.id, 0.1])))
    const below = await service.search({
      query: 'alpha 是什么', queries: ['beta 是什么'], baseId, mode: 'vector', topK: 5, threshold: 0.5,
    })
    expect(below.reranked).toBe(true)
    expect(below.scoreKind).toBe('rerank')
    expect(below.hits).toHaveLength(0)

    rerankMock.mockImplementation(async (
      _baseUrl: string, _model: string, _apiKey: string, _query: string,
      candidates: ReadonlyArray<{ id: string }>,
    ) => new Map(candidates.map(candidate => [candidate.id, 0.9])))
    const above = await service.search({
      query: 'alpha 是什么', queries: ['beta 是什么'], baseId, mode: 'vector', topK: 5, threshold: 0.5,
    })
    expect(above.reranked).toBe(true)
    expect(above.hits.length).toBeGreaterThan(0)
  }, 120_000)
})
