import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeService } from '../src/knowledge/index.js'
import { openStore, type StorageDomainFacility, type Store } from '../src/knowledge/store.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const disposals: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of disposals.splice(0)) await dispose()
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

const encoded = (value: string) => Buffer.from(value).toString('base64')
const failWrite = () => Object.assign(new Error('disk unavailable'), { code: 'EIO' })

async function mount(embeddings = false) {
  const dir = await mkdtemp(join(tmpdir(), 'kb-durability-'))
  vi.stubEnv('DSH_HOME', dir)
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  const facility = { open: async () => ({
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: keyof typeof tables) => tables[name],
    close: async () => {},
  }) }
  ctx.provide('storageDomain', facility)
  const fiber = await ctx.plugin(KnowledgeService, {
    embeddingProvider: embeddings ? 'openai' : 'none', embeddingBaseUrl: 'https://embed.invalid',
    embeddingModel: 'fixture', embeddingApiKey: '', rerankModel: '', rerankBaseUrl: '', rerankApiKey: '',
    localRerankTimeoutMs: 60000, smartChunk: true, chunkSeparator: '\n\n', chunkSize: 800, chunkOverlap: 100,
    topK: 6, searchMode: 'auto', similarityThreshold: 0, mmrDiversity: 0, rrfVectorWeight: 1,
    embeddingBatchSize: 32, siblingChunks: 1, localModelCacheDir: '', hfEndpoint: '',
    chunkStorePath: join(dir, 'chunks.sqlite'), documentProcessorProvider: 'builtin',
    mineruApiKey: '', mineruApiHost: '', semanticChunk: false, semanticChunkThreshold: 0.75,
    chunkTokenLimit: 0, conflictStrategy: 'rename', urlRefreshHours: 0, imageCaptionProvider: 'off',
    imageCaptionModel: '', imageCaptionBaseUrl: '', imageCaptionApiKey: '', resumeInterruptedOnStartup: true,
    autoRetrieve: true, autoRetrieveWeight: 3, localWorkerIdleTimeoutMs: 60000,
  })
  const service = ctx.get('knowledge') as KnowledgeService
  let reopened: Store | undefined
  const restart = async () => {
    if (!reopened) await fiber.dispose()
    else await reopened.close()
    reopened = await openStore(facility as unknown as StorageDomainFacility, {
      chunkStorePath: join(dir, 'chunks.sqlite'), legacyJsonPath: join(dir, 'missing.json'),
    })
    return reopened
  }
  disposals.push(async () => {
    if (reopened) await reopened.close()
    else {
      await service.waitForIdle()
      await fiber.dispose()
    }
    await rm(dir, { recursive: true, force: true })
  })
  const store = (service as unknown as { store: Store }).store
  const { id: baseId } = await service.createBase({ name: 'durability' })
  const request = { baseId, fileName: 'notes.txt', contentBase64: encoded('original note') }
  return { dir, service, tables, store, baseId, request, ctx, restart }
}

function gate() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

describe('ingestion while a search is running', () => {
  it('pumps host timers during a chain of imports even when no search has started yet', async () => {
    const { service, store, baseId } = await mount()
    const order: string[] = []
    const stage = store.stageDocumentGeneration.bind(store)
    vi.spyOn(store, 'stageDocumentGeneration').mockImplementation(async (...args) => {
      order.push('stage')
      await stage(...args)
    })
    const clock = vi.spyOn(performance, 'now').mockReturnValue(10)
    setImmediate(() => order.push('host'))
    try {
      await service.addTextDocument({ baseId, title: 'first', content: 'first import' })
      clock.mockReturnValue(35)
      await service.addTextDocument({ baseId, title: 'second', content: 'second import' })
      expect(order).toEqual(['stage', 'host', 'stage'])
    } finally { clock.mockRestore() }
  })

  it('gives an in-flight reader a turn without waiting for its completion, and releases the turn on error', async () => {
    const { service, store, baseId } = await mount()
    const entered = gate(), release = gate()
    const engine = (service as unknown as { searchEngine: { search(): Promise<never> } }).searchEngine
    vi.spyOn(engine, 'search').mockImplementationOnce(async () => {
      entered.open()
      await release.wait
      throw new Error('test reader exited')
    })
    const pending = expect(service.search({ query: 'later', baseIds: [baseId] })).rejects.toThrow('test reader exited')
    await entered.wait
    const events: string[] = []
    const stage = store.stageDocumentGeneration.bind(store)
    vi.spyOn(store, 'stageDocumentGeneration').mockImplementation(async (...args) => {
      events.push('stage')
      return stage(...args)
    })
    try {
      setImmediate(() => events.push('turn'))
      const first = await service.addTextDocument({ baseId, title: 'first', content: 'material one' })
      expect(first.chunkCount).toBeGreaterThan(0)
      expect(events).toEqual(['turn', 'stage'])
    } finally { release.open() }
    await pending
    expect((service as unknown as { activeSearches: number }).activeSearches).toBe(0)
    const second = await service.addTextDocument({ baseId, title: 'second', content: 'different plant' })
    expect((await service.search({ query: 'different plant', baseIds: [baseId] })).hits[0].docId).toBe(second.id)
  })

  it('rechecks cancellation before staging after a foreground yield', async () => {
    const { service, store, baseId } = await mount()
    const entered = gate(), release = gate()
    const engine = (service as unknown as { searchEngine: { search(): Promise<never> } }).searchEngine
    vi.spyOn(engine, 'search').mockImplementationOnce(async () => {
      entered.open()
      await release.wait
      throw new Error('finished reading')
    })
    const pending = expect(service.search({ query: 'later', baseIds: [baseId] })).rejects.toThrow('finished reading')
    await entered.wait
    const stage = vi.spyOn(store, 'stageDocumentGeneration')
    const put = store.putDocument.bind(store)
    vi.spyOn(store, 'putDocument').mockImplementationOnce(async doc => {
      await put(doc)
      setImmediate(() => {
        const active = (service as unknown as { indexing: Map<string, { controller?: AbortController }> }).indexing
        active.get(doc.id)?.controller?.abort()
      })
    })
    try {
      await expect(service.addTextDocument({ baseId, title: 'later', content: 'saved input' }))
        .rejects.toMatchObject({ name: 'AbortError' })
      expect(stage).not.toHaveBeenCalled()
      expect(store.listDocuments(baseId)).toMatchObject([{ rawText: 'saved input', incomplete: true }])
    } finally { release.open() }
    await pending
  })
})

