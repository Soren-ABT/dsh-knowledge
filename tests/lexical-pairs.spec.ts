import { expect, it } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { compileLexicalQuery } from '../src/knowledge/lexical-query.js'

it('counts scoped CJK pairs across gaps, including supplementary characters and embedded NUL', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    const query = '灯船𠮷松桥亭'
    const { pairs } = compileLexicalQuery(query)
    expect(pairs).toHaveLength(5)
    const entry = (id: string, text: string, baseId = 'b') => ({ id, text, baseId, docId: id, index: 0 })
    db.putChunkBatch([
      entry('hidden', query, 'disabled'), entry('skip', query), entry('private', query),
      entry('a', 'x\0' + pairs.join(' / ')), entry('b', pairs.join(' / ')),
      entry('c', pairs[0]), entry('none', '船 松 灯 桥 亭'),
    ])
    const docs = { docIds: ['a', 'b', 'c', 'skip', 'none', 'hidden'], excludeDocIds: ['skip'] }
    for (const deadline of [undefined, Date.now() + 10_000]) {
      const result = await db.lexical(query, ['b'], 12, docs, deadline)
      expect(result.total).toBe(4)
      expect(result.hits.map(h => h.id)).toEqual(['a', 'b', 'c'])
      const one = await db.lexical(query, ['b'], 1, { docIds: ['a'] }, deadline)
      expect(one.hits[0]?.score).toBe(5 / (5 + Math.sqrt(5)))
    }
    await db.deleteChunks('a', 'b')
    expect((await db.lexical(query, ['b'], 1, docs)).hits[0]?.id).toBe('b')
    expect((await db.lexical('仓库交接票据', ['b'], 3, docs)).hits).toEqual([])
    expect((await db.lexical(query, ['b'], 1, docs)).hits[0]?.id).toBe('b')
  } finally { await db.close() }
})

it('preserves the posting order at the small-library pair cutoff and checks the deadline', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    const query = '露营南岸河堤'
    const text = compileLexicalQuery(query).pairs.join(' / ')
    db.putChunkBatch(Array.from({ length: 512 }, (_, i) => ({
      id: 'c' + (900 - i), index: i, baseId: 'b', docId: 'd', text, context: 'note',
    })))
    await expect(db.lexical(query, ['b'], 3, undefined, Date.now() - 1)).rejects.toMatchObject({ name: 'TimeoutError' })
    const result = await db.lexical(query, ['b'], 3)
    expect(result.total).toBe(512)
    expect(result.hits.map(h => h.index)).toEqual([0, 1, 2])
  } finally { await db.close() }
})
