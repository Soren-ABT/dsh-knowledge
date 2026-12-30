import { expect, it } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { englishTerms } from '../src/knowledge/word-index.js'

it('stems ordinary word pairs and inflected words but leaves short literals alone', () => {
  expect(englishTerms('  Rolling   backups  ')).toEqual(['rolling', 'backups'])
  for (const query of ['Backups', 'restored', 'rolling']) {
    expect(englishTerms(query)).toEqual([query.toLowerCase()])
  }
  for (const query of [
    'backup', 'status', 'analysis', 'class', 'P2 backups', 'XR77 adapters', 'API backups',
    'saveFiles', 'getFiles logs', 'user.files', 'user_files', 'file/logs', 'file-logs',
    '"rolling backups"', '`backups`', 'the backups', '恢复 backups', 'logs 2024',
  ]) expect(englishTerms(query), query).toEqual([])
})

it('finds singular forms in the selected library and respects exclusions', async () => {
  const db = new ChunkDatabase(':memory:')
  const entry = (id: string, text: string, baseId = 'public') => ({ id, docId: id, index: 0, baseId, text })
  try {
    db.putChunkBatch([
      ...Array.from({ length: 260 }, (_, i) => entry('other-' + i, 'unrelated records')),
      entry('target', 'Roll the backup onto a new drive'),
      entry('excluded', 'Rolling backups'), entry('other-base', 'Rolling backups', 'private'),
    ])
    await db.prepareWordIndex()
    for (const query of ['backups', 'rolling backups']) {
      const result = await db.lexical(query, ['public'], 1, { excludeDocIds: ['excluded'] })
      expect(result.hits.map(hit => hit.id)).toEqual(['target'])
    }
  } finally { await db.close() }
})