describe('publication and shutdown races', () => {
  it('does not start indexing after shutdown while persisting an initial text import', async () => {
    const { service, store, baseId, restart } = await mount()
    const entered = gate(), release = gate()
    const put = store.putDocument.bind(store)
    vi.spyOn(store, 'putDocument').mockImplementationOnce(async doc => {
      entered.open()
      await release.wait
      await put(doc)
    })
    const stage = vi.spyOn(store, 'stageDocumentGeneration')
    const add = service.addTextDocument({ baseId, title: 'interrupted', content: 'keep for recovery' })
    const rejected = expect(add).rejects.toMatchObject({ name: 'AbortError' })
    await entered.wait
    const reopening = restart()
    try {
      await vi.waitFor(() => expect((service as unknown as { shutdown: AbortController }).shutdown.signal.aborted).toBe(true))
    } finally { release.open() }
    await rejected
    const next = await reopening
    expect(stage).not.toHaveBeenCalled()
    expect(next.listDocuments(baseId)).toMatchObject([{ incomplete: true, rawText: 'keep for recovery' }])
  })

  it('keeps SQLite open through direct reindex cancellation and rollback', async () => {
    const { service, store, baseId, restart } = await mount()
    const doc = await service.addTextDocument({ baseId, title: 'original', content: 'preserved text' })
    const entered = gate(), release = gate()
    const stage = store.stageDocumentGeneration.bind(store)
    vi.spyOn(store, 'stageDocumentGeneration').mockImplementationOnce(async (...args) => {
      await stage(...args)
      entered.open()
      await release.wait
    })
    const closed = vi.spyOn(store, 'close')
    const rollback = vi.spyOn(store, 'discardStagedDocumentGeneration')
    const rejected = expect(service.reindexDocument(doc.id)).rejects.toMatchObject({ name: 'AbortError' })
    await entered.wait
    const reopening = restart()
    try {
      await vi.waitFor(() => expect((service as unknown as { shutdown: AbortController }).shutdown.signal.aborted).toBe(true))
      expect(closed).not.toHaveBeenCalled()
    } finally { release.open() }
    await rejected
    const next = await reopening
    expect(rollback).toHaveBeenCalledWith(doc.id)
    expect(next.getDocument(doc.id)).toEqual(doc)
    expect(next.getStagedDocumentGeneration(doc.id)).toBeUndefined()
  })

  it('refuses conflicting renames until the file generation has published', async () => {
    const { service, store, request } = await mount()
    const entered = gate(), release = gate()
    const stage = store.stageDocumentGeneration.bind(store)
    vi.spyOn(store, 'stageDocumentGeneration').mockImplementationOnce(async (...args) => {
      entered.open()
      await release.wait
      await stage(...args)
    })
    const file = await service.addFileDocument(request)
    await entered.wait
    try {
      await expect(service.renameDocument(file.id, 'custom title')).rejects.toMatchObject({ code: 'conflict' })
    } finally { release.open() }
    await service.waitForIdle()
    await service.renameDocument(file.id, 'custom title')
    expect(store.getDocument(file.id)?.title).toBe('custom title')
  })

  it('removes only the interrupted restore destination before closing SQLite', async () => {
    const { service, store, baseId, restart } = await mount()
    const source = await service.addTextDocument({ baseId, title: 'original', content: 'restore test' })
    const entered = gate(), release = gate()
    const stage = store.stageDocumentGeneration.bind(store)
    vi.spyOn(store, 'stageDocumentGeneration').mockImplementationOnce(async (...args) => {
      await stage(...args)
      entered.open()
      await release.wait
    })
    const rejected = expect(service.restoreBase(baseId, 'copy')).rejects.toMatchObject({ name: 'AbortError' })
    await entered.wait
    const reopening = restart()
    try {
      await vi.waitFor(() => expect((service as unknown as { shutdown: AbortController }).shutdown.signal.aborted).toBe(true))
    } finally { release.open() }
    await rejected
    const next = await reopening
    expect(next.listBases().map(base => base.id)).toEqual([baseId])
    expect(next.listDocuments()).toEqual([source])
  })

  it('uses the preceding queued write when moving a new id, even if the caller edits the object', async () => {
    const { service, store, baseId } = await mount()
    const other = await service.createBase({ name: 'second base' })
    const record = { id: 'moved', baseId, title: 'initial', sourceType: 'file' as const, charCount: 4, chunkCount: 1,
      createdAt: 1, fileName: 'old.md', contentHash: 'old' }
    expect(store.catalog.summary(baseId).documentCount).toBe(0)
    const first = store.putDocument(record)
    const second = store.putDocument({ ...record, baseId: other.id })
    record.charCount = 999
    await Promise.all([first, second])
    expect(store.catalog.summary(baseId)).toMatchObject({ documentCount: 0, charCount: 0 })
    expect(store.catalog.summary(other.id)).toMatchObject({ documentCount: 1, charCount: 4 })
    expect(store.listDocuments()).toEqual(store.listDocuments(other.id))
    const current = store.getDocument(record.id)!
    expect(store.catalog.duplicate(other.id, 'old')?.id).toBe(record.id)
    expect(store.catalog.files(other.id, undefined, 'old.md')).toHaveLength(1)
    Object.assign(current, { charCount: 15, contentHash: 'new', fileName: 'new.md' })
    await store.putDocument(current)
    expect(store.catalog.summary(other.id).charCount).toBe(15)
    expect(store.catalog.duplicate(other.id, 'old')).toBeUndefined()
    expect(store.catalog.duplicate(other.id, 'new')?.id).toBe(record.id)
    expect(store.catalog.files(other.id, undefined, 'old.md')).toEqual([])
    expect(store.catalog.files(other.id, undefined, 'new.md')).toHaveLength(1)
  })
})

