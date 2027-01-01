import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { expect, test } from 'vitest'
import { RecordLinks, conflictingRecord, focusedRecord } from '../src/knowledge/record-links.js'
import { citationChunkId, compactCitation, shortCitation } from '../src/tool-knowledge/short-citation.js'
import { mountGrounding } from './helpers/grounding.js'

function records(...entries: string[][]) {
  const index = new RecordLinks(entries.map(([id, , title]) => ({ id, title: title ?? id })))
  for (const [id, text, title] of entries) index.add(id, text, title ?? id)
  return index
}

test('unrelated attributes, ambiguous subjects and historical queries do not create a link', () => {
  const index = records(['register', '青龙设备负责人是王工 AB-12，参阅《附录》。'],
    ['price', 'AB-12 单价 88 元。'], ['old', '已作废，ZZ-47 单价 999 元。', '附录.txt'])
  expect(index.find('青龙设备单价多少？')).toMatchObject({ anchor: 'register', members: ['price'], links: [] })
  for (const question of ['玄武项目负责人是谁？', '青龙历史价格？', '青龙 AB-12 成本？', '青龙和玄武分别多少钱？'])
    expect(index.find(question)).toBeUndefined()
  const duplicate = records(['a', '青龙机械 AB-12'], ['b', '青龙站点 CB-14'])
  expect(duplicate.find('青龙设备单价多少？')).toBeUndefined()
  expect(conflictingRecord('AB-1234 价格 9', 'ab-12')).toBe(true)
  expect(conflictingRecord('AB-12 价格 9', 'ab-12')).toBe(false)
  expect(conflictingRecord('XX-12 价格 9', 'ab-12')).toBe(false)
  expect(conflictingRecord('AB-21 设备型号 C50', 'ab-12')).toBe(true)
  expect(conflictingRecord('AB-21 与 AB-22 是同一批交付', 'ab-12')).toBe(false)
})

test('an amendment never follows the links or the key of the superseded draft', () => {
  const index = records(['a', '青龙现行 AB-12，初稿曾引用《附录》和 AB-13。'],
    ['b', 'AB-12 今日价格 5 元'], ['c', 'AB-13 今日价格 9 元'], ['d', '早期价格 10 元', '附录.txt'])
  expect(index.find('青龙现行价格？')).toMatchObject({ codes: ['ab-12'], members: ['b'], links: [] })
})

test('a directory with a missing branch cannot bridge two groups', () => {
  const index = records(['a', '青龙两机 AB-12、AB-13。'], ['b', 'AB-12 单价 6 元。'])
  expect(index.find('青龙两机分别多少钱？')).toBeUndefined()
})

test('the subject can follow a code, but a shared field cannot override a stronger direct answer', () => {
  const docs = [
    ['note', 'Dispatch KX-672 was issued for the Millbank ferry service.'],
    ['fact', 'KX-672 leaves from pier 7.'],
    ['memo', '注意。凭证 RM-010 已下发，供东湖音乐节志愿者使用。'],
    ['time', 'RM-010 请在下午四点签到。'],
    ['other', '青龙采购价格参见 DT-35。'], ['irrelevant', 'DT-35 单价三元。'],
    ['direct', '玄武采购价格为八百元。'],
  ]
  const index = records(...docs)
  const hits = docs.map(([docId, text]) => ({ docId, text }))
  expect(index.find('Where does the Millbank ferry service leave from?', hits))
    .toMatchObject({ anchor: 'note', members: ['fact'] })
  expect(index.find('哪天需要为东湖音乐节志愿者签到？', hits))
    .toMatchObject({ anchor: 'memo', members: ['time'] })
  expect(index.find('玄武采购价格多少？', hits.reverse())).toBeUndefined()
  expect(index.find('Which pier is used for KX-672 on the current timetable?', hits)).toBeUndefined()
})

test('current references do not reintroduce a cancelled booking or a withdrawn value', () => {
  const docs = [['notice', 'The Greenway recital uses MP-132 instead of the cancelled booking NE-141.'],
    ['booked', 'MP-132 reserves studio eight.'], ['old', 'NE-141 reserved studio five.'],
    ['cancelled', 'MP-132 reserved studio four. This booking was canceled.']]
  const index = records(...docs)
  expect(index.find('Which studio for the Greenway recital?', docs.map(([docId, text]) => ({ docId, text }))))
    .toMatchObject({ anchor: 'notice', codes: ['mp-132'], members: ['booked'] })
})

