import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { compileLexicalQuery, MAX_MATCH_TERMS } from '../src/knowledge/lexical-query.js'
import { Config } from '../src/knowledge/config.js'
import { baseConfigSchema } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import type { SearchResult } from '../src/knowledge/types.js'
import { rank } from '../src/knowledge/retrieval.js'
import { sharesKeywords } from '../src/tool-knowledge/auto-retrieve-query.js'

function chunk(id: string, text: string, baseId = 'b') {
  return { id, docId: id, index: 0, baseId, text }
}

async function mount() {
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(KnowledgeService, Config({} as Config))
  return ctx.knowledge
}

describe('lexical candidate selection', () => {
  it('finds both halves of an unspaced Chinese query before and after warmup (#102)', async () => {
    const db = new ChunkDatabase(':memory:')
    try {
      db.putChunks([
        chunk('target', '财务收到发票后交经理审批。'),
        chunk('receipt', '电子发票的抬头'),
        chunk('hidden', '发票审批', 'hidden'),
        ...Array.from({ length: 2050 }, (_, i) => chunk('filler-' + i, '日常值班记录' + i)),
      ])
      for (const warm of [false, true]) {
        if (warm) await db.prepareHanIndex()
        const result = await db.lexical('发票审批', ['b'], 5)
        expect(result.hits[0].id).toBe('target')
        expect(result.hits.every(row => row.baseId === 'b')).toBe(true)
      }
    } finally { db.close() }
  })

  it('does not inject a shared question tail, generic action, or a longer code', () => {
    expect(sharesKeywords('我想申请休假', '申请火星移民的条件')).toBe(false)
    expect(sharesKeywords('怎么申请休假', '怎么写文档')).toBe(false)
    expect(sharesKeywords('我想申请休假', '请提前申请休假')).toBe(true)
    expect(sharesKeywords('出现P2应该联系谁', '出现 P20 故障')).toBe(false)
    expect(sharesKeywords('出现P2应该联系谁', '接到p2后通知经理')).toBe(true)
  })

  it('does not turn boilerplate repeated across a large library into strong pair evidence', async () => {
    const db = new ChunkDatabase(':memory:')
    try {
      db.putChunks(Array.from({ length: 540 }, (_, i) => chunk('form-' + i, '各项申请的审批流程：表单' + i)))
      expect((await db.lexical('如何申请登月？', ['b'], 5)).hits).toEqual([])
      expect((await db.lexical('申请', ['b'], 5)).hits).toHaveLength(5)
    } finally { db.close() }
  })

  it('samples long Chinese turns without logging them or losing the final topic (#103)', async () => {
    const db = new ChunkDatabase(':memory:')
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const long = Array.from({ length: 200 }, (_, i) => String.fromCodePoint(0x20000 + i)).join('') + '冷却泵'
      const compiled = compileLexicalQuery(long + ' ticket_9999')
      expect(compiled.match).toHaveLength(MAX_MATCH_TERMS)
      expect(compiled.match).toContain('ticket_9999')
      expect(compiled.match).toContain('冷却泵')
      expect(compiled.match.every(term => !/\p{Cs}/u.test(term))).toBe(true)
      db.putChunks([chunk('pump', '冷却泵维护周期为五周')])
      expect((await db.lexical(long, ['b'], 3)).hits[0].id).toBe('pump')
      expect(warn).not.toHaveBeenCalled()
    } finally { warn.mockRestore(); db.close() }
  })

  it.each([0, 600])('finds separated pairs with scope, exclusions and current FTS data (%i distractors)', async count => {
    const db = new ChunkDatabase(':memory:')
    try {
      db.putChunks([
        chunk('policy', '年假应至少提前三个工作日申请。'),
        chunk('excluded', '年假要提前多久申请？'),
        chunk('outside', '年假要提前多久申请？', 'other'),
        ...Array.from({ length: count }, (_, i) => chunk('background-' + i, '桌椅保养说明 ' + i)),
      ])
      const query = '年假要提前多久申请？'
      const filter = { excludeDocIds: ['excluded'] }
      const result = await db.lexical(query, ['b'], 1, filter)
      expect(result.hits.map(hit => hit.id)).toEqual(['policy'])
      expect(result.total).toBe(count + 1)
      expect(result.hits[0].score).toBeGreaterThan(0.12)
      await db.deleteChunks('policy')
      expect((await db.lexical(query, ['b'], 1, filter)).hits).toEqual([])
      await expect(db.lexical(query, ['b'], 10, filter, Date.now() - 1)).rejects.toMatchObject({ name: 'TimeoutError' })
    } finally { db.close() }
  })

  it('applies scope before the trigram expansion cap', async () => {
    const db = new ChunkDatabase(':memory:')
    try {
      const flood = ['年假', '提前', '申请'].flatMap(term => [...'abcdefghijklmnopq'].map(s => term + s)).join(' ')
      db.putChunks([chunk('target', '年假须交单，提前通知，申请需要审批。'),
        ...Array.from({ length: 512 }, (_, i) => chunk('filler-' + i, '配送条款' + i)),
        chunk('other', flood, 'private'), chunk('hidden', flood)])
      const response = await db.lexical('年假要提前多久申请？', ['b'], 3, { excludeDocIds: ['hidden'] }, Date.now() + 5000)
      expect(response.hits.map(hit => hit.id)).toEqual(['target'])
    } finally { db.close() }
  })

  it('does not use a zero-score memory hit as an RRF vote', () => {
    const options = { topK: 3, threshold: 0, mmr: false, mmrLambda: 0 }
    const rows = [{ id: 'wrong', text: 'pottery' }, { id: 'close', text: 'telescope', embedding: [1, 0] }]
    expect(rank('quantum', rows, { ...options, mode: 'lexical' })).toEqual([])
    const hybrid = rank('quantum', rows, { ...options, mode: 'hybrid', queryVector: [1, 0] })
    expect(hybrid.map(hit => hit.id)).toEqual(['close'])
    expect(hybrid[0].lexicalScore).toBeUndefined()
  })

  it('honors relative vector weight in memory and requires the requested short code', () => {
    const options = { topK: 2, threshold: 0, mmr: false, mmrLambda: 0 }
    const rows = [{ id: 'a', text: 'P20 issue', embedding: [1, 0] }, { id: 'b', text: 'P2 issue', embedding: [0, 1] }]
    expect(rank('P2 issue', rows, { ...options, mode: 'lexical' }).map(hit => hit.id)).toEqual(['b'])
    for (const weight of [0.1, 5]) {
      const hits = rank('P2 issue', rows, { ...options, mode: 'hybrid', queryVector: [1, 0], rrfVectorWeight: weight })
      expect(hits.find(hit => hit.id === 'a')!.score).toBeCloseTo(weight / (weight + 1))
    }
  })

  it('retains a mixed priority identifier and ignores English glue words when ranking', async () => {
    const db = new ChunkDatabase(':memory:')
    try {
      db.putChunks([chunk('incident', '出现p2优先级的事件由负责人处理'),
        chunk('coupon', 'P20 领券'), chunk('code', 'XP2 P2_backup 优先级 事件'),
        chunk('id', 'A Nebula shipment code contains ten digits'), chunk('other', 'This is a code file')])
      for (const query of ['出现P2应该联系谁？', 'P2', 'P2 优先级', 'P2 事件']) {
        expect((await db.lexical(query, ['b'], 3)).hits.map(hit => hit.id)).toEqual(['incident'])
      }
      expect((await db.lexical('P2 优先级', ['b'], 3, { excludeDocIds: ['incident'] })).hits).toEqual([])
      expect((await db.lexical('How long is a Nebula shipment code', ['b'], 1)).hits[0].id).toBe('id')
    } finally { db.close() }
  })

  it('matches short phrases spanning multiple scripts', async () => {
    const db = new ChunkDatabase(':memory:')
    try {
      db.putChunks([chunk('mixed', '如何用AI模型预测流量'), chunk('other', '模型参考')])
      for (const query of ['AI模型', '用AI']) {
        expect((await db.lexical(query, ['b'], 3)).hits.map(hit => hit.id)).toEqual(['mixed'])
      }
    } finally { db.close() }
  })

  it('never matches unrelated terms solely because a vector request falls back', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'catalog' })
    await service.addTextDocument({ baseId: base.id, title: 'guide', content: 'alpha beta' })
    const args = { mode: 'vector' as const, threshold: 0.99, baseId: base.id }
    expect((await service.search({ ...args, query: 'alpha' })).hits).toHaveLength(1)
    expect((await service.search({ ...args, query: 'saturn', queries: ['venus'] })).hits).toEqual([])
  })
})

