import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { ChunkDatabase, hashEmbeddingText, searchTextOf } from '../src/knowledge/chunkdb.js'
import { DocumentGenerationCommitError, openStore, type StorageDomainFacility, type Store } from '../src/knowledge/store.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import type { KnowledgeBase, KnowledgeChunk, KnowledgeDocument } from '../src/knowledge/types.js'

const base: KnowledgeBase = { id: 'base', name: 'Fixture', description: '', createdAt: 1, updatedAt: 1 }
const document: KnowledgeDocument = { id: 'doc', baseId: 'base', title: 'fixture.pdf', sourceType: 'file', charCount: 8, chunkCount: 1, rawText: 'old body', createdAt: 1, updatedAt: 1 }
const oldChunk: KnowledgeChunk = { id: 'old', docId: 'doc', baseId: 'base', index: 0, text: 'old body', embedding: [1, 0], embeddingModel: 'test' }
const nextDocument: KnowledgeDocument = { ...document, rawText: 'new body', updatedAt: 2, processing: {
  revision: 'rev-2', artifactId: 'art-2', sourceHash: 'hash', provider: 'mineru-local', optionsFingerprint: 'options', parsedAt: 2, completeness: 'complete', warnings: [],
} }
const newChunk: KnowledgeChunk = { ...oldChunk, id: 'new', text: 'new body', processingRevision: 'rev-2', sourceSpans: [
  { revision: 'rev-2', blockId: 'block-2', blockType: 'text', chunkStart: 0, chunkEnd: 8, blockStart: 10, blockEnd: 18, pageIndex: 2 },
] }

function domainFixture() {
  const bases = new Map<string, KnowledgeBase>()
  const documents = new Map<string, unknown>()
  const table = (map: Map<string, unknown>) => ({ get: (id: string) => map.get(id), entries: () => map.entries(), keys: () => map.keys(),
    get size() { return map.size }, deleteMany: async (keys: readonly string[]) => { let n = 0; for (const key of keys) if (map.delete(key)) n++; return n },
    put: async (id: string, value: unknown) => { map.set(id, value) }, delete: async (id: string) => map.delete(id) })
  // Documents live in SQLite now; the legacy domain table stays empty on purpose.
  const domain = { table: (name: string) => name === 'bases' ? table(bases) : table(documents),
    global: { get: () => ({}), set: async () => {} }, close: async () => {} } as unknown as Domain<typeof knowledgeDomainSpec>
  return { bases, facility: { open: async () => domain } as unknown as StorageDomainFacility }
}

/** The store's own document row table (private to DomainStore in production). */
const chunkDbOf = (store: Store): ChunkDatabase => (store as unknown as { chunkDb: ChunkDatabase }).chunkDb

const dirs: string[] = []
const stores: Store[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true })
})

async function storage(fixture = domainFixture()) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-generations-'))
  dirs.push(dir)
  const options = { chunkStorePath: join(dir, 'chunks.sqlite'), legacyJsonPath: join(dir, 'no-legacy.json') }
  const store = await openStore(fixture.facility, options)
  stores.push(store)
  await store.putBase(base)
  await store.putDocument(document)
  await store.putChunks([oldChunk])
  return { ...fixture, store, options }
}

