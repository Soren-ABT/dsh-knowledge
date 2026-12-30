import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { adaptiveFusion } from '../src/knowledge/adaptive-fusion.js'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import * as embed from '../src/knowledge/embed.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { fuseHybrid } from '../src/knowledge/retrieval.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import type { KnowledgeChunk } from '../src/knowledge/types.js'

afterEach(() => { vi.restoreAllMocks() })

const query = 'archive storage lifespan'
const model = 'IEITYuan/Yuan-embedding-2.0-zh'

function fixture(dims: number) {
  const v = Array<number>(dims).fill(0)
  v[0] = 1
  const pool = new Map<string, KnowledgeChunk>()
  const dense = Array.from({ length: 63 }, (_, i) => {
    const id = 'chunk' + i
    const score = 0.92 - i * 0.006
    const embedding = Array<number>(dims).fill(0)
    embedding[0] = score
    embedding[1 + i % (dims - 1)] = Math.sqrt(1 - score * score)
    const text = i % 3 ? 'Archive storage for project records.' : 'The archive storage lifespan is ten years.'
    pool.set(id, { id, docId: 'doc' + i, baseId: 'a', text, index: 0, embedding })
    return { id, score }
  })
  const sparse = Array.from({ length: 60 }, (_, i) => ({ id: dense[(i * 4 + 3) % 63].id, score: 0.85 - i * 0.009 }))
  const base = fuseHybrid(dense, sparse, 1, query)
  return { dense, sparse, base, pool, v }
}

describe('bounded adaptive hybrid ordering', () => {
  it.each([32, 1792])('keeps all candidates, isolates evidence scores and never mutates the pool (%i)', dims => {
    const { dense, sparse, base, pool, v } = fixture(dims)
    const before = structuredClone([base, pool])
    const run = () => adaptiveFusion(query, model, v, dense, sparse, base, pool)!
    const result = run()
    expect(result).toEqual(run())
    expect(result).toHaveLength(base.length)
    expect(result.map(h => h.id)).toEqual(base.map(h => h.id))
    expect(result.some((h, i) => h.score !== base[i].score)).toBe(true)
    for (const [i, hit] of result.entries()) {
      expect({ ...hit, score: base[i].score }).toEqual(base[i])
      expect(hit.score).toBeGreaterThanOrEqual(0)
      expect(hit.score).toBeLessThanOrEqual(1)
    }
    expect([base, pool]).toEqual(before)
    if (dims === 1792) {
      expect(adaptiveFusion(query, 'unrelated', v, dense, sparse, base, pool)).not.toEqual(result)
    }
  })

  it('rejects incomplete, malformed or inconsistent embeddings and ambiguous ranking inputs', () => {
    const { dense, sparse, base, pool, v } = fixture(32)
    const run = (q = query, d = dense, s = sparse) => adaptiveFusion(q, 'test', v, d, s, base, pool)
    expect(run()).toBeDefined()
    for (const q of ['error ZX-314', 'compare these', '“退款办理”', '长'.repeat(513)]) expect(run(q)).toBeUndefined()
    expect(run(query, dense.slice(0, 39))).toBeUndefined()
    expect(run(query, dense, sparse.slice(0, 9))).toBeUndefined()
    expect(run(query, dense.slice().reverse())).toBeUndefined()
    expect(run(query, dense, [sparse[0], ...sparse])).toBeUndefined()
    expect(run(query, dense.map(h => ({ ...h, score: 0.5 })))).toBeUndefined()
    const item = pool.get(dense[3].id)!
    for (const embedding of [undefined, [1, 0], v.map(() => NaN), v.map(() => 0), v]) {
      pool.set(item.id, { ...item, embedding })
      expect(run()).toBeUndefined()
    }
  })

  it('keeps both lane orders invariant to opaque identifier substitution', () => {
    const { dense, sparse, base, pool, v } = fixture(64)
    const rename = <T extends { id: string }>(row: T) => ({ ...row, id: 'opaque_' + row.id.split('').reverse().join('') })
    const other = new Map(Array.from(pool.values(), c => [rename(c).id, rename(c)]))
    const normal = adaptiveFusion(query, 'test', v, dense, sparse, base, pool)!
    const recoded = adaptiveFusion(query, 'test', v, dense.map(rename), sparse.map(rename), base.map(rename), other)
    expect(recoded).toEqual(normal.map(rename))
  })

  it('only reads text for the learned path and does not guess a zero-norm prefix', () => {
    const { dense, sparse, base, pool, v } = fixture(1792)
    const item = pool.get(dense[0].id)!
    Object.defineProperty(item, 'text', { get() { throw new Error('unneeded tokenization') } })
    expect(adaptiveFusion(query, model, v, dense, sparse, base, pool)).toBeDefined()
    for (const vector of [v, ...Array.from(pool.values(), x => x.embedding!)]) {
      vector[1790] = vector[0]
      vector[0] = 0
    }
    expect(adaptiveFusion(query, model, v, dense, sparse, base, pool)).toBeUndefined()
  })
})

