import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { cosineSimilarity, maximalMarginalRelevance, rank } from '../src/knowledge/retrieval.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import type { KnowledgeChunk } from '../src/knowledge/types.js'

afterEach(() => vi.restoreAllMocks())

describe('incremental MMR', () => {
  it('returns the exhaustive greedy order, including ties and the unselected tail', () => {
    const vectors = [[1, 0], [1, 0], [0.6, 0.8], [0, -1], [0.8, 0.6], [0, 1], [0, 1]]
    const hits = vectors.map((_, i) => ({ id: String(i), score: 1 - Math.floor(i / 2) / 10 }))
    const byId = new Map(hits.map(({ id }, i) => [id, { embedding: vectors[i] }]))
    for (const lambda of [0.1, 0.5, 0.9, 1]) {
      for (const limit of [1, 3, 7, 10]) {
        const remaining = [...hits]
        const picked: typeof hits = []
        while (remaining.length && picked.length < limit) {
          const scores = remaining.map(hit => lambda * hit.score - (1 - lambda) * Math.max(0,
            ...picked.map(prev => cosineSimilarity(vectors[+hit.id], vectors[+prev.id]))))
          picked.push(remaining.splice(scores.indexOf(Math.max(...scores)), 1)[0])
        }
        expect(maximalMarginalRelevance(hits, byId, [1, 0], lambda, limit)).toEqual([...picked, ...remaining])
      }
    }
  })

  it('leaves unsupported rows in their fused slots while diversifying compatible vectors', () => {
    const hits = ['literal', 'a', 'foreign', 'b', 'c'].map((id, i) => ({ id, score: 1 - i / 10 }))
    const byId = new Map([
      ['a', { embedding: [1, 0] }], ['foreign', { embedding: [0, 0, 1] }],
      ['b', { embedding: [1, 0] }], ['c', { embedding: [0, 1] }],
    ])
    expect(maximalMarginalRelevance(hits, byId, [1, 0], 0.5, 2).map(h => h.id))
      .toEqual(['literal', 'a', 'foreign', 'c', 'b'])
    expect(hits.map(h => h.id)).toEqual(['literal', 'a', 'foreign', 'b', 'c'])
  })
})

async function fixture(backend: 'memory' | 'sqlite', rows: Partial<KnowledgeChunk>[], rerank = false) {
  const store = new MemoryStore()
  await store.putBase({ id: 'base', name: 'test', description: '', createdAt: 1, updatedAt: 1 })
  const chunks = rows.map((row, i) => ({
    id: 'c' + i, docId: 'doc' + i, baseId: 'base', text: '', index: 0, ...row,
  }))
  for (const chunk of chunks) {
    await store.putDocument({
      id: chunk.docId, baseId: 'base', title: chunk.docId, sourceType: 'text',
      chunkCount: 1, charCount: chunk.text.length, createdAt: 1, updatedAt: 1,
    })
  }
  await store.putChunkBatch(chunks)
  if (backend === 'sqlite') {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    db.putChunkBatch(chunks)
    Object.assign(store, { retrievalLane: db })
  }
  const config = resolveConfig(Config({} as Config), {
    embeddingProvider: 'openai', embeddingBaseUrl: 'https://embed.invalid', embeddingModel: 'fixture',
    rerankBaseUrl: 'https://score.invalid', rerankModel: rerank ? 'scorer' : '', siblingChunks: 3, mmrDiversity: 0.5,
  })
  const sent: string[][] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init?.body))
    if (String(url).includes('embed.invalid')) {
      return Response.json({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0] })) })
    }
    sent.push(body.documents)
    return Response.json({ results: body.documents.map((_: string, index: number) => ({ index, relevance_score: 1 })) })
  })
  const engine = new KnowledgeSearch(() => store, () => config, () => {})
  return { engine, sent, store }
}

