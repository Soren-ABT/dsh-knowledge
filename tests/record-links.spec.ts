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
