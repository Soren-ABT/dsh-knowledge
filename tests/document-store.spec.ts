/**
 * Document metadata moved from the storage-domain JSON unit to the SQLite
 * chunk database. These tests pin the three properties the move exists for:
 * a large library writes in linear time, the one-time migration round-trips
 * every field, and deleting a base removes its rows.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { openStore } from '../src/knowledge/store.js'
import type { StorageDomainFacility, Store } from '../src/knowledge/store.js'
import type { KnowledgeDocument } from '../src/knowledge/types.js'

function fakeDomain(): { domain: Domain<typeof knowledgeDomainSpec>; documents: FakeTable<string, unknown> } {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  const domain = {
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
  return { domain, documents: tables.documents }
}

const dirs: string[] = []
const stores: Store[] = []

afterEach(async () => {
  for (const store of stores.splice(0)) await store.close().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
})

async function storagePath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-doc-store-'))
  dirs.push(dir)
  return join(dir, 'chunks.sqlite')
}

function mount(path: string, domain: Domain<typeof knowledgeDomainSpec>): Promise<Store> {
  return openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
    chunkStorePath: path,
    legacyJsonPath: join(dirname(path), 'missing.json'),
  })
}

function documentOf(index: number, payloadLength = 800): KnowledgeDocument {
  return {
    id: `doc-${String(index).padStart(5, '0')}`,
    baseId: `base-${index % 8}`,
    title: `Document ${index}`,
    sourceType: 'text',
    rawText: `${index}-${'payload '.repeat(Math.ceil(payloadLength / 8))}`.slice(0, payloadLength),
    charCount: payloadLength,
    chunkCount: 0,
    createdAt: index,
    updatedAt: index,
  }
}

describe('document metadata in SQLite', () => {
  it('keeps documents and chunks when the base table is empty at open', async () => {
    const path = await storagePath()
    const seededDomain = fakeDomain()
    const seeded = await mount(path, seededDomain.domain)
    const base = { id: 'base-empty-guard', name: 'Guard', kind: 'internal' as const, createdAt: 1, updatedAt: 1 }
    const doc = documentOf(1)
    const guarded: KnowledgeDocument = { ...doc, id: 'doc-guard', baseId: base.id }
    await seeded.putBase(base as never)
    await seeded.putDocument(guarded)
    await seeded.putChunks([{ id: 'chunk-guard', docId: guarded.id, baseId: base.id, index: 0, text: 'guarded passage' }])
    await seeded.close()

    // The domain unit lost its base rows (partial write, restored backup, or a
    // transient read failure). Opening must not treat every document as an
    // orphan and wipe the index.
    const emptyDomain = fakeDomain().domain
    const store = await mount(path, emptyDomain)
    stores.push(store)
    expect(store.getDocument(guarded.id)?.title).toBe(guarded.title)
    expect(store.listChunksByDoc(guarded.id)).toHaveLength(1)
  })

  it('isolates originals of two databases placed in one directory and refuses a replaced database identity', async () => {
    const path = await storagePath(), sibling = join(dirname(path), 'secondary.sqlite')
    const bases = [fakeDomain(), fakeDomain()]
    const a = await mount(path, bases[0]!.domain), b = await mount(sibling, bases[1]!.domain)
    expect(b.materialDirectory).not.toBe(a.materialDirectory)
    const raw = async (store: Store, text: string) => {
      await store.putBase({ id: 'shared-id', name: 'base', kind: 'internal', createdAt: 1, updatedAt: 1 } as never)
      const file = await store.raw!.write('shared-id', 'same-doc', 'txt', Buffer.from(text))
      await store.putDocument({ ...documentOf(1), id: 'same-doc', baseId: 'shared-id', rawFilePath: file })
      return file
    }
    const [one, two] = await Promise.all([raw(a, 'original A'), raw(b, 'original B')])
    expect(one).toBe(two)
    await Promise.all([a.close(), b.close()])
    const reopened = await mount(path, bases[0]!.domain), second = await mount(sibling, bases[1]!.domain)
    expect(Buffer.from((await reopened.raw!.read(one))!).toString()).toBe('original A')
    expect(Buffer.from((await second.raw!.read(two))!).toString()).toBe('original B')
    await reopened.close(); await second.close()
    // A new SQLite file at the same pathname cannot claim the older originals.
    await rm(path)
    await expect(mount(path, bases[0]!.domain)).rejects.toThrow(/ownership/)
    expect(await readFile(join(a.materialDirectory!, 'knowledge-raw', one), 'utf8')).toBe('original A')
  })

  it('writes 5,000 documents in linear time without touching the domain unit', async () => {
    const path = await storagePath()
    const { domain, documents } = fakeDomain()
    const domainPut = vi.spyOn(documents, 'put')
    const store = await mount(path, domain)
    stores.push(store)

    const total = 5_000
    const blockSize = 1_000
    const blockMs: number[] = []
    const startedAll = performance.now()
    for (let start = 0; start < total; start += blockSize) {
      const started = performance.now()
      for (let index = start; index < start + blockSize; index += 1) {
        await store.putDocument(documentOf(index))
      }
      blockMs.push(performance.now() - started)
    }
    const elapsed = performance.now() - startedAll

    // Every write landed, and no write rebuilt the storage-domain JSON unit
    // (the old O(n²) driver).
    expect(store.listDocuments()).toHaveLength(total)
    expect(domainPut).not.toHaveBeenCalled()

    // A loose wall-clock bound: the point is that a 5k-document import is
    // feasible, not a benchmark number. Full-unit rewrites took seconds per
    // write at this size.
    expect(elapsed).toBeLessThan(15_000)

    // O(1) per write: the last 1,000 documents must not cost an order of
    // magnitude more than the first 1,000. A quadratic path would show ~5x
    // growth per block plus a much larger absolute total.
    const first = blockMs[0]!
    const last = blockMs[blockMs.length - 1]!
    expect(last).toBeLessThan(first * 10 + 1_000)

    await store.close()
    stores.splice(stores.indexOf(store), 1)

    const check = new DatabaseSync(path)
    try {
      const row = check.prepare('SELECT COUNT(*) AS c FROM document').get() as { c: number }
      expect(row.c).toBe(total)
      // The document table is indexed by base for per-base listing.
      const index = check.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'document_base_idx'").get()
      expect(index).toBeDefined()
    } finally {
      check.close()
    }
  }, 30_000)

  it('preserves every field of a migrated domain document and reads SQLite afterwards', async () => {
    const path = await storagePath()
    const { domain, documents } = fakeDomain()
    const rich: KnowledgeDocument = {
      id: 'rich',
      baseId: 'b1',
      title: 'rich.pdf',
      sourceType: 'file',
      fileName: 'rich.pdf',
      mimeType: 'application/pdf',
      url: 'https://example.com/rich',
      urlCheckedAt: 123,
      urlTitleOverride: true,
      parentDirectoryId: 'dir-1',
      sourcePath: '/tmp/rich',
      sharePointDriveId: 'drive',
      sharePointItemId: 'item',
      sharePointPath: '/folder/rich.pdf',
      acl: [
        { kind: 'user', principal: 'alice@example.com', permission: 'read' },
        { kind: 'group', principal: 'group-1', permission: 'full' },
      ],
      syncIntervalMinutes: 15,
      lastDirectorySync: {
        runId: 'run-1', startedAt: 100, finishedAt: 200, status: 'partial',
        created: 1, updated: 2, unchanged: 3, deleted: 4, failed: 5, error: 'one file failed',
      },
      contentHash: 'content-hash',
      sourceHash: 'source-hash',
      rawFilePath: 'b1/rich.pdf',
      rawText: 'the full documented body',
      processing: {
        revision: 'rev-1', artifactId: 'art-1', sourceHash: 'hash', provider: 'mineru',
        processorVersion: '9.9', optionsFingerprint: 'options', parsedAt: 50, completeness: 'partial',
        pageCount: 3, processedPages: [0, 1], warnings: [{ code: 'ocr_skip', message: 'skipped page 2' }],
        reused: false,
      },
      charCount: 25,
      tokenCount: 9,
      chunkCount: 2,
      incomplete: true,
      embeddingError: 'provider unavailable',
      errorCode: 'embedding_provider',
      createdAt: 10,
      updatedAt: 20,
    }
    const minimal: KnowledgeDocument = {
      id: 'minimal', baseId: 'b1', title: 'minimal', sourceType: 'text', rawText: '',
      charCount: 0, chunkCount: 0, incomplete: false, createdAt: 11,
    }
    await domain.table('bases').put('b1', { id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
    await documents.put(rich.id, rich)
    await documents.put(minimal.id, minimal)
    // Startup reconciliation rewrites chunkCount from the actual rows, so give
    // the rich document the two chunks its metadata claims.
    const seeded = new ChunkDatabase(path)
    seeded.putChunks([
      { id: 'rich-c1', docId: 'rich', baseId: 'b1', index: 0, text: 'alpha' },
      { id: 'rich-c2', docId: 'rich', baseId: 'b1', index: 1, text: 'beta' },
    ])
    seeded.close()
    const domainPut = vi.spyOn(documents, 'put')

    const store = await mount(path, domain)
    stores.push(store)
    expect(store.getDocument(rich.id)).toEqual(rich)
    expect(store.getDocument(minimal.id)).toEqual(minimal)
    // Ordered by created_at, id.
    expect(store.listDocuments().map(doc => doc.id)).toEqual(['rich', 'minimal'])
    expect(store.listDocuments('b1')).toHaveLength(2)
    // The migrated rows are removed from the legacy unit in one write, so a
    // later base touch cannot rewrite a multi-megabyte JSON payload.
    expect(domainPut).not.toHaveBeenCalled()
    expect(documents.size).toBe(0)

    await store.close()
    stores.splice(stores.indexOf(store), 1)

    const check = new DatabaseSync(path)
    try {
      const meta = check.prepare('SELECT value FROM chunk_meta WHERE key = ?').get('documents-migrated') as { value: string } | undefined
      expect(meta?.value).toBe('1')
      const row = check.prepare('SELECT base_id, created_at, updated_at FROM document WHERE id = ?').get('rich') as
        | { base_id: string; created_at: number; updated_at: number } | undefined
      expect(row).toEqual({ base_id: 'b1', created_at: 10, updated_at: 20 })
    } finally {
      check.close()
    }

    // After the marker, the domain unit is never read again: deleting the
    // SQLite row survives a reopen even though the legacy unit still has it.
    const deleteDb = new DatabaseSync(path)
    deleteDb.prepare('DELETE FROM document WHERE id = ?').run('rich')
    deleteDb.close()
    const reopened = await mount(path, domain)
    stores.push(reopened)
    expect(reopened.getDocument('rich')).toBeUndefined()
    expect(reopened.getDocument('minimal')).toBeDefined()
  })

  it.each([1, 4])('merges overlapping unmarked stores with %s SQLite rows without overwriting current data', async sqlCount => {
    const path = await storagePath(), { domain, documents } = fakeDomain()
    const legacy = [documentOf(1), documentOf(2), documentOf(3)]
    for (const doc of legacy) {
      await documents.put(doc.id, doc)
      await domain.table('bases').put(doc.baseId, { id: doc.baseId, name: doc.baseId, description: '', createdAt: 1, updatedAt: 1 })
    }
    const db = new ChunkDatabase(path)
    db.putDocumentRow({ ...legacy[0]!, title: 'New SQLite title', updatedAt: 9000 })
    for (let i = 1; i < sqlCount; i++) db.putDocumentRow({ ...documentOf(100 + i), baseId: legacy[0]!.baseId })
    db.close()
    const store = await mount(path, domain)
    stores.push(store)
    expect(store.listDocuments()).toHaveLength(legacy.length + sqlCount - 1)
    expect(store.getDocument(legacy[0]!.id)?.title).toBe('New SQLite title')
    expect(store.getDocument(legacy[2]!.id)).toEqual(legacy[2])
    expect(documents.size).toBe(0)
  })

  it('uses an ordered index for inventory pages without building a temporary sort', async () => {
    const path = await storagePath(), storage = new ChunkDatabase(path), sql = new DatabaseSync(path)
    try {
      const plan = sql.prepare('EXPLAIN QUERY PLAN SELECT id FROM document WHERE base_id=? ORDER BY created_at,rowid LIMIT ? OFFSET ?').all('b', 12, 18000)
      expect(plan.map(row => row.detail).join(' ')).toContain('document_created_order_idx')
      expect(plan.map(row => row.detail).join(' ')).not.toMatch(/TEMP B-TREE/)
    } finally { sql.close(); storage.close() }
  })

  it('resumes an interrupted migration without duplicating or losing rows', async () => {
    const path = await storagePath()
    const docs = [1, 2, 3].map(index => documentOf(index))
    // A previous migration committed one batch, then the process died before
    // the marker: the remaining legacy rows must still be copied.
    const { domain, documents } = fakeDomain()
    for (const doc of docs) await documents.put(doc.id, doc)
    for (const baseId of new Set(docs.map(doc => doc.baseId))) {
      await domain.table('bases').put(baseId, { id: baseId, name: baseId, description: '', createdAt: 1, updatedAt: 1 })
    }
    const seeded = new ChunkDatabase(path)
    seeded.putDocumentRow(docs[0]!)
    seeded.close()

    const store = await mount(path, domain)
    stores.push(store)
    expect(store.listDocuments().map(doc => doc.id).sort()).toEqual(docs.map(doc => doc.id).sort())
    const check = new DatabaseSync(path)
    try {
      expect((check.prepare('SELECT COUNT(*) AS c FROM document').get() as { c: number }).c).toBe(3)
      expect((check.prepare('SELECT value FROM chunk_meta WHERE key = ?').get('documents-migrated') as { value: string } | undefined)?.value).toBe('1')
    } finally {
      check.close()
    }
  })

  it('does not serve stale cached rows after another connection commits', async () => {
    const path = await storagePath()
    const writer = new ChunkDatabase(path)
    const reader = new ChunkDatabase(path)
    try {
      const first = documentOf(1)
      writer.putDocumentRow(first)
      expect(reader.getDocumentRow(first.id)).toEqual(first)
      writer.putDocumentRow({ ...first, title: 'renamed', chunkCount: 3 })
      expect(reader.getDocumentRow(first.id)?.title).toBe('renamed')
      writer.deleteDocumentRow(first.id)
      expect(reader.getDocumentRow(first.id)).toBeUndefined()
      const second = documentOf(2)
      writer.putDocumentRow(second)
      expect(reader.listDocumentRows().map(doc => doc.id)).toEqual([second.id])
    } finally {
      writer.close()
      reader.close()
    }
  })

  it('does not retain source bodies in a large scan or confuse headers with full rows', async () => {
    const path = await storagePath()
    const db = new ChunkDatabase(path)
    try {
      const rows = Array.from({ length: 1501 }, (_, i) => documentOf(i, 4096))
      db.insertDocumentRows(rows)
      const headers = db.listDocumentHeaders()
      expect(headers.map(row => row.id)).toEqual(rows.map(row => row.id))
      expect(headers.every(row => row.hasRawText && row.hasNonemptyText && !('rawText' in row))).toBe(true)
      expect(db.getDocumentRow(rows[0]!.id)).toEqual(rows[0])
      expect(db.listDocumentHeaders('base-2').every(row => row.baseId === 'base-2')).toBe(true)
      const first = rows[0]!
      db.putDocumentRow({ ...first, title: 'empty', rawText: '  ' })
      expect(db.listDocumentHeaders()[0]).toMatchObject({ title: 'empty', hasRawText: true, hasNonemptyText: false })
      db.deleteDocumentRow(first.id)
      expect(db.listDocumentHeaders().some(row => row.id === first.id)).toBe(false)
    } finally {
      db.close()
    }
  })

  it('reads cold headers from a covering index and matches ECMAScript whitespace', async () => {
    const path = await storagePath()
    const writer = new ChunkDatabase(path)
    const values = [undefined, '', '\t\u2028\u00a0\ufeff', '\u0000', ' \u2029 x ', 'large body '.repeat(850_000)]
    try {
      values.forEach((rawText, index) => writer.putDocumentRow({ ...documentOf(index), rawText }))
    } finally { writer.close() }
    const reader = new ChunkDatabase(path)
    const plan = new DatabaseSync(path)
    try {
      const index = String(plan.prepare("SELECT sql FROM sqlite_schema WHERE name = 'document_header_idx'").get()?.sql)
      const expression = index.slice(index.indexOf('(id, ') + 5, -1)
      const rows = plan.prepare(`EXPLAIN QUERY PLAN SELECT ${expression} FROM document INDEXED BY document_header_idx WHERE id = ?`).all('document')
      expect(rows.some(row => String(row.detail).includes('COVERING INDEX document_header_idx'))).toBe(true)
      const full = vi.spyOn(reader, 'getDocumentRow')
      for (const [index, text] of values.entries()) {
        const result = reader.getDocumentHeaderRow(documentOf(index).id)
        expect(result).toMatchObject({ hasRawText: text !== undefined, hasNonemptyText: !!text?.trim() })
        expect(result).not.toHaveProperty('rawText')
      }
      expect(full).not.toHaveBeenCalled()
    } finally { reader.close(); plan.close() }
  })

  it('migrates only the verified encoder label in published vectors and staged checkpoints', async () => {
    const path = await storagePath()
    const db = new ChunkDatabase(path)
    try {
      const doc = documentOf(1)
      db.putDocumentRow(doc)
      const chunk = { id: 'first', docId: doc.id, baseId: doc.baseId, index: 0, text: 'old space', embedding: [1, 0], embeddingModel: 'legacy' }
      const other = { ...chunk, id: 'other', index: 1, embeddingModel: 'unknown' }
      db.putChunks([chunk, other])
      db.stageDocumentGeneration(doc, [chunk, other])
      await db.migrateEncoderTag('legacy', 'portable')
      await db.migrateEncoderTag('legacy', 'portable')
      for (const rows of [db.listChunksByDoc(doc.id), db.getStagedDocumentGeneration(doc.id)!.chunks]) {
        expect(rows.map(row => row.embeddingModel)).toEqual(['portable', 'unknown'])
        expect(rows.map(row => row.embedding)).toEqual([[1, 0], [1, 0]])
      }
    } finally { db.close() }
  })

  it('rolls back a failed document deletion with its published passages and recovery checkpoint intact', async () => {
    const path = await storagePath()
    const store = await mount(path, fakeDomain().domain)
    stores.push(store)
    const doc = documentOf(1)
    await store.putDocument(doc)
    const chunk = { id: 'anchor', docId: doc.id, baseId: doc.baseId, index: 0, text: 'durable source' }
    await store.putChunks([chunk])
    const external = new DatabaseSync(path)
    const durable = new ChunkDatabase(path)
    try {
      durable.stageDocumentGeneration(doc, [chunk])
      external.exec("CREATE TRIGGER reject_one_removal BEFORE DELETE ON chunk BEGIN SELECT RAISE(ABORT,'fixture: storage unavailable'); END")
      await expect(store.deleteDocument(doc.id)).rejects.toThrow()
      expect(store.getDocument(doc.id)).toEqual(doc)
      expect(store.getChunk(chunk.id)?.text).toBe(chunk.text)
      expect(durable.getStagedDocumentGeneration(doc.id)?.chunks).toHaveLength(1)
      external.exec('DROP TRIGGER reject_one_removal')
      await store.deleteDocument(doc.id)
      expect(store.getDocument(doc.id)).toBeUndefined()
      expect(store.getChunk(chunk.id)).toBeUndefined()
      expect(durable.getStagedDocumentGeneration(doc.id)).toBeUndefined()
    } finally { external.close(); durable.close() }
  })

  it('invalidates projected ACLs on another connection and respects published journal rows', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    const writer = new ChunkDatabase(path)
    const base = { id: 'base-1', name: 'Base', description: '', createdAt: 1, updatedAt: 1 }
    await store.putBase(base)
    try {
      const doc = documentOf(1)
      writer.putDocumentRow({ ...doc, acl: [{ kind: 'user', principal: 'alice', permission: 'read' }] })
      expect(store.listDocumentHeaders!()[0]?.acl?.[0]?.principal).toBe('alice')
      expect(store.getDocumentHeader!(doc.id)?.acl?.[0]?.principal).toBe('alice')
      writer.putDocumentRow({ ...doc, acl: [] })
      expect(store.listDocumentHeaders!()[0]?.acl).toEqual([])
      expect(store.getDocumentHeader!(doc.id)?.acl).toEqual([])
      writer.publishDocumentGeneration({ ...doc, title: 'new generation', rawText: 'next' }, [], doc.createdAt)
      expect(store.listDocumentHeaders!()[0]?.title).toBe('new generation')
      expect(store.listDocumentHeaders!()[0]).not.toHaveProperty('rawText')
      expect(store.getDocumentHeader!(doc.id)).toMatchObject({ title: 'new generation', hasNonemptyText: true })
      expect(store.getDocumentHeader!(doc.id)).not.toHaveProperty('rawText')
      expect(store.getDocument(doc.id)?.rawText).toBe('next')
      writer.deleteDocumentRow(doc.id)
      expect(store.listDocumentHeaders!()).toEqual([])
      expect(store.getDocumentHeader!(doc.id)).toBeUndefined()
    } finally {
      writer.close()
    }
  })

  it('drops leftover legacy rows when the marker landed but the unit cleanup did not', async () => {
    const path = await storagePath()
    const live = documentOf(1)
    const stale = documentOf(2)
    const seeded = new ChunkDatabase(path)
    seeded.putDocumentRow(live)
    seeded.markDocumentsMigrated()
    seeded.close()
    const { domain, documents } = fakeDomain()
    await domain.table('bases').put(live.baseId, { id: live.baseId, name: live.baseId, description: '', createdAt: 1, updatedAt: 1 })
    await documents.put(stale.id, stale)

    const store = await mount(path, domain)
    stores.push(store)
    // The marker means SQLite is authoritative: the leftover row is removed,
    // not copied back over live data.
    expect(store.listDocuments().map(doc => doc.id)).toEqual([live.id])
    expect(documents.size).toBe(0)
  })

  it('removes every document row of a deleted base and leaves other bases alone', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putBase({ id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
    await store.putBase({ id: 'b2', name: 'b2', description: '', createdAt: 1, updatedAt: 1 })
    for (const [id, baseId] of [['d1', 'b1'], ['d2', 'b1'], ['d3', 'b2']] as const) {
      await store.putDocument({ id, baseId, title: id, sourceType: 'text', charCount: 0, chunkCount: 1, createdAt: 1 })
      await store.putChunks([{ id: `c-${id}`, docId: id, baseId, index: 0, text: id }])
    }

    await store.deleteChunksByBase('b1')
    await store.deleteBase('b1')

    expect(store.getDocument('d1')).toBeUndefined()
    expect(store.getDocument('d2')).toBeUndefined()
    expect(store.getDocument('d3')).toBeDefined()
    expect(store.listDocuments('b1')).toEqual([])

    const check = new DatabaseSync(path)
    try {
      expect((check.prepare('SELECT COUNT(*) AS c FROM document WHERE base_id = ?').get('b1') as { c: number }).c).toBe(0)
      expect((check.prepare('SELECT COUNT(*) AS c FROM document WHERE base_id = ?').get('b2') as { c: number }).c).toBe(1)
    } finally {
      check.close()
    }
  })

  it('does not delete documents when the base table failed to load', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putDocument({ id: 'd1', baseId: 'b1', title: 'd1', sourceType: 'text', rawText: 'text', charCount: 4, chunkCount: 1, createdAt: 1 })

    const recovery = await store.recoverInterruptedImports(Date.now())
    expect(recovery.removed).toBe(0)
    expect(store.getDocument('d1')).toBeDefined()
  })

  it('refuses to delete chunks when document metadata did not load', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putChunks([{ id: 'c-ghost', docId: 'ghost', baseId: 'b1', index: 0, text: 'ghost' }])

    expect(await store.reconcileOrphanChunks()).toBe(0)
    expect(store.chunkStats(['b1']).count).toBe(1)
  })

  it('refuses to delete raw sources when document metadata did not load', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putBase({ id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
    const rawPath = await store.raw!.write('b1', 'ghost', '.md', new Uint8Array([1, 2, 3]))

    expect(await store.reconcileOrphanRaws()).toBe(0)
    expect(await store.raw!.read(rawPath)).not.toBeNull()
  })

  it('caps one orphan-raw cleanup pass', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putBase({ id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
    const kept = await store.raw!.write('b1', 'kept', '.md', new Uint8Array([1]))
    await store.putDocument({
      id: 'kept', baseId: 'b1', title: 'kept', sourceType: 'text', rawText: 'x',
      rawFilePath: kept, charCount: 1, chunkCount: 0, createdAt: 1, updatedAt: 1,
    })
    for (let index = 0; index < 51; index += 1) {
      await store.raw!.write('b1', `ghost-${String(index)}`, '.md', new Uint8Array([1]))
    }

    expect(await store.reconcileOrphanRaws()).toBe(0)
    expect(await store.raw!.read('b1/ghost-0.md')).not.toBeNull()
  })

  it('skips generation recovery when documents are missing with live bases', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putBase({ id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })

    await expect(store.recoverDocumentGenerations()).resolves.toBe(0)
  })

  it('rejects a generation commit when metadata changed after the optimistic token', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putBase({ id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
    const doc: KnowledgeDocument = {
      id: 'd1', baseId: 'b1', title: 'd1', sourceType: 'text', rawText: 'text',
      charCount: 4, chunkCount: 1, createdAt: 1, updatedAt: 5,
    }
    await store.putDocument(doc)

    await expect(store.commitDocumentGeneration(doc, [{ id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: 'text' }], {
      expectedUpdatedAt: 4,
    })).rejects.toThrow('document_changed_during_generation')
    expect(store.getDocument('d1')).toEqual(doc)
  })

  it('reports documents whose chunk rows are missing, ignoring directory containers', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putBase({ id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
    await store.putDocument({ id: 'd1', baseId: 'b1', title: 'd1', sourceType: 'text', charCount: 4, chunkCount: 1, createdAt: 1 })
    await store.putChunks([{ id: 'c-d1', docId: 'd1', baseId: 'b1', index: 0, text: 'text' }])
    await store.putDocument({ id: 'd2', baseId: 'b1', title: 'd2', sourceType: 'text', charCount: 4, chunkCount: 1, createdAt: 2 })
    await store.putDocument({ id: 'dir', baseId: 'b1', title: 'dir', sourceType: 'directory', charCount: 0, chunkCount: 0, createdAt: 3 })

    expect(store.documentsWithoutChunks(['b1'])).toBe(1)
    expect(store.documentsWithoutChunks(['missing'])).toBe(0)
  })

  it('finds duplicates through indexed lookups instead of a full document scan', async () => {
    const path = await storagePath()
    const { domain } = fakeDomain()
    const store = await mount(path, domain)
    stores.push(store)
    await store.putBase({ id: 'b1', name: 'b1', description: '', createdAt: 1, updatedAt: 1 })
    const doc: KnowledgeDocument = {
      id: 'd1', baseId: 'b1', title: 'handbook', sourceType: 'file', fileName: 'handbook.md',
      sourceHash: 'source-1', contentHash: 'content-1', charCount: 4, chunkCount: 0, createdAt: 1,
    }
    await store.putDocument(doc)

    // A full scan would parse every payload; the import path must not depend on it.
    const scan = vi.spyOn(store, 'listDocuments').mockImplementation(() => {
      throw new Error('full document scan must not run during dedupe')
    })
    expect(store.findDocumentBySourceHash('b1', 'source-1')?.id).toBe('d1')
    expect(store.findDocumentByContentHash('b1', 'content-1')?.id).toBe('d1')
    expect(store.findDocumentByFileName('b1', 'handbook.md')?.id).toBe('d1')
    expect(store.listDocumentFileNames('b1')).toEqual(['handbook.md'])
    expect(store.findDocumentBySourceHash('b1', 'other')).toBeUndefined()
    scan.mockRestore()
  })
})
