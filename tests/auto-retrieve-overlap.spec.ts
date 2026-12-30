import { expect, it, vi } from 'vitest'
import { composeContextWindow, estimateContextTokens } from '../src/knowledge/context.js'
import type { KnowledgeService } from '../src/knowledge/index.js'
import type { SearchHit } from '../src/knowledge/types.js'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/auto-retrieve.js'
import { repeatedPassage, VisibleEvidence } from '../src/tool-knowledge/auto-retrieve-overlap.js'
import { qualifierConstraint } from '../src/tool-knowledge/auto-retrieve-qualifiers.js'
import { cleanRetrieveQuery } from '../src/tool-knowledge/auto-retrieve-query.js'
import { renderAutoRetrieveHit } from '../src/tool-knowledge/render.js'

const rerank = vi.hoisted(() => vi.fn())
vi.mock('../src/knowledge/rerank.js', () => ({ rerankCandidates: rerank }))

function hit(id: string, text: string, index = 0): SearchHit {
  return { baseId: 'kb', docId: 'guide', documentTitle: 'Guide', chunkId: id, index, text, score: 0.9 }
}

function setup(hits: SearchHit[], remote = false) {
  const all = [{ id: 'kb', name: 'Library' }]
  const service = {
    isEnabled: () => true,
    getConfig: () => ({ autoRetrieve: true }),
    getConfigFor: () => ({ autoRetrieve: true, autoRetrieveWeight: 3 }),
    resolveInvocationScope: () => ({ all, enabled: all }),
    search: async () => ({ hits }),
    warn: vi.fn(),
    rerankSettings: () => remote ? { model: 'test', baseUrl: 'https://rerank.invalid', apiKey: '' } : undefined,
    listChunks: (id: string, _: number, offset: number) =>
      hits.filter(h => h.docId === id && h.index === offset).map(h => ({ id: h.chunkId })),
  } as unknown as KnowledgeService
  const agent = { id: 'test', inject() {} }
  return (query: string) => buildAutoRetrieveMessage(service, agent, query)
}

it('coalesces overlapping and touching UTF-16 ranges without counting any hidden gaps', () => {
  const range = (start: number, end: number) => JSON.stringify(['page', start, end])
  const coverage = new VisibleEvidence([range(10, 14), range(0, 4), range(2, 6), 'other'])
  expect(coverage.contains('page', 1, 6)).toBe(true)
  expect(coverage.contains('page', 4, 12)).toBe(false)
  expect(coverage.contains('other', 9, 12)).toBe(true)
  const candidate = { hit: hit('page', '0123456789abcd'), score: 1, evidence: '', matchText: '', evidenceKeys: ['page'] }
  expect(coverage.covers(candidate)).toBe(false)
  expect(coverage.covers({ ...candidate, evidenceKeys: [range(3, 5), range(10, 13)] })).toBe(true)
  coverage.add([range(6, 10)])
  expect(coverage.covers(candidate)).toBe(true)
  expect(coverage.contains('page', 1, 15)).toBe(false)
})

it('suppresses a contained partial preview only after successful delivery and still admits unseen text', async () => {
  const full = 'payment invoice line one. payment invoice line two. payment invoice line three.'
  const entry = hit('ledger', full)
  function excerpt(start: number, end: number): SearchHit {
    const source = { ...entry, id: entry.chunkId }
    const window = composeContextWindow([source], source)
    const anchor = {
      ...window.anchor, text: full.slice(start, end), textStart: start, textEnd: end,
      truncatedStart: start > 0, truncatedEnd: end < full.length,
    }
    return { ...entry, contextWindow: { ...window, anchor } }
  }
  const hits = [excerpt(0, full.lastIndexOf('payment'))]
  const ask = setup(hits)
  const first = await ask('invoice line')
  hits[0] = excerpt(full.indexOf('payment', 1), full.lastIndexOf('payment'))
  expect(await ask('invoice line')).toBeDefined()
  first!.commit()
  expect(await ask('invoice line')).toBeUndefined()
  hits[0] = excerpt(full.lastIndexOf('payment'), full.length)
  expect((await ask('invoice line'))?.message.content[0].text).toContain('three')
})