async function mount(sqlite: boolean) {
  const { pool, v } = fixture(64)
  const store = new MemoryStore()
  await store.putBase({ id: 'a', name: 'archive', description: '', createdAt: 1, updatedAt: 1 })
  for (const c of pool.values()) await store.putDocument({ id: c.docId, baseId: 'a', title: 'Title ' + c.docId,
    chunkCount: 1, createdAt: 1, updatedAt: 1, sourceType: 'text', charCount: c.text.length })
  await store.putChunkBatch([...pool.values()])
  if (sqlite) {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    db.putChunkBatch([...pool.values()])
    Object.assign(store, { retrievalLane: db })
  }
  const config = resolveConfig(Config({} as Config), { embeddingProvider: 'openai', embeddingModel: 'fixture',
    embeddingBaseUrl: 'https://fixture.invalid', rerankModel: '', mmrDiversity: 0, siblingChunks: 0,
    searchMode: 'hybrid', similarityThreshold: 0 })
  const calls = vi.spyOn(embed, 'embedTexts').mockImplementation(async (_a, _b, _c, _d, texts) => texts.map(() => v.slice()))
  const engine = new KnowledgeSearch(() => store, () => config, () => {})
  return { engine, calls, store, config }
}

describe.each([true, false])('adaptive fusion through KnowledgeSearch (SQLite=%s)', sqlite => {
  it('keeps filters and literal constraints, spends exactly one original query embedding', async () => {
    const { engine, calls } = await mount(sqlite)
    const req = { query, topK: 6, baseId: 'a', filter: { excludeDocIds: ['doc0', 'doc1'] } }
    const ordinary = await engine.search(req)
    const adapted = await engine.search({ ...req, adaptive: true, semantic: true })
    expect(ordinary.scoreKind).toBe('rrf')
    expect(adapted.scoreKind).toBe('adaptive_fusion')
    expect(adapted.reranked).toBe(false)
    expect(adapted.hits).toHaveLength(6)
    expect(adapted.hits.every(h => h.docId !== 'doc0' && h.docId !== 'doc1')).toBe(true)
    expect(calls.mock.calls.map(c => c[4])).toEqual([[query], [query]])
    expect((await engine.search(req)).hits).toEqual(ordinary.hits)
    expect((await engine.search({ ...req, adaptive: true, query: query + ' ZX-314' })).scoreKind).toBe('rrf')
    expect((await engine.search({ ...req, adaptive: true, mode: 'vector' })).scoreKind).toBe('vector_similarity')
    expect((await engine.search({ ...req, adaptive: true, mode: 'lexical' })).scoreKind).toBe('lexical_relevance')
  })

  it('leaves deadline, explicit weighting, small scopes and variants on their normal paths', async () => {
    const { engine, store, config } = await mount(sqlite)
    const req = { query, adaptive: true, topK: 6 }
    expect((await engine.search(req, { deadlineAt: Date.now() + 30000 })).scoreKind).toBe('rrf')
    const manual = new KnowledgeSearch(() => store, () => ({ ...config, rrfVectorWeight: 2 }), () => {})
    expect((await manual.search(req)).hits).toEqual((await manual.search({ ...req, adaptive: false })).hits)
    const external = new KnowledgeSearch(() => store, () => ({ ...config, rerankModel: 'external' }), () => {})
    expect((await external.search(req, { rerank: 'skip' })).hits)
      .toEqual((await external.search({ ...req, adaptive: false }, { rerank: 'skip' })).hits)
    const midsize = { ...req, filter: { docIds: Array.from({ length: 34 }, (_, i) => 'doc' + i) } }
    expect((await engine.search(midsize)).hits).toEqual((await engine.search({ ...midsize, adaptive: false })).hits)
    const restricted = await engine.search({ ...req, filter: { docIds: ['doc0', 'doc12'] } })
    expect(restricted.scoreKind).toBe('rrf')
    expect(restricted.hits.map(h => h.docId).sort()).toEqual(['doc0', 'doc12'])
    expect((await engine.search({ ...req, queries: ['lifespan of records'] })).scoreKind).toBe('rrf')
  })
})
