import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { DocumentCatalog } from '../src/knowledge/document-catalog.js'
import { DocumentQueries } from '../src/knowledge/document-queries.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import type { KnowledgeDocument } from '../src/knowledge/types.js'

function file(id: string, baseId = 'a', parentDirectoryId?: string): KnowledgeDocument {
  return { id, baseId, title: id, sourceType: 'file', fileName: 'same.md', parentDirectoryId,
    contentHash: 'hash', charCount: 10, tokenCount: 3, chunkCount: 2, createdAt: 0, updatedAt: 1 }
}

it('materializes one snapshot and keeps counts, duplicate sets, filenames and top-level sources current', () => {
  const read = vi.fn(() => [file('0'), file('1'), file('2', 'a', 'dir'), file('3', 'b')])
  const catalog = new DocumentCatalog(read)
  expect(read).not.toHaveBeenCalled()
  expect(catalog.summary('a')).toMatchObject({ documentCount: 3, charCount: 30, tokenCount: 9, storedDocCount: 0 })
  const names = catalog.files('a', undefined, 'same.md')
  expect(names.map(doc => doc.id)).toEqual(['0', '1'])
  names.pop()
  expect(catalog.duplicate('a', 'hash', '0')?.id).toBe('1')
  const changed = { ...file('1', 'a', 'dir'), contentHash: 'new', charCount: 30, tokenCount: 7, rawFilePath: '1.md' }
  catalog.put(changed)
  catalog.put(changed)
  catalog.delete('a', '2')
  catalog.delete('a', '2')
  expect(catalog.duplicate('a', 'hash', '0')).toBeUndefined()
  expect(catalog.duplicate('a', 'new')).toEqual(changed)
  expect(catalog.files('a', 'dir', 'same.md')).toEqual([changed])
  expect(catalog.files('a', undefined, 'same.md')).toEqual([file('0')])
  expect(catalog.summary('a')).toMatchObject({ documentCount: 2, charCount: 40, chunkCount: 4,
    tokenCount: 10, storedDocCount: 1, sourceInfo: [{ sourceId: '0' }] })
  catalog.drop('a')
  expect(catalog.list('a')).toEqual([])
  expect(catalog.list('b')).toEqual([file('3', 'b')])
  expect(read).toHaveBeenCalledTimes(1)
  catalog.invalidate()
  expect(catalog.list('a')).toHaveLength(3)
  expect(read).toHaveBeenCalledTimes(2)
})

it('follows moves and deletes, including a previously empty base', async () => {
  const store = new MemoryStore()
  expect(store.catalog.list('a')).toEqual([])
  await store.putDocument(file('x'))
  expect(store.catalog.duplicate('a', 'hash')?.id).toBe('x')
  await store.putDocument(file('x', 'b'))
  expect(store.catalog.list('a')).toHaveLength(0)
  expect(store.catalog.summary('b').documentCount).toBe(1)
  await store.deleteDocuments(['x'])
  expect(store.catalog.duplicate('b', 'hash')).toBeUndefined()
  await store.close()
})

it('does not freeze or retain a mutable caller snapshot', () => {
  const row = file('edit')
  const catalog = new DocumentCatalog(() => [row])
  expect(catalog.duplicate('a', 'hash')).toEqual(row)
  expect(catalog.files('a', undefined, 'same.md')).toEqual([row])
  Object.assign(row, { contentHash: 'edit', charCount: 90, fileName: 'new.md' })
  catalog.put(row)
  expect(catalog.duplicate('a', 'hash')).toBeUndefined()
  expect(catalog.files('a', undefined, 'same.md')).toEqual([])
  expect(catalog.summary('a').charCount).toBe(90)
})

