import { expect, it, vi } from 'vitest'
import { composeContextWindow, estimateContextTokens } from '../src/knowledge/context.js'
import type { KnowledgeService } from '../src/knowledge/index.js'
import type { SearchHit } from '../src/knowledge/types.js'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/auto-retrieve.js'
import { evidenceConstraint } from '../src/tool-knowledge/auto-retrieve-query.js'
import { renderAutoRetrieveHit } from '../src/tool-knowledge/render.js'

const rerank = vi.hoisted(() => vi.fn())
vi.mock('../src/knowledge/rerank.js', () => ({ rerankCandidates: rerank }))

function hit(text: string, score = 0.9, baseId = 'a'): SearchHit {
  return {
    chunkId: crypto.randomUUID(), docId: crypto.randomUUID(), baseId, text, score,
    index: 0, documentTitle: '手册',
  }
}

function setup(hits: SearchHit[], weights = { a: 3, b: 3 }, remote = false) {
  const agent = { id: crypto.randomUUID(), inject() {} }
  const all = Object.keys(weights).map(id => ({ id, name: '资料库' + id }))
  const search = vi.fn(async () => ({ hits }))
  const knowledge = {
    isEnabled: () => true,
    getConfig: () => ({ autoRetrieve: true }),
    getConfigFor: (id: keyof typeof weights) => ({ autoRetrieve: true, autoRetrieveWeight: weights[id] }),
    resolveInvocationScope: () => ({ all, enabled: all }),
    search,
    rerankSettings: () => remote ? { model: 'test', baseUrl: 'https://example.invalid', apiKey: '' } : undefined,
    listChunks: (doc: string) => hits.filter(h => h.docId === doc).map(h => ({ id: h.chunkId })),
    warn: vi.fn(),
  } as unknown as KnowledgeService
  const ask = (query: string) => buildAutoRetrieveMessage(knowledge, agent, query)
  const read = async (query: string) => (await ask(query))?.message.content[0].text ?? ''
  return { ask, read, search, knowledge }
}

it.each([
  ['故障码 QX-908 和 QX-908A 分别代表什么？', 'QX-908', 'QX-908A'],
  ['Compare max_slots and min_slots', 'max_slots', 'min_slots'],
  ['比较 /v1/sync/export 与 /v2/sync/export 的差异', '/v1/sync/export', '/v2/sync/export'],
  ['比较 880001 和 880002 的记录', '880001', '880002'],
  ['比较 A-1 和 B-2', 'A-1', 'B-2'],
])('collects exact, independently cited subjects in one search for %s', async (query, first, second) => {
  const hits = [
    hit(first + ' 第一条证据', 0.95), hit(first + ' 次要资料', 0.9),
    hit(first + ' 第三条证据', 0.85), hit(second + ' 第二条证据', 0.8),
    hit(second + 'Plus 误导项', 0.99),
  ]
  const { ask, search } = setup(hits)
  const result = await ask(query)
  const text = result!.message.content[0].text
  expect(search).toHaveBeenCalledOnce()
  expect(text).toContain(hits[0].chunkId)
  expect(text).toContain(hits[3].chunkId)
  expect(text).toContain('第一条证据')
  expect(text).toContain('第二条证据')
  expect(text).not.toContain('误导项')
  expect(estimateContextTokens(text)).toBeLessThanOrEqual(640)
  result!.commit()
  expect(await ask(query)).toBeUndefined()
})

it('allocates scarce seats to cover a three-way comparison without crossing base limits', async () => {
  const { read } = setup([
    hit('PX-12 首份', 0.97, 'a'), hit('PX-13 独有', 0.95, 'a'), hit('PX-14 独有', 0.92, 'b'),
    hit('PX-12 备用', 0.8, 'b'),
  ], { a: 1, b: 2 })
  const text = await read('PX-12、PX-13 与 PX-14 有哪些区别？')
  expect(text).toContain('PX-12 备用')
  expect(text).toContain('PX-13 独有')
  expect(text).toContain('PX-14 独有')
  expect(text).not.toContain('首份')
})

it('does not reinterpret a product/version dependency or ordinary conjunction as a comparison', async () => {
  const { read } = setup([hit('EQ-123 设备说明'), hit('v5.0.1 新版说明')])
  expect(await read('EQ-123 在 v5.0.1 的行为有何区别？')).toBe('')
  expect(await read('查找 EQ-123 和 v5.0.1 兼容说明')).toBe('')
})

it('retains a standalone priority requirement when comparing API versions', async () => {
  const { read } = setup([hit('/v1/report/list P2 响应策略'), hit('/v2/report/list P1 响应策略')])
  expect(await read('比较 /v1/report/list 和 /v2/report/list 的 P2 响应策略')).toBe('')
})