describe('durable file changes', () => {
  it('restores a detached tree, empty folders, evidence, original bytes and partial config overrides', async () => {
    const { service, request, store, baseId } = await mount()
    await service.renameBase(baseId, { config: { siblingChunks: 2, topK: 9 } })
    const root = await service.createDirectory(baseId, 'root')
    const child = await service.createDirectory(baseId, 'child', root.id)
    await service.createDirectory(baseId, 'empty', child.id)
    const first = await service.addFileDocument({ ...request, parentDirectoryId: root.id })
    const second = await service.addFileDocument({ ...request, parentDirectoryId: child.id, contentBase64: encoded('nested note') })
    await service.waitForIdle()
    const evidence = await service.readDocumentEvidence(second.id)
    expect(evidence.blocks.length).toBeGreaterThan(0)
    const restored = await service.restoreBase(baseId, 'restored', { rerankEnabled: false, topK: 3 })
    expect(restored.config).toMatchObject({ siblingChunks: 2, topK: 3, rerankEnabled: false })
    const rows = store.listDocuments(restored.id)
    expect(rows).toHaveLength(5)
    expect(rows.every(doc => !doc.sourcePath)).toBe(true)
    const top = rows.find(doc => doc.title === 'root')!
    const sub = rows.find(doc => doc.title === 'child')!
    expect(top.id).not.toBe(root.id)
    expect(sub.parentDirectoryId).toBe(top.id)
    expect(rows.find(doc => doc.title === 'empty')?.parentDirectoryId).toBe(sub.id)
    const copies = rows.filter(doc => doc.fileName === 'notes.txt')
    expect(copies).toHaveLength(2)
    const copy = copies.find(doc => doc.parentDirectoryId === sub.id)!
    expect(copy.id).not.toBe(second.id)
    expect(copies.find(doc => doc.parentDirectoryId === top.id)?.id).not.toBe(first.id)
    await service.deleteBase(baseId)
    expect(Buffer.from((await service.getRawFile(copy.id))!.bytes).toString()).toBe('nested note')
    expect((await service.readDocumentEvidence(copy.id)).blocks).toEqual(evidence.blocks)
    expect((await service.search({ query: 'nested', baseId: restored.id })).hits[0]?.docId).toBe(copy.id)
  })

  it('retains a raw-only failed upload as a retryable source without calling a parser', async () => {
    const { service, store, baseId } = await mount()
    const rawFilePath = await store.raw!.write(baseId, 'broken', '.txt', Buffer.from('unparsed'))
    await store.putDocument({
      id: 'broken', baseId, title: 'broken', sourceType: 'file', fileName: 'broken.txt',
      rawFilePath, charCount: 0, chunkCount: 0, createdAt: Date.now(), errorCode: 'parse_failed',
      embeddingError: 'parse failed', incomplete: false,
    })
    const restored = await service.restoreBase(baseId, 'retry')
    const [copy] = store.listDocuments(restored.id)
    expect(copy).toMatchObject({ errorCode: 'parse_failed', chunkCount: 0, incomplete: false })
    expect(copy.rawFilePath).not.toBe(rawFilePath)
    await service.deleteBase(baseId)
    expect(Buffer.from((await service.getRawFile(copy.id))!.bytes).toString()).toBe('unparsed')
    await service.reindexDocument(copy.id)
    expect(store.getDocument(copy.id)?.rawText).toBe('unparsed')
  })

  it('cleans up its own partial restore if a later file is unavailable', async () => {
    const { service, store, baseId, request } = await mount()
    await service.createDirectory(baseId, 'first')
    await service.addTextDocument({ baseId, title: 'note', content: 'other' })
    const { id } = await service.addFileDocument(request)
    await service.waitForIdle()
    const before = store.listDocuments(baseId)
    vi.spyOn(store.raw!, 'read').mockResolvedValueOnce(null)
    await expect(service.restoreBase(baseId, 'invalid')).rejects.toThrow(/missing original file/)
    expect(store.listBases().map(row => row.id)).toEqual([baseId])
    expect(store.listDocuments()).toEqual(before)
    expect(Buffer.from((await service.getRawFile(id))!.bytes).toString()).toBe('original note')
  })

  it('does not discard a concurrent edit when a restore fails', async () => {
    const { service, store, baseId, request } = await mount()
    await service.addFileDocument(request)
    await service.waitForIdle()
    vi.spyOn(store.raw!, 'read').mockImplementationOnce(async () => {
      const target = store.listBases().find(row => row.id !== baseId)!
      await service.addTextDocument({ baseId: target.id, title: 'user', content: 'concurrent' })
      return null
    })
    await expect(service.restoreBase(baseId, 'partial')).rejects.toThrow(/destination was edited/)
    expect(store.listDocuments().find(doc => doc.title === 'user')?.rawText).toBe('concurrent')
  })

  it('refuses a cyclic tree before creating a partial restore', async () => {
    const { service, store, baseId } = await mount()
    const parent = await service.createDirectory(baseId, 'parent')
    const child = await service.createDirectory(baseId, 'child', parent.id)
    await store.putDocument({ ...parent, parentDirectoryId: child.id })
    await expect(service.restoreBase(baseId, 'invalid')).rejects.toThrow(/cyclic/)
    expect(store.listBases()).toHaveLength(1)
  })

  it('refuses to rebind a stale revision when validation races a replacement', async () => {
    const { service, store, baseId, dir, request } = await mount()
    const { id } = await service.addFileDocument(request)
    await service.waitForIdle()
    const path = join(dir, 'next.txt')
    await writeFile(path, 'incoming')
    vi.spyOn(service as unknown as { canonicalSourcePath(path: string): Promise<string> }, 'canonicalSourcePath')
      .mockImplementationOnce(async value => {
        await service.addFileDocument({ ...request, conflict: 'replace', contentBase64: encoded('new revision') })
        await service.waitForIdle()
        return value
      })
    await expect(service.setBaseSourcePath(baseId, id, path)).rejects.toThrow(/source changed/)
    expect(store.getDocument(id)?.sourcePath).toBeUndefined()
    expect(store.getDocument(id)?.rawText).toBe('new revision')
    expect(Buffer.from((await service.getRawFile(id))!.bytes).toString()).toBe('new revision')
    expect(store.listChunksByDoc(id).map(chunk => chunk.text)).toEqual(['new revision'])
  })

  it.each(['document', 'base'] as const)('keeps the source and index if %s deletion cannot be saved', async target => {
    const { service, tables, request, store, baseId } = await mount()
    const { id } = await service.addFileDocument(request)
    await service.waitForIdle()
    const before = store.getDocument(id)!
    vi.spyOn(target === 'base' ? tables.bases : tables.documents, 'delete').mockRejectedValueOnce(failWrite())
    await expect(target === 'base' ? service.deleteBase(baseId) : service.deleteDocument(id)).rejects.toThrow(/disk unavailable/)
    expect(store.getDocument(id)).toEqual(before)
    expect(await store.raw!.listAll()).toEqual([before.rawFilePath])
    expect(store.listChunksByDoc(id).map(chunk => chunk.text)).toEqual(['original note'])
    expect((await service.search({ query: 'original', baseId })).hits[0]?.docId).toBe(id)
  })

  it('keeps a committed base deletion hidden while child cleanup fails and completes cleanup after restart', async () => {
    const { service, baseId, store, request, tables, restart } = await mount()
    const { id } = await service.addFileDocument(request)
    await service.waitForIdle()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(tables.documents, 'delete').mockRejectedValueOnce(failWrite()).mockRejectedValueOnce(failWrite())
    const raw = vi.spyOn(store.raw!, 'deleteBase').mockRejectedValueOnce(failWrite())
    await expect(service.deleteBase(baseId)).resolves.toBeUndefined()
    expect(warn.mock.calls.flat().join(' ')).toContain('child metadata cleanup deferred')
    expect(raw).toHaveBeenCalledTimes(2)
    expect(store.getBase(baseId)).toBeUndefined()
    expect(store.getDocument(id)).toBeUndefined()
    expect(store.listDocuments()).toEqual([])
    expect(store.listChunks(baseId)).toEqual([])
    expect(await store.raw!.listAll()).toEqual([])
    expect(tables.documents.get(id)).toBeDefined()
    const pending = await restart()
    expect(tables.documents.get(id)).toBeDefined()
    expect(pending.getDocument(id)).toBeUndefined()
    expect(pending.listDocuments()).toEqual([])
    const repaired = await restart()
    expect(repaired.getBase(baseId)).toBeUndefined()
    expect(repaired.getDocument(id)).toBeUndefined()
    expect(tables.documents.get(id)).toBeUndefined()
  })

  it('deletes a directory with one metadata write and retains all children on write failure', async () => {
    const { service, baseId, store, request, tables } = await mount()
    const root = await service.createDirectory(baseId, 'root')
    const sub = await service.createDirectory(baseId, 'sub', root.id)
    const { id } = await service.addFileDocument({ ...request, parentDirectoryId: sub.id })
    await service.waitForIdle()
    const raw = store.getDocument(id)?.rawFilePath
    const batch = vi.spyOn(tables.documents, 'deleteMany').mockRejectedValueOnce(failWrite())
    await expect(service.deleteDocument(root.id, { recursive: true })).rejects.toThrow(/disk unavailable/)
    expect(store.listDocuments(baseId)).toHaveLength(3)
    expect(store.listChunksByDoc(id)).toHaveLength(1)
    expect(await store.raw!.listAll()).toEqual([raw])
    await service.deleteDocument(root.id, { recursive: true })
    expect(batch).toHaveBeenCalledTimes(2)
    expect(batch).toHaveBeenLastCalledWith([id, sub.id, root.id])
    expect(store.listDocuments(baseId)).toEqual([])
    expect(store.listChunks(baseId)).toEqual([])
    expect(await store.raw!.listAll()).toEqual([])
  })

  it('rejects a stale metadata update queued behind a deletion', async () => {
    const { store, baseId, service } = await mount()
    const doc = await service.addTextDocument({ baseId, title: 'old', content: 'original note' })
    const deletion = store.deleteDocument(doc.id)
    const result = store.putDocument({ ...doc, title: 'late rename' })
    await deletion
    await expect(result).rejects.toThrow(/deleted|missing/)
    expect(store.getDocument(doc.id)).toBeUndefined()
  })

  it('rejects a base timestamp update waiting behind an in-flight delete', async () => {
    const { store, tables, baseId } = await mount()
    const base = store.getBase(baseId)!
    const remove = tables.bases.delete.bind(tables.bases)
    let entered!: () => void
    let release!: () => void
    const deleting = new Promise<void>(resolve => { entered = resolve })
    const barrier = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(tables.bases, 'delete').mockImplementationOnce(async key => { entered(); await barrier; return remove(key) })
    const deletion = store.deleteBase(baseId)
    await deleting
    const rename = expect(store.putBase({ ...base, updatedAt: base.updatedAt + 1 })).rejects.toThrow(/deleted/)
    release()
    await Promise.all([deletion, rename])
    expect(store.getBase(baseId)).toBeUndefined()
  })

  it('fails closed on a cyclic legacy tree without deleting records', async () => {
    const { store, baseId, service } = await mount()
    const parent = await service.createDirectory(baseId, 'parent')
    const child = await service.createDirectory(baseId, 'child', parent.id)
    await store.putDocument({ ...parent, parentDirectoryId: child.id })
    expect(() => service.getDeleteImpact(parent.id)).toThrow(/cyclic/)
    await expect(service.deleteDocuments([parent.id, child.id], { recursive: true })).rejects.toThrow(/cyclic/)
    expect(store.listDocuments(baseId)).toHaveLength(2)
  })

  it('scopes filename resolution and detection to a single parent directory', async () => {
    const { service, baseId, store, request } = await mount()
    const a = await service.createDirectory(baseId, 'a')
    const b = await service.createDirectory(baseId, 'b')
    const original = await service.addFileDocument({ ...request, parentDirectoryId: a.id })
    await service.waitForIdle()
    expect(await service.addFiles({ baseId, files: [{ fileName: request.fileName }], parentDirectoryId: b.id, conflict: 'detect' }))
      .toEqual({ status: 'clean' })
    const sibling = await service.addFileDocument({ ...request, parentDirectoryId: b.id, contentBase64: encoded('independent'), conflict: 'replace' })
    await service.waitForIdle()
    expect(store.getDocument(original.id)).toMatchObject({ rawText: 'original note', parentDirectoryId: a.id })
    expect(store.getDocument(sibling.id)).toMatchObject({ rawText: 'independent', parentDirectoryId: b.id })
    await expect(service.addFileDocument({ ...request, parentDirectoryId: sibling.id })).rejects.toThrow(/directory/i)
    const other = await service.createBase({ name: 'other' })
    await expect(service.addTextDocument({ baseId: other.id, parentDirectoryId: a.id, title: 'bad', content: 'bad' })).rejects.toThrow(/directory/i)
    await expect(service.createDirectory(other.id, 'bad', a.id)).rejects.toThrow(/directory/i)
    expect(store.listDocuments(other.id)).toEqual([])
  })

  it('leaves the committed upload intact across raw write, invalid content and duplicate failures', async () => {
    const { service, request, store, baseId } = await mount()
    const { id } = await service.addFileDocument(request)
    await service.waitForIdle()
    const before = store.getDocument(id)!
    await service.addTextDocument({ baseId, title: 'different', content: 'already indexed' })
    const replace = (content: string) => service.addFileDocument({ ...request, conflict: 'replace', contentBase64: encoded(content) })
    vi.spyOn(store.raw!, 'write').mockRejectedValueOnce(failWrite())
    await expect(replace('replacement')).rejects.toThrow(/disk unavailable/)
    expect(store.getDocument(id)).toEqual(before)
    for (const content of ['  ', 'already indexed']) {
      await replace(content)
      await service.waitForIdle()
      expect(store.getDocument(id)).toEqual(before)
      expect(store.listChunksByDoc(id)[0]?.text).toBe('original note')
      expect(await store.raw!.listAll()).toEqual([before.rawFilePath])
      expect(service.indexingStatus().find(job => job.docId === id)).toMatchObject({ status: 'failed' })
    }
    const updated = await replace('replacement')
    await service.waitForIdle()
    expect(updated.id).toBe(id)
    expect(store.listChunksByDoc(id).map(chunk => chunk.text)).toEqual(['replacement'])
    expect(await store.raw!.listAll()).toEqual([store.getDocument(id)?.rawFilePath])
    expect(store.getDocument(id)?.rawFilePath).not.toBe(before.rawFilePath)
    expect(service.indexingStatus().some(job => job.docId === id && job.status === 'failed')).toBe(false)
  })

  it('preserves a failed upload’s only raw copy if its replacement also fails parsing', async () => {
    const { service, request, store } = await mount()
    const { id } = await service.addFileDocument({ ...request, contentBase64: encoded('   ') })
    await service.waitForIdle()
    const before = store.getDocument(id)!
    expect(before.errorCode).toBe('parse_failed')
    await service.addFileDocument({ ...request, contentBase64: encoded('\n'), conflict: 'replace' })
    await service.waitForIdle()
    expect(store.getDocument(id)).toEqual(before)
    expect(await store.raw!.listAll()).toEqual([before.rawFilePath])
  })

  it('rejects an incomplete batch before replacing anything', async () => {
    const { service, request, store, baseId } = await mount()
    const { id } = await service.addFileDocument(request)
    await service.waitForIdle()
    await expect(service.addFiles({ baseId, files: [{ fileName: request.fileName }], conflict: 'replace' })).rejects.toThrow(/content/i)
    expect(store.getDocument(id)?.rawText).toBe('original note')
  })

  it('reports a truncated source and retries it when the file is valid again', async () => {
    const { dir, service, baseId, store } = await mount()
    const folder = join(dir, 'wiki')
    const path = join(folder, 'note.txt')
    await mkdir(folder)
    await writeFile(path, 'old version')
    const { sourceId } = await service.importDirectoryTree(baseId, folder)
    const before = store.listDocuments(baseId).find(row => row.sourceType === 'file')!
    await writeFile(path, '')
    expect((await service.reindexDocument(sourceId)).sync).toMatchObject({ status: 'partial', failed: 1, updated: 0 })
    expect(store.getDocument(before.id)).toEqual(before)
    await writeFile(path, 'new version')
    expect((await service.reindexDocument(sourceId)).sync).toMatchObject({ status: 'synced', failed: 0, updated: 1 })
    expect(store.getDocument(before.id)?.rawText).toBe('new version')
  })

  it.each(['file', 'directory'] as const)('keeps a tracked %s if its path changes kind', async kind => {
    const { dir, service, baseId, store } = await mount()
    const folder = join(dir, 'sync')
    const path = join(folder, 'item.txt')
    await mkdir(folder)
    if (kind === 'directory') await mkdir(path)
    await writeFile(kind === 'file' ? path : join(path, 'child.txt'), 'retained source')
    const { sourceId } = await service.importDirectoryTree(baseId, folder)
    const rows = store.listDocuments(baseId).filter(item => item.id !== sourceId)
    await rename(path, join(dir, 'moved'))
    if (kind === 'directory') await writeFile(path, '')
    else await mkdir(path)
    const result = await service.reindexDocument(sourceId)
    expect(result.sync).toMatchObject({ status: 'partial', failed: 1, deleted: 0, created: 0 })
    expect(result.sync?.items.find(item => item.action === 'failed')?.error?.code).toBe('source_path_conflict')
    expect(store.listDocuments(baseId).filter(item => item.id !== sourceId)).toEqual(rows)
    expect(store.listChunks(baseId)[0]?.text).toBe('retained source')
  })

  it.each(['replace', 'add'] as const)('does not adopt a manual %s by filename on subsequent scans', async kind => {
    const { dir, service, baseId, store, request } = await mount()
    const folder = join(dir, 'sync')
    const path = join(folder, request.fileName)
    await mkdir(folder)
    if (kind === 'replace') await writeFile(path, 'old copy')
    const { sourceId } = await service.importDirectoryTree(baseId, folder)
    const { id } = await service.addFileDocument({ ...request, conflict: 'replace', parentDirectoryId: sourceId })
    await service.waitForIdle()
    const manual = store.getDocument(id)!
    expect(manual).toMatchObject({ rawText: 'original note', sourceDetached: true })
    expect(manual.sourcePath).toBeUndefined()
    await writeFile(path, 'unrelated on disk')
    const scan = await service.reindexDocument(sourceId)
    expect(scan.sync).toMatchObject({ status: 'partial', failed: 1, deleted: 0, updated: 0 })
    expect(scan.sync?.items.find(item => item.action === 'failed')?.error?.code).toBe('source_path_conflict')
    expect(store.getDocument(id)).toEqual(manual)
    await rename(path, join(dir, 'moved.txt'))
    expect((await service.reindexDocument(sourceId)).sync?.deleted).toBe(0)
    expect(store.getDocument(id)).toEqual(manual)
  })

  it('does not bind an uploaded snapshot until its disk counterpart passes validation', async () => {
    const { dir, service, baseId, store, request } = await mount()
    const folder = join(dir, 'sync')
    const path = join(folder, request.fileName)
    await mkdir(folder)
    await writeFile(path, '')
    const root = await service.createDirectory(baseId, 'sync')
    const { id } = await service.addFileDocument({ ...request, parentDirectoryId: root.id })
    await service.waitForIdle()
    const manual = store.getDocument(id)!
    await service.setBaseSourcePath(baseId, root.id, folder)
    expect((await service.reindexDocument(root.id)).sync?.failed).toBe(1)
    expect(store.getDocument(id)).toEqual(manual)
    await rename(path, join(dir, 'moved.txt'))
    expect((await service.reindexDocument(root.id)).sync?.deleted).toBe(0)
    expect(store.getDocument(id)).toEqual(manual)
  })

  it('rechecks the live source inside the write lock before removing a missing file', async () => {
    const { dir, service, baseId, store } = await mount()
    const folder = join(dir, 'sync')
    const path = join(folder, 'disk.txt')
    await mkdir(folder)
    await writeFile(path, 'old copy')
    const { sourceId } = await service.importDirectoryTree(baseId, folder)
    const file = store.listDocuments(baseId).find(item => item.sourceType === 'file')!
    const moved = join(dir, 'moved.txt')
    await rename(path, moved)
    const internals = service as unknown as { deleteTrackedSyncSubtree(...args: unknown[]): Promise<void> }
    const original = internals.deleteTrackedSyncSubtree.bind(service)
    vi.spyOn(internals, 'deleteTrackedSyncSubtree').mockImplementationOnce(async (...args) => {
      await store.putDocument({ ...file, sourcePath: moved })
      await original(...args)
    })
    expect((await service.reindexDocument(sourceId)).sync).toMatchObject({ status: 'partial', failed: 1, deleted: 0 })
    expect(store.getDocument(file.id)?.sourcePath).toBe(moved)
  })

  it('keeps a manually added descendant when a tracked folder disappears', async () => {
    const { dir, service, baseId, store } = await mount()
    const folder = join(dir, 'wiki')
    const sub = join(folder, 'data')
    await mkdir(sub, { recursive: true })
    await writeFile(join(sub, 'file.txt'), 'from disk')
    const { sourceId } = await service.importDirectoryTree(baseId, folder)
    const parent = store.listDocuments(baseId).find(row => row.title === 'data')!
    const note = await service.addTextDocument({ baseId, title: 'manual', content: 'manual note', parentDirectoryId: parent.id })
    await rename(sub, join(dir, 'archived'))
    const result = await service.reindexDocument(sourceId)
    expect(result.sync).toMatchObject({ status: 'partial', failed: 1, deleted: 0 })
    expect(store.getDocument(note.id)?.rawText).toBe('manual note')
    await service.deleteDocument(note.id)
    expect((await service.reindexDocument(sourceId)).sync).toMatchObject({ failed: 0, deleted: 2 })
  })

  it('drops lingering progress on delete', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] })))
    const { service, request } = await mount(true)
    const { id } = await service.addFileDocument(request)
    await service.waitForIdle()
    expect(service.indexingStatus().some(job => job.docId === id)).toBe(true)
    await service.deleteDocument(id)
    expect(service.indexingStatus().some(job => job.docId === id)).toBe(false)
  })

  it('keeps an embedded upload searchable if embedding its replacement fails', async () => {
    const fetch = vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
    vi.stubGlobal('fetch', fetch)
    const { service, request, store } = await mount(true)
    const { id } = await service.addFileDocument(request)
    await service.waitForIdle()
    const doc = store.getDocument(id)!
    const chunks = store.listChunksByDoc(id)
    fetch.mockImplementation(async () => Response.json({ error: { message: 'batch size is invalid, it should not be larger than 0: input.contents' } }, { status: 400 }))
    await service.addFileDocument({ ...request, contentBase64: encoded('changed bytes'), conflict: 'replace' })
    await service.waitForIdle()
    expect(store.getDocument(id)).toEqual(doc)
    expect(store.listChunksByDoc(id)).toEqual(chunks)
    expect(await store.raw!.listAll()).toEqual([doc.rawFilePath])
    expect(service.indexingStatus().find(row => row.docId === id)).toMatchObject({ status: 'failed', phase: 'embedding' })
  })

  it('retains the previous partial embedding checkpoint when a different upload fails', async () => {
    const rejectBatch = async () => Response.json({ error: { message: 'batch size is invalid, it should not be larger than 0: input.contents' } }, { status: 400 })
    vi.stubGlobal('fetch', vi.fn(rejectBatch).mockImplementationOnce(async () => Response.json({ data: [{ embedding: [1, 0] }] })))
    const { service, request, store, baseId } = await mount(true)
    await service.renameBase(baseId, { config: { embeddingBatchSize: 1 } })
    const text = ['s', 't', 'u', 'v'].map(letter => letter.repeat(700)).join('\n\n')
    const { id } = await service.addFileDocument({ ...request, contentBase64: encoded(text) })
    await service.waitForIdle()
    const before = store.getStagedDocumentGeneration(id)
    expect(before?.chunks).toHaveLength(1)
    await service.addFileDocument({ ...request, conflict: 'replace', contentBase64: encoded('different text') })
    await service.waitForIdle()
    expect(store.getStagedDocumentGeneration(id)).toEqual(before)
    expect(store.getDocument(id)?.rawText).toBe(text)
  })

  it.each(['path', 'url'] as const)('keeps a partial %s checkpoint and lexical generation when changed text cannot embed', async kind => {
    let text = ['a', 'b', 'c'].map(letter => letter.repeat(700)).join('\n\n')
    let calls = 0
    vi.stubGlobal('fetch', vi.fn(async (input: unknown) => {
      if (String(input).includes('example.com')) return new Response(text, { headers: { 'content-type': 'text/markdown' } })
      if (calls++ === 0) return Response.json({ data: [{ embedding: [1, 0] }] })
      return Response.json({ error: { message: 'batch size is invalid, it should not be larger than 0: input.contents' } }, { status: 400 })
    }))
    const { service, baseId, dir, store } = await mount(true)
    await service.renameBase(baseId, { config: { embeddingBatchSize: 1 } })
    const folder = join(dir, 'tracked')
    const path = join(folder, 'file.txt')
    await mkdir(folder)
    await writeFile(path, text)
    const root = kind === 'path' ? await service.importDirectoryTree(baseId, folder) : undefined
    if (!root) await service.addUrlDocument({ baseId, url: 'https://example.com/file.md' })
    const doc = store.listDocuments(baseId).find(item => item.sourceType !== 'directory')!
    const before = store.getStagedDocumentGeneration(doc.id)
    const lexical = store.listChunksByDoc(doc.id)
    expect(before?.chunks).toHaveLength(1)
    expect(doc.embeddingProgress?.completed).toBe(1)
    text = 'new shorter body'
    await writeFile(path, text)
    if (root) expect((await service.reindexDocument(root.sourceId)).sync?.failed).toBe(1)
    else await expect(service.refreshUrlDocument(doc.id)).rejects.toThrow(/embedding failed/)
    expect(store.getDocument(doc.id)).toEqual(doc)
    expect(store.getStagedDocumentGeneration(doc.id)).toEqual(before)
    expect(store.listChunksByDoc(doc.id)).toEqual(lexical)
    expect(await store.raw!.listAll()).toEqual([doc.rawFilePath])
  })

  it('does not leave text permanently indexing when SQLite publication throws', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] })))
    const { service, store, baseId } = await mount(true)
    vi.spyOn(store, 'commitDocumentGeneration').mockRejectedValueOnce(failWrite())
    await expect(service.addTextDocument({ baseId, content: 'recoverable note', title: 'note' })).rejects.toThrow(/disk unavailable/)
    const [doc] = store.listDocuments(baseId)
    expect(doc.incomplete).toBe(true)
    await service.waitForIdle(500)
    await service.reindexDocument(doc.id)
    expect(store.getDocument(doc.id)?.chunkCount).toBe(1)
  })

  it('interrupts the backoff timer when a text document is deleted', async () => {
    const { service, baseId, ctx, store } = await mount(true)
    const attempts = vi.fn(async () => Response.json({ error: { message: 'temporary' } }, { status: 503 }))
    vi.stubGlobal('fetch', attempts)
    let enter!: () => void
    const waiting = new Promise<void>(resolve => { enter = resolve })
    vi.spyOn(ctx.logger, 'warn').mockImplementation(message => { if (String(message).includes('retrying')) enter() })
    const request = service.addTextDocument({ baseId, title: 'temp', content: 'temporary text' })
    const failed = request.catch(error => error)
    await waiting
    const [doc] = store.listDocuments(baseId)
    await service.deleteDocument(doc.id)
    const outcome = await Promise.race([failed, new Promise(resolve => setImmediate(() => resolve('still waiting')))])
    expect(outcome).toMatchObject({ name: 'AbortError' })
    expect(attempts).toHaveBeenCalledTimes(1)
    expect(service.indexingStatus()).toEqual([])
    expect(store.listChunksByDoc(doc.id)).toEqual([])
  })

  it.runIf(process.platform === 'win32')('retains the document and manual title through case-only renames', async () => {
    const { dir, service, baseId, store } = await mount()
    const folder = join(dir, 'mixed')
    await mkdir(folder)
    await writeFile(join(folder, 'file.txt'), 'mixed case')
    const { sourceId } = await service.importDirectoryTree(baseId, folder)
    const doc = store.listDocuments(baseId).find(row => row.sourceType === 'file')!
    await service.renameDocument(doc.id, 'manual title')
    await rename(join(folder, 'file.txt'), join(folder, 'temp.txt'))
    await rename(join(folder, 'temp.txt'), join(folder, 'FILE.txt'))
    const result = await service.reindexDocument(sourceId)
    expect(result.sync).toMatchObject({ created: 0, deleted: 0, failed: 0 })
    expect(store.getDocument(doc.id)?.title).toBe('manual title')
  })
})