it('retains the old secondary keys and counters across in-place read/edit/put', async () => {
  const store = new MemoryStore()
  const input = file('mutable')
  await store.putDocument(input)
  expect(store.catalog.duplicate('a', 'hash')).toEqual(input)
  expect(store.catalog.files('a', undefined, 'same.md')).toHaveLength(1)
  Object.assign(input, { charCount: 88 })
  expect(store.getDocument(input.id)?.charCount).toBe(10)
  const edited = store.listDocuments('a')[0]
  Object.assign(edited, { charCount: 22, contentHash: 'replacement', fileName: 'replacement.md', parentDirectoryId: 'dir' })
  expect(store.catalog.summary('a').charCount).toBe(10)
  await store.putDocument(edited)
  expect(store.catalog.summary('a')).toMatchObject({ charCount: 22, chunkCount: 2, documentCount: 1 })
  expect(store.catalog.summary('a').sourceInfo).toBeUndefined()
  expect(store.catalog.duplicate('a', 'hash')).toBeUndefined()
  expect(store.catalog.files('a', undefined, 'same.md')).toHaveLength(0)
  expect(store.catalog.files('a', 'dir', 'replacement.md')).toEqual([edited])
  expect(store.catalog.duplicate('a', 'replacement')).toEqual(edited)
  await store.close()
})

it('bounds expensive document scans, keeps exact offsets and releases the guard after a timeout', async () => {
  const store = new MemoryStore()
  const queries = new DocumentQueries(() => store)
  await store.putDocument({ ...file('x'), rawText: 'a'.repeat(42) + '!\nhello world' })
  await expect(queries.grepDocument('x', '(a+)+$')).rejects.toThrow('timed out')
  await expect(queries.grepDocument('x', '(')).rejects.toThrow('invalid regex')
  expect((await queries.grepDocument('x', 'HELLO')).matches).toMatchObject([{ line: 2, charStart: 44, charEnd: 49 }])
  expect((await queries.grepDocument('x', '^')).totalMatches).toBe(2)
  await store.close()
})

it('projects public fields, tracks live indexing and keeps directory counts current', () => {
  const folder: KnowledgeDocument = { ...file('dir'), sourceType: 'directory' }
  const child = { ...file('child', 'a', 'dir'), rawFilePath: 'private', rawText: 'private', sourcePath: 'allowed' }
  const failed = { ...file('failed', 'a', 'dir'), embeddingError: 'interrupted' }
  const state = { withChunks: new Set(['child', 'failed']), missingEmbedding: new Set(['failed']),
    indexing: new Map([['failed', { progress: 12, phase: 'parsing' as const }]]) }
  const catalog = new DocumentCatalog(() => [folder, child, failed])
  const scan = { runId: 's1', sourceId: 'dir', title: 'dir', processed: 9 }
  const [root, ready, busy] = catalog.summaries('a', state, id => id === 'dir' ? scan : undefined)
  expect(root).toMatchObject({ childCount: 2, directoryScan: scan })
  expect(root).not.toHaveProperty('status')
  expect(ready).toMatchObject({ sourcePath: 'allowed', status: 'completed', embedded: true })
  for (const key of ['rawText', 'rawFilePath', 'contentHash', 'incomplete']) expect(ready).not.toHaveProperty(key)
  expect(busy).toMatchObject({ status: 'processing', indexingProgress: 12, indexingPhase: 'parsing', embedded: false })
  Object.assign(ready, { title: 'changed' })
  expect(catalog.summaries('a', state)[1].title).toBe('child')
  state.indexing.clear()
  expect(catalog.outline('a', state).nodes.map(row => row.status)).toEqual(['completed', 'completed', 'failed'])
  catalog.put({ ...child, parentDirectoryId: undefined })
  expect(catalog.summaries('a', state)[0].childCount).toBe(1)
  catalog.delete('a', 'failed')
  expect(catalog.summaries('a', state)[0].childCount).toBe(0)
  expect(catalog.summary('a').sourceInfo?.map(source => source.sourceId)).toEqual(['dir', 'child'])
})