it('saves a repeated neighbour while retaining both fresh anchors and their citation ids', async () => {
  const entries = [hit('a', 'Invoice upload in the portal.'), hit('b', 'Shared instructions for employees.', 1),
    hit('c', 'Invoice corrections via the help desk.', 2)]
  const chunks = entries.map(h => ({ ...h, id: h.chunkId }))
  const hits = [0, 2].map(i => ({ ...entries[i], contextWindow: composeContextWindow(chunks, chunks[i]) }))
  const canonical = hits.map(h => renderAutoRetrieveHit(h, 'Library', 'invoice').evidence).join('\n\n')
  const message = await setup(hits)('invoice')
  const text = message!.message.content[0].text
  expect(text.match(/Shared instructions/g)).toHaveLength(1)
  for (const part of ['chunkId=a', 'chunkId=c', 'upload in the portal', 'via the help desk']) expect(text).toContain(part)
  expect(estimateContextTokens(text.slice(text.indexOf('[source:')))).toBeLessThan(estimateContextTokens(canonical))
  expect(hits[1].contextWindow.before).toHaveLength(1)
})

it('keeps a shared subject when trimming it would detach a numeric value from its identifier', async () => {
  const entries = [hit('a', 'Timing mode.'), hit('b', 'Unit ZX-701', 1), hit('c', 'Duration 17 seconds.', 2)]
  const chunks = entries.map(h => ({ ...h, id: h.chunkId }))
  const hits = [0, 2].map(i => ({ ...entries[i], contextWindow: composeContextWindow(chunks, chunks[i]) }))
  const text = (await setup(hits)('ZX-701'))!.message.content[0].text
  expect(text).toContain('17 seconds')
  expect(text.match(/ZX-701/g)).toHaveLength(2)
})

