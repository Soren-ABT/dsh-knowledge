import { expect, it } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { rankHanPassages } from '../src/knowledge/han-relevance.js'

const entry = (id: string, text: string, baseId = 'base') => ({ id, docId: id, index: 0, baseId, text })

it('recovers corroborating characters below a crowded Han cutoff without leaving scope', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    // The same indexed bigram and BM25 length on every in-scope row.
    // Only the late match contains both remaining characters, separated.
    db.putChunkBatch([
      ...Array.from({ length: 2050 }, (_, i) => entry('other-' + i, '培训记录')),
      ...Array.from({ length: 140 }, (_, i) => entry('tie-' + i, '温控记录')),
      entry('late', '温控记录 红 线'), entry('hidden', '温控红线', 'private'), entry('excluded', '温控红线'),
    ])
    await db.prepareHanIndex()
    const search = (deadline?: number) => db.lexical('温控红线', ['base'], 3, { excludeDocIds: ['excluded'] }, deadline)
    for (const deadline of [undefined, Date.now() + 10_000]) {
      expect((await search(deadline)).hits.map(r => r.id)).toEqual(['late', 'tie-0', 'tie-1'])
    }
    await db.deleteChunks('late', 'base')
    expect((await search()).hits.map(r => r.id)).toEqual(['tie-0', 'tie-1', 'tie-2'])
  } finally { await db.close() }
})

it('bounds extra candidates and leaves passages with a heading on the regular path', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    db.putChunkBatch([
      ...Array.from({ length: 2050 }, (_, i) => entry('other-' + i, '仓库日志')),
      ...Array.from({ length: 350 }, (_, i) => entry('tie-' + i, '飞行记录')),
      entry('late', '飞行记录 区 域'),
      ...Array.from({ length: 90 }, (_, i) => ({ ...entry('title-' + i, '维护记录'), context: '目录' })),
      { ...entry('late-title', '维护记录 费 用'), context: '目录' },
    ])
    await db.prepareHanIndex()
    for (const deadline of [undefined, Date.now() + 10_000]) {
      const top = async (text: string) => (await db.lexical(text, ['base'], 1, undefined, deadline)).hits[0]?.id
      expect(await top('飞行区域')).toBe('tie-0')
      expect(await top('维护费用')).toBe('title-0')
    }
  } finally { await db.close() }
})

it('counts distinct characters in one local window and saturates repeated rare evidence', () => {
  const rank = (...bodies: string[]) => rankHanPassages(
    bodies.map((body, seq) => ({ seq, body, heading: null, bm: -2 })), [...'甲乙𠮷丙'], bodies.length, '甲乙𠮷丙', true,
  )
  const close = '甲乙𠮷丙' + '外'.repeat(12)
  const far = '甲乙' + '外'.repeat(12) + '𠮷丙'
  const results = rank(far, close)
  expect(results.map(r => r.seq)).toEqual([1, 0])
  expect(results[0].score).toBeGreaterThan(results[1].score)
  const repeated = rank('甲乙乙外外', '甲乙乙乙乙', '甲乙外外外', '甲外外外外')
  expect(repeated.map(r => r.seq)).toEqual([0, 1, 2, 3])
  expect(repeated[0].score).toBe(repeated[1].score)
  expect(repeated[1].score).toBeGreaterThan(repeated[2].score)
})