describe('generation staging and atomic publication', () => {
  it('reads recovery metadata and artifact pins without decoding staged vectors', async () => {
    const { store } = await storage()
    const next = { ...nextDocument, rawText: 'large candidate body', rawFilePath: 'pending.txt' }
    await store.stageDocumentGeneration(next, [newChunk])
    const full = vi.spyOn(ChunkDatabase.prototype, 'getStagedDocumentGeneration').mockImplementation(() => { throw new Error('decoded vectors') })
    try {
      expect(store.getStagedDocument(document.id)?.rawText).toBe(next.rawText)
      expect(store.getStagedHeader(document.id)).toMatchObject({ baseId: document.baseId, id: document.id, rawFilePath: 'pending.txt' })
      expect(store.getStagedHeader(document.id)).not.toHaveProperty('rawText')
      expect(full).not.toHaveBeenCalled()
    } finally { full.mockRestore() }
  })

  it('keeps candidate batches invisible, upserts idempotently, and reuses their vectors', async () => {
    const { store } = await storage()
    await store.stageDocumentGeneration(nextDocument, [newChunk])
    await store.stageDocumentGeneration(nextDocument, [newChunk])
    expect(store.listChunksByDoc(document.id)).toEqual([oldChunk])
    expect(store.getStagedDocumentGeneration(document.id)?.chunks).toEqual([newChunk])
    expect((await store.retrievalLane!.lexical('new', [base.id], 10)).hits).toEqual([])
    expect(store.listEmbeddingVectorsByHashes([hashEmbeddingText(searchTextOf(newChunk))], 'test').size).toBe(1)
    await store.commitDocumentGeneration(nextDocument, [newChunk])
    expect(store.getDocument(document.id)).toEqual(nextDocument)
    expect(store.listChunksByDoc(document.id)).toEqual([newChunk])
    expect(store.getStagedDocumentGeneration(document.id)).toBeUndefined()
    expect((await store.retrievalLane!.vector([1, 0], [base.id], 10)).hits[0].sourceSpans).toEqual(newChunk.sourceSpans)
  })

  it('coalesces simultaneous checkpoints without losing a valid peer on failure or crossing a delete', async () => {
    const { store } = await storage()
    const db = chunkDbOf(store)
    expect(store.documentProgress?.(base.id)).toEqual({ documents: 1, chunks: 1, chunkless: 0 })
    const stage = vi.spyOn(db, 'stageDocumentGenerations')
    const results = await Promise.allSettled([
      store.stageDocumentGeneration(nextDocument, [newChunk]),
      store.stageDocumentGeneration(nextDocument, [{ ...newChunk, docId: 'wrong' }]),
      store.stageDocumentGeneration({ ...nextDocument, id: 'gone' }, []),
    ])
    expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected', 'rejected'])
    expect(stage).toHaveBeenCalledTimes(1)
    expect(stage.mock.calls[0]![0]).toHaveLength(2)
    expect(store.getStagedDocumentGeneration(document.id)?.chunks).toEqual([newChunk])
    const deletion = store.deleteDocument(document.id)
    await expect(store.stageDocumentGeneration(nextDocument, [newChunk])).rejects.toThrow('target_missing')
    await deletion
    expect(store.documentProgress?.(base.id)).toEqual({ documents: 0, chunks: 0, chunkless: 0 })
    expect(db.getStagedDocumentGeneration(document.id)).toBeUndefined()
  })

  it('stores each staged vector once, reads older JSON vectors and writes the final document once', async () => {
    const { store } = await storage()
    const db = chunkDbOf(store)
    const sql = (db as unknown as { db: import('node:sqlite').DatabaseSync }).db
    await store.stageDocumentGeneration(nextDocument, [newChunk])
    const row = sql.prepare('SELECT chunk_json, length(embedding) AS size FROM document_generation_chunk').get()!
    expect(row.size).toBe(8)
    expect(JSON.parse(String(row.chunk_json))).not.toHaveProperty('embedding')
    sql.prepare('UPDATE document_generation_chunk SET chunk_json=?, embedding=NULL').run(JSON.stringify(newChunk))
    expect(store.getStagedDocumentGeneration(document.id)?.chunks).toEqual([newChunk])
    const write = vi.spyOn(db as unknown as { runDocumentUpsert: (doc: KnowledgeDocument) => void }, 'runDocumentUpsert')
    await store.commitDocumentGeneration(nextDocument, [newChunk])
    expect(write).toHaveBeenCalledTimes(1)
    expect(store.getDocument(document.id)).toEqual(nextDocument)
  })

  it('preserves old live evidence on invalid publication and clears a prior candidate revision', async () => {
    const { store } = await storage()
    await store.stageDocumentGeneration(nextDocument, [newChunk])
    await expect(store.commitDocumentGeneration({ ...nextDocument, chunkCount: 2 }, [newChunk])).rejects.toThrow('count mismatch')
    expect(store.listChunksByDoc(document.id)).toEqual([oldChunk])
    const laterDoc = { ...nextDocument, processing: { ...nextDocument.processing!, revision: 'rev-3' } }
    const laterChunk = { ...newChunk, id: 'later', processingRevision: 'rev-3', sourceSpans: newChunk.sourceSpans!.map(span => ({ ...span, revision: 'rev-3' })) }
    await store.stageDocumentGeneration(laterDoc, [laterChunk])
    expect(store.getStagedDocumentGeneration(document.id)?.chunks.map(chunk => chunk.id)).toEqual(['later'])
  })

  it('publishes the document row and its chunks in one transaction', async () => {
    const { store } = await storage()
    const db = chunkDbOf(store)
    const upsert = db as unknown as { runDocumentUpsert: (doc: KnowledgeDocument) => void }
    const original = upsert.runDocumentUpsert
    upsert.runDocumentUpsert = () => { throw new Error('simulated disk error') }
    try {
      await expect(store.commitDocumentGeneration(nextDocument, [newChunk])).rejects.toThrow('simulated disk error')
    } finally {
      upsert.runDocumentUpsert = original
    }
    // Neither side of the commit may survive alone: old row, old chunks.
    expect(db.getDocumentRow(document.id)).toEqual(document)
    expect(store.listChunksByDoc(document.id)).toEqual([oldChunk])
    expect(store.getStagedDocumentGeneration(document.id)).toBeDefined()
  })

  it('commits the metadata row with the chunks and needs no replay', async () => {
    const { store } = await storage()
    await store.commitDocumentGeneration(nextDocument, [newChunk])
    expect(chunkDbOf(store).getDocumentRow(document.id)).toEqual(nextDocument)
    expect(store.listChunksByDoc(document.id)).toEqual([newChunk])
    expect(await store.recoverDocumentGenerations()).toBe(0)
  })

  it('supports memory stores with identical staging and replacement semantics', async () => {
    const store = await openStore(undefined, { allowMemory: true })
    stores.push(store)
    await store.putBase(base)
    await store.putDocument(document)
    await store.putChunks([oldChunk])
    await store.stageDocumentGeneration(nextDocument, [newChunk])
    expect(store.listChunksByDoc(document.id)).toEqual([oldChunk])
    await store.commitDocumentGeneration(nextDocument, [newChunk])
    expect(store.getDocument(document.id)).toEqual(nextDocument)
    expect(store.listChunksByDoc(document.id)).toEqual([newChunk])
    await store.deleteDocument(document.id)
    await expect(store.commitDocumentGeneration(nextDocument, [newChunk])).rejects.toThrow('target_missing')
  })
})