describe('search API', () => {
  it('preserves citations and filters before opt-in document grouping over HTTP (#105)', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'orbit', config: { chunkSize: 128, chunkOverlap: 0 } })
    const add = (title: string, content: string) => service.addTextDocument({ baseId: base.id, title, content })
    const a = await add('A', Array.from({ length: 8 }, (_, i) =>
      '## Section ' + (i + 1) + '\n\n' + 'orbit '.repeat(8) + (i + 1)).join('\n\n'))
    const b = await add('B', 'orbit: The service has a 30 second timeout.')
    const c = await add('C', 'orbit: Configure the retry limit in the client settings.')
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('missing prefix')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('no address')
    const post = (extra: object) => fetch(`http://127.0.0.1:${address.port}/knowledge/search`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query: 'orbit', mode: 'lexical', topK: 3, ...extra }),
    })
    const hits = async (extra: object) => {
      const response = await post(extra)
      expect(response.status).toBe(200)
      return ((await response.json()) as { value: SearchResult }).value.hits
    }
    const legacy = await hits({})
    expect(legacy.map(h => h.docId)).toEqual([a.id, a.id, a.id])
    const grouped = await hits({ groupByDocument: true })
    expect(grouped.map(h => h.docId)).toEqual([a.id, b.id, c.id])
    expect(grouped[0]).toEqual(legacy[0])
    const filtered = await hits({ groupByDocument: true, queries: ['client'], filter: { excludeDocIds: [b.id] } })
    expect(new Set(filtered.map(h => h.docId))).toEqual(new Set([a.id, c.id]))
    expect(await hits({ groupByDocument: true, baseIds: [] })).toEqual([])
    for (const invalid of [{ groupByDocument: 'false' }, { exactVector: 1 }, { filter: { docIds: null } }, { baseIds: null },
      { queries: 4 }, { mode: ['lexical'] }, { filter: { titleIncludes: [] } }, { mmr: 'yes' },
      { threshold: 'yes' }, { topK: 0.3 }, { query: 'x'.repeat(2001) }, { baseId: base.id, baseIds: [] }]) {
      const response = await post(invalid)
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ error: { code: 'invalid_request' } })
    }
  })

  it('avoids sending excerpts from an opted-out base to the global reranker', async () => {
    const service = await mount()
    await service.setConfig({ rerankModel: 'remote', rerankBaseUrl: 'https://rerank.invalid', rerankApiKey: 'demo' })
    const a = await service.createBase({ name: 'shared' })
    const b = await service.createBase({ name: 'private', config: { rerankEnabled: false } })
    expect(baseConfigSchema.parse(b.config)).toEqual({ rerankEnabled: false })
    expect(service.getConfigFor(b.id).rerankModel).toBe('')
    expect(service.rerankSettings([a, b])).toBeUndefined()
    for (const base of [a, b]) {
      await service.addTextDocument({ baseId: base.id, title: base.name, content: 'meteor ' + base.name })
    }
    const send = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected remote call'))
    try {
      for (const queries of [undefined, ['shared']]) {
        const result = await service.search({ query: 'meteor', queries, mode: 'lexical' })
        expect(result.hits).toHaveLength(2)
        expect(result.reranked).toBe(false)
      }
      expect(send).not.toHaveBeenCalled()
      await service.renameBase(b.id, { config: { rerankEnabled: true } })
      expect(service.getConfigFor(b.id).rerankModel).toBe('remote')
      expect(service.rerankSettings([a, b])?.model).toBe('remote')
    } finally { send.mockRestore() }
  })
})