it('keeps the four displayed roots fresh when a root is deleted or rebound', () => {
  const catalog = new DocumentCatalog(() => Array.from({ length: 7 }, (_, i) => file('d' + i)))
  const sources = () => catalog.summary('a').sourceInfo!
  expect(sources().map(source => source.sourceId)).toEqual(['d0', 'd1', 'd2', 'd3'])
  sources().pop()
  catalog.delete('a', 'd1')
  catalog.put(file('d3', 'a', 'd4'))
  catalog.put({ ...file('d0'), sourcePath: 'updated' })
  expect(sources().map(source => source.sourceId)).toEqual(['d0', 'd2', 'd4', 'd5'])
  expect(sources()[0].text).toBe('updated')
})

it('walks deep outlines in pre-order without exhausting the JavaScript call stack', () => {
  const rows = Array.from({ length: 12_000 }, (_, i) => ({
    ...file('d' + i, 'a', i ? 'd' + (i - 1) : undefined), sourceType: 'directory' as const,
  }))
  const catalog = new DocumentCatalog(() => rows)
  const outline = catalog.outline('a', { withChunks: new Set(), missingEmbedding: new Set(), indexing: new Map() })
  expect(outline.nodes).toHaveLength(rows.length)
  expect(outline.nodes.at(-1)).toMatchObject({ docId: 'd11999', depth: 11_999 })
})

