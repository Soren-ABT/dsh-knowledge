import { expect, it } from 'vitest'
import { setImmediate } from 'node:timers/promises'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'

it('honors explicit Han preparation immediately even with a queued background build', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    db.putChunkBatch(Array.from({ length: 2048 }, (_, i) => ({
      id: String(i), index: i, baseId: 'b', docId: 'd', text: i ? '工作档案' : '费用报销',
    })))
    await db.lexical('报销', ['b'], 5)
    await db.prepareHanIndex()
    const ready = await db.lexical('费用报销', ['b'], 5)
    await setImmediate()
    expect(await db.lexical('费用报销', ['b'], 5)).toEqual(ready)
  } finally { await db.close() }
})

it('breaks cross-library ties in stable FTS order before the cutoff on supported SQLite versions', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    db.putChunkBatch(Array.from({ length: 2100 }, (_, i) => ({
      id: String(i + 1), index: i, baseId: i % 2 ? 'a' : 'b', docId: 'd' + i, text: 'keyword receipt record 归档审批',
    })))
    await db.prepareWordIndex()
    await db.prepareHanIndex()
    for (const bases of [['b', 'a'], ['a', 'b']]) {
      for (const deadline of [undefined, Date.now() + 10_000]) {
        for (const query of ['keyword', 'keyword receipt record', '归档审批']) {
          const result = await db.lexical(query, bases, 3, undefined, deadline)
          expect(result.hits.map(h => h.id)).toEqual(['1', '2', '3'])
        }
      }
    }
  } finally { await db.close() }
})

it('retains the full scoped result when document ranges contain interleaved and excluded chunks', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    // The narrow and broad allow-lists select the same content. More than
    // 64 distinct IDs exercises the path without FTS rowid constraints.
    const allowed = ['first', 'last', 'blocked', 'private']
    const wide = allowed.concat(Array.from({ length: 70 }, (_, i) => 'absent-' + i))
    const items = Array.from({ length: 2600 }, (_, i) => {
      const docId = i % 25 === 0 ? 'blocked' : i % 25 === 1 ? 'private'
        : i % 25 === 2 ? 'unlisted' : i % 2 ? 'first' : 'last'
      const text = i % 97 === 0 ? '发票流程 分类 下载 reporting receipts yearly' : '发票收集手册 reports'
      return { id: String(i), index: i, baseId: docId === 'private' ? 'other' : 'selected', docId, text }
    })
    db.putChunkBatch(items)
    await db.prepareWordIndex()
    await db.prepareHanIndex()
    for (const query of ['发票', '发票收集手册', 'reporting receipts yearly', 'reports', '发票流程 2024', '非连续的审批说明']) {
      for (const deadline of [undefined, Date.now() + 10_000]) {
        const run = (docIds: string[]) => db.lexical(query, ['selected'], 12, { docIds, excludeDocIds: ['blocked'] }, deadline)
        const result = await run(allowed)
        expect(result.total).toBe(items.filter(row => ['first', 'last'].includes(row.docId)).length)
        expect(result.hits.every(row => row.docId === 'first' || row.docId === 'last')).toBe(true)
        expect(result).toEqual(await run(wide))
      }
    }
  } finally { await db.close() }
})

it('includes both endpoints and rejects excluded rows between them even at the candidate cutoff', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    const entry = (id: string, text: string) => ({ id, docId: id, index: 0, baseId: 'base', text })
    db.putChunkBatch([entry('left', 'Invoice report ABC-72'), entry('middle', 'ABC-72'),
      entry('right', 'Invoice report ABC-72')])
    for (const q of ['ABC-72', 'Invoice', 'report XX']) {
      const result = await db.lexical(q, ['base'], 2, { docIds: ['right', 'left'] })
      expect(result.hits.map(row => row.id)).toEqual(['left', 'right'])
      expect(result.total).toBe(2)
    }
    await db.deleteChunks('right', 'base')
    db.putChunkBatch([entry('replacement', 'ABC-72')])
    const scoped = await db.lexical('ABC-72', ['base'], 2, { docIds: ['right', 'left'] })
    expect(scoped.hits.map(row => row.id)).toEqual(['left'])
  } finally { await db.close() }
})