it('makes room for an independent source when two flanking windows fully cover the middle winner', async () => {
  const entries = ['opening', 'review', 'approval', 'transfer'].map((step, i) => hit('s' + i, 'Invoice ' + step, i))
  const chunks = entries.map(h => ({ ...h, id: h.chunkId }))
  const hits = [0, 1, 2].map(i => ({ ...entries[i], contextWindow: composeContextWindow(chunks, chunks[i]) }))
  const exception = { ...hit('extra', 'Invoice exception'), docId: 'exceptions' }
  const text = (await setup([...hits, exception])('invoice'))!.message.content[0].text
  for (const item of [...entries, exception]) expect(text.split(item.text)).toHaveLength(2)
  expect(text).toContain('docId=exceptions')
  expect(text.match(/\[source:/g)).toHaveLength(3)
})

it('uses one reranker input for identical text but preserves different source citations and opposite claims', async () => {
  const first = hit('a', 'Invoice filing is permitted.')
  const hits = [
    first, { ...first, chunkId: 'b', index: 1 }, { ...first, chunkId: 'c', docId: 'second' },
    hit('d', 'Invoice filing is not permitted.', 2),
  ]
  rerank.mockImplementationOnce(async (_url, _model, _key, _query, docs: { id: string }[]) =>
    new Map(docs.map(d => [d.id, 0.9])))
  const ask = setup(hits, true)
  const message = await ask('invoice filing')
  const text = message!.message.content[0].text
  expect(rerank.mock.calls[0][4].map((d: { id: string }) => d.id)).toEqual(['a', 'd'])
  expect(text).toContain('chunkId=a')
  expect(text).not.toContain('chunkId=b')
  expect(text).toContain('docId=second')
  expect(text).toContain('not permitted')
  message!.commit()
  expect(await ask('invoice filing')).toBeUndefined()
  expect(rerank).toHaveBeenCalledOnce()
})

it('does not conflate another base, a different section, a revision or a structured page', () => {
  const a = hit('a', 'Voltage 12 V')
  const b = hit('b', a.text)
  expect(repeatedPassage(a, b)).toBe(true)
  for (const variant of [{ baseId: 'other' }, { heading: 'Exceptions' }, { processingRevision: 'new' },
    { text: 'Voltage 13 V' }, { sourceSpans: [{
      pageIndex: 2, blockType: 'text' as const, blockId: 'p2', revision: 'r1',
      chunkStart: 0, chunkEnd: 7, blockStart: 0, blockEnd: 7,
    }] }]) expect(repeatedPassage(a, { ...b, ...variant })).toBe(false)
})

it.each([
  ['河道冬季开放时间', '河道开放时间为夏季上午九点。', '河道全年开放。'],
  ['What is the autumn festival schedule?', 'Spring festival opens on Saturday.', 'Fall schedule begins Friday.'],
  ['2026年通行证政策', '2024年通行证不再发放。', '2024年起允许在线申请通行证。'],
  ['What is the 2025 Marina fee?', 'During 2023 Marina charged 52 euros.', 'Marina charges €8 per day.'],
  ['What is the Orion cloud storage fee?', 'Orion cloud storage holds files for 3 days.', 'Orion cloud storage is free for 7 days.'],
  ['What is the Orion cloud storage fee?', 'Premium hotel storage fee is 17 dollars.', 'Orion cloud storage costs 4/month.'],
])('distinguishes incompatible periods or amounts for %s', (query, wrong, right) => {
  const check = qualifierConstraint(query, cleanRetrieveQuery(query))
  expect(check(wrong)).toBe(false)
  expect(check(right)).toBe(true)
})

it('keeps mixed periods, general procedures and separately expressed clauses of a compound request', () => {
  for (const [query, source] of [
    ['夏季和冬季分别几点开放？', '冬季开放时间为八点。'],
    ['春季如何注册？', '请先在线预约注册。'],
    ['Compare winter and summer opening hours', 'Summer opening hours 10–16.'],
    ['What are the permit duration and fee?', 'Permits last 9 days.'],
    ['What is the CPU cost?', 'Rendering requires 4 hours.'],
    ['How much is the 2026 permit fee?', 'Permits can be bought for 2025 dollars.'],
    ['2026年面板费率', '面板型号 FX-2024 年内价格300元。'],
    ['How much does the museum cost?', 'The first 2 days are included in your plan.'],
    ['How much does the museum cost?', 'The museum charges £2 for 3 hours.'],
    ['Spring Boot release', 'Winter release of Spring Boot.'],
  ]) expect(qualifierConstraint(query, cleanRetrieveQuery(query))(source)).toBe(true)
})

it.each([
  ['How much is the train reservation surcharge?', 'Train reservation collection is every second Monday.', 'Train reservations are complimentary.'],
  ['What is the Oak district admission price?', 'Oak district admission requires a paper ticket.', 'Oak district admission: 11.50'],
  ['Which warranty does Alpine offer for faulty helmets?', 'Faulty wheels can be replaced at the depot.', 'Alpine repairs helmets at no cost.'],
  ['Is there a return policy for lanterns?', 'Lanterns ship in three colours.', 'Lanterns may be returned within a month.'],
  ['What is the Wednesday ferry schedule?', 'Tuesday departures begin at 6.', 'Mon–Fri departures begin at 6.'],
  ['What time does the gallery open on Saturday?', 'The gallery opens at 9.', 'The gallery opens at 10 on weekends.'],
  ['星期一末班车几点开？', '周日末班车 19:00。', '每周五至周二，末班车 20:30。'],
  ['中秋节当天几点闭馆？', '工作日 18:00 闭馆，周末 17:00。', '法定节假日按周末时间执行，17:00 闭馆。'],
  ['海港新城有夜间班车吗？', '图书馆夜间请安静。', '海港新城的夜间交通可乘专线巴士。'],
  ['引桥的基础加固一共用了几天？', '五月先立项，试验用了两周。后来开展基础加固。', '基础加固已完成。工期共三周。'],
])('only accepts relevant field or schedule evidence for %s', (query, unrelated, relevant) => {
  const check = qualifierConstraint(query, cleanRetrieveQuery(query))
  expect(check(unrelated)).toBe(false)
  expect(check(relevant)).toBe(true)
})

it.each([
  ['What time does the Sunday tour start?', 'All tours start at 8 daily.'],
  ['周日营业时间是什么？', '星期天营业时间为早上八点至下午五点。'],
  ['What is the Wednesday schedule?', 'Wed. arrivals at 10.'],
  ['What is the Sunday rehearsal schedule?', 'Friday through Monday at 13:00.'],
  ['周三的营业时间？', '周一至五早八点开门。'],
  ['When does the museum open on Sunday and how much is the ticket?', 'All tickets cost $12.'],
  ['How long is the warranty?', '18 months after purchase.'],
  ['What guarantees does the solver provide?', 'The estimates converge uniformly.'],
  ['端午节当天几点闭馆？', '全年每天 20:00 闭馆。'],
  ['What do the Sunday school volunteers wear?', 'Volunteers wear green jackets.'],
  ['Which warranty and delivery options apply?', 'Delivery by train is available.'],
  ['这次重新铺装用了几天？', '改造历时两周。'],
  ['本期的机械检修持续了几天？', '历时三个工作日。机械检修完毕。'],
  ['怎样联系售后部门？', '请通过原订单与客服取得联系。'],
])('allows aliases and indirect or unrelated requests for %s', (query, source) => {
  expect(qualifierConstraint(query, cleanRetrieveQuery(query))(source)).toBe(true)
})

it.each([
  ['每个数据包支持导入多少行？', '支持 UTF-16，保留 4 位小数。', '每批允许 15,000 条记录。'],
  ['导出结果最多几行？', '第12行设置了示例。', '可导出十二万行。'],
  ['How many seats are included?', 'Memo 448. No extra seats were requested.', 'The bundle grants twelve users.'],
  ['How many seats are included?', '| Tier | Seats | Devices |\n| Open | Pending | 10 |', '| Tier | Seats | Devices |\n| Open | 15 | - |'],
  ['试验台有多少米高？', '外壳间隙不能超过 2 mm。', '试验台高度 1300 mm，外壳间隙为 2 mm。'],
  ['木板的宽度是多少厘米？', '木板厚度为 33 mm。', '宽度为 1.2 米。'],
  ['接口的处理速率是多少？', '响应时间为 15 ms。', '负载保持 900QPS。'],
  ['What is the throughput?', 'Median latency 4ms.', 'Current peak 25 MiB/s.'],
  ['Which courier handles parcels for the Alder field team?', 'The operations team handles orders monthly.', 'Alder dispatches parcels with Coast Logistics.'],
  ['What time does the service desk open?', 'The service desk checks invoices.', 'The service desk opens at 7 am.'],
  ['Can I buy a charger for the tablet?', 'The tablet has a compact charger.', 'The charger is sold separately.'],
])('requires compatible attributes or an informative topic for %s', (query, unrelated, relevant) => {
  const check = qualifierConstraint(query, cleanRetrieveQuery(query))
  expect(check(unrelated)).toBe(false)
  expect(check(relevant)).toBe(true)
})

it.each([
  ['How many users can log in?', 'Unlimited concurrent users.'],
  ['What time does the gate open?', 'The gate opens twenty minutes after sunrise.'],
  ['Can we purchase the old tools?', 'The old tools are no longer available.'],
  ['导出结果有多少行？', '记录数无上限。'],
  ['桌子长几米？', '实测 830 mm。'],
  ['推车有多少米高？', '从 1200 mm 处释放，检查间隙。'],
  ['第几行是导出说明？', '查看最后一行。'],
  ['哪几行需要签名？', '封面的空白处需要签名。'],
  ['最多可带多少行李？', '每人可带两件。'],
  ['How long is the warranty?', 'The height adjustment is covered for two years.'],
  ['How many seats and when are renewals?', 'Renewals occur annually.'],
])('keeps count aliases, convertible values and separate answers for %s', (query, source) => {
  expect(qualifierConstraint(query, cleanRetrieveQuery(query))(source)).toBe(true)
})
