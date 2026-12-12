import { describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { parsedTextDocument } from '../src/knowledge/parsed-document.js'
import { openStore } from '../src/knowledge/store.js'
import type { StorageDomainFacility } from '../src/knowledge/store.js'
import type { KnowledgeBase, KnowledgeChunk, KnowledgeDocument } from '../src/knowledge/types.js'
import type { ChunkDatabase } from '../src/knowledge/chunkdb.js'

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

const base = (id: string): KnowledgeBase => ({ id, name: id, description: '', createdAt: 1, updatedAt: 1 })
const doc = (id: string, baseId: string, extra: Partial<KnowledgeDocument> = {}): KnowledgeDocument => ({
  id, baseId, title: id, sourceType: 'file', charCount: 10, chunkCount: 0, createdAt: 1, updatedAt: 1, ...extra,
})
const chunk = (id: string, docId: string, baseId: string): KnowledgeChunk => ({ id, docId, baseId, index: 0, text: `chunk ${id}` })

async function domainStore(dir: string, domain: Domain<typeof knowledgeDomainSpec>) {
  return openStore({ open: async () => domain } as unknown as StorageDomainFacility, {
    chunkStorePath: join(dir, 'chunks.sqlite'),
    legacyJsonPath: join(dir, 'missing.json'),
  })
}

describe('deleting a base collects its documents', () => {
  it('drops the documents on the in-memory store and leaves other bases alone', async () => {
    const store = await openStore(undefined, { allowMemory: true })
    try {
      await store.putBase(base('b1'))
      await store.putBase(base('b2'))
      await store.putDocument(doc('d1', 'b1'))
      await store.putDocument(doc('d2', 'b1'))
      await store.putDocument(doc('d3', 'b2'))

      await store.deleteBase('b1')

      expect(store.getBase('b1')).toBeUndefined()
      expect(store.getDocument('d1')).toBeUndefined()
      expect(store.getDocument('d2')).toBeUndefined()
      expect(store.getDocument('d3')).toBeDefined()
    } finally {
      await store.close()
    }
  })

  it('collects the durable rows too, in the order the service uses', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-kb-base-delete-'))
    const domain = fakeDomain()
    const store = await domainStore(dir, domain)
    try {
      await store.putBase(base('b1'))
      await store.putBase(base('b2'))
      await store.putDocument(doc('d1', 'b1'))
      await store.putDocument(doc('d3', 'b2'))
      await store.putChunks([chunk('c1', 'd1', 'b1')])

      // KnowledgeService.deleteBase runs these two in this order.
      await store.deleteBase('b1')
      await store.deleteChunksByBase('b1')

      expect(store.getDocument('d1')).toBeUndefined()
      expect(store.listChunks('b1')).toEqual([])
      expect(store.getDocument('d3')).toBeDefined()
      const table = domain.table('documents') as unknown as FakeTable<string, unknown>
      expect(table.map.has('d1')).toBe(false)
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('startup recovery never resumes documents of a removed base', () => {
  it('saves a permission change with its prior journal acknowledgement in one transaction', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-atomic-grant-')), domain = fakeDomain()
    let store = await domainStore(dir, domain)
    try {
      await store.putBase(base('b'))
      const old = doc('d', 'b', { acl: [{ kind: 'user', principal: 'a', permission: 'read' }], chunkCount: 1 })
      await store.putDocument(old)
      const db = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      const ack = vi.spyOn(db, 'acknowledgeDocumentGeneration')
      ack.mockImplementationOnce(() => { throw new Error('previous publication awaiting acknowledgement') })
      await expect(store.commitDocumentGeneration(old, [chunk('c', 'd', 'b')])).rejects.toMatchObject({ published: true })
      const revoked = { ...old, acl: [], updatedAt: 9 }
      ack.mockImplementationOnce(() => { throw new Error('interrupted') })
      await expect(store.putDocument(revoked)).rejects.toThrow()
      expect(db.getDocumentRow('d')?.acl).toEqual(old.acl)
      expect(db.pendingDocumentGeneration('d')).toBeDefined()
      await store.putDocument(revoked)
      expect(db.getDocumentRow('d')?.acl).toEqual([])
      expect(db.pendingDocumentGeneration('d')).toBeUndefined()
      await store.close()
      store = await domainStore(dir, domain)
      await store.recoverDocumentGenerations()
      expect(store.getDocument('d')?.acl).toEqual([])
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('rejects a domain from another database even when the same base ID exists in both', async () => {
    const dirs = await Promise.all(['one', 'two'].map(name => mkdtemp(join(tmpdir(), 'kb-identity-' + name))))
    const domains = [fakeDomain(), fakeDomain()]
    try {
      for (const [i, domain] of domains.entries()) {
        const store = await domainStore(dirs[i]!, domain)
        try {
          await store.putBase(base('shared')); await store.setDefaultBaseId('shared')
          await store.putDocument(doc('d', 'shared', { rawText: String(i), chunkCount: 1 }))
          await store.putChunks([chunk('chunk' + i, 'd', 'shared')])
        } finally { await store.close() }
      }
      const mismatched = await domainStore(dirs[0]!, domains[1]!)
      try { expect(mismatched.startupGuard).toMatch(/different SQLite/) } finally { await mismatched.close() }
      const restored = await domainStore(dirs[0]!, domains[0]!)
      try {
        expect(restored.startupGuard).toBeUndefined()
        expect(restored.getDocument('d')?.rawText).toBe('0')
      } finally { await restored.close() }
    } finally { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))) }
  })

  it.each([true, false])('recovers a restore interrupted around catalog publication (published %s)', async published => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-restore-journal-')), domain = fakeDomain()
    let store = await domainStore(dir, domain)
    try {
      await store.putBase(base('live'))
      const db = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      const clear = vi.spyOn(db, 'forgetBaseRemoval').mockImplementation(() => {})
      await expect(store.withDraftBase(base('copy'), async () => {
        expect(db.baseRemovals()).toEqual(['copy'])
        await store.putDocument(doc('restored', 'copy', { rawText: 'copy', chunkCount: 1 }))
        await store.putChunks([chunk('restored-chunk', 'restored', 'copy')])
        if (published) await store.putBase(base('copy'))
        throw new Error('interrupted')
      })).rejects.toThrow('interrupted')
      expect(clear).toHaveBeenCalledTimes(published ? 1 : 0)
      await store.close()
      store = await domainStore(dir, domain)
      expect(store.startupGuard).toBeUndefined()
      expect(store.getBase('live')).toBeDefined()
      expect(store.listChunks('copy')).toHaveLength(published ? 1 : 0)
      expect(!!store.getDocument('restored')).toBe(published)
      expect((store as unknown as { chunkDb: ChunkDatabase }).chunkDb.baseRemovals()).toEqual([])
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('isolates staging writes by draft even when a normal import queues first', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-restore-batch-')), domain = fakeDomain()
    const store = await domainStore(dir, domain)
    try {
      await store.putBase(base('live'))
      const live = doc('d1', 'live')
      await store.putDocument(live)
      const draft = doc('d3', 'draft')
      await store.withDraftBase(base('draft'), async () => { await store.putDocument(draft) })
      await Promise.all([
        store.stageDocumentGeneration(live, [chunk('c1', 'd1', 'live')]),
        store.withDraftBase(base('draft'), async () => {
          await store.stageDocumentGeneration(draft, [chunk('c3', 'd3', 'draft')])
          expect(store.getStagedDocument('d3')).toBeDefined()
          await store.putBase(base('draft'))
        }),
      ])
      expect(store.getStagedDocument('d1')).toBeDefined()
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('finishes an explicitly recorded base removal after a crash', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-delete-journal-')), domain = fakeDomain()
    let store = await domainStore(dir, domain)
    try {
      for (const id of ['gone', 'kept']) {
        await store.putBase(base(id)); await store.putDocument(doc(id, id, { rawText: id, chunkCount: 1 }))
        await store.putChunks([chunk(id, id, id)])
      }
      const db = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      vi.spyOn(db, 'deleteChunksByBase').mockRejectedValueOnce(new Error('interrupted cleanup'))
      await expect(store.deleteBase('gone')).rejects.toThrow('interrupted cleanup')
      await store.close(); store = await domainStore(dir, domain)
      expect(store.startupGuard).toBeUndefined()
      expect(store.listChunks('gone')).toEqual([])
      expect(store.listChunks('kept')).toHaveLength(1)
      expect(store.getDocument('kept')).toBeDefined()
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it.each(['raw', 'artifacts'])('retries interrupted %s cleanup on restart before retiring deletion intent', async target => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-delete-material-')), domain = fakeDomain()
    let store = await domainStore(dir, domain)
    try {
      const saved = new Map<string, string>()
      for (const id of ['gone', 'kept']) {
        await store.putBase(base(id))
        const rawFilePath = await store.raw!.write(id, id, '.txt', Buffer.from('private'))
        const info = await store.artifactRepository!.save(id, id, parsedTextDocument('private', Buffer.from('private'), 'builtin', 'options'))
        saved.set(id, join(dir, 'knowledge-artifacts', info.artifactId))
        await store.putDocument(doc(id, id, { rawText: 'private', rawFilePath, processing: info }))
      }
      vi.spyOn(target === 'raw' ? store.raw! : store.artifactRepository!, 'deleteBase').mockRejectedValueOnce(new Error('busy'))
      await store.deleteBase('gone')
      expect((store as unknown as { chunkDb: ChunkDatabase }).chunkDb.baseRemovals()).toEqual(['gone'])
      await store.close(); store = await domainStore(dir, domain)
      expect((store as unknown as { chunkDb: ChunkDatabase }).chunkDb.baseRemovals()).toEqual([])
      await expect(stat(saved.get('gone')!)).rejects.toMatchObject({ code: 'ENOENT' })
      expect(await store.raw!.read('gone/gone.txt')).toBeNull()
      expect((await stat(saved.get('kept')!)).isDirectory()).toBe(true)
      expect(await store.raw!.read('kept/kept.txt')).toBeTruthy()
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('repeated opens preserve documents, vectors and raw bytes after a partial restore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-partial-restore-')), domain = fakeDomain()
    let store = await domainStore(dir, domain)
    try {
      for (const id of ['left', 'right']) {
        await store.putBase(base(id))
        const path = await store.raw!.write(id, id, '.txt', Buffer.from(id))
        await store.putDocument(doc(id, id, { rawFilePath: path, chunkCount: 1 }))
        await store.putChunks([{ ...chunk(id, id, id), embedding: [1, 0], embeddingModel: 'test' }])
      }
      await domain.table('bases').delete('right')
      for (let i = 0; i < 2; i++) {
        await store.close(); store = await domainStore(dir, domain)
        expect(store.startupGuard).toMatch(/does not cover/)
        expect(store.getDocument('right')).toBeDefined()
        expect(store.listChunks('right')[0]?.embedding).toEqual([1, 0])
        expect(Buffer.from((await store.raw!.read('right/right.txt'))!).toString()).toBe('right')
      }
      await domain.table('bases').put('right', base('right'))
      await store.close(); store = await domainStore(dir, domain)
      expect(store.startupGuard).toBeUndefined()
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('never uses another base to authorize sweeping the last passages and journals after a partial restore', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-cross-inventory-'))
    const domain = fakeDomain()
    let store = await domainStore(dir, domain)
    try {
      await store.putBase(base('lost'))
      await store.putBase(base('healthy'))
      await store.putDocument(doc('keeper', 'healthy', { rawText: 'keeper' }))
      const first = doc('a', 'lost', { chunkCount: 1 })
      const second = doc('b', 'lost')
      await store.putDocument(first)
      await store.putDocument(second)
      const db = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      vi.spyOn(db, 'acknowledgeDocumentGeneration').mockImplementationOnce(() => { throw new Error('offline') })
      await expect(store.commitDocumentGeneration(first, [chunk('ca', 'a', 'lost')])).rejects.toMatchObject({ published: true })
      await store.stageDocumentGeneration(second, [chunk('cb', 'b', 'lost')])
      db.deleteDocumentRow('a')
      db.deleteDocumentRow('b')
      await store.close()
      store = await domainStore(dir, domain)
      expect(store.startupGuard).toContain('Document metadata is empty')
      expect(await store.recoverDocumentGenerations()).toBe(0)
      expect(await store.reconcileOrphanChunks()).toBe(0)
      const restored = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      expect(restored.pendingDocumentGeneration('a')).toBeDefined()
      expect(restored.getStagedDocumentGeneration('b')).toBeDefined()
      expect(store.listChunksByDoc('a')).toHaveLength(1)
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('preserves a committed generation pending acknowledgement when a restored domain omits a base', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-kb-orphan-generation-'))
    const domain = fakeDomain()
    const store = await domainStore(dir, domain)
    try {
      await store.putBase(base('b1'))
      await store.putBase(base('b2'))
      await store.putDocument(doc('d1', 'b1'))
      // The journal acknowledgement is the only step that can fail after the
      // atomic chunk+document commit; simulate that to leave a pending journal.
      const documentDb = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      const acknowledge = vi.spyOn(documentDb, 'acknowledgeDocumentGeneration')
        .mockImplementationOnce(() => { throw new Error('disk unavailable') })
      await expect(store.commitDocumentGeneration(doc('d1', 'b1', { chunkCount: 1 }), [chunk('c1', 'd1', 'b1')]))
        .rejects.toMatchObject({ published: true })
      acknowledge.mockRestore()
      await domain.table('bases').delete('b1')
      expect(await store.recoverDocumentGenerations()).toBe(0)
      expect(await store.reconcileOrphanChunks()).toBe(0)

      expect(await store.recoverInterruptedImports(Date.now())).toEqual({ removed: 0, resume: [] })
      expect(store.getDocument('d1')).toBeDefined()
      expect(store.listChunksByDoc('d1')).toHaveLength(1)
      const db = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      expect(db.pendingDocumentGeneration('d1')).toBeDefined()
      expect(await store.recoverInterruptedImports(Date.now())).toEqual({ removed: 0, resume: [] })
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves a staged directory generation when base metadata is incomplete', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-kb-orphan-staged-'))
    const domain = fakeDomain()
    const store = await domainStore(dir, domain)
    try {
      await store.putBase(base('b1'))
      // Keep one live base so startup recovery is not refusing on an empty
      // base table; a partial inventory must be protected as well.
      await store.putBase(base('b2'))
      const directory = doc('d1', 'b1', { sourceType: 'directory', errorCode: 'parse_failed' })
      await store.putDocument(directory)
      await store.stageDocumentGeneration(directory, [chunk('c1', 'd1', 'b1')])
      await domain.table('bases').delete('b1')
      expect(await store.recoverDocumentGenerations()).toBe(0)
      expect(await store.reconcileOrphanChunks()).toBe(0)

      expect(await store.recoverInterruptedImports(Date.now())).toEqual({ removed: 0, resume: [] })
      const db = (store as unknown as { chunkDb: ChunkDatabase }).chunkDb
      expect(db.getStagedDocumentGeneration('d1')).toBeDefined()
      expect(store.getDocument('d1')).toBeDefined()
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves the complete legacy unit when one source scope cannot be matched', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-kb-base-gone-'))
    const domain = fakeDomain()
    const bases = domain.table('bases') as unknown as FakeTable<string, unknown>
    const documents = domain.table('documents') as unknown as FakeTable<string, unknown>
    await bases.put('b1', base('b1'))
    // Live base, interrupted mid-import: must still resume.
    await documents.put('live', { ...doc('live', 'b1'), rawText: 'live text', incomplete: true })
    // Removed base: carries the shape a failed embedding leaves behind
    // (`embeddingError` + `errorCode`), so `hasCompletedEmptyIndex()` is false.
    await documents.put('orphan', {
      ...doc('orphan', 'gone'),
      rawText: 'orphan text',
      incomplete: false,
      errorCode: 'embedding_provider',
      embeddingError: 'document processing failed',
    })

    const store = await domainStore(dir, domain)
    try {
      // Recovery has no authority to migrate or delete either legacy row.
      expect(store.startupGuard).toMatch(/does not cover/)
      expect(documents.get('orphan')).toBeDefined()
      expect(store.getDocument('orphan')).toBeUndefined()
      const recovery = await store.recoverInterruptedImports(Date.now() + 1)
      expect(recovery.resume).toEqual([])
      expect(recovery.removed).toBe(0)
      expect(documents.get('live')).toBeDefined()
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps resuming an interrupted import whose base still exists', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-kb-live-base-'))
    const domain = fakeDomain()
    const bases = domain.table('bases') as unknown as FakeTable<string, unknown>
    const documents = domain.table('documents') as unknown as FakeTable<string, unknown>
    await bases.put('b1', base('b1'))
    await documents.put('partial', { ...doc('partial', 'b1'), rawText: 'half embedded', incomplete: true })

    const store = await domainStore(dir, domain)
    try {
      expect((await store.recoverInterruptedImports(Date.now() + 1)).resume).toEqual(['partial'])
      expect(store.getDocument('partial')).toBeDefined()
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