describe('directory source changes', () => {
  it('matches direct and nested files by relative path across consecutive changes and keeps IDs and titles', async () => {
    const { dir, service, baseId, store } = await mount()
    const [a, b, c] = ['a', 'b', 'c'].map(name => join(dir, name))
    for (const folder of [a, b, c]) {
      await mkdir(join(folder, 'sub'), { recursive: true })
      await writeFile(join(folder, 'notes.txt'), 'same note')
      await writeFile(join(folder, 'sub', 'notes.txt'), folder === c ? 'new note' : 'old note')
    }
    const { sourceId } = await service.importDirectoryTree(baseId, a)
    const before = store.listDocuments(baseId)
    const top = before.find(row => row.parentDirectoryId === sourceId && row.sourceType === 'file')!
    const nested = before.find(row => row.rawText === 'old note')!
    await service.renameDocument(nested.id, 'keep this title')
    await service.setBaseSourcePath(baseId, sourceId, b)
    await service.setBaseSourcePath(baseId, sourceId, c)
    await writeFile(join(a, 'sub', 'notes.txt'), 'stale file')
    await expect(service.reindexDocument(nested.id)).rejects.toMatchObject({ code: 'source_path_conflict' })
    expect((await service.reindexDocument(sourceId)).sync).toMatchObject({ created: 0, updated: 3, deleted: 0, failed: 0 })
    const root = store.getDocument(sourceId)!
    expect(store.getDocument(top.id)).toMatchObject({ sourcePath: join(root.sourcePath!, 'notes.txt'), rawFilePath: top.rawFilePath })
    expect(store.getDocument(nested.id)).toMatchObject({
      sourcePath: join(root.sourcePath!, 'sub', 'notes.txt'), rawText: 'new note', title: 'keep this title',
    })
    expect(store.listDocuments(baseId)).toHaveLength(before.length)
    expect(store.listDocuments(baseId).every(row => !row.pendingSourceChildren)).toBe(true)
    expect((await service.reindexDocument(sourceId)).sync?.status).toBe('unchanged')
    await rename(join(c, 'notes.txt'), join(dir, 'removed.txt'))
    expect((await service.reindexDocument(sourceId)).sync?.deleted).toBe(1)
    expect(store.getDocument(top.id)).toBeUndefined()
  })

  it('keeps missing, unreadable and changed-kind originals retryable as the root moves again', async () => {
    const { dir, service, baseId, store } = await mount()
    const [a, b, c] = ['a', 'b', 'c'].map(name => join(dir, name))
    for (const folder of [a, b, c]) await mkdir(join(folder, 'sub'), { recursive: true })
    for (const name of ['missing.txt', 'empty.txt', 'directory.txt']) {
      await writeFile(join(a, 'sub', name), 'old ' + name)
      await writeFile(join(c, 'sub', name), 'new ' + name)
    }
    await writeFile(join(b, 'sub', 'empty.txt'), '')
    await mkdir(join(b, 'sub', 'directory.txt'))
    const { sourceId } = await service.importDirectoryTree(baseId, a)
    const originals = store.listDocuments(baseId).filter(row => row.sourceType === 'file')
    await service.setBaseSourcePath(baseId, sourceId, b)
    for (let i = 0; i < 2; i++) {
      const scan = await service.reindexDocument(sourceId)
      expect(scan.sync).toMatchObject({ status: 'partial', deleted: 0, created: 0, failed: 3 })
      for (const doc of originals) {
        expect(store.getDocument(doc.id)).toEqual(doc)
        expect(Buffer.from((await service.getRawFile(doc.id))!.bytes).toString()).toBe(doc.rawText)
      }
    }
    await service.setBaseSourcePath(baseId, sourceId, c)
    expect((await service.reindexDocument(sourceId)).sync).toMatchObject({ created: 0, deleted: 0, failed: 0 })
    for (const doc of originals) expect(store.getDocument(doc.id)?.rawText).toBe('new ' + doc.fileName)
  })

  it('does not transfer ownership to manual uploads or an independently bound subtree', async () => {
    const { dir, service, baseId, store, request } = await mount()
    const [a, b, independent] = ['a', 'b', 'independent'].map(name => join(dir, name))
    for (const folder of [a, b, independent]) await mkdir(folder)
    await writeFile(join(a, request.fileName), 'disk version')
    await writeFile(join(b, request.fileName), 'other disk version')
    await writeFile(join(independent, 'independent.txt'), 'separate')
    await mkdir(join(b, 'independent'))
    await writeFile(join(b, 'independent', 'independent.txt'), 'disk collision')
    const { sourceId } = await service.importDirectoryTree(baseId, a)
    const other = await service.importDirectoryTree(baseId, independent, sourceId)
    await service.setBaseSourcePath(baseId, sourceId, b)
    const { id } = await service.addFileDocument({ ...request, conflict: 'replace', parentDirectoryId: sourceId })
    await service.waitForIdle()
    const before = store.getDocument(other.sourceId)
    const manual = store.getDocument(id)!
    expect(manual).toMatchObject({ rawText: 'original note', sourceDetached: true })
    expect((await service.reindexDocument(sourceId)).sync).toMatchObject({ deleted: 0, created: 0, failed: 2 })
    expect(store.getDocument(other.sourceId)).toEqual(before)
    expect(store.getDocument(id)).toEqual(manual)
  })

  it('commits ownership and the new path together, retaining an interrupted handoff after reopening', async () => {
    const { dir, service, baseId, store, restart } = await mount()
    const [a, b] = ['a', 'b'].map(name => join(dir, name))
    for (const folder of [a, b]) {
      await mkdir(join(folder, 'sub'), { recursive: true })
      await writeFile(join(folder, 'sub', 'file.txt'), 'same file')
    }
    const { sourceId } = await service.importDirectoryTree(baseId, a)
    const before = store.listDocuments(baseId)
    const sub = before.find(row => row.parentDirectoryId === sourceId)!
    const put = vi.spyOn(store, 'putDocument').mockRejectedValueOnce(failWrite())
    await expect(service.setBaseSourcePath(baseId, sourceId, b)).rejects.toThrow('disk unavailable')
    expect(store.listDocuments(baseId)).toEqual(before)
    await service.setBaseSourcePath(baseId, sourceId, b)
    put.mockRejectedValueOnce(failWrite())
    expect((await service.reindexDocument(sourceId)).sync).toMatchObject({ failed: 1, created: 0, deleted: 0 })
    const reopened = await restart()
    expect(reopened.getDocument(sourceId)?.pendingSourceChildren).toEqual({ [sub.id]: sub.sourcePath })
    expect(reopened.getDocument(sub.id)).toEqual(sub)
  })

  it('rejects a destination containing another imported directory before changing any binding', async () => {
    const { dir, service, baseId, store } = await mount()
    const [a, b] = ['a', 'b'].map(name => join(dir, name))
    for (const folder of [a, b]) await mkdir(join(folder, 'sub'), { recursive: true })
    await writeFile(join(a, 'sub', 'a.txt'), 'first')
    await writeFile(join(b, 'sub', 'b.txt'), 'second')
    const { sourceId } = await service.importDirectoryTree(baseId, a)
    await service.importDirectoryTree(baseId, join(b, 'sub'))
    const before = store.listDocuments(baseId)
    await expect(service.setBaseSourcePath(baseId, sourceId, b)).rejects.toMatchObject({ code: 'source_path_conflict' })
    expect(store.listDocuments(baseId)).toEqual(before)
  })
})