describe('SQLite evidence persistence', () => {
  it('round-trips evidence in all lanes, cache updates and reopening the file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-source-spans-'))
    dirs.push(dir)
    const path = join(dir, 'chunks.sqlite')
    let db = new ChunkDatabase(path)
    try {
      db.putChunks([newChunk])
      expect(db.getChunk('new')).toEqual(newChunk)
      expect((await db.lexical('new', [base.id], 10)).hits[0].sourceSpans).toEqual(newChunk.sourceSpans)
      expect((await db.vector([1, 0], [base.id], 10)).hits[0].sourceSpans).toEqual(newChunk.sourceSpans)
      const edited = { ...newChunk, sourceSpans: newChunk.sourceSpans!.map(span => ({ ...span, pageIndex: 6 })) }
      db.putChunkBatch([edited])
      expect((await db.vector([1, 0], [base.id], 10)).hits[0].sourceSpans?.[0].pageIndex).toBe(6)
      db.close()
      db = new ChunkDatabase(path)
      expect(db.getChunk('new')).toEqual(edited)
    } finally { db.close() }
  })
})

it('clears only owned rows, caches and recovery journals during a base purge', () => {
  const db = new ChunkDatabase(':memory:')
  try {
    const other = { ...document, id: 'other', baseId: 'other' }
    db.putDocumentRow(document)
    db.putDocumentRow(other)
    db.stageDocumentGeneration(nextDocument, [newChunk])
    db.stageDocumentGeneration(other, [])
    db.deleteDocumentRows(base.id, [document.id, other.id])
    expect(db.getDocumentRow(document.id)).toBeUndefined()
    expect(db.getStagedDocumentGeneration(document.id)).toBeUndefined()
    expect(db.getDocumentRow(other.id)).toMatchObject(other)
    expect(db.getStagedDocumentGeneration(other.id)?.document.id).toBe(other.id)
  } finally { db.close() }
})
