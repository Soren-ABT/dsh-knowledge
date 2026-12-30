import { expect, it } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { englishTerms, requiredWordCodes } from '../src/knowledge/word-index.js'

const entry = (id: string, text: string, baseId = 'base') => ({ id, docId: id, index: 0, baseId, text })

it('separates code lookups from hyphenated words in English prose', () => {
  for (const query of [
    'how can P2 recover data',
    'G2-compatible network adapters',
    'Read the "X5-compatible" hardware details in the new manual',
    'Read the hardware details in /v2/api/model before installing',
    'P2 ' + 'network backup recovery '.repeat(28),
  ]) expect(englishTerms(query)).toEqual([])
  const text = 'P2 reports require backup checks on X5-compatible hardware'
  const terms = englishTerms(text)
  expect(terms).toContain('x5')
  expect(requiredWordCodes(text, terms)).toEqual(['p2'])
})

it('uses the remaining English words when a hyphenated modifier was written differently', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    db.putChunkBatch([
      ...Array.from({ length: 270 }, (_, i) => entry('other-' + i, 'employee handbook')),
      entry('target', 'An X5compatible adapter uses a cooling fan.'),
      entry('private', 'X5-compatible adapters use cooling fans.', 'private'),
    ])
    await db.prepareWordIndex()
    const result = await db.lexical('X5-compatible adapters use multiple cooling fans simultaneously', ['base'], 2)
    expect(result.hits.map(row => row.id)).toEqual(['target'])
  } finally { await db.close() }
})

it('enforces standalone codes and library filters before limiting ranked results', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    const body = 'network backups require regular recovery checks'
    db.putChunkBatch([
      ...Array.from({ length: 270 }, (_, i) => entry('other-' + i, 'P2_backup ' + body)),
      entry('larger', 'P20 ' + body), entry('prefix', 'XP2 ' + body),
      entry('excluded', 'P2 ' + body), entry('private', 'P2 ' + body, 'private'),
      entry('target', 'p2 backup network records'),
    ])
    await db.prepareWordIndex()
    for (const deadline of [undefined, Date.now() + 10_000]) {
      const query = 'P2 network backups require regular recovery checks'
      const search = (excludeDocIds: string[]) => db.lexical(query, ['base'], 2, { excludeDocIds }, deadline)
      expect((await search(['excluded'])).hits.map(row => row.id)).toEqual(['target'])
      expect((await search(['excluded', 'target'])).hits).toEqual([])
    }
  } finally { await db.close() }
})