test('match full mixed-format keys without joining measurements or adjacent keys', () => {
  for (const code of ['47-RNG', 'M2R8', 'VM.100', 'PO:039']) {
    const index = records(['a', '雪山索道索引 ' + code], ['b', code + ' 票价五十元。'],
      ['c', code + '9 票价三十元。'], ['d', '34.2 公斤，14:20 开始。'])
    expect(index.find('雪山索道票价多少？')).toMatchObject({ members: ['b'] })
  }
  expect(conflictingRecord('48-RNG 票价七十元', '47-rng')).toBe(true)
  expect(conflictingRecord('47-RNG 票价三十元', '47-rng')).toBe(false)
})

test('declared aliases need one live destination and no competing owner', () => {
  const query = 'Where do I return the Westmere theatre costumes?'
  const hit = { docId: 'a', text: 'The Westmere theatre uses the alias Blue Wing for costumes.' }
  const entries = [['a', hit.text], ['b', 'Blue Wing must be returned to reception.'],
    ['c', 'Blue Wings can be returned by mail.']]
  const build = (docs: string[][]) => {
    const index = records(...docs)
    index.bindLabels(new Map(docs.map(([id, text]) => [id, text])))
    return index.find(query, [hit])
  }
  expect(build(entries)).toMatchObject({ members: ['b'] })
  expect(build([entries[0], ['b', 'Blue Wing South returns by mail.']])?.members).toEqual([])
  expect(build([...entries, ['d', 'Blue Wing also has a night deposit box.']])).toBeUndefined()
  expect(build([...entries, ['d', 'Our clinic uses the alias Blue Wing.']])).toBeUndefined()
  expect(conflictingRecord('今天我们在北海湾附近考察。', '北海路')).toBe(false)
  expect(conflictingRecord('北海湾的营业时间。', '北海路')).toBe(true)
})

test('do not choose one attribute from a multi-field question', () => {
  const facts = [{ text: 'AS-71 采购单价 20 元。' }, { text: 'AS-71 数量 5 件。' }]
  for (const join of ['及', '与', '或', '、'])
    expect(focusedRecord('产品采购单价' + join + '数量', facts)).toBe(false)
})

test('only explicit unambiguous document titles can provide a keyless link', async () => {
  const { service, baseId, search } = await mountGrounding()
  await service.addTextDocument({ baseId, title: '流程', content: '白鹤计划审批时间详见《晨光说明》。' })
  await service.addTextDocument({ baseId, title: '晨光说明.txt', content: '审批时间为三月十五日。' })
  const result = await search('白鹤计划审批时间是什么时候？', 256, true)
  expect(result.text).toContain('[晨光说明] 审批时间为三月十五日。')
  expect(result.refs).toHaveLength(2)
  await service.addTextDocument({ baseId, title: '另一目录/晨光说明.txt', content: '审批时间为四月十五日。' })
  await service.waitForIdle()
  const duplicate = await service.search({ query: '白鹤计划审批时间是什么时候？', baseId, mode: 'lexical',
    multiHop: true, adaptive: true, groupByDocument: true, topK: 4 })
  expect(duplicate.linkedRecords).toBeUndefined()
})

test('an unresolved link preserves the known fact and never borrows a neighbouring code', async () => {
  const { service, baseId, search } = await mountGrounding()
  for (const [title, content] of [['卡片', '新林社区活动登记为 BN-348，联系人是赵工。'],
    ['报价', 'BN-384 活动押金需要九十元。'], ...Array.from({ length: 7 }, (_, i) => ['备忘' + i, '运动与日常作息 ' + i])])
    await service.addTextDocument({ baseId, title, content })
  const missing = await search('新林社区活动押金需要多少元？', 256, true)
  expect(missing.text).toContain('未检索到同编号')
  expect(missing.text).toContain('赵工')
  expect(missing.text).not.toContain('九十元')
  expect((await search('BN-384 活动押金', 256, true)).text).toContain('九十元')
  const correct = await service.addTextDocument({ baseId, title: '补录', content: 'BN-348 活动押金为三十元。' })
  const found = await search('新林社区活动押金需要多少元？', 256, true)
  expect(found.text).not.toContain('未检索到同编号')
  expect(found.refs.some(r => r.docId === correct.id)).toBe(true)
  const long = await service.addTextDocument({ baseId, title: '随笔', content: '普通长文。'.repeat(3500) })
  await service.waitForIdle()
  expect(service.getDocument(long.id)?.chunkCount).toBeGreaterThan(1)
  const mixed = await search('新林社区活动押金需要多少元？', 256, true)
  expect(mixed.text).toContain('三十元')
  expect(mixed.text).not.toContain('九十元')
  await service.deleteDocument(correct.id)
  const removed = await search('新林社区活动押金需要多少元？', 256, true)
  expect(removed.text).not.toContain('三十元')
  expect(removed.text).not.toContain('未检索到同编号')
})

