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
  const documents = new Map<string, KnowledgeDocument>()
  const documentPut = vi.fn(async (id: string, doc: KnowledgeDocument) => { documents.set(id, doc) })
  const documentDelete = vi.fn(async (id: string) => documents.delete(id))
  const table = (map: Map<string, unknown>) => ({ get: (id: string) => map.get(id), entries: () => map.entries(),
    put: async (id: string, value: unknown) => { map.set(id, value) }, delete: async (id: string) => map.delete(id) })
  const domain = { table: (name: string) => name === 'bases' ? table(bases) : {
    ...table(documents), put: documentPut, delete: documentDelete,
  }, global: { get: () => ({}), set: async () => {} }, close: async () => {} } as unknown as Domain<typeof knowledgeDomainSpec>
  return { bases, documents, documentPut, documentDelete, facility: { open: async () => domain } as unknown as StorageDomainFacility }
}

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

  it('survives failure between SQL publication and DomainKV and replays before ordinary import recovery', async () => {
    const fixture = await storage()
    // Prime the vector cache before replacing its generation.
    await fixture.store.retrievalLane!.vector([1, 0], [base.id], 10)
    expect(fixture.store.catalog.list(base.id)).toEqual([document])
    fixture.documentPut.mockRejectedValueOnce(new Error('simulated disk error'))
    await expect(fixture.store.commitDocumentGeneration(nextDocument, [newChunk])).rejects.toBeInstanceOf(DocumentGenerationCommitError)
    expect(fixture.documents.get(document.id)).toEqual(document)
    // In-process consumers see the journal's correct metadata, not old pages.
    expect(fixture.store.getDocument(document.id)).toEqual(nextDocument)
    expect(fixture.store.listDocuments(base.id)).toEqual([nextDocument])
    expect((await fixture.store.retrievalLane!.vector([1, 0], [base.id], 10)).hits[0].id).toBe('new')
    await fixture.store.close()
    stores.splice(stores.indexOf(fixture.store), 1)
    const reopened = await openStore(fixture.facility, fixture.options)
    stores.push(reopened)
    expect(reopened.getDocument(document.id)).toEqual(nextDocument)
    expect(reopened.listChunksByDoc(document.id)).toEqual([newChunk])
    expect(await reopened.recoverDocumentGenerations()).toBe(0)
  })

  it('does not resurrect an externally deleted document from a pending recovery record', async () => {
    const fixture = await storage()
    fixture.documentPut.mockRejectedValueOnce(new Error('simulated disk error'))
    await expect(fixture.store.commitDocumentGeneration(nextDocument, [newChunk])).rejects.toMatchObject({ published: true })
    fixture.documents.delete(document.id)
    expect(await fixture.store.recoverDocumentGenerations()).toBe(0)
    expect(fixture.store.getDocument(document.id)).toBeUndefined()
    expect(fixture.store.listChunksByDoc(document.id)).toEqual([])
    await expect(fixture.store.stageDocumentGeneration(nextDocument, [newChunk])).rejects.toThrow('target_missing')
    await expect(fixture.store.commitDocumentGeneration(nextDocument, [newChunk])).rejects.toThrow('target_missing')
  })

  it('keeps a published generation readable when its startup metadata acknowledgement is locked', async () => {
    const fixture = await storage()
    const interrupted = { ...document, incomplete: true }
    fixture.documents.set(document.id, interrupted)
    const locked = Object.assign(new Error('EPERM: rename knowledge.json'), { code: 'EPERM', syscall: 'rename' })
    fixture.documentPut.mockRejectedValue(locked)
    await expect(fixture.store.commitDocumentGeneration(nextDocument, [newChunk])).rejects.toMatchObject({ published: true })
    await fixture.store.close()
    stores.splice(stores.indexOf(fixture.store), 1)
    fixture.documentPut.mockClear()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const reopened = await openStore(fixture.facility, fixture.options)
      stores.push(reopened)
      expect(fixture.documentPut).toHaveBeenCalledTimes(6)
      expect(fixture.documents.get(document.id)).toEqual(interrupted)
      expect(reopened.getDocument(document.id)).toEqual(nextDocument)
      expect(reopened.listChunksByDoc(document.id)).toEqual([newChunk])
      expect((await reopened.recoverInterruptedImports(Date.now())).resume).toEqual([])
      expect((await reopened.retrievalLane!.lexical('new', [base.id], 10)).hits[0].id).toBe(newChunk.id)
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('startup metadata repair deferred'))
      fixture.documentPut.mockImplementation(async (id, doc) => { fixture.documents.set(id, doc) })
      expect(await reopened.recoverDocumentGenerations()).toBe(1)
      expect(fixture.documents.get(document.id)).toEqual(nextDocument)
      expect(await reopened.recoverDocumentGenerations()).toBe(0)
    } finally {
      warn.mockRestore()
    }
  })

  it('rejects stale metadata writes while a published generation is pending', async () => {
    const fixture = await storage()
    fixture.documentPut.mockRejectedValueOnce(new Error('simulated disk error'))
    await expect(fixture.store.commitDocumentGeneration(nextDocument, [newChunk])).rejects.toMatchObject({ published: true })
    await expect(fixture.store.putDocument(document)).rejects.toThrow('stale_document_generation')
    await fixture.store.deleteDocument(document.id)
    expect(await fixture.store.recoverDocumentGenerations()).toBe(0)
    expect(fixture.store.getDocument(document.id)).toBeUndefined()
  })

  it('supports memory stores with identical staging and replacement semantics', async () => {
    const store = await openStore(undefined)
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

describe('replayable lexical publication', () => {
  const mark: KnowledgeDocument = { ...nextDocument, id: 'fresh', incomplete: true, chunkCount: 0, rawFilePath: 'doc.pdf' }
  const ready = { ...mark, incomplete: false, chunkCount: 1 }
  const text: KnowledgeChunk = { ...newChunk, id: 'fresh-1', docId: mark.id, embedding: undefined, embeddingModel: undefined }

  it('does not spill a second copy of lexical chunks and replays a missing metadata acknowledgement', async () => {
    const fixture = await storage()
    const { store } = fixture
    await store.putDocument(mark)
    await store.stageDocumentGeneration(mark, [], true)
    const db = store.retrievalLane as ChunkDatabase
    const stage = vi.spyOn(db, 'stageDocumentGeneration')
    fixture.documentPut.mockRejectedValueOnce(new Error('interrupted after publish'))
    await expect(store.commitDocumentGeneration(ready, [text])).rejects.toMatchObject({ published: true })
    expect(stage).not.toHaveBeenCalled()
    expect(store.getStagedDocumentGeneration(mark.id)).toBeUndefined()
    expect(store.getDocument(mark.id)).toEqual(ready)
    expect(fixture.documents.get(mark.id)).toEqual(mark)
    expect(db.pendingDocumentGeneration(mark.id)?.document).toEqual(ready)
    await store.close()
    stores.splice(stores.indexOf(store), 1)
    const opened = await openStore(fixture.facility, fixture.options)
    stores.push(opened)
    expect(opened.getDocument(mark.id)).toEqual(ready)
    expect(opened.listChunksByDoc(mark.id)).toEqual([text])
    expect((opened.retrievalLane as ChunkDatabase).pendingDocumentGeneration(mark.id)).toBeUndefined()
  })

  it('leaves the durable incomplete source and pin when publication rolls back, then retries', async () => {
    const fixture = await storage()
    const { store } = fixture
    await store.putDocument(mark)
    await store.stageDocumentGeneration(mark, [], true)
    // Collide with another document. Nothing in that document can be removed.
    await expect(store.commitDocumentGeneration(ready, [{ ...text, id: oldChunk.id }])).rejects.toThrow()
    expect(store.getDocument(mark.id)).toEqual(mark)
    expect(store.listChunksByDoc(mark.id)).toEqual([])
    expect(store.listChunksByDoc(document.id)).toEqual([oldChunk])
    expect(store.getStagedDocumentGeneration(mark.id)).toEqual({ document: mark, chunks: [] })
    expect((store.retrievalLane as ChunkDatabase).pendingDocumentGeneration(mark.id)).toBeUndefined()
    await store.close()
    stores.splice(stores.indexOf(store), 1)
    const opened = await openStore(fixture.facility, fixture.options)
    stores.push(opened)
    expect(opened.getDocument(mark.id)).toMatchObject({ rawText: mark.rawText, incomplete: true })
    await opened.commitDocumentGeneration(ready, [text])
    expect(opened.getDocument(mark.id)).toEqual(ready)
    expect(opened.listChunksByDoc(mark.id)).toEqual([text])
  })

  it('still stages an embedding, a replacement, a changed source or a nonempty prior generation', async () => {
    const { store } = await storage()
    const stage = vi.spyOn(store.retrievalLane as ChunkDatabase, 'stageDocumentGeneration')
    for (const [i, prior] of [mark, { ...mark, incomplete: false }, { ...mark, rawFilePath: 'elsewhere.pdf' },
      { ...mark, rawText: 'previous' }, { ...mark, chunkCount: 1 }, { ...mark, processing: undefined }].entries()) {
      await store.putDocument(prior)
      const row = i === 0 ? { ...text, embedding: [0, 1], embeddingModel: 'test' } : text
      await store.commitDocumentGeneration(ready, [row])
      expect(stage).toHaveBeenCalledTimes(i + 1)
    }
  })

  it('checks the entire generation before the direct lexical path can change live evidence', async () => {
    const { store } = await storage()
    await store.putDocument(mark)
    await expect(store.commitDocumentGeneration(ready, [{ ...text, processingRevision: 'older' }])).rejects.toThrow('invalid document generation')
    await expect(store.commitDocumentGeneration(ready, [])).rejects.toThrow('count mismatch')
    expect(store.getDocument(mark.id)).toEqual(mark)
    expect(store.listChunksByDoc(mark.id)).toEqual([])
  })
})

describe('bounded SQL publication', () => {
  const docs = (n: number) => ({ ...nextDocument, chunkCount: n })
  const pieces = (n: number): KnowledgeChunk[] => Array.from({ length: n }, (_, i) => ({
    ...newChunk, id: 'batch-' + i, index: i, text: 'Windmill ' + i + ' 北塔设备清单',
    context: 'Asset ' + i, heading: i % 3 === 0 ? 'Ledger' : undefined,
    embedding: i % 2 ? [0, 1] : undefined, embeddingModel: i % 2 ? 'test' : undefined,
  }))

  it('retains row order, text, vectors and page spans across grouping boundaries and replacements', async () => {
    const { store } = await storage()
    const db = store.retrievalLane as ChunkDatabase
    await db.prepareWordIndex()
    await db.prepareHanIndex()
    for (const n of [1, 2, 15, 16, 17, 32, 63, 128, 0]) {
      const rows = pieces(n)
      await store.commitDocumentGeneration(docs(n), rows)
      expect(db.listChunksByDoc(document.id)).toEqual(rows)
      expect((await db.lexical('Windmill', [base.id], 140)).hits.map(x => x.id)).toEqual(rows.map(x => x.id))
      if (n > 1) expect((await db.vector([0, 1], [base.id], 140)).hits).toHaveLength(Math.floor(n / 2))
      expect((await db.lexical('old body', [base.id], 10)).hits).toHaveLength(0)
    }
  })

  it('rechecks single-base prefix eligibility after writes from another connection and respects document restrictions', async () => {
    const { store, options } = await storage()
    const db = store.retrievalLane as ChunkDatabase
    const peer = new ChunkDatabase(options.chunkStorePath)
    const note = (id: string, text: string, baseId = base.id) => ({ id, docId: id, index: 0, baseId, text })
    const query = '花灯覆舟'
    const lookup = async (excludeDocIds?: string[]) =>
      (await db.lexical(query, [base.id], 3, { excludeDocIds, includeEmbeddings: false }, Date.now() + 10_000)).hits.map(h => h.id)
    const many = (baseId: string) => Array.from({ length: 30 }, (_, i) => {
      const suffix = String.fromCodePoint(0x4e00 + i)
      return note('noise-' + baseId + i, '花灯' + suffix + '，覆舟' + suffix, baseId)
    })
    try {
      db.putChunkBatch([note('answer', '花灯龟，覆舟龟'), ...Array.from({ length: 520 }, (_, i) => note('f-' + i, '其他资料'))])
      expect(await lookup()).toEqual(['answer'])
      expect(await lookup(['answer'])).toEqual([])
      for (const other of ['z', 'a']) {
        const noise = many(other)
        peer.putChunkBatch(noise)
        expect(await lookup()).toEqual(['answer'])
        for (const row of noise) await peer.deleteChunks(row.docId)
        expect(await lookup()).toEqual(['answer'])
      }
      const excluded = many(base.id)
      peer.putChunkBatch(excluded)
      expect(await lookup(excluded.map(row => row.docId))).toEqual(['answer'])
      expect((await db.lexical(query, [base.id, 'empty'], 3, { docIds: ['answer'] })).hits.map(h => h.id)).toEqual(['answer'])
    } finally { await peer.close() }
  })

  it('rolls back earlier groups and trigger effects after a later group fails', async () => {
    const { store } = await storage()
    const db = store.retrievalLane as ChunkDatabase
    const rows = pieces(35)
    db.putChunkBatch([{ id: 'collision', docId: 'other', baseId: 'other', index: 0, text: 'Other corpus' }])
    rows[33] = { ...rows[33], id: 'collision' }
    await expect(store.commitDocumentGeneration(docs(rows.length), rows)).rejects.toThrow()
    expect(db.listChunksByDoc(document.id)).toEqual([oldChunk])
    expect(db.getChunk('collision')?.docId).toBe('other')
    expect(db.pendingDocumentGeneration(document.id)).toBeUndefined()
    expect((await db.lexical('Windmill', [base.id], 140)).hits).toHaveLength(0)
    expect((await db.lexical('old body', [base.id], 10)).hits[0].id).toEqual(oldChunk.id)
  })
})

describe('SQLite evidence persistence', () => {
  it('checks the live journal and clipped ranges after another connection commits, clears and deletes', async () => {
    const { store, options } = await storage()
    const db = store.retrievalLane as ChunkDatabase
    const other = new ChunkDatabase(options.chunkStorePath)
    const range = () => db.listChunksByIndexRanges([{ docId: document.id, fromIdx: 0.1, toIdx: 0.9 }], false)
    try {
      expect(db.pendingDocumentGeneration(document.id)).toBeUndefined()
      expect(db.getChunk(oldChunk.id)).toEqual(oldChunk)
      expect(range().map(c => [c.id, c.embedding])).toEqual([[oldChunk.id, undefined]])
      other.publishDocumentGeneration(nextDocument, [newChunk], document.createdAt!)
      expect(db.pendingDocumentGeneration(document.id)?.document).toEqual(nextDocument)
      expect(db.getChunk(oldChunk.id)).toBeUndefined()
      expect(db.getChunk(newChunk.id)).toEqual(newChunk)
      expect(range().map(c => [c.id, c.embedding])).toEqual([[newChunk.id, undefined]])
      expect(db.listChunksByIndexRanges([{ docId: document.id, fromIdx: NaN, toIdx: 0 }])).toEqual([])
      other.acknowledgeDocumentGeneration(document.id)
      expect(db.pendingDocumentGeneration(document.id)).toBeUndefined()
      await other.deleteChunks(document.id)
      expect(db.getChunk(newChunk.id)).toBeUndefined()
      expect(range()).toEqual([])
    } finally { await other.close() }
  })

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