describe.each(['memory', 'sqlite'] as const)('%s hybrid evidence', backend => {
  it.each([
    ['HD-705 如何校准', 'HD-705A 如何校准', '型号HD-705的校准方法。'],
    ['INC-123456 状态', 'INC-123456A 状态', '工单 INC-123456 已关闭。'],
    ['X-1', 'X-10', '设备 X-1'],
    ['client.cache_ttl 的单位', 'client.cache_ttl_ms 的单位', '字段 client.cache_ttl 按秒计。'],
    ['P2 事件', 'P20 事件', '收到 P2 事件请联系值班经理。'],
  ])('keeps the literal lexical winner when vector votes favour a collision for %s', async (query, near, exact) => {
    const { engine } = await fixture(backend, [
      { text: near, embedding: [1, 0] }, { text: near, embedding: [0.8, 0.6] }, { text: exact },
    ])
    const req = { query, baseId: 'base', topK: 1 }
    for (const mmr of [false, true]) {
      const result = await engine.search({ ...req, mode: 'hybrid', mmr })
      expect(result.scoreKind).toBe('rrf')
      expect(result.hits[0].text).toBe(exact)
      expect(result.hits[0].score).toBeCloseTo(0.5)
      expect(result.hits[0].vectorScore).toBeUndefined()
      const excluded = await engine.search({ ...req, mode: 'hybrid', mmr, filter: { excludeDocIds: ['doc2'] } })
      expect(excluded.hits[0].text).toBe(near)
    }
    expect((await engine.search({ ...req, mode: 'vector' })).hits[0].text).toBe(near)
  })

  it.each([false, true])('focuses large results on the variant that retrieved them (rerank %s)', async rerank => {
    const filler = '背景叙述。'.repeat(500)
    const primary = 'returns policy'
    const extra = '退款期限'
    const { engine, store, sent } = await fixture(backend, [
      { text: filler + extra + '为 15 天。' },
      { text: primary + ' is 7 days. ' + filler + extra },
    ], rerank)
    const ranges = vi.spyOn(store, 'listChunksByIndexRanges')
    const result = await engine.search({ query: primary, queries: [extra], mode: 'lexical', topK: 2 })
    const [shared, translated] = result.hits
    expect(shared.contextWindow?.anchor.text).toContain(primary)
    expect(translated.contextWindow?.anchor.text).toContain(extra)
    expect(translated.contextWindow?.anchor.textStart).toBeGreaterThan(0)
    expect(sent).toHaveLength(rerank ? 1 : 0)
    if (rerank) {
      expect(sent[0][0]).toContain(primary)
      expect(sent[0][1]).toContain(extra)
    }
    const expanded = ranges.mock.calls.filter(([requested]) => requested.some(range => range.fromIdx !== range.toIdx))
    expect(expanded).toHaveLength(rerank ? 2 : 1)
  })

  it('scores identical rerank inputs once, preserving distinct titles, citations and stable ties', async () => {
    const repeated = { text: 'annual invoice policy' }
    const { engine, store, sent } = await fixture(backend, [repeated, repeated, repeated], true)
    for (const id of ['doc0', 'doc1']) await store.putDocument({ ...store.getDocument(id)!, title: 'policy' })
    const result = await engine.search({ query: 'invoice', mode: 'lexical', topK: 3, groupByDocument: true })
    expect(sent).toHaveLength(1)
    expect(sent[0]).toHaveLength(2)
    expect(sent[0][0]).toContain('policy\n')
    expect(sent[0][1]).toContain('doc2\n')
    expect(result.rerank).toMatchObject({ candidateCount: 3, status: 'applied' })
    expect(result.hits.map(hit => hit.docId)).toEqual(['doc0', 'doc1', 'doc2'])
    expect(result.hits.every(hit => hit.score === 1)).toBe(true)
  })

  it('revalidates even a merged duplicate before accepting an HTTP retry', async () => {
    const repeated = { text: 'invoice policy' }
    const { engine, store } = await fixture(backend, [repeated, repeated], true)
    await store.putDocument({ ...store.getDocument('doc1')!, title: 'doc0' })
    let sent: string[] = []
    vi.mocked(fetch).mockImplementationOnce(async (_, init) => {
      sent = JSON.parse(String(init?.body)).documents
      await store.deleteDocument('doc1')
      throw new Error('temporary failure')
    })
    const result = await engine.search({ query: 'invoice', mode: 'lexical' })
    expect(sent).toHaveLength(1)
    expect(fetch).toHaveBeenCalledOnce()
    expect(result.rerank?.status).toBe('degraded')
    expect(result.hits.map(h => h.docId)).toEqual(['doc0'])
  })
})

it('keeps ordinary English prose on weighted RRF even when it contains an alphanumeric term', () => {
  const candidates = [
    { id: 'a', text: 'regulation of gene expression', embedding: [1, 0] },
    { id: 'b', text: 'p53 protein' },
  ]
  const hits = rank('Does p53 affect the regulation of gene expression?', candidates, {
    mode: 'hybrid', topK: 1, threshold: 0, mmr: false, mmrLambda: 0, queryVector: [1, 0], rrfVectorWeight: 2,
  })
  expect(hits[0].id).toBe('a')
})
