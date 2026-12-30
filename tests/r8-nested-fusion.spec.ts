import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { adaptiveFusion, canAdaptFusion } from '../src/knowledge/adaptive-fusion.js'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import * as embed from '../src/knowledge/embed.js'
import { retainsLiteralCoverage } from '../src/knowledge/literal-coverage.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { fuseHybrid, type RankedHit } from '../src/knowledge/retrieval.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import type { KnowledgeChunk } from '../src/knowledge/types.js'

const model = 'IEITYuan/Yuan-embedding-2.0-zh'
const query = '设备 ZX-314 的交付时间'
const rows = new Map([
  ['a', { text: '有类似设备 ZX-314A，需要绿色通道' }],
  ['b', { text: '设备 ZX-314 已安排发运。', context: '橙色通道' }],
  ['c', { text: '设备 ZX-518 尚未安排。' }],
])
const order = (...ids: string[]): RankedHit[] => ids.map((id, i) => ({ id, score: 1 / (i + 1) }))
afterEach(() => vi.restoreAllMocks())
describe('protected literal ranks after fusion', () => {
  it('accounts for lexical promotion from beyond the displayed prefix without inspecting every body', () => {
    const ids = Array.from({ length: 175 }, (_, i) => 'reserve' + i)
    const pool = new Map(ids.slice(0, 50).map((id) => [id, { text: '设备 ZX-314A 的记录' }]))
    pool.set('b', { text: '设备 ZX-314 已安排发运。' })
    const before = order('b', ...ids)
    const after = order(...ids, 'b')
    expect(retainsLiteralCoverage(query, before, after, pool)).toBe(false)
    after[ids.length].lexicalScore = 0.9
    expect(retainsLiteralCoverage(query, before, after, pool)).toBe(true)
  })
  it('preserves the first occurrence of each separately requested key and ignores a suffix collision', () => {
    const before = order('a', 'b', 'c')
    expect(retainsLiteralCoverage(query, before, order('a', 'c', 'b'), rows)).toBe(false)
    expect(retainsLiteralCoverage(query, before, order('b', 'a', 'c'), rows)).toBe(true)
    expect(retainsLiteralCoverage('比较 ZX-314 和 ZX-518', order('a', 'c', 'b'), order('b', 'a', 'c'), rows)).toBe(
      false,
    )
    expect(retainsLiteralCoverage(query, before, order('a', 'c'), rows)).toBe(false)
  })
  it('compares the promoted order rather than discarding an intact code match', () => {
    const before = order('b', 'a', 'c')
    const after = order('c', 'a', 'b')
    after[2].lexicalScore = 0.91
    expect(retainsLiteralCoverage(query, before, after, rows)).toBe(true)
  })
  it.each(['“橙色通道”', '《橙色通道》', '"橙色通道"', '\x60橙色通道\x60'])(
    'protects a heading phrase %s',
    (p) => {
      expect(retainsLiteralCoverage('检索' + p, order('b', 'a'), order('a', 'b'), rows)).toBe(false)
    },
  )
  it('abstains on incomplete quoting, unavailable rows and excessive work', () => {
    const before = order('b', 'a')
    for (const text of ['“橙色通道', '《橙色通道', '"橙色通道', '"x"'.repeat(9)])
      expect(retainsLiteralCoverage(text, before, before, rows)).toBe(false)
    expect(retainsLiteralCoverage(query, before, before, new Map())).toBe(false)
    expect(
      retainsLiteralCoverage(
        query,
        before,
        before,
        new Map([
          ['b', { text: 'x'.repeat(256001) }],
          ['a', { text: 'a' }],
        ]),
      ),
    ).toBe(false)
  })
})
function sample(dim = 1792) {
  const v = Array<number>(dim).fill(0)
  v[0] = 1
  const pool = new Map<string, KnowledgeChunk>()
  const dense = Array.from({ length: 44 }, (_, i) => {
    const id = 'p' + i
    const score = 0.94 - i * 0.009
    const embedding = Array<number>(dim).fill(0)
    embedding[0] = score
    embedding[i + 1] = Math.sqrt(1 - score * score)
    pool.set(id, {
      id,
      docId: 'd' + i,
      baseId: 'main',
      index: 0,
      text: i === 0 ? '设备 ZX-314 交付时间确定' : '交付时间在其他设备记录中',
      embedding,
      embeddingModel: 'openai:' + model,
    })
    return { id, score }
  })
  const sparse = [{ id: 'p0', score: 1 }]
  return { v, pool, dense, sparse }
}
describe('nested encoder adaptive fusion', () => {
  it('validates encoder, query and sparse input even when one lexical result is enough', () => {
    const { dense, sparse, pool, v } = sample()
    const run = (q: string, name = model) =>
      adaptiveFusion(q, name, v, dense, sparse, fuseHybrid(dense, sparse, 1, q), pool)
    expect(run(query)).toBeDefined()
    expect(run('设备的交付时间')).toBeDefined()
    expect(run(query, 'unknown')).toBeUndefined()
    expect(run('ZX-314')).toBeUndefined()
    expect(run('设备“未闭合')).toBeUndefined()
    expect(canAdaptFusion(query, ' ' + model.toLowerCase())).toBe(true)
    expect(canAdaptFusion('界'.repeat(513), model)).toBe(false)
    expect(canAdaptFusion(query, 'arbitrary')).toBe(false)
    sparse[0].score = NaN
    expect(run(query)).toBeUndefined()
    sparse[0].score = 0.8
    pool.get('p3')!.embedding![0] = -1
    expect(run(query)).toBeUndefined()
  })
  it('does not apply a special literal route to reduced-width vectors', () => {
    const { dense, sparse, pool, v } = sample(64)
    expect(
      adaptiveFusion(query, model, v, dense, sparse, fuseHybrid(dense, sparse, 1, query), pool),
    ).toBeUndefined()
  })
  it('rejects an update that would displace the only exact quoted source', () => {
    const { dense, pool, v } = sample()
    const sparse = [{ id: 'p39', score: 1 }]
    pool.set('p39', { ...pool.get('p39')!, text: '技术附件' })
    const q = '记录“技术附件”'
    const base = fuseHybrid(dense, sparse, 1, q)
    expect(base.slice().sort((a, b) => b.score - a.score)[0].id).toBe('p39')
    expect(adaptiveFusion(q, model, v, dense, sparse, base, pool)).toBeUndefined()
  })
  it.each([false, true])(
    'uses exactly one embedding per request and respects explicit grouping and deadlines (SQLite=%s)',
    async (sqlite) => {
      const { pool, v } = sample()
      const store = new MemoryStore()
      await store.putBase({ id: 'main', name: 'archive', description: '', createdAt: 1, updatedAt: 1 })
      for (const c of pool.values())
        await store.putDocument({
          id: c.docId,
          baseId: 'main',
          title: '设备记录',
          chunkCount: 1,
          createdAt: 1,
          updatedAt: 1,
          sourceType: 'text',
          charCount: c.text.length,
        })
      await store.putChunkBatch([...pool.values()])
      if (sqlite) {
        const db = new ChunkDatabase(':memory:')
        onTestFinished(() => db.close())
        db.putChunkBatch([...pool.values()])
        Object.assign(store, { retrievalLane: db })
      }
      const config = resolveConfig(Config({} as Config), {
        embeddingProvider: 'openai',
        embeddingModel: model,
        embeddingBaseUrl: 'https://fixture.invalid',
        rerankModel: '',
        mmrDiversity: 0,
        siblingChunks: 0,
        searchMode: 'hybrid',
        similarityThreshold: 0,
      })
      const calls = vi
        .spyOn(embed, 'embedTexts')
        .mockImplementation(async (_a, _b, _c, _d, texts) => texts.map(() => v.slice()))
      const engine = new KnowledgeSearch(
        () => store,
        () => config,
        () => {},
      )
      const req = { baseId: 'main', query, topK: 6, adaptive: true }
      const before = await engine.search({ ...req, adaptive: false })
      const after = await engine.search(req)
      expect(after.hits[0].text).toContain('ZX-314')
      expect(after.hits[0].docId).toBe(before.hits[0].docId)
      expect(after.scoreKind).toBe('adaptive_fusion')
      expect((await engine.search({ ...req, groupByDocument: true })).scoreKind).toBe('rrf')
      expect((await engine.search(req, { deadlineAt: Date.now() + 30000 })).scoreKind).toBe('rrf')
      expect(calls.mock.calls.map((x) => x[4])).toEqual([[query], [query], [query], [query]])
    },
  )
})