function sqliteFixture() {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-catalog-'))
  const path = join(dir, 'catalog.sqlite')
  const db = new ChunkDatabase(path)
  const writer = new DatabaseSync(path)
  onTestFinished(() => {
    writer.close()
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const raw = (db as unknown as { db: DatabaseSync }).db
  const row = { baseId: 'a', docId: 'd', id: 'c1', index: 0, text: 'one', embedding: [1, 2], embeddingModel: 'm' }
  db.putChunkBatch([row])
  return { db, raw, writer, row }
}

it('reuses SQL aggregates while isolating callers and noticing same-connection and WAL edits', () => {
  const { db, raw, writer, row } = sqliteFixture()
  const first = db.docChunkStatus('a')
  first.withChunks.clear()
  first.missingEmbedding.add('d')
  const stats = db.chunkStats(['a'])
  stats.embeddingModelCounts[0].count = 99
  stats.count = 99
  const spy = vi.spyOn(raw, 'prepare')
  expect(db.docChunkStatus('a')).toEqual({ withChunks: new Set(['d']), missingEmbedding: new Set() })
  expect(db.chunkStats(['a'])).toEqual({
    count: 1, embedded: true, dimensions: 2, embeddingModelCounts: [{ baseId: 'a', model: 'm', count: 1 }],
  })
  expect(spy.mock.calls.some(([sql]) => /FROM chunk\b/i.test(sql))).toBe(false)
  spy.mockRestore()
  db.putChunkBatch([{ ...row, id: 'c2', index: 1, embedding: undefined, embeddingModel: undefined }])
  expect(db.docChunkStatus('a').missingEmbedding.has('d')).toBe(true)
  expect(db.chunkStats(['a']).count).toBe(2)
  writer.exec("DELETE FROM chunk WHERE chunk_id = 'c1'")
  expect(db.chunkStats(['a'])).toEqual({ count: 1, embedded: false, embeddingModelCounts: [] })
  writer.exec('DELETE FROM chunk')
  expect(db.docChunkStatus('a').withChunks.size).toBe(0)
  db.putChunkBatch([{ ...row, baseId: 'b' }])
  expect(db.docChunkStatus('b').withChunks.has('d')).toBe(true)
  expect(db.docChunkStatus('a').withChunks.size).toBe(0)
  expect(db.chunkStats(['b', 'a']).count).toBe(1)
  expect(db.chunkStats(['a']).count).toBe(0)
})

it('pins aggregate statements to one snapshot and does not memoize a rolled-back transaction', () => {
  const { db, raw, writer } = sqliteFixture()
  const original = raw.prepare.bind(raw)
  const spy = vi.spyOn(raw, 'prepare').mockImplementation(sql => {
    if (sql.includes('length(embedding) AS bytes')) writer.exec('UPDATE chunk SET embedding = NULL')
    return original(sql)
  })
  expect(db.chunkStats(['a'])).toMatchObject({ count: 1, embedded: true, dimensions: 2 })
  spy.mockRestore()
  expect(db.chunkStats(['a'])).toMatchObject({ count: 1, embedded: false })
  raw.exec('BEGIN IMMEDIATE; DELETE FROM chunk')
  expect(db.chunkStats(['a']).count).toBe(0)
  expect(db.docChunkStatus('a').withChunks.size).toBe(0)
  raw.exec('ROLLBACK')
  expect(db.chunkStats(['a']).count).toBe(1)
  expect(db.docChunkStatus('a').withChunks.has('d')).toBe(true)
})

it('does not retain unbounded model tags or document identifiers in the aggregate cache', () => {
  const { db, raw, row } = sqliteFixture()
  db.putChunkBatch([{ ...row, id: 'c2', docId: 'd'.repeat(1_048_577), embeddingModel: 'm'.repeat(1025) }])
  db.docChunkStatus('a')
  db.chunkStats(['a'])
  const spy = vi.spyOn(raw, 'prepare')
  expect(db.docChunkStatus('a').withChunks.size).toBe(2)
  expect(db.chunkStats(['a']).embeddingModelCounts).toHaveLength(2)
  const statements = spy.mock.calls.map(([sql]) => sql)
  expect(statements.some(sql => sql.includes('GROUP BY doc_id'))).toBe(true)
  expect(statements.some(sql => sql.includes('GROUP BY base_id, embedding_model'))).toBe(true)
  spy.mockRestore()
})

it('upgrades legacy document indexes before scoped replacements, generation cleanup and batched deletion', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'knowledge-catalog-legacy-'))
  const path = join(dir, 'legacy.sqlite')
  const original = new ChunkDatabase(path)
  const chunk = { baseId: 'a', docId: 'd', id: 'c1', text: 'first', index: 0 }
  original.putChunkBatch([chunk, { ...chunk, id: 'other', baseId: 'b' }])
  original.close()
  const old = new DatabaseSync(path)
  old.exec('DROP INDEX chunk_doc_position; CREATE INDEX chunk_doc_idx ON chunk(doc_id)')
  old.close()
  const db = new ChunkDatabase(path)
  onTestFinished(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const raw = (db as unknown as { db: DatabaseSync }).db
  const spy = vi.spyOn(raw, 'prepare')
  db.putChunks([{ ...chunk, id: 'new' }])
  expect(db.getChunk('c1')).toBeUndefined()
  expect(db.getChunk('new')?.baseId).toBe('a')
  const doc: KnowledgeDocument = {
    ...file('d'), chunkCount: 1,
    processing: { revision: 'r', sourceHash: 'h', artifactId: 'art', provider: 'builtin',
      optionsFingerprint: 'opts', parsedAt: 1, completeness: 'complete', warnings: [] },
  }
  db.publishDocumentGeneration(doc, [{ ...chunk, processingRevision: 'r' }], doc.createdAt)
  expect(db.getChunk('new')).toBeUndefined()
  db.discardPublishedGeneration(doc)
  expect(db.getChunk('c1')).toBeUndefined()
  db.putChunkBatch(Array.from({ length: 2_002 }, (_, i) => ({ ...chunk, index: i % 4, id: 'batch-' + i })))
  await db.deleteChunks('d', 'a')
  expect(db.listChunksByDoc('d').map(row => row.id)).toEqual(['other'])
  const deletes = spy.mock.calls.map(([sql]) => sql).filter(sql => sql.startsWith('DELETE FROM chunk '))
  spy.mockRestore()
  expect(deletes).toHaveLength(4)
  for (const sql of deletes) {
    const plan = raw.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join(' ')
    expect(plan).toContain('chunk_doc_position')
    expect(plan).not.toMatch(/chunk_base_idx|TEMP B-TREE FOR ORDER BY/)
  }
})
