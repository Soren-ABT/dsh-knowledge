import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { estimateContextTokens } from '../src/knowledge/context-protocol.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import * as rerank from '../src/knowledge/rerank.js'
import { fuseHybrid } from '../src/knowledge/retrieval.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'

afterEach(() => vi.restoreAllMocks())

describe('query-adaptive hybrid fusion', () => {
  const separated = [{ id: 'a', score: 0.95 }, { id: 'b', score: 0.52 }, { id: 'c', score: 0.5 }]
  const flat = [{ id: 'b', score: 0.75 }, { id: 'a', score: 0.749 }, { id: 'c', score: 0.51 }]
  const best = (vector: typeof separated, lexical: typeof separated, query: string) =>
    fuseHybrid(vector, lexical, 1, query).sort((a, b) => b.score - a.score)[0]

  it('uses relative lane separation, preserves raw evidence and protects literal searches', () => {
    expect(best(separated, flat, '退款怎么办')).toMatchObject({ id: 'a', vectorScore: 0.95, lexicalScore: 0.749 })
    expect(best(flat, separated, '退款怎么办')).toMatchObject({ id: 'a', vectorScore: 0.749, lexicalScore: 0.95 })
    for (const query of ['核对 ZX-13', '“退款”', '比较退款和换货']) {
      expect(best(separated, flat, query).id).toBe('b')
    }
  })

  it('respects manual weights, sparse results and an absent query', () => {
    for (const score of [Infinity, NaN, -1]) {
      const unordered = [{ ...flat[0], score }, ...flat.slice(1)]
      expect(fuseHybrid(separated, unordered, 1, 'ZX-13')).toEqual(fuseHybrid(separated, unordered, 1))
    }
    for (const weight of [0.1, 1.65, 5]) {
      expect(fuseHybrid(separated, flat, weight, 'ZX-13')).toEqual(fuseHybrid(separated, flat, weight))
    }
    for (const size of [0, 1, 2]) {
      const tail = flat.slice(0, size)
      expect(fuseHybrid(separated, tail, 1, 'x')).toEqual(fuseHybrid(separated, tail, 1))
      expect(fuseHybrid(tail, separated, 1, 'x')).toEqual(fuseHybrid(tail, separated, 1))
    }
  })
})

async function fixture(sqlite: boolean) {
  const store = new MemoryStore()
  await store.putBase({ id: 'b', name: 'test', description: '', createdAt: 1, updatedAt: 1 })
  const chunks = Array.from({ length: 16 }, (_, i) => ({
    id: 'c' + i, baseId: 'b', docId: 'doc' + i, index: 0,
    text: '操作指南。'.repeat(120) + '退款期限为' + (i + 1) + '天。' + '后续步骤。'.repeat(100),
    embedding: i === 0 ? [1, 0] : [0, 1],
  }))
  for (const chunk of chunks) {
    await store.putDocument({
      id: chunk.docId, baseId: 'b', title: chunk.docId + '附录'.repeat(120), sourceType: 'text',
      chunkCount: 1, charCount: chunk.text.length, createdAt: 1, updatedAt: 1,
    })
  }
  await store.putChunkBatch(chunks)
  if (sqlite) {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    db.putChunkBatch(chunks)
    Object.assign(store, { retrievalLane: db })
  }
  const config = resolveConfig(Config({} as Config), {
    embeddingProvider: 'openai', embeddingBaseUrl: 'https://embed.invalid', embeddingModel: 'fixture',
    rerankModel: 'local:Xenova/bge-reranker-base', siblingChunks: 0, mmrDiversity: 0,
  })
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body))
    return Response.json({ data: input.map((_: string, index: number) => ({ index, embedding: [1, 0] })) })
  })
  const score = vi.spyOn(rerank, 'rerankCandidates').mockImplementation(async (_url, _model, _key, _q, pairs) =>
    new Map(pairs.map(({ id }, i) => [id, 1 - i / pairs.length])))
  const engine = new KnowledgeSearch(() => store, () => config, () => {})
  const remote = new KnowledgeSearch(() => store, () => ({ ...config, rerankModel: 'provider' }), () => {})
  return { score, engine, remote }
}

describe.each([false, true])('bounded local cross-encoding (SQLite=%s)', sqlite => {
  const request = { query: '退款期限', mode: 'hybrid' as const, topK: 5, threshold: 0 }

  it('scores focused evidence, restores full context and widens comparisons', async () => {
    const { engine, score } = await fixture(sqlite)
    const result = await engine.search(request)
    expect(score).toHaveBeenCalledTimes(1)
    const pairs = score.mock.calls[0][4]
    expect(pairs.length).toBeGreaterThanOrEqual(request.topK)
    expect(pairs.length).toBeLessThanOrEqual(request.topK + 1)
    expect(result.rerank).toMatchObject({ applied: true, status: 'applied', candidateCount: pairs.length })
    for (const { text } of pairs) {
      expect(text).toContain('退款期限')
      expect(estimateContextTokens(text)).toBeLessThanOrEqual(48)
    }
    expect(result.hits[0].contextWindow!.anchor.text.length).toBeGreaterThan(100)
    expect(result.hits[0].text.length).toBeGreaterThan(1000)
    await engine.search({ ...request, query: '比较退款期限和后续步骤' })
    expect(score.mock.calls[1][4].length).toBeGreaterThan(pairs.length)
  })

  it('keeps grouped and variant queries, remote providers and failure fallback intact', async () => {
    const { engine, score, remote } = await fixture(sqlite)
    await engine.search({ ...request, groupByDocument: true })
    await engine.search({ ...request, queries: ['后续步骤'] })
    score.mockRejectedValueOnce(new Error('unavailable'))
    const fallback = await engine.search(request)
    const expected = await engine.search(request, { rerank: 'skip' })
    expect(fallback.rerank).toMatchObject({ applied: false, status: 'degraded' })
    expect(fallback.hits).toEqual(expected.hits)
    await remote.search(request)
    for (const i of [0, 1, 3]) {
      expect(score.mock.calls[i][4].length).toBeGreaterThan(7)
      expect(estimateContextTokens(score.mock.calls[i][4][0].text)).toBeGreaterThan(72)
    }
  })
})