test('only a single unambiguous fact may shorten the visible group', () => {
  const rows = [{ text: 'AB-12 total fuel cost was 14 euros.' }, { text: 'AB-12 service interval is 3 days.' }]
  expect(focusedRecord('What was the fuel cost?', rows)).toBe(true)
  expect(focusedRecord('What was the fuel cost and service interval?', rows)).toBe(false)
  expect(focusedRecord('What was the fuel cost?', [...rows, { text: 'A revised fuel cost of 11 euros.' }])).toBe(false)
  expect(focusedRecord('What was the fuel cost?', [...rows].reverse())).toBe(false)
})

test('both citation encodings preserve UUID boundaries and require canonical spelling', () => {
  for (const id of ['00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff',
    '00000000-1234-4123-a456-1234567890ff']) {
    expect(citationChunkId(compactCitation(id)!)).toBe(id)
    expect(citationChunkId(shortCitation(id)!)).toBe(id)
  }
  expect(citationChunkId('@~' + 'A'.repeat(21) + 'B')).toBeUndefined()
  expect(citationChunkId('@~' + 'A'.repeat(21))).toBeUndefined()
  expect(compactCitation('not-a-uuid')).toBeUndefined()
})

test('two-sided comparison keeps each side, respects filters and reopens only current chunks', async () => {
  const { service, baseId, search, ctx } = await mountGrounding()
  const docs: { id: string }[] = []
  for (const content of ['青龙两机分别登记为 AB-12、AB-13。', 'AB-12 两机单价 7 元。', 'AB-12 单价 7 元，含运费。',
    'AB-13 单价 15 元。', 'AB-13 已撤销单价 1 元。', 'AB-130 单价 999 元。', 'CD-12 单价 40 元。',
    '备用额度 18 元。', '仪器清单。', '保养站点。']) {
    docs.push(await service.addTextDocument({ baseId, title: '备忘 ' + docs.length, content }))
  }
  await service.waitForIdle()
  const query = '青龙两机单价分别是多少？'
  const request = { query, baseId, mode: 'lexical' as const, topK: 3, adaptive: true, groupByDocument: true, multiHop: true }
  const result = await service.search(request)
  expect(result.linkedRecords).toBe(3)
  expect(result.hits.map(h => h.docId)).toContain(docs[3].id)
  expect(result.hits.some(h => h.text.startsWith('AB-12 '))).toBe(true)
  expect((await service.search({ ...request, topK: 2 })).linkedRecords).toBeUndefined()
  expect((await service.search({ ...request, requireEvidence: true })).linkedRecords).toBeUndefined()
  expect((await service.search({ ...request, multiHop: false })).linkedRecords).toBeUndefined()
  const scoped = await service.search({ ...request, filter: { docIds: [docs[0].id] } })
  expect(scoped.linkedRecords).toBeUndefined()
  expect(scoped.hits.map(h => h.docId)).toEqual([docs[0].id])
  const visible = await search(query, 256, true)
  expect(visible.text).toContain('15 元')
  expect(visible.text).not.toContain('999 元')
  expect(visible.text).not.toContain('已撤销')
  const hit = result.hits.find(h => h.docId === docs[3].id)!
  const reference = compactCitation(hit.chunkId)!
  const expand = async () => {
    const reply = await ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [{ type: 'tool-call', id: ToolCallId(crypto.randomUUID()), name: 'knowledge_get_document',
        arguments: JSON.stringify({ documentId: reference }) }],
    })
    return reply.results[0].result
  }
  expect((await expand()).value).toMatchObject({ id: docs[3].id, readMode: 'context' })
  await service.deleteDocument(docs[3].id)
  await service.waitForIdle()
  expect((await expand()).isError).toBe(true)
  expect((await service.search(request)).hits.map(h => h.docId)).not.toContain(docs[3].id)
})
