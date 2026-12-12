/**
 * Regressions for the final audit round:
 *
 * H1 — quota credits follow the exact `quotaUserId`/`quotaChargedBytes`
 * marker written by a successful charge. A failed import, an uncharged
 * row outside the usage baseline or an unpaid placeholder credits nothing. Replace
 * credits the old marker exactly once.
 * F3 — the tree-sync file cap counts only created/updated rows, not unchanged
 * files.
 * F4 — delete/replace/base-delete share the per-base write lock, so one row's
 * marker cannot be credited twice.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Context } from '@deepseek-ai/cordis'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import type { Config } from '../src/knowledge/config.js'
import type { Store } from '../src/knowledge/store.js'
import { FakeTable } from './helpers/memory-kv-table.js'
import { makeCompressedDocx } from './helpers/compressed-docs.js'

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

const TEST_CONFIG: Config = {
  embeddingProvider: 'none', embeddingBaseUrl: '', embeddingModel: '', embeddingApiKey: '',
  rerankModel: '', rerankBaseUrl: '', rerankApiKey: '', localRerankTimeoutMs: 60000,
  smartChunk: true, chunkSeparator: '\n\n', chunkSize: 800, chunkOverlap: 100,
  topK: 6, searchMode: 'auto', similarityThreshold: 0, mmrDiversity: 0,
  rrfVectorWeight: 1, embeddingBatchSize: 32, siblingChunks: 1,
  localModelCacheDir: '', hfEndpoint: '', chunkStorePath: '',
  documentProcessorProvider: 'builtin', mineruApiKey: '', mineruApiHost: '',
  semanticChunk: false, semanticChunkThreshold: 0.75, chunkTokenLimit: 0,
  conflictStrategy: 'rename', urlRefreshHours: 0,
  imageCaptionProvider: 'off', imageCaptionModel: '', imageCaptionBaseUrl: '', imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true, autoRetrieve: true, autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

const dirs: string[] = []
const fibers: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => undefined)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined)
})

async function mount(): Promise<KnowledgeService> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-audit-final-6-'))
  dirs.push(dir)
  const ctx = new Context()
  ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  fibers.push(fiber as unknown as { dispose(): Promise<void> })
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  return service
}

const storeOf = (service: KnowledgeService): Store => (service as unknown as { store: Store }).store

async function usageOf(service: KnowledgeService, userId: string): Promise<number> {
  return (await service.usageOverview()).users.find(user => user.userId === userId)?.storageBytes ?? 0
}

async function usedOf(service: KnowledgeService, userId: string): Promise<number> {
  return (await service.beginStorageQuota(userId))?.usedBytes ?? 0
}

describe('H1 exact quota markers', () => {
  it('enforces the first ceiling imposed after an upload was admitted', async () => {
    const service = await mount()
    const { id: baseId } = await service.createBase({ name: 'changing quota', config: { ownerId: 'dave' } })
    const quota = (await service.beginStorageQuota('dave'))!
    expect(quota.limit).toBe(Infinity)
    // The accepted raw source fits. Its text and vectors must also fit the
    // policy current at publication, even if there was no limit at admission.
    await service.addFileDocument({ baseId, fileName: 'note.md', contentBase64: Buffer.from('one sentence').toString('base64') }, quota)
    service.setUserControls('dave', { storageLimitBytes: 600 })
    await service.waitForIdle()
    expect(service.listDocuments(baseId)).toHaveLength(0)
    expect(quota.usedBytes).toBe(0)
  })

  it('honors live policy changes and releases only historical rows counted at seed', async () => {
    const service = await mount()
    const { id: baseId } = await service.createBase({ name: 'live policy', config: { ownerId: 'dave' } })
    const early = await service.addTextDocument({ baseId, title: 'early', content: 'before a ceiling' })
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const live = (await service.beginStorageQuota('dave'))!
    expect(live.usedBytes).toBeGreaterThan(0)
    await service.deleteDocument(early.id)
    expect(live.usedBytes).toBe(0)
    service.setUserControls('dave', { storageLimitBytes: 1 })
    const add = () => service.addTextDocument({ baseId, title: 'limited', content: 'new body' }, live)
    await expect(add()).rejects.toMatchObject({ status: 413 })
    service.setUserControls('dave', { storageLimitBytes: null })
    await add()
    const additional = await service.addTextDocument({ baseId, title: 'unlimited', content: 'additional body' })
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const total = async () => (await service.usageOverview()).users.find(user => user.userId === 'dave')!.storageBytes
    expect(await usedOf(service, 'dave')).toBe(await total())
    await service.deleteDocument(additional.id)
    expect(live.usedBytes).toBe(await total())
  })

  it('does not merge a second upload’s partial storage snapshot into a live ledger', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'overlap', config: { ownerId: 'dave' } })
    const first = await service.beginStorageQuota('dave', 0)
    const later = await service.beginStorageQuota('dave', 4_096)
    await service.addTextDocument({ baseId: base.id, title: 'first', content: 'body '.repeat(100) }, first)
    expect(later?.usedBytes).toBe(await usageOf(service, 'dave'))
  })

  it('charges retained uploads before parsing, limits later files, and credits deletion exactly once', async () => {
    const service = await mount()
    const { id: baseId } = await service.createBase({ name: 'retained uploads', config: { ownerId: 'dave' } })
    const data = Buffer.from('Document fixture without Office content.')
    const retained = 512 + data.length
    service.setUserControls('dave', { storageLimitBytes: retained + 10 })
    const quota = (await service.beginStorageQuota('dave'))!
    const add = (name: string, body: Buffer) => service.addFileDocument({
      baseId, fileName: name, contentBase64: body.toString('base64'),
    }, quota)
    const first = await add('first.docx', data)
    expect(quota.usedBytes).toBe(retained)
    await service.waitForIdle()
    expect(storeOf(service).getDocument(first.id)).toMatchObject({ errorCode: 'parse_failed' })
    expect(await usageOf(service, 'dave')).toBe(retained)
    const next = Buffer.from('Second document fixture without Office content.')
    await expect(add('next.docx', next)).rejects.toMatchObject({ status: 413 })
    expect(service.listDocuments(baseId)).toHaveLength(1)
    await service.deleteDocument(first.id)
    expect(quota.usedBytes).toBe(0)
    await add('fits.md', Buffer.from('fits'))
    await service.waitForIdle()
    // The extracted text fits but the finished chunk cannot. The rejected
    // upload releases its raw bytes, extracted text and placeholder charge.
    expect(service.listDocuments(baseId)).toHaveLength(0)
    expect(quota.usedBytes).toBe(0)
  })

  it('does not credit a failed path import that never charged', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-failed-import-'))
    dirs.push(dir)
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'failed-import', config: { ownerId: 'dave' } })
    await service.addTextDocument({
      baseId: base.id,
      title: 'seed.md',
      content: 'seed evidence '.repeat(1500),
    }, await service.beginStorageQuota('dave'))
    const before = await usedOf(service, 'dave')
    expect(before).toBeGreaterThan(0)

    const corrupt = join(dir, 'broken.pdf')
    await writeFile(corrupt, 'not a pdf at all %%%')
    await expect(service.importFromPath(base.id, corrupt, 'dave')).rejects.toThrow()

    // The placeholder carried no marker because no charge ever succeeded:
    // deleting it must not return the raw/row bytes as fresh headroom.
    expect(await usedOf(service, 'dave')).toBe(before)
    expect(service.listDocuments(base.id)).toHaveLength(1)
  }, 30_000)

  it('releases only the counted baseline of an exempt admin-created row on delete', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'uncharged-delete', config: { ownerId: 'dave' } })
    await service.addTextDocument({
      baseId: base.id,
      title: 'charged.md',
      content: 'charged evidence '.repeat(1200),
    }, await service.beginStorageQuota('dave'))
    const charged = await usedOf(service, 'dave')
    expect(charged).toBeGreaterThan(0)
    const exempt = await service.addTextDocument({
      baseId: base.id, title: 'exempt.md', content: 'uncharged evidence '.repeat(1200),
    })
    expect(exempt.quotaUserId).toBeUndefined()
    const used = await usedOf(service, 'dave')
    expect(used).toBeGreaterThan(charged)
    expect(used).toBe((await service.usageOverview()).users.find(user => user.userId === 'dave')!.storageBytes)
    await service.deleteDocument(exempt.id)
    expect(await usedOf(service, 'dave')).toBe(charged)

    // Even if an external writer adds an unmarked row outside the baseline,
    // deleting it must never grant a credit against the paid document.
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const outside = { ...exempt, id: 'outside', rawFilePath: undefined, chunkCount: 0 }
    await store.putDocument(outside)
    await service.deleteDocument(outside.id)
    expect(await usedOf(service, 'dave')).toBe(charged)
    expect(service.listDocuments(base.id)).toHaveLength(1)
  }, 30_000)

  it('records the replacement marker as the new generation, not old plus new', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 200_000 })
    const base = await service.createBase({ name: 'replace-marker', config: { ownerId: 'dave' } })
    const payload = (fill: string): string => Buffer.from(fill.repeat(20_000)).toString('base64')
    const firstQuota = await service.beginStorageQuota('dave')
    expect(firstQuota).toBeDefined()
    const first = await service.addFileDocument({
      baseId: base.id,
      fileName: 'same.md',
      contentBase64: payload('a'),
    }, firstQuota)
    await service.waitForIdle(30_000)
    const oldDoc = storeOf(service).getDocument(first.id)!
    const oldMarker = oldDoc.quotaChargedBytes ?? 0
    expect(oldDoc.quotaUserId).toBe('dave')
    expect(oldMarker).toBeGreaterThan(0)

    const second = await service.addFileDocument({
      baseId: base.id,
      fileName: 'same.md',
      contentBase64: Buffer.from('b'.repeat(30_000)).toString('base64'),
      conflict: 'replace',
    }, await service.beginStorageQuota('dave'))
    await service.waitForIdle(30_000)

    const newDoc = storeOf(service).getDocument(second.id)!
    expect(newDoc.quotaUserId).toBe('dave')
    expect(newDoc.quotaChargedBytes).toBeGreaterThan(oldMarker)
    // The marker is the exact committed-generation charge, so it must match
    // the dashboard formula for this row.
    expect(await usageOf(service, 'dave')).toBe(newDoc.quotaChargedBytes)

    await service.deleteDocument(second.id)
    expect(await usedOf(service, 'dave')).toBe(0)
  }, 60_000)

  it('credits the difference when an administrator replaces a charged upload with a smaller one', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 200_000 })
    const base = await service.createBase({ name: 'admin-replace', config: { ownerId: 'dave' } })
    const first = await service.addFileDocument({
      baseId: base.id,
      fileName: 'same.md',
      contentBase64: Buffer.from('a'.repeat(20_000)).toString('base64'),
    }, await service.beginStorageQuota('dave'))
    await service.waitForIdle(30_000)
    expect(storeOf(service).getDocument(first.id)!.quotaChargedBytes).toBeGreaterThan(0)
    const originalBytes = await usedOf(service, 'dave')
    expect(originalBytes).toBeGreaterThan(0)
    const second = await service.addFileDocument({
      baseId: base.id,
      fileName: 'same.md',
      contentBase64: Buffer.from('b'.repeat(10_000)).toString('base64'),
      conflict: 'replace',
    })
    await service.waitForIdle(30_000)
    const actual = await usageOf(service, 'dave')
    expect(actual).toBeLessThan(originalBytes)
    expect(storeOf(service).getDocument(second.id)!.quotaChargedBytes).toBe(actual)
    expect(await usedOf(service, 'dave')).toBe(actual)
  }, 60_000)

  it('keeps a charged marker through a corrupt rescan and enforces the limit for later valid files', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-corrupt-rescan-'))
    dirs.push(dir)
    service.setUserControls('dave', { storageLimitBytes: 150_000 })
    const base = await service.createBase({ name: 'corrupt-rescan', config: { ownerId: 'dave' } })
    const firstText = 'small evidence sentence '.repeat(650)
    await writeFile(join(dir, 'first.docx'), await makeCompressedDocx(firstText))
    const imported = await service.importFromPath(base.id, dir, 'dave')
    expect(imported.errors).toEqual([])
    const rootId = imported.sourceId!
    const firstDoc = storeOf(service).listDocuments(base.id).find(document => document.fileName === 'first.docx')!
    const firstMarker = firstDoc.quotaChargedBytes ?? 0
    expect(firstMarker).toBeGreaterThan(0)
    const beforeCorrupt = await usedOf(service, 'dave')
    expect(beforeCorrupt).toBeGreaterThan(0)

    // Corrupt the source; the rescan must fail without crediting the marker.
    await writeFile(join(dir, 'first.docx'), 'not a zip archive')
    const corruptScan = await service.reindexDocument(rootId)
    expect(corruptScan.sync?.failed ?? 0).toBeGreaterThanOrEqual(1)
    expect(storeOf(service).getDocument(firstDoc.id)!.quotaChargedBytes).toBe(firstMarker)
    expect(service.getDocument(firstDoc.id).rawText).toContain('small evidence sentence')
    expect(await usedOf(service, 'dave')).toBe(beforeCorrupt)

    // A later valid file still fits; a second one would cross the ceiling.
    const secondText = 'second valid evidence sentence '.repeat(650)
    await writeFile(join(dir, 'second.docx'), await makeCompressedDocx(secondText))
    // The scan result is memoized until its cleanup microtask runs; give it a
    // tick so this call is a fresh rescan rather than the corrupt one's result.
    await new Promise(resolve => setTimeout(resolve, 20))
    const secondScan = await service.reindexDocument(rootId)
    expect(secondScan.sync?.items.some(item => item.action === 'created' && item.relativePath === 'second.docx')).toBe(true)
    const afterSecond = await usedOf(service, 'dave')
    expect(afterSecond).toBeGreaterThan(beforeCorrupt)
    expect(afterSecond).toBeLessThanOrEqual(150_000)

    await writeFile(join(dir, 'third.docx'), await makeCompressedDocx('third valid evidence sentence '.repeat(650)))
    const thirdScan = await service.reindexDocument(rootId)
    expect(thirdScan.sync?.failed ?? 0).toBeGreaterThanOrEqual(1)
    expect(service.listDocuments(base.id).some(document => document.fileName === 'third.docx')).toBe(false)
    expect(await usedOf(service, 'dave')).toBe(afterSecond)
    expect(await usedOf(service, 'dave')).toBeLessThanOrEqual(150_000)
  }, 120_000)

  it('uses the live charge when replacing a missing raw copy at the storage ceiling', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-repair-sidecar-'))
    dirs.push(dir)
    const base = await service.createBase({ name: 'repair', config: { ownerId: 'dave' } })
    await writeFile(join(dir, 'evidence.md'), '漢字'.repeat(3000))
    const imported = await service.importFromPath(base.id, dir, 'dave')
    const store = storeOf(service)
    const doc = store.listDocuments(base.id).find(row => row.fileName === 'evidence.md')!
    const before = await usedOf(service, 'dave')
    service.setUserControls('dave', { storageLimitBytes: before })
    await store.raw!.delete(doc.rawFilePath!)
    const result = await service.reindexDocument(imported.sourceId!)
    expect(result.sync?.failed).toBe(0)
    const replacement = store.getDocument(doc.id)!
    expect(await store.raw!.size(replacement.rawFilePath!)).toBe(18_000)
    expect(replacement.quotaChargedBytes).toBe(doc.quotaChargedBytes)
    expect(await usedOf(service, 'dave')).toBe(before)
    expect(await usageOf(service, 'dave')).toBe(before)
  })

  it('adjusts the marker by the reindex delta in both directions', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-reindex-marker-'))
    dirs.push(dir)
    service.setUserControls('dave', { storageLimitBytes: 200_000 })
    const base = await service.createBase({ name: 'reindex-marker', config: { ownerId: 'dave' } })
    const file = join(dir, 'evidence.md')
    await writeFile(file, 'a'.repeat(10_000))
    const imported = await service.importFromPath(base.id, dir, 'dave')
    const rootId = imported.sourceId!
    const fileDoc = storeOf(service).listDocuments(base.id).find(document => document.fileName === 'evidence.md')!
    const firstMarker = fileDoc.quotaChargedBytes ?? 0
    expect(firstMarker).toBeGreaterThan(0)
    expect(await usedOf(service, 'dave')).toBe(await usageOf(service, 'dave'))

    await writeFile(file, 'a'.repeat(20_000))
    await new Promise(resolve => setTimeout(resolve, 20))
    const publish = vi.spyOn(storeOf(service), 'commitDocumentGeneration')
      .mockRejectedValueOnce(new Error('document_changed_during_generation'))
    const beforeRetry = await usedOf(service, 'dave')
    const rejected = await service.reindexDocument(rootId)
    expect(rejected.sync?.failed).toBe(1)
    expect(await usedOf(service, 'dave')).toBe(beforeRetry)
    expect(storeOf(service).getDocument(fileDoc.id)?.quotaChargedBytes).toBe(firstMarker)
    publish.mockRestore()
    await expect(service.reindexDocument(rootId)).resolves.toBeDefined()
    const grownMarker = storeOf(service).getDocument(fileDoc.id)!.quotaChargedBytes ?? 0
    expect(grownMarker).toBeGreaterThan(firstMarker)
    expect(await usedOf(service, 'dave')).toBe(await usageOf(service, 'dave'))

    await writeFile(file, 'a'.repeat(5_000))
    await new Promise(resolve => setTimeout(resolve, 20))
    await expect(service.reindexDocument(rootId)).resolves.toBeDefined()
    const shrunkMarker = storeOf(service).getDocument(fileDoc.id)!.quotaChargedBytes ?? 0
    expect(shrunkMarker).toBeLessThan(grownMarker)
    expect(await usedOf(service, 'dave')).toBe(await usageOf(service, 'dave'))
  }, 60_000)

  it('credits a SharePoint delta removal when the row carries a marker', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 100_000 })
    const base = await service.createBase({ name: 'sharepoint-remove', config: { ownerId: 'dave' } })
    const doc = await service.addTextDocument({
      baseId: base.id,
      title: 'drive-item.md',
      content: 'drive evidence '.repeat(800),
    }, await service.beginStorageQuota('dave'))
    expect(storeOf(service).getDocument(doc.id)!.quotaChargedBytes).toBeGreaterThan(0)
    expect(await usedOf(service, 'dave')).toBeGreaterThan(0)

    const remove = (service as unknown as {
      removeSharePointDocument(baseId: string, documentId: string): Promise<void>
    }).removeSharePointDocument.bind(service)
    await remove(base.id, doc.id)

    expect(() => service.getDocument(doc.id)).toThrow()
    expect(await usedOf(service, 'dave')).toBe(0)
  }, 30_000)
})

describe('F3 tree-sync file cap', () => {
  it('does not spend the cap on unchanged files before a changed last file', async () => {
    const service = await mount()
    const dir = await mkdtemp(join(tmpdir(), 'kb-tree-cap-'))
    dirs.push(dir)
    const base = await service.createBase({ name: 'tree-cap' })
    for (const name of ['a.md', 'b.md', 'c.md']) {
      await writeFile(join(dir, name), `${name} original evidence`)
    }
    await writeFile(join(dir, 'z-changed.md'), 'changed before rescan')
    const imported = await service.importFromPath(base.id, dir)
    expect(imported.errors).toEqual([])
    const rootId = imported.sourceId!

    // Three unchanged files are already over this cap; only the changed last
    // file may consume a slot.
    ;(service as unknown as { directoryMaxFiles: number }).directoryMaxFiles = 2
    await writeFile(join(dir, 'z-changed.md'), 'changed after rescan')
    const scan = await service.reindexDocument(rootId)

    expect(scan.sync?.failed ?? 0).toBe(0)
    expect(scan.sync?.updated).toBe(1)
    const changed = service.listDocuments(base.id).find(document => document.fileName === 'z-changed.md')!
    expect(service.getDocument(changed.id).rawText).toContain('changed after rescan')

    // A later pass hits the cap on a real change; unchanged files before that
    // change must not be reported as `max_files` failures.
    ;(service as unknown as { directoryMaxFiles: number }).directoryMaxFiles = 1
    await writeFile(join(dir, 'a.md'), 'a changed at the cap')
    await writeFile(join(dir, 'z-changed.md'), 'z must stay at the capped generation')
    await new Promise(resolve => setTimeout(resolve, 20))
    const capped = await service.reindexDocument(rootId)
    const limitFailures = (capped.sync?.items ?? []).filter(item => item.error?.code === 'max_files')
    expect(limitFailures.map(item => item.relativePath)).toEqual(['z-changed.md'])
    expect(service.getDocument(changed.id).rawText).toContain('changed after rescan')
  }, 30_000)
})

describe('F4 concurrent marker credits', () => {
  it('keeps the charged owner and accurate usage after an administrator replaces an upload', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'account replacement', config: { ownerId: 'dave' } })
    const upload = (text: string) => ({ baseId: base.id, fileName: 'notes.txt', contentBase64: Buffer.from(text).toString('base64'), conflict: 'replace' as const })
    await service.addFileDocument(upload('Before replacement.'), await service.beginStorageQuota('dave'))
    await service.waitForIdle()
    const before = await usedOf(service, 'dave')
    service.setUserControls('dave', { storageLimitBytes: before })
    const next = await service.addFileDocument(upload('A longer administrator replacement. '.repeat(40)))
    expect(next.quotaUserId).toBe('dave')
    expect(await usedOf(service, 'dave')).toBeGreaterThan(before)
    expect(await usedOf(service, 'dave')).toBe(await usageOf(service, 'dave'))
    await expect(service.addTextDocument({ baseId: base.id, title: 'another', content: 'new publication' }, await service.beginStorageQuota('dave'))).rejects.toThrow(/storage limit/i)
  })

  it('credits once when delete races a replace on the same document', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 300_000 })
    const base = await service.createBase({ name: 'delete-replace-race', config: { ownerId: 'dave' } })
    const first = await service.addTextDocument({
      baseId: base.id,
      title: 'same.md',
      content: 'first generation '.repeat(1200),
    }, await service.beginStorageQuota('dave'))
    await service.addTextDocument({
      baseId: base.id,
      title: 'survivor.md',
      content: 'survivor evidence '.repeat(900),
    }, await service.beginStorageQuota('dave'))

    const replacementQuota = await service.beginStorageQuota('dave')
    const results = await Promise.allSettled([
      service.deleteDocument(first.id),
      service.addFileDocument({
        baseId: base.id,
        fileName: 'same.md',
        contentBase64: Buffer.from('replacement generation '.repeat(1200)).toString('base64'),
        conflict: 'replace',
      }, replacementQuota),
    ])
    expect(results.every(result => result.status === 'fulfilled')).toBe(true)
    await service.waitForIdle(60_000)

    const documents = storeOf(service).listDocuments(base.id)
    const replaced = documents.find(document => document.fileName === 'same.md')!
    expect(replaced).toBeDefined()
    expect(replaced.quotaChargedBytes).toBeGreaterThan(0)
    // A double credit would leave the ledger below the dashboard total.
    expect(await usedOf(service, 'dave')).toBe(await usageOf(service, 'dave'))
  }, 60_000)

  it('keeps the charged owner and accurate usage after an administrator replaces an upload', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'account replacement', config: { ownerId: 'dave' } })
    const upload = (text: string) => ({ baseId: base.id, fileName: 'notes.txt', contentBase64: Buffer.from(text).toString('base64'), conflict: 'replace' as const })
    await service.addFileDocument(upload('Before replacement.'), await service.beginStorageQuota('dave'))
    await service.waitForIdle()
    const before = await usedOf(service, 'dave')
    service.setUserControls('dave', { storageLimitBytes: before })
    const next = await service.addFileDocument(upload('A longer administrator replacement. '.repeat(40)))
    expect(next.quotaUserId).toBe('dave')
    expect(await usedOf(service, 'dave')).toBeGreaterThan(before)
    expect(await usedOf(service, 'dave')).toBe(await usageOf(service, 'dave'))
    await expect(service.addTextDocument({ baseId: base.id, title: 'another', content: 'new publication' }, await service.beginStorageQuota('dave'))).rejects.toThrow(/storage limit/i)
  })

  it('credits once when a document delete races its base delete', async () => {
    const service = await mount()
    service.setUserControls('dave', { storageLimitBytes: 300_000 })
    const doomedBase = await service.createBase({ name: 'doomed-base', config: { ownerId: 'dave' } })
    const doomed = await service.addTextDocument({
      baseId: doomedBase.id,
      title: 'doomed.md',
      content: 'doomed generation '.repeat(1200),
    }, await service.beginStorageQuota('dave'))
    const survivorBase = await service.createBase({ name: 'survivor-base', config: { ownerId: 'dave' } })
    await service.addTextDocument({
      baseId: survivorBase.id,
      title: 'survivor.md',
      content: 'survivor generation '.repeat(900),
    }, await service.beginStorageQuota('dave'))

    const results = await Promise.allSettled([
      service.deleteBase(doomedBase.id),
      service.deleteDocument(doomed.id),
    ])
    expect(results.every(result => result.status === 'fulfilled')).toBe(true)

    expect(service.listBases().some(base => base.id === doomedBase.id)).toBe(false)
    expect(await usedOf(service, 'dave')).toBe(await usageOf(service, 'dave'))
    expect(await usedOf(service, 'dave')).toBeGreaterThan(0)
  }, 60_000)
})
