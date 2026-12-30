import { expect, it } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { mixedHanQuery } from '../src/knowledge/han-index.js'
import { rankHanPassages } from '../src/knowledge/han-relevance.js'

const chunk = (id: string, text: string, baseId = 'base') => ({ id, docId: id, index: 0, baseId, text })

it('supplements only short Han phrases with a single searchable Latin name', () => {
  expect(mixedHanQuery('Nova 仪器')).toMatchObject({ word: 'nova', chars: ['仪', '器'] })
  for (const query of ['仪器', 'Nova', 'P2仪器', 'Nova2仪器', 'a/b仪器', 'a.b仪器', 'X_Y仪器',
    'Nova tools 仪器', 'Novaあ仪器', 'the 仪器', 'Nova怎么', 'Nova 仪 器', 'Nova' + '仪器'.repeat(40)]) {
    expect(mixedHanQuery(query)).toBeUndefined()
  }
})

it('recovers a Han pair beyond the Latin cutoff and keeps English documents in the same scoped ranking', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    db.putChunkBatch([
      ...Array.from({ length: 2050 }, (_, i) => chunk('fill-' + i, '操作档案')),
      ...Array.from({ length: 50 }, (_, i) => chunk('manual-' + i, 'NOVA guide')),
      { ...chunk('target', '水文仪器与传感探头安装说明书 Nova'), embedding: [1, 2] },
      chunk('excluded', 'NOVA 仪器'), chunk('secret', 'NOVA 仪器', 'private'),
    ])
    await db.prepareHanIndex()
    for (const deadline of [undefined, Date.now() + 10_000]) {
      const search = (includeEmbeddings: boolean) => db.lexical('NOVA仪器', ['base'], 3,
        { excludeDocIds: ['excluded'], includeEmbeddings }, deadline)
      const { hits } = await search(true)
      expect(hits.map(h => h.id)).toEqual(['target', 'manual-0', 'manual-1'])
      expect(hits[0].embedding).toEqual([1, 2])
      expect((await search(false)).hits[0].embedding).toBeUndefined()
      expect(hits.every(h => h.score >= 0 && h.score < 1)).toBe(true)
    }
    await db.deleteChunks('target', 'base')
    const result = await db.lexical('NOVA仪器', ['base'], 1, { excludeDocIds: ['excluded'] })
    expect(result.hits[0].id).toBe('manual-0')
  } finally { await db.close() }
})

it('uses other passages containing a missing term as context, with a fixed work budget', () => {
  const bodies = ['雨量图纸', '雨量水位', ...Array<string>(7).fill('观测水位'), ...Array<string>(7).fill('雨量深度')]
  const compare = (texts: string[], compact: boolean) => {
    const rows = texts.map((body, seq) => ({ body, seq, bm: -2, heading: null }))
    const ranked = rankHanPassages(rows, [...'雨量观测'], rows.length, '雨量观测', compact)
    const score = (seq: number) => ranked.find(r => r.seq === seq)!.score
    return score(1) - score(0)
  }
  expect(compare(bodies, true)).toBeGreaterThan(0)
  expect(compare(bodies, false)).toBe(0)
  expect(compare(bodies.slice(0, 10), true)).toBe(0)
  expect(compare(bodies.map(body => body.replace('观测水位', '观测日期')), true)).toBe(0)
  const large = Array.from({ length: 80 }, (_, i) => bodies[i % bodies.length] + '外'.repeat(220))
  expect(compare(large, true)).toBe(0)
})