it('withholds a comparison if a subject is missing, opted out, below the group floor or over quota', async () => {
  const query = '比较 TR-001 和 TR-002 的维护记录'
  const first = hit('TR-001 注意事项')
  for (const { read } of [
    setup([first, hit('TR-002A 注意事项')]),
    setup([first, hit('TR-002 故障', 0.82, 'b')], { a: 2, b: 0 }),
    setup([first, hit('TR-002 故障', 0.3)]),
    setup([first, hit('TR-002 故障')], { a: 1, b: 2 }),
  ]) expect(await read(query)).toBe('')
})

it('checks the complete set both before a remote rerank and after document deletion', async () => {
  rerank.mockClear()
  const query = '比较 TR-001 和 TR-002 的维护记录'
  const hits = [hit('TR-001 故障'), hit('TR-001 注意事项')]
  const { ask } = setup(hits, undefined, true)
  expect(await ask(query)).toBeUndefined()
  expect(rerank).not.toHaveBeenCalled()
  const second = hit('TR-002 故障')
  hits.push(second)
  rerank.mockImplementationOnce(async () => {
    const scores = new Map(hits.map(h => [h.chunkId, 0.93]))
    hits.pop()
    return scores
  })
  expect(await ask(query)).toBeUndefined()
  expect(rerank).toHaveBeenCalledOnce()
  hits.push(second)
  rerank.mockResolvedValueOnce(new Map(hits.map(h => [h.chunkId, 0.93])))
  expect(await ask(query)).toBeDefined()
})

it('gives a second requested measurement a seat ahead of repeated units', async () => {
  const { read } = setup([
    hit('吊缆总长度为 2 米', 0.94), hit('吊缆长度为 200 厘米', 0.9), hit('吊缆另有 4 米版本', 0.83),
    hit('吊缆重量为 3 公斤', 0.81),
  ])
  const text = await read('吊缆几米长、几公斤重？')
  expect(text).toContain('2 米')
  expect(text).toContain('3 公斤')
  expect(text.match(/\[source:/gu)).toHaveLength(3)
})

it('matches the requested column of a measurement table, including later rows', () => {
  const length = evidenceConstraint('延长线需要多少厘米？')
  const table = '| 产品 | 长度（厘米） | 保修（月） |\n| --- | --- | --- |\n| 常规 | 未测 | 12 |'
  expect(length(table)).toBe(false)
  expect(length(table + '\n| 加长 | 120 | 24 |')).toBe(true)
  expect(length('｜ 产品 ｜ 保修（月） ｜ 长度（厘米） ｜\n｜ 常规 ｜ 12 ｜  ｜')).toBe(false)
  expect(length('长度（厘米） | 150')).toBe(true)
})

it.each([
  ['设备需要多少瓦？', '功率为 12 W', '容量为 12 瓦时'],
  ['电池有多少瓦时？', '电池容量 60 Wh', '输出功率 65 瓦'],
  ['日志存储空间有多少 MB？', '日志可保留 2 GiB', '日志写入速度 10 MB/s'],
])('distinguishes units in %s', (query, supported, unsupported) => {
  const check = evidenceConstraint(query)
  expect(check(supported)).toBe(true)
  expect(check(unsupported)).toBe(false)
})

it.each([false, true])('excludes block IDs from support and crop focus, with context = %s', async windowed => {
  const make = (text: string) => {
    const entry = hit(text)
    const sourceSpans = [{
      blockType: 'text' as const, blockId: 'RQ-999', revision: 'manual',
      blockStart: 0, blockEnd: text.length, chunkStart: 0, chunkEnd: text.length,
    }]
    const chunk = { ...entry, sourceSpans, id: entry.chunkId }
    return windowed ? { ...entry, contextWindow: composeContextWindow([chunk], chunk) } : { ...entry, sourceSpans }
  }
  const short = make('报销需向主管提交材料。')
  const preview = renderAutoRetrieveHit(short, '部门', '报销 RQ-999')
  expect(preview.evidence).toContain('text:RQ-999')
  expect(preview.matchText).not.toContain('RQ-999')
  expect(await setup([short]).ask('报销编号 RQ-999')).toBeUndefined()
  const long = make('说明'.repeat(350) + '报销编号 RQ-999 已受理。')
  expect(await setup([long]).read('报销编号 RQ-999')).toContain('已受理')
})

it('keeps a complete identifier at the start of a selected sentence', async () => {
  const entry = hit('备注'.repeat(320) + '。RH-223 提交成功。' + '说明'.repeat(320) + '。')
  const query = '检查 RH-223'
  expect(renderAutoRetrieveHit(entry, '系统', query).matchText).toContain('RH-223 提交成功')
  expect(await setup([entry]).read(query)).toContain('RH-223 提交成功')
})

it('does not turn an identifier suffix lost at the budget edge into a new exact match', () => {
  const entry = hit('校准过程 ' + '参数'.repeat(20) + ' RQ-999999999999LONGVERSION')
  const crops = Array.from({ length: 140 }, (_, i) => renderAutoRetrieveHit(entry, '部门', '校准', 40 + i))
  const cut = crops.find(c => /RQ-\d+…$/u.test(c.evidence))
  expect(cut).toBeDefined()
  expect(cut!.matchText).not.toContain('RQ-')
})
