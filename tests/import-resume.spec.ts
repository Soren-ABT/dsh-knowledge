/**
 * Durable directory-import resume tests.
 *
 * Every case mounts a real `KnowledgeService` against a temporary DSH_HOME and
 * a real SQLite store. Boot-resume cases dispose the first service and mount a
 * second one, so they exercise `Service.init` rather than a private helper.
 */
import { latch } from './helpers/latch.js'
import { createHash, randomUUID } from 'node:crypto'
import { setAddressResolver } from '../src/knowledge/net.js'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { basename, join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AuthError } from '../src/knowledge/auth/service.js'
import { MetadataWriteError } from '../src/knowledge/metadata-write.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { DirectoryImportResumeStore, MAX_RESUME_ATTEMPTS, type ResumeStoreIdentity } from '../src/knowledge/import-resume.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeDocument } from '../src/knowledge/types.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const BASE_CONFIG = {
  embeddingProvider: 'none',
  embeddingModel: '',
  embeddingBaseUrl: '',
  embeddingApiKey: '',
  rerankModel: '',
  chunkStorePath: '',
  topK: 6,
  searchMode: 'auto',
  resumeInterruptedOnStartup: true,
} as unknown as Config

function fakeWebServer() {
  return { register() { return () => undefined } }
}

/** Durable domain shared by both mounts in a restart test (the real store
 *  persists bases in the domain unit; an in-memory stand-in per mount would
 *  make the resumed base look deleted). */
function persistentDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = {
    bases: new FakeTable<string, unknown>(),
    documents: new FakeTable<string, unknown>(),
  }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: {
      get: () => globalValue,
      set: async (value: unknown) => { globalValue = value },
    },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

interface MountedService {
  service: KnowledgeService
  fiber: { dispose(): Promise<void> }
}

const fibers: Array<{ dispose(): Promise<void> }> = []
let home: string
let chunkStorePath: string
let previousHome: string | undefined
let domain: Domain<typeof knowledgeDomainSpec>

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'kb-import-resume-'))
  previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  chunkStorePath = join(home, 'storages', 'chunks.sqlite')
  domain = persistentDomain()
})

afterEach(async () => {
  while (fibers.length > 0) {
    try { await fibers.pop()!.dispose() } catch { /* already disposed by the test */ }
  }
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

async function mountService(patch: Partial<Config> = {}): Promise<MountedService> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => domain })
  const fiber = await ctx.plugin(KnowledgeService, { ...BASE_CONFIG, ...patch, chunkStorePath })
  fibers.push(fiber as unknown as { dispose(): Promise<void> })
  const service = ctx.get('knowledge') as unknown as KnowledgeService
  await service.whenReady()
  return { service, fiber: fiber as unknown as { dispose(): Promise<void> } }
}

function identity(): ResumeStoreIdentity {
  return { home: resolve(home), chunkStorePath: resolve(chunkStorePath) }
}

function records(): DirectoryImportResumeStore {
  return new DirectoryImportResumeStore(identity(), () => undefined)
}

function recordsDirectory(): string {
  return join(home, 'storages', 'knowledge-resume')
}

async function pendingRecords(): Promise<string[]> {
  try {
    return (await readdir(recordsDirectory())).filter(name => name.endsWith('.json'))
  } catch {
    return []
  }
}

async function waitFor(condition: () => boolean | Promise<boolean>, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  throw new Error('condition not met before the test deadline')
}

/**
 * A fresh mount schedules its own empty resume scan after startup recovery.
 * Wait for that scan to finish before writing a synthetic record, otherwise
 * the first service (not the remount) may consume it.
 */
async function waitForBootResumePass(): Promise<void> {
  await waitFor(async () => {
    try { await stat(recordsDirectory()) } catch { return false }
    return !(await readdir(recordsDirectory())).some(name => name.startsWith('.resume-'))
  })
  await new Promise(resolve => setTimeout(resolve, 150))
}

async function recordAttempts(jobId: string): Promise<number | undefined> {
  try {
    const record = JSON.parse(await readFile(join(recordsDirectory(), `${jobId}.json`), 'utf8')) as { attempts?: unknown }
    return typeof record.attempts === 'number' ? record.attempts : undefined
  } catch {
    return undefined
  }
}

async function writeSourceFile(root: string, name: string, body: string): Promise<string> {
  await mkdir(root, { recursive: true })
  const file = join(root, name)
  await writeFile(file, body)
  return file
}

describe('directory import resume', () => {
  it.each([true, false])('keeps the ID when a retained raw source disappears (original matches %s)', async matches => {
    const { service } = await mountService()
    const base = await service.createBase({ name: 'source recovery' })
    const source = join(home, 'live.md'), original = 'The original passage.'
    await writeFile(source, matches ? original : 'A different passage.')
    const internal = service as unknown as { store: import('../src/knowledge/store.js').Store;
      resumeInterruptedDocuments(ids: string[]): Promise<void> }
    const raw = await internal.store.raw!.write(base.id, 'recovery', '.md', Buffer.from(original))
    const hash = (await import('node:crypto')).createHash('sha256').update(original).digest('hex')
    await internal.store.putDocument({ id: 'recovery', baseId: base.id, createdAt: 1, title: 'live.md', sourceType: 'file',
      fileName: 'live.md', sourcePath: source, rawFilePath: raw, sourceHash: hash, charCount: 0, chunkCount: 0, incomplete: true })
    await internal.store.raw!.delete(raw)
    await internal.resumeInterruptedDocuments(['recovery'])
    const result = internal.store.getDocument('recovery')!
    expect(result.id).toBe('recovery')
    if (matches) {
      expect(result.rawText).toBe(original)
      expect(result.chunkCount).toBe(1)
      expect(result.incomplete).toBeFalsy()
    } else {
      expect(result.incomplete).toBe(true)
      expect(result.embeddingError).toContain('Original bytes unavailable')
    }
  })

  it.each(['parsing', 'embedding', 'retry', 'missing'] as const)('recovers tracked files interrupted during %s without retaining originals', async phase => {
    const { service } = await mountService({ externalOriginals: true })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'tracked' })
    const source = await writeSourceFile(home, 'report.md', 'An immutable fact.')
    const internal = service as unknown as { store: import('../src/knowledge/store.js').Store;
      resumeInterruptedDocuments(ids: string[]): Promise<void>; buildChunks(): Promise<never>; extractDocumentText(): Promise<never> }
    const raw = internal.store.raw!
    const write = vi.spyOn(raw, 'write')
    vi.spyOn(internal, phase === 'embedding' ? 'buildChunks' : 'extractDocumentText')
      .mockRejectedValueOnce(new MetadataWriteError(new Error('interrupted')))
    await expect(service.importFromPath(base.id, source)).rejects.toThrow(/interrupted/)
    await service.waitForIdle()
    const doc = internal.store.getDocument(service.listDocuments(base.id)[0]!.id)!
    expect(doc).toMatchObject({ incomplete: true, externalOriginal: true })
    const staging = await write.mock.results[0]!.value
    if (phase === 'embedding') {
      expect(await raw.size(staging)).toBeNull()
      await internal.store.putDocument({ ...doc, processing: { ...doc.processing!, optionsFingerprint: 'outdated' } })
    } else expect(doc.rawFilePath).toBe(staging)
    if (phase === 'missing') await raw.delete(staging)
    if (phase === 'retry') {
      await internal.store.putDocument({ ...doc, incomplete: false, errorCode: 'parse_failed' })
      await service.reindexDocument(doc.id, { mode: 'reparse' })
    } else await internal.resumeInterruptedDocuments([doc.id])
    const recovered = service.getDocument(doc.id)
    expect(recovered.rawText).toContain('An immutable fact.')
    expect(recovered.rawFilePath).toBeUndefined()
    expect(recovered.externalOriginal).toBe(true)
    expect(await raw.size(staging)).toBeNull()
    if (phase === 'missing') {
      expect(write).toHaveBeenCalledTimes(2)
      expect(await raw.size(await write.mock.results[1]!.value)).toBeNull()
    }
    expect((await service.getRawFile(doc.id))?.fileName).toBe('report.md')
  })

  it('restores missing raw bytes after parsing without repeating the parser or changing the ID', async () => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'parsed snapshot' })
    const source = await writeSourceFile(home, 'parsed.md', 'Original parsed evidence')
    await service.importFromPath(base.id, source)
    await service.waitForIdle()
    const internal = service as unknown as { store: import('../src/knowledge/store.js').Store;
      resumeInterruptedDocuments(ids: string[]): Promise<void>; extractDocumentText(): Promise<unknown> }
    const doc = internal.store.getDocument(service.listDocuments(base.id)[0]!.id)!
    expect(doc.processing).toBeDefined()
    await internal.store.putDocument({ ...doc, incomplete: true })
    await internal.store.raw!.delete(doc.rawFilePath!)
    const parse = vi.spyOn(internal, 'extractDocumentText')
    await internal.resumeInterruptedDocuments([doc.id])
    const recovered = internal.store.getDocument(doc.id)!
    expect(recovered.incomplete).toBeFalsy()
    expect(recovered.processing?.revision).toBe(doc.processing!.revision)
    expect(parse).not.toHaveBeenCalled()
    expect(await internal.store.raw!.digest!(recovered.rawFilePath!)).toBe(doc.sourceHash)
  })

  it('leaves a legacy job for its original database until the base and storage owner are verified', async () => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const source = join(home, 'legacy-files')
    await writeSourceFile(source, 'source.md', 'saved original document')
    const { id: baseId } = await service.createBase({ name: 'legacy owner' })
    const path = join(home, 'storages', 'knowledge-resume.json')
    const old = JSON.stringify({ baseId, path: source })
    await writeFile(path, old)
    const secondary = join(home, 'storages', 'secondary.sqlite')
    const db = new DatabaseSync(secondary)
    try { db.exec('CREATE TABLE chunk(id TEXT)') } finally { db.close() }
    const other = new DirectoryImportResumeStore({ home, chunkStorePath: secondary }, () => {})
    expect(await other.list()).toEqual([])
    const material = (service as unknown as { store: { materialDirectory: string } }).store.materialDirectory
    await other.migrateLegacy(join(material, 'knowledge-stores', 'secondary'), () => true)
    await records().migrateLegacy(material, () => true)
    expect(await readFile(path, 'utf8')).toBe(old)
    await rm(secondary)
    await records().migrateLegacy(material, () => false)
    expect(await readFile(path, 'utf8')).toBe(old)
    const internal = service as unknown as { queueResumePass(): Promise<void> }
    await internal.queueResumePass()
    await waitFor(() => service.listDocuments(baseId).length === 1)
    expect(existsSync(path)).toBe(false)
  })

  it('adopts the same legacy checkpoint after a crash between saving and unlinking', async () => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'legacy migration' })
    const material = (service as unknown as { store: { materialDirectory: string } }).store.materialDirectory
    const legacy = join(home, 'storages', 'knowledge-resume.json')
    const bytes = JSON.stringify({ baseId, path: join(home, 'saved') })
    await writeFile(legacy, bytes)
    const first = records()
    await first.migrateLegacy(material, () => true)
    const original = (await first.list())[0]!
    const charged = await first.incrementAttempt(original)
    await writeFile(legacy, bytes)
    const reopened = records()
    expect(await reopened.list()).toEqual([])
    await reopened.migrateLegacy(material, () => true)
    expect(existsSync(legacy)).toBe(false)
    expect(await reopened.list()).toEqual([charged])
  })

  it('suspends an AD reindex outside AD without consuming a retry or publishing a revision', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await first.service.createBase({ name: 'sign-in mode' })
    const { id } = await first.service.addTextDocument({ baseId, title: 'test', content: 'evidence' })
    await first.fiber.dispose()
    const jobId = 'saved-ad-plan'
    await records().remember({ jobId, baseId, path: chunkStorePath, kind: 'reindex', importedBy: 'bob',
      requiresAD: true, plan: { roots: [id], mode: 'full' } })
    const { service } = await mountService()
    await waitForBootResumePass()
    expect(service.reindexJobStatus(jobId)).toMatchObject({ done: true, suspended: true, authModeChanged: true, imported: 0 })
    expect(await records().owned(jobId)).toMatchObject({ requiresAD: true, attempts: 0 })
    await service.cancelReindexJob(jobId)
    expect(await records().owned(jobId)).toBeUndefined()
  })

  it('restores a paused reindex plan, honors explicit cancellation and skips deleted roots', async () => {
    const first = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'reindex' })
    const docs = await Promise.all(Array.from({ length: 8 }, (_, i) => first.service.addTextDocument({
      baseId: base.id, title: `item ${i}`, content: `payload ${i}`,
    })))
    const { jobId } = await first.service.startReindexBase(base.id, { requestedBy: 'public' })
    await first.service.pauseAllProcessing()
    await first.service.deleteDocument(docs.at(-1)!.id)
    await first.fiber.dispose()
    const plan = (await records().list()).find(item => item.jobId === jobId)
    expect(plan?.kind).toBe('reindex')
    expect(plan?.requiresAD).toBe(false)
    expect(plan?.plan?.roots).toContain(docs[5]!.id)
    const second = await mountService()
    await waitFor(() => second.service.reindexJobStatus(jobId)?.done === true)
    expect(second.service.reindexJobStatus(jobId)).toMatchObject({ skipped: 1, errors: [] })
    expect(await pendingRecords()).not.toContain(`${jobId}.json`)
    const abandoned = await second.service.startReindexBase(base.id)
    await second.service.pauseAllProcessing()
    const checkpoint = (second.service as unknown as { resumeStore: DirectoryImportResumeStore }).resumeStore
    const blocked = vi.spyOn(checkpoint, 'forget').mockRejectedValue(new Error('disk busy'))
    await expect(second.service.cancelReindexJob(abandoned.jobId)).rejects.toThrow('disk busy')
    expect(blocked).toHaveBeenCalledWith(abandoned.jobId, true)
    await waitFor(() => second.service.reindexJobStatus(abandoned.jobId)?.done === true)
    expect(await pendingRecords()).toContain(`${abandoned.jobId}.json`)
    const pending = { jobId: abandoned.jobId, cancelled: true, done: true, partial: true, cancelCleanupPending: true }
    expect(second.service.importJobs()).toContainEqual(expect.objectContaining(pending))
    expect(await second.service.pipelineSnapshot(base.id)).toMatchObject({ reindex: pending })
    expect(await records().owned(abandoned.jobId)).toMatchObject({ retired: true, plan: { roots: [] } })
    blocked.mockRestore()
    await second.service.cancelReindexJob(abandoned.jobId)
    expect(second.service.reindexJobStatus(abandoned.jobId)?.cancelCleanupPending).toBe(false)
    await second.fiber.dispose()
    expect(await pendingRecords()).toEqual([])
  })

  it.each(['flat', 'tree'])('keeps a %s import cancellable when checkpoint removal fails', async kind => {
    const path = join(home, 'retained')
    await writeSourceFile(path, 'one.md', 'text')
    const { service } = await mountService()
    await waitForBootResumePass()
    const { id } = await service.createBase({ name: 'checkpoint' })
    const checkpoint = (service as unknown as { resumeStore: DirectoryImportResumeStore }).resumeStore
    vi.spyOn(checkpoint, 'forget').mockRejectedValueOnce(new Error('disk busy'))
    const notify = vi.spyOn(service, 'notify')
    if (kind === 'flat') {
      const { jobId } = await service.importDirectory({ baseId: id, path })
      await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
      expect(notify).toHaveBeenCalledWith(expect.any(String), 'import', 'Partial import · checkpoint', expect.stringContaining('0 failed'), id)
    } else {
      const result = await service.importDirectoryTree(id, path)
      expect(result.sync?.status).toBe('partial')
    }
    const job = service.importJobs().find(item => item.baseId === id)!
    expect(job).toMatchObject({ partial: true, done: true, errors: 0 })
    expect(await recordAttempts(job.jobId)).toBe(MAX_RESUME_ATTEMPTS)
    await service.cancelDirectoryImport(job.jobId)
    expect(await pendingRecords()).not.toContain(job.jobId + '.json')
  })

  it('reports a partial reindex if the final durable checkpoint cannot be retired', async () => {
    const { service, fiber } = await mountService()
    await waitForBootResumePass()
    const { id } = await service.createBase({ name: 'checkpoint' })
    await service.addTextDocument({ baseId: id, title: 'test', content: 'evidence' })
    const checkpoint = (service as unknown as { resumeStore: DirectoryImportResumeStore }).resumeStore
    vi.spyOn(checkpoint, 'forget').mockRejectedValueOnce(new Error('disk busy'))
    const notify = vi.spyOn(service, 'notify')
    const { jobId } = await service.startReindexBase(id)
    await waitFor(() => service.reindexJobStatus(jobId)?.done === true)
    expect(service.reindexJobStatus(jobId)).toMatchObject({ partial: true, errors: [], warnings: [expect.stringContaining('checkpoint')] })
    expect(notify).toHaveBeenCalledExactlyOnceWith(expect.any(String), 'reindex', 'Partial reindex · checkpoint',
      expect.stringMatching(/1 reindexed, 0 skipped, 0 failed.*checkpoint/), id)
    const retired = (await checkpoint.list())[0]!
    expect(retired).toMatchObject({ retired: true, attempts: MAX_RESUME_ATTEMPTS, plan: { roots: [] } })
    expect(await checkpoint.incrementAttempt(retired)).toBeUndefined()
    expect(await checkpoint.suspend(jobId, MAX_RESUME_ATTEMPTS)).toEqual(retired)
    await expect(checkpoint.remember(retired)).rejects.toThrow('cannot reopen retired job')
    await fiber.dispose()
    const rebuild = vi.spyOn(KnowledgeService.prototype, 'reindexDocument')
    try {
      const next = await mountService()
      await waitFor(() => next.service.reindexJobStatus(jobId)?.done === true)
      expect(rebuild).not.toHaveBeenCalled()
      expect(next.service.reindexJobStatus(jobId)).toMatchObject({
        partial: true, unprocessed: 0, warnings: [expect.stringContaining('Processing stopped')],
      })
      await next.service.cancelReindexJob(jobId)
      expect(await pendingRecords()).toEqual([])
    } finally { rebuild.mockRestore() }
  })

  it('drains in-flight roots after a checkpoint failure and leaves only unclaimed roots cancellable', async () => {
    const { service } = await mountService({ importConcurrency: 2 })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'checkpoint' })
    const docs = await Promise.all([1, 2].map(i => service.addTextDocument({
      baseId: base.id, title: `item ${i}`, content: `payload ${i}`,
    })))
    const roots = [...docs.map(doc => doc.id), ...Array.from({ length: 127 }, (_, i) => 'missing-' + i)]
    const internal = service as unknown as { resumeStore: DirectoryImportResumeStore
      launchReindex(baseId: string, plan: { roots: string[]; mode: 'full' },
        record: { jobId: string; startedAt: number; attempts: number }): Promise<void> }
    const jobId = 'checkpoint-failure'
    let release!: () => void
    const sibling = new Promise<void>(resolve => { release = resolve })
    const original = service.reindexDocument.bind(service)
    const reindex = vi.spyOn(service, 'reindexDocument').mockImplementation(async id => {
      if (id === docs[1]!.id) await sibling
      return original(id)
    })
    const save = vi.spyOn(internal.resumeStore, 'remember').mockRejectedValueOnce(new Error('disk full'))
    const running = internal.launchReindex(base.id, { roots, mode: 'full' }, { jobId, startedAt: Date.now(), attempts: 0 })
    const failed = expect(running).rejects.toThrow('Could not save')
    try {
      await waitFor(() => save.mock.calls.length > 0)
      expect(service.reindexJobStatus(jobId)?.done).toBe(false)
    } finally { release() }
    await failed
    expect(reindex).toHaveBeenCalledTimes(2)
    expect(service.reindexJobStatus(jobId)).toMatchObject({ partial: true, done: true, unprocessed: 127 })
    expect(await service.pipelineSnapshot(base.id)).toMatchObject({ reindex: {
      total: 129, doneCount: 2, failed: 0, unprocessed: 127, warnings: [expect.stringContaining('Reindex stopped')],
    } })
    expect((await records().list())[0]?.plan?.roots).toEqual(roots.slice(2))
    await service.cancelReindexJob(jobId)
    expect(await pendingRecords()).toEqual([])
  })

  it('does not count an exhausted recovery warning as an attempted reindex root', async () => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'exhausted reindex' })
    const jobId = randomUUID()
    await records().remember({ kind: 'reindex', jobId, baseId: base.id, path: chunkStorePath,
      attempts: MAX_RESUME_ATTEMPTS, plan: { mode: 'full', roots: ['pending'] } })
    await (service as unknown as { queueResumePass(): Promise<void> }).queueResumePass()
    expect(await service.pipelineSnapshot(base.id)).toMatchObject({ reindex: {
      total: 1, doneCount: 0, failed: 0, unprocessed: 1, warnings: [expect.stringContaining('retries exhausted')],
    } })
    await service.cancelReindexJob(jobId)
  })

  it('cancels saved imports and reindexes during a paused recovery before workers are registered', async () => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'parked' })
    const source = join(home, 'parked')
    await writeSourceFile(source, 'note.md', 'must stay unimported')
    const saved = records()
    await saved.remember({ kind: 'flat', jobId: 'saved-flat', baseId: base.id, path: source })
    await saved.remember({ kind: 'reindex', jobId: 'saved-index', baseId: base.id, path: chunkStorePath,
      plan: { mode: 'full', roots: ['missing'] } })
    await service.pauseAllProcessing()
    const internal = service as unknown as { queueResumePass(): Promise<void>; recoveringJobs: Set<string> }
    const pending = internal.queueResumePass()
    await waitFor(() => internal.recoveringJobs.size > 0)
    try {
      expect((await service.jobForCancellation('saved-flat', 'directory'))?.baseId).toBe(base.id)
      await service.cancelReindexJob('saved-flat')
      await expect(service.cancelDirectoryImport('saved-flat', 'other')).rejects.toThrow('not found')
      expect(await saved.list()).toHaveLength(2)
      await service.cancelDirectoryImport('saved-flat')
      await service.cancelReindexJob('saved-index')
      expect(await saved.list()).toEqual([])
    } finally { await service.resumeAllProcessing() }
    await pending
    expect(service.listDocuments(base.id)).toEqual([])
    expect(service.reindexJobStatus('saved-index')).toMatchObject({ cancelled: true, skipped: 0 })
  })

  it.each(['read', 'write'])('keeps a reindex visible and cancellable when the journal %s fails after listing', async failure => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'claim failure' })
    const { id } = await service.addTextDocument({ baseId, title: 'test', content: 'source' })
    const jobId = 'claim-failed'
    await records().remember({ jobId, baseId, path: chunkStorePath, kind: 'reindex', plan: { roots: [id], mode: 'full' } })
    const internal = service as unknown as { queueResumePass(): Promise<void>; resumeStore: DirectoryImportResumeStore }
    const claim = internal.resumeStore.incrementAttempt.bind(internal.resumeStore)
    vi.spyOn(internal.resumeStore, 'incrementAttempt').mockImplementationOnce(async record => {
      if (failure === 'write') throw new Error('storage offline')
      const path = join(recordsDirectory(), jobId + '.json')
      await rename(path, path + '.saved')
      await mkdir(path)
      try { return await claim(record) }
      finally {
        await rm(path, { recursive: true })
        await rename(path + '.saved', path)
      }
    })
    await internal.queueResumePass()
    expect(service.reindexJobStatus(jobId)).toMatchObject({
      done: true, partial: true, unprocessed: 1, warnings: [expect.stringContaining('job storage')],
    })
    expect(await records().list()).toMatchObject([{ jobId, attempts: 0 }])
    await service.cancelReindexJob(jobId)
    expect(await records().list()).toEqual([])
  })

  it('retries a failed AD reindex claim on the original account’s next sign-in', async () => {
    const users = { anna: { password: 'user-pw', groups: ['Operators'] } }
    const adMockFile = await writeSourceFile(home, 'users.json', JSON.stringify({ users }))
    const adGroupPolicyFile = await writeSourceFile(home, 'policy.json', JSON.stringify({ read: ['Operators'], settings: ['Operators'] }))
    const { service } = await mountService({ authMode: 'ad', adBackend: 'mock', adMockFile, adGroupPolicyFile })
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'claim retry' })
    const { id } = await service.addTextDocument({ baseId, title: 'test', content: 'source' })
    const jobId = 'claim-retry'
    await records().remember({ jobId, baseId, path: chunkStorePath, kind: 'reindex', importedBy: 'anna',
      requiresAD: true, plan: { roots: [id], mode: 'full' } })
    const internal = service as unknown as { queueResumePass(): Promise<void>; resumeStore: DirectoryImportResumeStore }
    await internal.queueResumePass()
    const claim = vi.spyOn(internal.resumeStore, 'incrementAttempt').mockRejectedValueOnce(new Error('disk busy'))
    const initial = await service.login('anna', 'user-pw')
    await waitFor(() => !!service.reindexJobStatus(jobId)?.warnings?.some(line => line.includes('job storage')))
    expect(service.processingStatus().waitingForSignIn.jobs).toBe(1)
    await service.logout(initial.token)
    let token!: string
    const notify = vi.spyOn(service, 'notify')
    vi.spyOn(service, 'reindexDocument').mockImplementationOnce(async () => {
      await service.logout(token)
      throw new Error('expired')
    })
    token = (await service.login('anna', 'user-pw')).token
    await waitFor(() => notify.mock.calls.some(call => call[2].includes('Reindex suspended')))
    expect(await records().owned(jobId)).toMatchObject({ attempts: 0, plan: { roots: [id] } })
    await service.login('anna', 'user-pw')
    await waitFor(() => service.reindexJobStatus(jobId)?.imported === 1)
    expect(claim).toHaveBeenCalledTimes(3)
    expect(service.processingStatus().waitingForSignIn.jobs).toBe(0)
  })

  it('prevents reboot replay when cancellation cannot remove a directory checkpoint', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'cancel before restart' })
    const path = join(home, 'saved')
    const jobId = 'cancel-pending'
    await writeSourceFile(path, 'unused.md', 'must never be imported')
    await records().remember({ jobId, kind: 'flat', baseId: base.id, path })
    const checkpoint = (first.service as unknown as { resumeStore: DirectoryImportResumeStore }).resumeStore
    vi.spyOn(checkpoint, 'forget').mockRejectedValueOnce(new Error('disk busy'))
    await expect(first.service.cancelDirectoryImport(jobId)).rejects.toThrow('disk busy')
    expect(first.service.directoryImportStatus(jobId)).toMatchObject({ partial: true, cancelCleanupPending: true })
    await first.fiber.dispose()
    const { service } = await mountService()
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    expect(service.listDocuments(base.id)).toEqual([])
    expect(service.directoryImportStatus(jobId)).toMatchObject({ partial: true, retainResumeRecord: true })
    await service.cancelDirectoryImport(jobId)
    expect(await pendingRecords()).toEqual([])
  })

  it('prevents a racing recovery claim from restoring a cancelled import', async () => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'cancel claim' })
    const source = join(home, 'cancel')
    await writeSourceFile(source, 'note.md', 'must stay unimported')
    const jobId = 'racing-claim'
    await records().remember({ kind: 'flat', baseId: base.id, path: source, jobId })
    const internal = service as unknown as { queueResumePass(): Promise<void>; resumeStore: DirectoryImportResumeStore }
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const increment = internal.resumeStore.incrementAttempt.bind(internal.resumeStore)
    const claim = vi.spyOn(internal.resumeStore, 'incrementAttempt').mockImplementation(async record => {
      await hold
      return increment(record)
    })
    const pending = internal.queueResumePass()
    await waitFor(() => claim.mock.calls.length === 1)
    const cancel = service.cancelDirectoryImport(jobId)
    try { await waitFor(() => service.directoryImportStatus(jobId)?.cancelled === true) }
    finally { release() }
    await Promise.all([pending, cancel])
    expect(await records().list()).toEqual([])
    expect(service.listDocuments(base.id)).toEqual([])
  })

  it('settles a queued cancellation before acknowledging it even while paused', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const { service } = first
    const base = await service.createBase({ name: 'queued cancellation' })
    const internal = service as unknown as { ingestConcurrency(): number
      ingestQueues: Map<string, { pending: unknown[] }>; store: import('../src/knowledge/store.js').Store }
    // Simulate all slots occupied without depending on parser timing.
    vi.spyOn(internal, 'ingestConcurrency').mockReturnValue(0)
    const { id } = await service.addFileDocument({ baseId: base.id, fileName: 'queued.md',
      contentBase64: Buffer.from('cancel before processing').toString('base64') })
    await service.pauseAllProcessing()
    expect(internal.ingestQueues.get(base.id)?.pending).toHaveLength(1)
    expect(await Promise.all([service.cancelProcessing(id), service.cancelProcessing(id)]))
      .toEqual([{ cancelled: true }, { cancelled: true }])
    expect(internal.ingestQueues.get(base.id)?.pending).toHaveLength(0)
    expect(internal.store.getDocument(id)).toMatchObject({ incomplete: false, errorCode: 'interrupted' })
    await first.fiber.dispose()
    const second = await mountService({ integrityScanMinutes: 60 })
    await waitForBootResumePass()
    const { integrity } = second.service as unknown as { integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker }
    await integrity.run()
    expect(integrity.status()).toMatchObject({ deferred: 1, repaired: 0 })
    expect(second.service.listChunks(id)).toHaveLength(0)
    expect((second.service as unknown as typeof internal).store.getDocument(id)?.errorCode).toBe('interrupted')
  })

  it('keeps interrupted files deferred across a sweep when startup repair exceeds the limit', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'Ceiling' })
    const { store } = first.service as unknown as { store: import('../src/knowledge/store.js').Store }
    const ids = [randomUUID(), randomUUID()]
    for (const id of ids) {
      const rawFilePath = await store.raw!.write(base.id, id, '.md', Buffer.from('pending'))
      await store.putDocument({ id, baseId: base.id, sourceType: 'file', title: id + '.md', fileName: id + '.md',
        rawFilePath, charCount: 0, chunkCount: 0, createdAt: Date.now(), incomplete: true })
    }
    await first.fiber.dispose()
    const second = await mountService({ autoRepairMaxDocuments: 1, integrityScanMinutes: 60 })
    await waitForBootResumePass()
    const { integrity } = second.service as unknown as { integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker }
    await integrity.run()
    expect(integrity.status()).toMatchObject({ deferred: 2, repaired: 0 })
    for (const id of ids) expect(second.service.listChunks(id)).toHaveLength(0)
  })

  it('drains paused uploads during shutdown without turning them into settled parser failures', async () => {
    const first = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'queued' })
    const original = first.service.pauseAllProcessing.bind(first.service)
    const internal = first.service as unknown as { enqueueIngest(baseId: string, task: () => Promise<void>): void }
    const enqueue = internal.enqueueIngest.bind(internal)
    vi.spyOn(internal, 'enqueueIngest').mockImplementationOnce((id, task) => {
      void original()
      enqueue(id, task)
    })
    const doc = await first.service.addFileDocument({ baseId: base.id, fileName: 'queued.md', contentBase64: Buffer.from('works on restart').toString('base64') })
    await waitFor(() => first.service.processingStatus().paused)
    await first.fiber.dispose()
    const second = await mountService()
    await waitFor(() => second.service.listChunks(doc.id).length > 0)
    expect(second.service.getDocument(doc.id).rawText).toContain('works on restart')
  })

  it.each([false, true])('restores the importer and charges actual bytes on startup (over limit %s)', async overLimit => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'recovery quota' })
    const store = (first.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    first.service.setUserControls('importer', { storageLimitBytes: overLimit ? 1_000 : 50_000 })
    const id = randomUUID()
    const bytes = Buffer.from('interrupted raw file')
    const rawFilePath = await store.raw!.write(base.id, id, '.md', bytes)
    await store.putDocument({ id, baseId: base.id, sourceType: 'file', title: 'test.md', fileName: 'test.md',
      rawFilePath, importedBy: 'importer', charCount: 0, chunkCount: 0, createdAt: Date.now(), incomplete: true })
    await first.fiber.dispose()
    const second = await mountService()
    const recovered = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => !recovered.getDocument(id)?.incomplete)
    const current = recovered.getDocument(id)
    const quota = await second.service.beginStorageQuota('importer')
    if (overLimit) {
      // Metadata, the quota ledger and the raw directory converge independently.
      await waitFor(async () => quota?.usedBytes === 0 && await recovered.raw!.size(rawFilePath) === null)
      expect(current).toBeUndefined()
      expect(quota?.usedBytes).toBe(0)
      expect(await recovered.raw!.read(rawFilePath)).toBeNull()
    } else {
      expect(current?.importedBy).toBe('importer')
      expect(current?.quotaUserId).toBe('importer')
      expect(current?.quotaChargedBytes).toBeGreaterThan(bytes.length)
      expect(current?.quotaChargedBytes).toBe(quota?.usedBytes)
    }
  })

  it.each([true, false])('retains an interrupted administrator upload above the owner limit (legacy %s)', async legacy => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'administrator upload', config: { ownerId: 'owner' } })
    first.service.setUserControls('owner', { storageLimitBytes: 0 })
    vi.spyOn(first.service as unknown as { queueUploadedDocument(): void }, 'queueUploadedDocument').mockImplementation(() => {})
    const doc = await first.service.addFileDocument({ baseId: base.id, fileName: 'notice.md',
      contentBase64: Buffer.from('Administrator announcement').toString('base64') })
    const store = (first.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const row = store.getDocument(doc.id)!
    expect(row.processingQuotaEnforced).toBe(false)
    if (legacy) await store.putDocument({ ...row, processingQuotaEnforced: undefined })
    await first.fiber.dispose()
    const second = await mountService()
    const recovered = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => !!recovered.getDocument(doc.id)?.chunkCount)
    const live = recovered.getDocument(doc.id)!
    expect(live.rawText).toContain('Administrator announcement')
    expect(live.processingQuotaEnforced).toBeUndefined()
    expect(live.quotaChargedBytes).toBe((await second.service.beginStorageQuota('owner'))?.usedBytes)
  })

  it('finishes a staged URL refresh after restart without refetching the page', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'URL recovery', config: { ownerId: 'owner' } })
    first.service.setUserControls('owner', { storageLimitBytes: 0 })
    let text = 'old snapshot'
    const fetchMock = vi.fn(async () => new Response(text, { headers: { 'content-type': 'text/plain' } }))
    setAddressResolver(async () => [{ address: '93.184.216.34', family: 4 }])
    vi.stubGlobal('fetch', fetchMock)
    try {
      const doc = await first.service.addUrlDocument({ baseId: base.id, url: 'https://example.com/note.md' })
      const { MetadataWriteError } = await import('../src/knowledge/metadata-write.js')
      vi.spyOn(first.service as unknown as { buildChunks(): Promise<unknown> }, 'buildChunks')
        .mockRejectedValueOnce(new MetadataWriteError(new Error('interrupted')))
      text = 'changed snapshot'
      await expect(first.service.refreshUrlDocument(doc.id)).rejects.toThrow(/interrupted/)
      await first.fiber.dispose()
      const second = await mountService()
      const restored = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
      await waitFor(() => restored.getDocument(doc.id)?.incomplete !== true)
      expect(second.service.getDocument(doc.id).rawText).toBe(text)
      expect(Buffer.from((await second.service.getRawFile(doc.id))!.bytes).toString()).toBe(text)
      expect(second.service.listChunks(doc.id)[0].text).toContain(text)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals(); setAddressResolver(undefined) }
  })

  it('keeps duplicate extracted text out of the index on both retry and startup', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const { service } = first
    const { id: baseId } = await service.createBase({ name: 'retry uniqueness' })
    const content = 'same extracted text in note and file'
    await service.addTextDocument({ baseId, title: 'note', content })
    const { id } = await service.addFileDocument({ baseId, fileName: 'copy.txt', contentBase64: Buffer.from(content).toString('base64') })
    await service.waitForIdle()
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const failed = store.getDocument(id)!
    expect(failed.errorCode).toBe('parse_failed')
    await expect(service.reindexDocument(id, { mode: 'reparse' })).rejects.toThrow(/duplicate document/)
    expect(service.listChunks(id)).toHaveLength(0)
    await store.putDocument({ ...failed, errorCode: undefined, embeddingError: undefined, incomplete: true })
    await first.fiber.dispose()
    const second = await mountService()
    const restored = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => restored.getDocument(id)?.incomplete === false)
    expect(restored.getDocument(id)?.errorCode).toBe('parse_failed')
    expect(second.service.listChunks(id)).toHaveLength(0)
  })

  it.each(['missing', 'stale'])('reparses an interrupted upload when its saved artifact is %s', async mode => {
    const first = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await first.service.createBase({ name: 'upload recovery' })
    const { id } = await first.service.addFileDocument({ baseId, fileName: 'demo.txt', contentBase64: Buffer.from('recover this').toString('base64') })
    await waitFor(() => first.service.listChunks(id).length > 0)
    const internal = first.service as unknown as { store: import('../src/knowledge/store.js').Store
      artifacts: { deleteDocument(base: string, id: string): Promise<void> } }
    const doc = internal.store.getDocument(id)!
    await internal.store.putDocument({ ...doc, incomplete: true })
    await internal.store.stageDocumentGeneration(doc, [])
    if (mode === 'missing') await internal.artifacts.deleteDocument(baseId, id)
    await first.fiber.dispose()
    const second = await mountService(mode === 'stale' ? { mineruTier: 'advanced' } : {})
    const restored = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => restored.getDocument(id)?.incomplete !== true)
    const recovered = restored.getDocument(id)!
    expect(recovered.embeddingError).toBeUndefined()
    expect(recovered.processing?.revision).not.toBe(doc.processing!.revision)
    expect(recovered.rawText).toContain('recover this')
  })

  it.each(['upload', 'replacement', 'restore', 'path', 'changed path'])('drains a blocked %s and removes its unpublished copy before closing SQLite', async mode => {
    const { service, fiber } = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'graceful upload' })
    const upload = (content: string) => service.addFileDocument({
      baseId, fileName: 'guide.md', conflict: 'replace', contentBase64: Buffer.from(content).toString('base64'),
    })
    const path = await writeSourceFile(home, 'source.md', 'original path content')
    if (mode === 'changed path') {
      await service.importFromPath(baseId, path)
      await writeSourceFile(home, 'source.md', 'changed path contents now')
    } else if (mode === 'replacement' || mode === 'restore') {
      await upload('original')
      await service.waitForIdle()
    }
    const { store, shutdown } = service as unknown as { store: import('../src/knowledge/store.js').Store; shutdown: AbortController }
    const raw = store.raw!
    const write = raw.write.bind(raw)
    const blocked = latch()
    const release = latch()
    let copy = ''
    vi.spyOn(raw, 'write').mockImplementationOnce(async (...args) => {
      copy = await write(...args)
      blocked.resolve()
      await release.promise
      return copy
    })
    const close = vi.spyOn(store, 'close')
    const result = (mode === 'restore' ? service.restoreBase(baseId, 'copy')
      : mode.endsWith('path') ? service.importFromPath(baseId, path) : upload('new content')).catch(error => error)
    await blocked.promise
    const stopping = fiber.dispose()
    await waitFor(() => shutdown.signal.aborted)
    await new Promise<void>(resolve => setImmediate(resolve))
    const closedEarly = close.mock.calls.length
    release.resolve()
    await stopping
    expect(await result).toMatchObject({ name: 'AbortError' })
    expect(closedEarly).toBe(0)
    expect(close).toHaveBeenCalledOnce()
    expect(await raw.size(copy)).toBeNull()
  })

  it('drains a paused standalone rechunk and resumes the staged source on graceful restart', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await first.service.createBase({ name: 'graceful rechunk' })
    const { id } = await first.service.addFileDocument({
      baseId, fileName: 'guide.md', contentBase64: Buffer.from('saved text for graceful restart').toString('base64'),
    })
    await first.service.waitForIdle()
    const internal = first.service as unknown as {
      store: import('../src/knowledge/store.js').Store
      buildChunks(...args: unknown[]): Promise<unknown>
    }
    const { store } = internal
    const revision = store.getDocument(id)!.processing!.revision
    const build = internal.buildChunks.bind(internal)
    vi.spyOn(internal, 'buildChunks').mockImplementationOnce(async (...args) => {
      const built = await build(...args)
      await first.service.pauseAllProcessing()
      return built
    })
    const closed = store.close.bind(store)
    let stopped = false
    let atClose: unknown
    vi.spyOn(store, 'close').mockImplementation(async () => {
      atClose = { stopped, row: store.getDocument(id), stagedText: store.getStagedDocument(id)?.rawText }
      await closed()
    })
    const done = first.service.reindexDocument(id, { mode: 'rechunk' }).catch(error => { stopped = true; return error })
    await waitFor(() => first.service.processingStatus().paused)
    await first.fiber.dispose()
    expect(await done).toMatchObject({ name: 'AbortError' })
    expect(atClose).toMatchObject({
      stopped: true, row: { incomplete: true, processingRechunk: true }, stagedText: expect.stringContaining('saved text for graceful restart'),
    })
    const second = await mountService({ mineruTier: 'advanced' })
    const restored = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => restored.getDocument(id)?.incomplete !== true)
    expect(restored.getDocument(id)?.processing?.revision).toBe(revision)
    expect(restored.getDocument(id)?.processingRechunk).toBeUndefined()
    expect(restored.getStagedDocument(id)).toBeUndefined()
    expect(second.service.listChunks(id)[0]?.text).toContain('saved text for graceful restart')
  })

  it.each(['buildChunks', 'commitDocumentGeneration'] as const)('preserves upload rechunk mode across a crash at %s and a processor change', async boundary => {
    const first = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await first.service.createBase({ name: 'saved text only' })
    const { id } = await first.service.addFileDocument({ baseId, fileName: 'guide.md', contentBase64: Buffer.from('stored evidence').toString('base64') })
    await first.service.waitForIdle()
    const store = (first.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const revision = store.getDocument(id)?.processing?.revision
    expect(revision).toBeTruthy()
    // The empty candidate and marker now commit together. Simulate a
    // crash immediately afterwards, before the first batch lands.
    const failure = new MetadataWriteError(new Error('disk busy'))
    if (boundary === 'buildChunks') {
      vi.spyOn(first.service as unknown as { buildChunks(): Promise<never> }, boundary).mockRejectedValueOnce(failure)
    } else vi.spyOn(store, boundary).mockRejectedValueOnce(failure)
    await expect(first.service.reindexDocument(id, { mode: 'rechunk' })).rejects.toThrow(/disk busy/)
    expect(store.getDocument(id)).toMatchObject({ incomplete: true, processingRechunk: true })
    await first.fiber.dispose()
    const second = await mountService({ mineruTier: 'advanced' })
    const restored = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => restored.getDocument(id)?.incomplete !== true)
    const row = restored.getDocument(id)!
    expect(row.processing?.revision).toBe(revision)
    expect(row.rawText).toContain('stored evidence')
    expect(row.processingRechunk).toBeUndefined()
    expect(row.embeddingError).toBeUndefined()
  })

  it.each(['empty', 'failed', 'legacy'] as const)('keeps the published %s source after an interrupted retry', async state => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'restore previous', config: { ownerId: 'importer' } })
    first.service.setUserControls('importer', { storageLimitBytes: 10_000_000 })
    const path = await writeSourceFile(join(home, 'retry'), 'prior.md', '---')
    await first.service.importFileFromPath(base.id, path, 'importer')
    const internal = first.service as unknown as {
      store: import('../src/knowledge/store.js').Store
      buildChunks(...args: unknown[]): Promise<unknown>
    }
    const id = first.service.listDocuments(base.id)[0]!.id
    const prior = internal.store.getDocument(id)!
    expect(prior).toMatchObject({ chunkCount: 0, incomplete: false })
    if (state !== 'empty') await internal.store.putDocument({ ...prior, errorCode: 'parse_failed',
      rawText: undefined, processing: undefined, embeddingError: 'old parse failure' })
    await writeFile(path, 'New searchable evidence about a changed policy. '.repeat(150))
    const { MetadataWriteError } = await import('../src/knowledge/metadata-write.js')
    vi.spyOn(internal, 'buildChunks').mockRejectedValueOnce(new MetadataWriteError(new Error('interrupted')))
    const quota = await first.service.beginStorageQuota('importer')
    await expect(first.service.reindexDocument(id, { mode: 'reparse', quota })).rejects.toThrow(/interrupted/)
    const marker = internal.store.getDocument(id)!
    expect(marker).toMatchObject({ incomplete: true, reindexPrior: state === 'legacy' ? 'failed' : state })
    if (state === 'legacy') await internal.store.putDocument({ ...marker, reindexPrior: undefined, errorCode: 'parse_failed' })
    const staged = internal.store.getStagedDocument(id)!
    expect(staged.processing).toBeDefined()
    if (state === 'empty') first.service.setUserControls('importer', { storageLimitBytes: 1024 })
    await first.fiber.dispose()
    await rm(path)
    const second = await mountService()
    const restored = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => !restored.getDocument(id)?.incomplete)
    const live = restored.getDocument(id)!
    expect(live).toBeDefined()
    expect(live.reindexPrior).toBeUndefined()
    expect(live.errorCode).toBeUndefined()
    if (state === 'empty') {
      expect(live).toMatchObject({ incomplete: false, rawFilePath: prior.rawFilePath, rawText: prior.rawText })
      expect(await restored.raw!.read(prior.rawFilePath!)).toBeTruthy()
      expect(await restored.raw!.read(staged.rawFilePath!)).toBeNull()
    } else {
      expect(live.rawText).toContain('New searchable evidence')
      expect(live.chunkCount).toBeGreaterThan(0)
      expect(live.processing?.revision).toBe(staged.processing?.revision)
    }
    expect(restored.getStagedDocument(id)).toBeUndefined()
  })

  it.each(['child', '.'])('retains a partial resumed tree and reports enumeration failure at %s until a later retry succeeds', async failed => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'resumed tree' })
    const path = join(home, 'tree')
    await writeSourceFile(join(path, 'child'), 'one.md', 'embedded text')
    const { sourceId } = await first.service.importDirectoryTree(base.id, path)
    const jobId = 'partial-recovery'
    await records().remember({ jobId, baseId: base.id, kind: 'tree', path, sourceId })
    const internal = first.service as unknown as { queueResumePass(): Promise<void>; sourceEntries(base: string, path: string): Promise<unknown> }
    const read = internal.sourceEntries.bind(internal)
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    vi.spyOn(internal, 'sourceEntries').mockImplementation(async (id, dir) => {
      if (dir !== join(path, failed)) return read(id, dir)
      await hold
      throw new Error('source offline')
    })
    const recovery = internal.queueResumePass()
    try {
      await waitFor(() => first.service.directoryImportStatus(jobId)?.done === false)
      expect(await first.service.pipelineSnapshot(base.id)).toMatchObject({
        scanning: { done: false, total: 0, unit: 'items' }, import: { total: 0, done: false },
      })
    } finally { release(); await recovery }
    expect(await first.service.pipelineSnapshot(base.id)).toMatchObject({ scanning: { done: false, unit: 'items' } })
    expect(first.service.directoryImportStatus(jobId)).toMatchObject({ done: true, partial: true,
      errors: [expect.objectContaining({ file: failed })] })
    const job = first.service.importJobs().find(row => row.jobId === jobId)!
    expect(job.errors).toBe(1)
    expect(job.imported + job.skipped + job.errors).toBe(job.total)
    expect(await records().list()).toMatchObject([{ jobId, attempts: 1 }])
    await first.fiber.dispose()
    const second = await mountService()
    await waitFor(() => second.service.directoryImportStatus(jobId)?.done === true)
    expect(await records().list()).toEqual([])
    expect(second.service.directoryImportStatus(jobId)?.errors).toEqual([])
  })

  it.each(['file', 'text'])('keeps an explicitly cancelled staged %s import stopped on restart', async kind => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'cancel' })
    const { store } = first.service as unknown as { store: import('../src/knowledge/store.js').Store }
    const content = 'Entry about the national park. '.repeat(500)
    let id = ''
    const commit = store.commitDocumentGeneration.bind(store)
    vi.spyOn(store, 'commitDocumentGeneration').mockImplementationOnce(async (doc, chunks, options) => {
      id = doc.id
      expect(chunks.length).toBeGreaterThan(1)
      await store.stageDocumentGeneration(doc, chunks.slice(0, 1))
      expect(await first.service.cancelProcessing(id)).toEqual({ cancelled: true })
      await commit(doc, chunks, options)
    })
    if (kind === 'file') {
      await first.service.addFileDocument({ baseId: base.id, fileName: 'park.md', contentBase64: Buffer.from(content).toString('base64') })
    } else {
      await expect(first.service.addTextDocument({ baseId: base.id, title: 'Park', content })).rejects.toThrow(/aborted/)
    }
    await first.service.waitForIdle()
    expect(store.getDocument(id)).toMatchObject({ incomplete: false, errorCode: 'interrupted', chunkCount: 0 })
    expect(store.getStagedHeader(id)).toBeUndefined()
    await first.fiber.dispose()
    const second = await mountService()
    await waitForBootResumePass()
    const reopened = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    expect(reopened.getDocument(id)).toMatchObject({ incomplete: false, errorCode: 'interrupted', chunkCount: 0 })
    expect((await second.service.reindexDocument(id)).chunkCount).toBeGreaterThan(1)
  })

  it.each(['grow', 'shrink'])('settles a %s reindex after an acknowledgement-only fault', async direction => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'quota acknowledgement', config: { ownerId: 'importer' } })
    first.service.setUserControls('importer', { storageLimitBytes: 10_000_000 })
    const large = 'Previous substantial evidence. '.repeat(700)
    const small = 'Short policy.'
    const path = await writeSourceFile(join(home, 'sources'), 'old.md', direction === 'grow' ? small : large)
    await first.service.importFileFromPath(base.id, path, 'importer')
    const id = first.service.listDocuments(base.id)[0]!.id
    await first.fiber.dispose()
    const { service } = await mountService()
    await waitForBootResumePass()
    const quota = await service.beginStorageQuota('importer')
    const initial = quota!.usedBytes
    const { store } = service as unknown as { store: { chunkDb: import('../src/knowledge/chunkdb.js').ChunkDatabase } }
    const ack = vi.spyOn(store.chunkDb, 'acknowledgeDocumentGeneration').mockImplementationOnce(() => { throw new Error('ack only') })
    await writeFile(path, direction === 'grow' ? large : small)
    const current = await service.reindexDocument(id, { mode: 'reparse' })
    expect(ack).toHaveBeenCalledOnce()
    expect(quota!.usedBytes).toBe(current.quotaChargedBytes)
    expect(quota!.usedBytes > initial).toBe(direction === 'grow')
    await service.deleteDocument(id)
    expect(quota!.usedBytes).toBe(0)
  })

  it('publishes a staged shrinking replacement after restart while the account remains over its new ceiling', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'shrinking recovery', config: { ownerId: 'importer' } })
    first.service.setUserControls('importer', { storageLimitBytes: 10_000_000 })
    const path = await writeSourceFile(join(home, 'sources'), 'old.md', 'Previous substantial evidence. '.repeat(700))
    await first.service.importFileFromPath(base.id, path, 'importer')
    const impl = first.service as unknown as {
      store: import('../src/knowledge/store.js').Store
      extractDocumentText(input: { baseId: string; documentId: string; bytes: Uint8Array; fileName: string; mimeType: string; signal: AbortSignal }): Promise<import('../src/knowledge/document-processing.js').ProcessedFile>
    }
    const id = first.service.listDocuments(base.id)[0]!.id
    const old = impl.store.getDocument(id)!
    const bytes = Buffer.from('Short recovered evidence.')
    const rawFilePath = await impl.store.raw!.write(base.id, randomUUID(), '.md', bytes)
    const next = await impl.extractDocumentText({ baseId: base.id, documentId: id, bytes, fileName: 'old.md', mimeType: 'text/markdown', signal: new AbortController().signal })
    await impl.store.putDocument({ ...old, incomplete: true })
    await impl.store.stageDocumentGeneration({ ...old, processing: next.processing, rawText: next.text, rawFilePath, sourceHash: next.processing.sourceHash }, [])
    first.service.setUserControls('importer', { storageLimitBytes: 1024 })
    await first.fiber.dispose()
    const second = await mountService()
    const recovered = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => recovered.getDocument(id)?.rawFilePath === rawFilePath)
    const live = recovered.getDocument(id)!
    expect(live.rawText).toBe(next.text)
    expect(live.quotaChargedBytes).toBeGreaterThan(1024)
    expect(live.quotaChargedBytes!).toBeLessThan(old.quotaChargedBytes!)
    const ledger = await second.service.beginStorageQuota('importer')
    await waitFor(() => ledger?.usedBytes === live.quotaChargedBytes)
    expect(recovered.getStagedDocumentGeneration(id)).toBeUndefined()
  }, 30_000)

  it.skipIf(process.platform === 'win32')('keeps literal POSIX backslashes distinct from path separators on rescan', async () => {
    const { service } = await mountService()
    const base = await service.createBase({ name: 'two files' })
    const path = join(home, 'literal')
    const nested = await writeSourceFile(join(path, 'sub'), 'name.txt', 'nested contents')
    const scan = async () => {
      const { jobId } = await service.importDirectory({ baseId: base.id, path })
      await waitFor(() => !!service.importJobs().find(job => job.jobId === jobId)?.done)
    }
    await scan()
    const original = service.listDocuments(base.id)[0]!.id
    const literal = await writeSourceFile(path, 'sub\\name.txt', 'literal contents')
    await scan()
    expect(service.getDocument(original)).toMatchObject({ sourcePath: nested, rawText: 'nested contents' })
    const docs = service.listDocuments(base.id).map(doc => service.getDocument(doc.id))
    expect(docs).toHaveLength(2)
    expect(docs).toContainEqual(expect.objectContaining({ sourcePath: literal, rawText: 'literal contents' }))
  })

  it.each(['flat', 'single'])('reuses a changed %s source ID and refuses a zero-byte replacement', async kind => {
    const { service } = await mountService()
    const base = await service.createBase({ name: 'live files' })
    const path = join(home, 'sources')
    const file = await writeSourceFile(path, 'source.md', 'first version')
    await service.importFileFromPath(base.id, file)
    const id = service.listDocuments(base.id)[0]!.id
    const update = async (fails: boolean) => {
      if (kind === 'single') {
        const job = service.importFileFromPath(base.id, file)
        if (fails) await expect(job).rejects.toThrow(/empty/)
        else await expect(job).resolves.toMatchObject({ imported: true })
      } else {
        const { jobId } = await service.importDirectory({ baseId: base.id, path })
        const job = () => service.importJobs().find(job => job.jobId === jobId)!
        await waitFor(() => job().done)
        expect(job().imported).toBe(fails ? 0 : 1)
        expect(job().errors).toBe(fails ? 1 : 0)
      }
    }
    await writeFile(file, 'a newer and longer version')
    await update(false)
    expect(service.listDocuments(base.id)).toHaveLength(1)
    expect(service.getDocument(id).rawText).toContain('newer')
    await writeFile(file, '')
    await update(true)
    expect(service.getDocument(id).rawText).toContain('newer')
    expect(service.listDocuments(base.id)).toHaveLength(1)
  })

  it('recognizes replacements that preserve byte size and modification time', async () => {
    const { service } = await mountService()
    const path = join(home, 'same-stat')
    const file = await writeSourceFile(path, 'one.md', 'version A')
    const { id: baseId } = await service.createBase({ name: 'same metadata' })
    const stamp = new Date(1_700_000_000_000)
    await utimes(file, stamp, stamp)
    await service.importFileFromPath(baseId, file)
    const id = service.listDocuments(baseId)[0]!.id
    await writeFile(file, 'version B')
    await utimes(file, stamp, stamp)
    expect((await service.importFileFromPath(baseId, file)).imported).toBe(true)
    expect(service.getDocument(id).rawText).toContain('version B')
    await writeFile(file, 'version C')
    await utimes(file, stamp, stamp)
    const { jobId } = await service.importDirectory({ baseId, path })
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    expect(service.getDocument(id).rawText).toContain('version C')
  })

  it.each(['full', 'backfill'] as const)('publishes a recovered local root only once for a pending %s plan', async mode => {
    const { service } = await mountService(mode === 'backfill' ? { embeddingProvider: 'openai', embeddingModel: 'fixture' } : {})
    await waitForBootResumePass()
    vi.spyOn(service as unknown as { embedTextsOnce(config: Config, texts: string[]): Promise<number[][]> }, 'embedTextsOnce')
      .mockImplementation(async (_, texts) => texts.map(() => [1, 0]))
    const { id: baseId } = await service.createBase({ name: 'single recovery' })
    const { id } = await service.addFileDocument({ baseId, fileName: 'doc.txt', contentBase64: Buffer.from('saved words').toString('base64') })
    await service.waitForIdle()
    const internal = service as unknown as {
      store: import('../src/knowledge/store.js').Store
      recoverStartupDocuments(ids: string[]): Promise<void>
      queueResumePass(): Promise<void>
    }
    const doc = internal.store.getDocument(id)!
    await internal.store.putDocument({ ...doc, incomplete: true, reindexPrior: 'indexed', processingRechunk: mode === 'backfill' })
    await internal.store.stageDocumentGeneration(doc, [])
    const jobId = 'local-' + mode
    await records().remember({ jobId, baseId, kind: 'reindex', path: chunkStorePath, plan: { mode, roots: [id] } })
    const commit = vi.spyOn(internal.store, 'commitDocumentGeneration')
    await internal.recoverStartupDocuments([id])
    expect(commit).toHaveBeenCalledTimes(1)
    const anchor = service.listChunks(id)[0]!.id
    await internal.queueResumePass()
    expect(service.reindexJobStatus(jobId)).toMatchObject({ imported: 1, done: true, errors: [] })
    expect(commit).toHaveBeenCalledTimes(1)
    expect(service.listChunks(id)[0]!.id).toEqual(anchor)
  })

  it('rejects a staged repoint to duplicate content after restart', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'duplicate repoint' })
    const original = await writeSourceFile(join(home, 'change'), 'a.txt', 'first version')
    const target = await writeSourceFile(join(home, 'change'), 'c.txt', 'duplicate version')
    await first.service.importFileFromPath(base.id, original)
    const id = first.service.listDocuments(base.id)[0]!.id
    await first.service.addTextDocument({ baseId: base.id, title: 'b', content: 'duplicate version' })
    const internal = first.service as unknown as { buildChunks(): Promise<unknown> }
    vi.spyOn(internal, 'buildChunks').mockRejectedValueOnce(new MetadataWriteError(new Error('interrupted')))
    await expect(first.service.setBaseSourcePath(base.id, id, target)).rejects.toThrow(/interrupted/)
    const before = (first.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const stagedPath = before.getStagedDocument(id)!.rawFilePath!
    expect(await before.raw!.read(stagedPath)).toBeTruthy()
    await first.fiber.dispose()
    const second = await mountService()
    await waitForBootResumePass()
    const store = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    expect(store.getDocument(id)).toMatchObject({ sourcePath: original, rawText: 'first version' })
    expect(store.getDocument(id)?.incomplete).toBeFalsy()
    expect(second.service.listChunks(id)[0]?.text).toContain('first version')
    expect(store.getStagedDocumentGeneration(id)).toBeUndefined()
    expect(store.getStagedHeader(id)).toBeUndefined()
    expect(store.getDocument(id)?.reindexPrior).toBeUndefined()
    expect(store.getDocument(id)?.errorCode).toBeUndefined()
    expect(store.getDocument(id)?.embeddingError).toBeUndefined()
    expect(await store.raw!.read(stagedPath)).toBeNull()
    expect(await store.raw!.read(store.getDocument(id)!.rawFilePath!)).toBeTruthy()
    await expect(second.service.setBaseSourcePath(base.id, id, target)).rejects.toThrow(/duplicate document/)
  })

  it.each([
    { move: false, table: 'document_generation_commit', interruptAgain: true },
    { move: true, table: 'document_generation_commit' },
    { move: false, table: 'document_generation_commit' },
    { move: true, table: 'document_generation_chunk' },
    { move: false, table: 'document_generation_chunk' },
  ])('recovers staged identity, bytes and charge after SQLite rejects $table (move $move, retry $interruptAgain)', async ({ move, table, interruptAgain }) => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'staged source' })
    const store = (first.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    first.service.setUserControls('importer', { storageLimitBytes: 80_000 })
    const file = await writeSourceFile(join(home, 'change'), 'source.md', 'first version')
    await first.service.importFileFromPath(base.id, file, 'importer')
    const id = first.service.listDocuments(base.id)[0]!.id
    const bytes = Buffer.from('the replacement has different bytes')
    const target = move ? await writeSourceFile(join(home, 'restricted'), 'new.txt', 'initial') : file
    await writeFile(target, bytes)
    const mtime = Math.floor((await stat(target)).mtimeMs)
    const previous = store.getDocument(id)!
    const { DatabaseSync } = await import('node:sqlite')
    const disk = new DatabaseSync(chunkStorePath)
    try {
      disk.exec(`CREATE TRIGGER interrupt_write BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'disk busy'); END`)
      await expect(move ? first.service.setBaseSourcePath(base.id, id, target)
        : first.service.importFileFromPath(base.id, file, 'importer')).rejects.toMatchObject({
          name: 'MetadataWriteError', cause: { code: 'ERR_SQLITE_ERROR', message: expect.stringContaining('disk busy') },
        })
      disk.exec('DROP TRIGGER interrupt_write')
    } finally { disk.close() }
    const staged = store.getStagedDocument(id)!
    expect(staged.sourcePath).toBe(await realpath(target))
    expect(await store.raw!.read(staged.rawFilePath!)).toEqual(bytes)
    expect(store.getDocument(id)).toMatchObject({ incomplete: true, rawText: 'first version',
      rawFilePath: previous.rawFilePath, quotaChargedBytes: previous.quotaChargedBytes })
    expect(first.service.listChunks(id)[0]?.text).toContain('first version')
    const targetPath = await realpath(target)
    if (interruptAgain) {
      await store.raw!.delete(staged.rawFilePath!)
      const retry = new DatabaseSync(chunkStorePath)
      try {
        retry.exec(`CREATE TRIGGER fail_again BEFORE INSERT ON document_generation_commit BEGIN SELECT RAISE(ABORT, 'disk busy'); END`)
        await (first.service as unknown as { resumeInterruptedDocuments(ids: string[]): Promise<void> }).resumeInterruptedDocuments([id])
      } finally { retry.exec('DROP TRIGGER fail_again'); retry.close() }
      const checkpoint = store.getStagedDocument(id)!
      expect(checkpoint.rawFilePath).not.toBe(staged.rawFilePath)
      expect(await store.raw!.read(checkpoint.rawFilePath!)).toEqual(bytes)
      expect(store.getDocument(id)?.rawText).toBe('first version')
      await rm(target)
    }
    await first.fiber.dispose()
    const second = await mountService()
    const recovered = (second.service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await waitFor(() => !recovered.getDocument(id)?.incomplete)
    const row = recovered.getDocument(id)!
    expect(row).toMatchObject({ importedBy: 'importer', quotaUserId: 'importer', fileSize: bytes.length, fileMtime: mtime,
      sourceHash: createHash('sha256').update(bytes).digest('hex') })
    expect(row.sourcePath).toBe(targetPath)
    expect(row.fileName).toBe(basename(target))
    if (move) expect(row.mimeType).toBeUndefined()
    expect(row.rawText).toContain('replacement')
    expect(await recovered.raw!.read(row.rawFilePath!)).toEqual(bytes)
    expect(row.quotaChargedBytes).toBe((await second.service.beginStorageQuota('importer'))?.usedBytes)
  })

  it('checks AD resume eligibility before probing sources and counts a missing mount', async () => {
    const source = join(home, 'signed-out')
    await writeSourceFile(source, 'first.md', 'never imported')
    const users = { anna: { password: 'user-pw', groups: ['Sync'], paths: ['Engineering', 'Engineering/**'] } }
    const adMockFile = await writeSourceFile(home, 'users.json', JSON.stringify({ users }))
    const adGroupPolicyFile = await writeSourceFile(home, 'policy.json', JSON.stringify({ sync: ['Sync'] }))
    const { service } = await mountService({ authMode: 'ad', adBackend: 'mock', adMockFile, adGroupPolicyFile })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'share', config: {
      smb: { server: 'server.example', share: 'data', prefix: 'Engineering', localRoot: source, verifyFiles: true },
    } })
    const { user } = await service.login('anna', 'user-pw')
    const disabled = await service.createBase({ name: 'disabled', config: { resumeInterruptedOnStartup: false } })
    const save = (jobId: string, baseId: string, attempts = 0) => records().remember({
      jobId, baseId, kind: 'flat', path: join(source, 'offline'), importedBy: user.id, attempts,
    })
    await save('disabled', disabled.id)
    await save('deleted', 'deleted')
    await save('exhausted', base.id, MAX_RESUME_ATTEMPTS)
    await save('eligible', base.id)
    await save('last-attempt', base.id, MAX_RESUME_ATTEMPTS - 1)
    const internal = service as unknown as { queueResumePass(): Promise<void> }
    const check = vi.spyOn(service, 'authorizedImportPath')
    await internal.queueResumePass()
    expect(check).toHaveBeenCalledTimes(2)
    expect(Object.fromEntries((await records().list()).map(record => [record.jobId, record.attempts])))
      .toEqual({ disabled: 0, exhausted: MAX_RESUME_ATTEMPTS, eligible: 1, 'last-attempt': MAX_RESUME_ATTEMPTS })
    expect(service.processingStatus().waitingForSignIn.jobs).toBe(0)
    expect(service.directoryImportStatus('eligible')).toMatchObject({ done: true, partial: true, suspended: false })
    for (const id of ['last-attempt', 'exhausted']) {
      expect(service.directoryImportStatus(id)).toMatchObject({
        done: true, partial: true, suspended: false, errors: [{ error: expect.stringContaining('retries exhausted') }],
      })
    }
    await writeSourceFile(join(source, 'offline'), 'new.md', 'new file')
    await service.login('anna', 'user-pw')
    await service.waitForIdle()
    expect(check).toHaveBeenCalledTimes(2)
    expect(service.directoryImportStatus('last-attempt')?.errors[0]?.error).toContain('retries exhausted')
    await service.cancelDirectoryImport('last-attempt')
    expect((await records().list()).some(row => row.jobId === 'last-attempt')).toBe(false)
  })

  it('shows an exhausted flat import when a nested directory cannot be enumerated', async () => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'nested offline' })
    const source = join(home, 'root')
    await writeSourceFile(join(source, 'offline'), 'a.md', 'unavailable')
    const path = await realpath(source)
    const jobId = randomUUID()
    await records().remember({ jobId, baseId, kind: 'flat', path, attempts: MAX_RESUME_ATTEMPTS - 1 })
    const internal = service as unknown as {
      queueResumePass(): Promise<void>
      sourceEntries(base: string, path: string): Promise<unknown>
    }
    const list = internal.sourceEntries.bind(internal)
    vi.spyOn(internal, 'sourceEntries').mockImplementation(async (id, dir) => {
      if (dir === join(path, 'offline')) throw new Error('directory unavailable')
      return list(id, dir)
    })
    await internal.queueResumePass()
    expect(service.directoryImportStatus(jobId)).toMatchObject({
      done: true, partial: true, errors: [{ error: expect.stringContaining('retries exhausted') }],
    })
    expect((await records().list())[0]?.attempts).toBe(MAX_RESUME_ATTEMPTS)
    await service.cancelDirectoryImport(jobId)
    expect(await pendingRecords()).toEqual([])
  })

  it('cancels an AD resume before the original operator signs back in', async () => {
    const source = join(home, 'signed-out')
    await writeSourceFile(source, 'first.md', 'never imported')
    const users = { anna: { password: 'user-pw', groups: ['Sync'], paths: ['Engineering', 'Engineering/**'] } }
    const adMockFile = await writeSourceFile(home, 'users.json', JSON.stringify({ users }))
    const adGroupPolicyFile = await writeSourceFile(home, 'policy.json', JSON.stringify({ sync: ['Sync'] }))
    const { service } = await mountService({ authMode: 'ad', adBackend: 'mock', adMockFile, adGroupPolicyFile })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'share', config: {
      smb: { server: 'server.example', share: 'data', prefix: 'Engineering', localRoot: source, verifyFiles: true },
    } })
    const { user, token } = await service.login('anna', 'user-pw')
    await service.logout(token)
    const jobId = 'waiting-for-ad'
    await records().remember({ jobId, kind: 'flat', baseId: base.id, path: source, importedBy: user.id })
    const internal = service as unknown as { queueResumePass(): Promise<void>; waitingForSignIn: Map<string, { account: string }> }
    await internal.queueResumePass()
    expect(internal.waitingForSignIn.get(jobId)?.account).toBe(user.id)
    expect(service.directoryImportStatus(jobId)).toMatchObject({ done: true, suspended: true })
    expect(service.reindexJobStatus(jobId)).toBeUndefined()
    await service.cancelDirectoryImport(jobId)
    expect(service.directoryImportStatus(jobId)).toMatchObject({ cancelled: true, suspended: false })
    await service.login('anna', 'user-pw')
    await service.waitForIdle()
    expect(await records().list()).toEqual([])
    expect(service.listDocuments(base.id)).toEqual([])
  })

  it.each(['tree', 'flat'].flatMap(kind => [true, false].map(resumeInterruptedOnStartup => ({ kind, resumeInterruptedOnStartup }))))(
    'defers $kind SMB work until the original account returns (startup recovery $resumeInterruptedOnStartup)',
    async ({ kind, resumeInterruptedOnStartup }) => {
    const source = join(home, 'share')
    await writeSourceFile(source, 'first.md', 'first article')
    await writeSourceFile(source, 'second.md', 'second article')
    const users = { anna: { password: 'user-pw', groups: ['Sync'], paths: ['Engineering', 'Engineering/**'] },
      ben: { password: 'user-pw', groups: ['Sync'], paths: ['Engineering', 'Engineering/**'] } }
    const adMockFile = await writeSourceFile(home, 'users.json', JSON.stringify({ users }))
    const adGroupPolicyFile = await writeSourceFile(home, 'policy.json', JSON.stringify({ sync: ['Sync'] }))
    const { service } = await mountService({ authMode: 'ad', adBackend: 'mock', adMockFile, adGroupPolicyFile, importConcurrency: 1 })
    await waitForBootResumePass()
    await service.setConfig({ resumeInterruptedOnStartup })
    const base = await service.createBase({ name: 'share', config: {
      smb: { server: 'server.example', share: 'data', prefix: 'Engineering', localRoot: source, verifyFiles: true },
    } })
    const { user, token } = await service.login('anna', 'user-pw')
    const notify = vi.spyOn(service, 'notify')
    const internal = service as unknown as { importSnapshot(baseId: string, path: string): Promise<unknown> }
    const snapshot = internal.importSnapshot.bind(service)
    vi.spyOn(internal, 'importSnapshot').mockImplementationOnce(async (id, path) => {
      await service.logout(token)
      return snapshot(id, path)
    })
    if (kind === 'tree') {
      await expect(service.withSourceAccess(user, () => service.importDirectoryTree(base.id, source, undefined, user.id))).rejects.toMatchObject({ status: 401 })
    } else {
      const { jobId } = await service.withSourceAccess(user, () => service.importDirectory({ baseId: base.id, path: source, importedBy: user.id }))
      await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
      expect(service.directoryImportStatus(jobId)).toMatchObject({ partial: true, suspended: true, unprocessed: 1 })
      expect(notify).toHaveBeenCalledWith(user.id, 'import', 'Import suspended · share', expect.stringContaining('2 pending'), base.id)
      expect(notify.mock.calls.some(call => call[2].includes('Import finished'))).toBe(false)
    }
    const [saved] = await records().list()
    expect(saved.importedBy).toBe(user.id)
    if (kind === 'tree') expect(service.directoryImportStatus(saved.jobId)).toMatchObject({
      recursiveTree: true, sourceId: saved.sourceId, startedAt: saved.startedAt, suspended: true,
    })
    await service.login('ben', 'user-pw')
    await service.waitForIdle()
    expect(service.listDocuments(base.id).filter(doc => doc.sourceType === 'file')).toHaveLength(0)
    // The recovery claim is durable before enumeration or tree preparation.
    // Interrupt that gap before any file worker can handle the suspension.
    const stage = kind === 'flat' ? 'sourceEntries' : 'prepareDirectoryImport'
    const preparation = service as unknown as Record<typeof stage, () => Promise<unknown>>
    let preparing!: { token: string }
    const interrupted = vi.spyOn(preparation, stage).mockImplementationOnce(async () => {
      await service.logout(preparing.token)
      throw new DOMException('Session ended', 'AbortError')
    })
    preparing = await service.login('anna', 'user-pw')
    await waitFor(() => interrupted.mock.calls.length > 0 && service.processingStatus().waitingForSignIn.jobs === 1)
    interrupted.mockRestore()
    expect(await records().owned(saved.jobId)).toMatchObject({ attempts: 0 })
    expect(service.directoryImportStatus(saved.jobId)?.suspended).toBe(true)
    for (let i = 0; i < MAX_RESUME_ATTEMPTS; ++i) {
      notify.mockClear()
      let signedIn!: { token: string }
      vi.spyOn(internal, 'importSnapshot').mockImplementationOnce(async (id, path) => {
        await service.logout(signedIn.token)
        return snapshot(id, path)
      })
      signedIn = await service.login('anna', 'user-pw')
      await waitFor(() => notify.mock.calls.some(call => call[2] === 'Import suspended · share'))
      expect(notify).toHaveBeenCalledWith(user.id, 'import', 'Import suspended · share', expect.stringContaining('Sign in again'), base.id)
      expect(service.directoryImportStatus(saved.jobId)).toMatchObject({ suspended: true, recursiveTree: kind === 'tree' })
      expect(await records().owned(saved.jobId)).toMatchObject({ attempts: 0 })
    }
    await service.login('anna', 'user-pw')
    await waitFor(async () => (await records().list()).length === 0)
    expect(service.listDocuments(base.id).filter(doc => doc.sourceType === 'file')).toHaveLength(2)
    expect(service.processingStatus().waitingForSignIn.jobs).toBe(0)
    if (kind === 'flat') await waitFor(() => notify.mock.calls.some(call => call[2] === 'Import finished · share'))
  })

  it('retains a resumed flat job after a transient failure on a never-imported file', async () => {
    const source = join(home, 'flat-source')
    await writeSourceFile(source, 'new.md', 'Previously untracked content')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'flat' })
    const jobId = randomUUID()
    await records().remember({ jobId, kind: 'flat', baseId: base.id, path: await realpath(source) })
    const internal = first.service as unknown as { queueResumePass(): Promise<void>; ingestPathFile(): Promise<unknown> }
    vi.spyOn(internal, 'ingestPathFile').mockRejectedValueOnce(new Error('temporary storage error'))
    await internal.queueResumePass()
    await first.service.waitForIdle()
    expect(first.service.directoryImportStatus(jobId)).toMatchObject({ partial: true, done: true })
    expect(await records().list()).toMatchObject([{ jobId, attempts: 1 }])
    await first.fiber.dispose()
    const second = await mountService()
    await waitFor(() => second.service.directoryImportStatus(jobId)?.done === true)
    expect(second.service.listDocuments(base.id).map(doc => doc.fileName)).toEqual(['new.md'])
    expect(await records().list()).toEqual([])
  })

  it('enforces the leaf payer ceiling during explicit directory reparse', async () => {
    const source = join(home, 'reparse-limit')
    const file = await writeSourceFile(source, 'a.md', 'small original')
    const { service } = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'directory quota' })
    const { sourceId } = await service.importDirectoryTree(baseId, source, undefined, 'payer')
    const leaf = service.listDocuments(baseId).find(doc => doc.sourceType === 'file')!
    service.setUserControls('payer', { storageLimitBytes: 1024 })
    await writeFile(file, 'much larger '.repeat(1000))
    await expect(service.reindexDocument(sourceId, { mode: 'reparse' })).rejects.toThrow(/quota|limit|配额|容量/i)
    expect(service.getDocument(leaf.id).rawText).toContain('small original')
    await service.reindexDocument(leaf.id, { mode: 'reparse' })
    expect(service.getDocument(leaf.id).rawText).toContain('much larger')
  })

  it.each(['flat', 'tree'])('protects a running %s import when a mount is replaced during pause', async kind => {
    const source = join(home, 'active-mount')
    for (const name of ['a.md', 'b.md']) await writeSourceFile(source, name, 'original volume ' + name)
    const { service } = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'active mount' })
    const internals = service as unknown as { ingestPathFile(...args: unknown[]): Promise<unknown> }
    const ingest = internals.ingestPathFile.bind(internals)
    vi.spyOn(internals, 'ingestPathFile').mockImplementationOnce(async (...args) => {
      const first = await ingest(...args)
      await service.pauseAllProcessing()
      await rename(source, source + '-original')
      for (const name of ['a.md', 'b.md']) await writeSourceFile(source, name, 'replacement volume ' + name)
      await service.resumeAllProcessing()
      return first
    })
    const result = kind === 'tree' ? await service.importDirectoryTree(baseId, source) : await service.importDirectory({ baseId, path: source })
    expect(result.jobId).toBeTruthy()
    const jobId = result.jobId!
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    const files = service.listDocuments(baseId).filter(doc => doc.sourceType === 'file')
    expect(files).toHaveLength(1)
    expect(service.getDocument(files[0]!.id).rawText).toContain('original volume')
    expect(service.directoryImportStatus(jobId)).toMatchObject({ partial: true, retainResumeRecord: true })
    expect(await records().owned(jobId)).toMatchObject({ baseId, kind })
    await service.cancelDirectoryImport(jobId)
    expect(await records().owned(jobId)).toBeUndefined()
  })

  it.each([true, false])('retains a flat job across a replaced mountpoint (empty: %s)', async empty => {
    const source = join(home, 'mountpoint')
    await writeSourceFile(source, 'a.md', 'original volume')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'mountpoint' })
    vi.spyOn(first.service as unknown as { runDirectoryImport(): Promise<void> }, 'runDirectoryImport').mockResolvedValue()
    const { jobId } = await first.service.importDirectory({ baseId: base.id, path: source })
    const saved = await records().owned(jobId)
    expect(saved?.directoryIdentity).toMatch(/^[a-f0-9]{64}$/)
    await first.fiber.dispose()
    await rename(source, source + '-offline')
    await mkdir(source)
    if (!empty) await writeSourceFile(source, 'a.md', 'other volume')
    const second = await mountService()
    await waitFor(() => second.service.directoryImportStatus(jobId)?.done === true)
    expect(second.service.listDocuments(base.id)).toEqual([])
    expect(await records().owned(jobId)).toMatchObject({ attempts: 1, directoryIdentity: saved!.directoryIdentity })
    await second.fiber.dispose()
    await rm(source, { recursive: true })
    await rename(source + '-offline', source)
    const third = await mountService()
    await waitFor(() => third.service.listDocuments(base.id).length === 1)
    await waitFor(async () => !await records().owned(jobId))
    expect(third.service.getDocument(third.service.listDocuments(base.id)[0]!.id).rawText).toBe('original volume')
  })

  it.each(['note.md', 'Duplicate document.md', 'Already contains identical content.md'])('retains a changed path during concurrent rechunk (%s)', async name => {
    const source = join(home, 'busy')
    const file = await writeSourceFile(source, name, 'previous text')
    const { service, fiber } = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'busy tracked file' })
    await service.importFileFromPath(baseId, file)
    const id = service.listDocuments(baseId)[0]!.id
    await writeFile(file, 'new live text')
    const jobId = 'busy-resume'
    await records().remember({ kind: 'flat', path: source, baseId, jobId })
    const internal = service as unknown as { queueResumePass(): Promise<void>; buildChunks(...args: unknown[]): Promise<unknown> }
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const build = internal.buildChunks.bind(internal)
    const spy = vi.spyOn(internal, 'buildChunks').mockImplementationOnce(async (...args) => {
      await blocked
      return build(...args)
    })
    const pending = service.reindexDocument(id, { mode: 'rechunk' })
    try {
      await waitFor(() => spy.mock.calls.length === 1)
      await internal.queueResumePass()
      expect(service.directoryImportStatus(jobId)).toMatchObject({ partial: true, skipped: 0, failed: 1 })
      expect(await records().owned(jobId)).toBeDefined()
    } finally { release(); await pending }
    await fiber.dispose()
    const second = await mountService()
    await waitFor(() => second.service.getDocument(id).rawText === 'new live text')
    await waitFor(async () => !await records().owned(jobId))
  })

  it('resumes a flat import through a fresh service mount and removes its record', async () => {
    const source = join(home, 'flat-source')
    await writeSourceFile(source, 'a.md', '# A\n\nfirst article')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'flat' })
    const jobId = randomUUID()
    await records().remember({
      jobId,
      kind: 'flat',
      baseId: base.id,
      path: await realpath(source),
      importedBy: 'dave',
    })
    expect((await records().list()).find(record => record.jobId === jobId)?.importedBy).toBe('dave')
    if (process.platform !== 'win32') {
      const info = await stat(join(recordsDirectory(), `${jobId}.json`))
      expect(info.mode & 0o777).toBe(0o600)
    }
    await first.fiber.dispose()

    expect(await pendingRecords()).toContain(`${jobId}.json`)
    const second = await mountService()
    await waitFor(() => second.service.listDocuments(base.id).some(doc => doc.title === 'a.md'))
    await waitFor(async () => !(await pendingRecords()).includes(`${jobId}.json`))
    expect(second.service.listDocuments(base.id).map(doc => doc.title).sort()).toEqual(['a.md'])
    // The persisted importer survives the restart and lands on the stored row
    // (the panel summary/detail shapes omit this internal attribution field).
    const resumed = second.service.listDocuments(base.id)[0]!
    const stored = (second.service as unknown as { store: { getDocument(id: string): KnowledgeDocument | undefined } }).store.getDocument(resumed.id)
    expect(stored?.importedBy).toBe('dave')
  }, 30_000)

  it.skipIf(process.platform === 'win32')('never follows a replaced flat root across restart', async () => {
    const source = join(home, 'interrupted')
    const outside = join(home, 'other')
    await mkdir(source)
    await writeSourceFile(outside, 'private.md', 'outside')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'replaced' })
    await records().remember({ jobId: randomUUID(), kind: 'flat', baseId: base.id, path: await realpath(source) })
    await first.fiber.dispose()
    await rm(source, { recursive: true })
    await symlink(outside, source)
    const second = await mountService()
    await waitFor(async () => (await pendingRecords()).length === 0)
    expect(second.service.listDocuments(base.id)).toEqual([])
  })

  it('resumes a tree import through a fresh service mount using the persisted source id', async () => {
    const source = join(home, 'tree-source')
    await writeSourceFile(source, 'a.md', '# A\n\nfirst article')
    await writeSourceFile(source, 'b.md', '# B\n\nsecond article')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'tree' })
    const canonical = await realpath(source)
    const root = await first.service.createDirectory(base.id, basename(source))
    await first.service.setBaseSourcePath(base.id, root.id, canonical)
    const jobId = randomUUID()
    await records().remember({
      jobId,
      kind: 'tree',
      baseId: base.id,
      path: canonical,
      sourceId: root.id,
    })
    await first.fiber.dispose()

    const second = await mountService()
    await waitFor(() => second.service.listDocuments(base.id).filter(doc => doc.sourceType === 'file').length === 2)
    await waitFor(async () => !(await pendingRecords()).includes(`${jobId}.json`))
    await waitFor(() => second.service.notifications('public').some(n => n.title === 'Import finished · tree'))
    expect(second.service.notifications('public').filter(n => n.title === 'Import finished · tree')).toHaveLength(1)
    const documents = second.service.listDocuments(base.id)
    expect(documents.filter(doc => doc.sourceType === 'file').map(doc => doc.title).sort()).toEqual(['a.md', 'b.md'])
    expect(documents.filter(doc => doc.sourceType === 'directory')).toHaveLength(1)
    expect(documents.find(doc => doc.sourceType === 'directory')?.sourcePath).toBe(canonical)
  }, 30_000)

  it('keeps the record when resume is disabled and ignores the repair ceiling', async () => {
    const source = join(home, 'gated-source')
    await writeSourceFile(source, 'a.md', '# A')
    await writeSourceFile(source, 'b.md', '# B')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'gated' })
    const disabledJob = randomUUID()
    await records().remember({ jobId: disabledJob, kind: 'flat', baseId: base.id, path: await realpath(source) })
    await first.fiber.dispose()

    const disabled = await mountService({ resumeInterruptedOnStartup: false })
    await new Promise(resolve => setTimeout(resolve, 1_000))
    expect(disabled.service.listDocuments(base.id)).toHaveLength(0)
    expect(await pendingRecords()).toContain(`${disabledJob}.json`)
    await disabled.fiber.dispose()

    // autoRepairMaxDocuments bounds chunkless document repair, not the size of
    // an interrupted import. Two files must still resume with a ceiling of one.
    const capped = await mountService({ autoRepairMaxDocuments: 1 })
    await waitFor(async () => !(await pendingRecords()).includes(`${disabledJob}.json`))
    expect(capped.service.listDocuments(base.id).filter(doc => doc.sourceType === 'file')).toHaveLength(2)
  })

  it('keeps and counts a record when the source path is temporarily unavailable', async () => {
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'unmounted' })
    const jobId = randomUUID()
    await records().remember({
      jobId,
      kind: 'flat',
      baseId: base.id,
      path: join(home, 'source-that-is-not-mounted'),
    })
    await first.fiber.dispose()

    const second = await mountService()
    await waitFor(async () => await recordAttempts(jobId) === 1)
    expect(second.service.listDocuments(base.id)).toHaveLength(0)
    expect(await pendingRecords()).toContain(`${jobId}.json`)
  }, 15_000)

  it('does not retry a record whose attempt budget is exhausted', async () => {
    const source = join(home, 'exhausted-source')
    await writeSourceFile(source, 'a.md', '# A')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'exhausted' })
    const jobId = randomUUID()
    await records().remember({
      jobId,
      kind: 'flat',
      baseId: base.id,
      path: await realpath(source),
      attempts: MAX_RESUME_ATTEMPTS,
    })
    await first.fiber.dispose()

    const second = await mountService()
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(second.service.listDocuments(base.id)).toHaveLength(0)
    expect(await pendingRecords()).toContain(`${jobId}.json`)
  }, 15_000)

  it('drops a deleted-base record but quarantines corrupt JSON and removes stale temp files', async () => {
    const source = join(home, 'orphan-source')
    await writeSourceFile(source, 'a.md', '# A')
    const deletedJob = randomUUID()
    await records().remember({
      jobId: deletedJob,
      kind: 'flat',
      baseId: 'base-that-was-deleted',
      path: await realpath(source),
    })
    const broken = join(recordsDirectory(), 'broken.json')
    await writeFile(broken, '{"jobId":')
    const staleTemp = join(recordsDirectory(), 'stale.tmp')
    await writeFile(staleTemp, 'partial')
    const old = new Date(Date.now() - 20 * 60_000)
    await utimes(staleTemp, old, old)

    const { service } = await mountService()
    expect(service.listBases()).toHaveLength(0)
    await waitFor(async () => {
      const names = await pendingRecords()
      return !names.includes(`${deletedJob}.json`) && !names.includes('broken.json')
    })
    const names = await readdir(recordsDirectory())
    expect(names.some(name => name.startsWith('broken.json.corrupt-'))).toBe(true)
    expect(names).not.toContain('stale.tmp')
    expect(existsSync(join(recordsDirectory(), `${deletedJob}.json`))).toBe(false)
  })

  it('leaves another store record untouched', async () => {
    const source = join(home, 'foreign-source')
    await writeSourceFile(source, 'a.md', '# A')
    const foreign = new DirectoryImportResumeStore(
      { home: resolve(home), chunkStorePath: resolve(join(home, 'another-store.sqlite')) },
      () => undefined,
    )
    const jobId = randomUUID()
    await foreign.remember({ jobId, kind: 'flat', baseId: 'foreign-base', path: await realpath(source) })

    const { service } = await mountService()
    await new Promise(resolve => setTimeout(resolve, 500))
    expect(service.listBases()).toHaveLength(0)
    expect(await pendingRecords()).toContain(`${jobId}.json`)
  }, 15_000)

  it('retains unclaimed flat files when a same-base deletion interrupts a parked recovery', async () => {
    const { service } = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'yield' })
    const unrelated = await service.addTextDocument({ baseId: base.id, title: 'other', content: 'unrelated text' })
    const source = join(home, 'yield-source')
    await writeSourceFile(source, 'first.md', 'first file')
    await writeSourceFile(source, 'second.md', 'second file')
    const jobId = 'yield-flat'
    await records().remember({ kind: 'flat', jobId, baseId: base.id, path: source })
    const internal = service as unknown as {
      queueResumePass(): Promise<void>
      rememberResumeJob(input: unknown): Promise<void>
    }
    const remember = internal.rememberResumeJob.bind(service)
    vi.spyOn(internal, 'rememberResumeJob').mockImplementationOnce(async input => {
      await remember(input)
      await service.pauseAllProcessing()
    })
    const pending = internal.queueResumePass()
    try {
      await waitFor(() => service.directoryImportStatus(jobId)?.total === 2)
      await service.deleteDocument(unrelated.id)
      await pending
      expect(service.directoryImportStatus(jobId)).toMatchObject({
        done: true, partial: true, cancelled: false, imported: 0, unprocessed: 2,
      })
      expect(await pendingRecords()).toContain(`${jobId}.json`)
    } finally { await service.resumeAllProcessing() }
    await internal.queueResumePass()
    expect(service.listDocuments(base.id)).toHaveLength(2)
    expect(await pendingRecords()).not.toContain(`${jobId}.json`)
  })

  it.each(['flat', 'scan', 'tree', 'reindex'] as const)('preserves the last retry across a graceful stop during %s recovery', async phase => {
    const first = await mountService()
    const { id: baseId } = await first.service.createBase({ name: 'planned restart' })
    const source = join(home, 'planned')
    await writeSourceFile(source, 'one.md', 'unfinished work')
    const path = await realpath(source)
    const jobId = randomUUID()
    const saved = { jobId, baseId, path, attempts: MAX_RESUME_ATTEMPTS - 1 }
    if (phase === 'tree') {
      const root = await first.service.createDirectory(baseId, basename(path))
      await first.service.setBaseSourcePath(baseId, root.id, path)
      await first.fiber.dispose()
      await records().remember({ ...saved, kind: 'tree', sourceId: root.id })
    } else if (phase === 'reindex') {
      const { id } = await first.service.addTextDocument({ baseId, title: 'one', content: 'unfinished work' })
      await first.fiber.dispose()
      await records().remember({ ...saved, kind: 'reindex', path: chunkStorePath, plan: { roots: [id], mode: 'full' } })
    } else {
      await first.fiber.dispose()
      await records().remember({ ...saved, kind: 'flat' })
    }

    const method = phase === 'scan' ? 'sourceEntries' : phase === 'reindex' ? 'continueReindex' : 'ingestPathFile'
    const prototype = KnowledgeService.prototype as unknown as Record<typeof method, () => Promise<unknown>>
    const blocked = vi.spyOn(prototype, method).mockImplementationOnce(async function (this: KnowledgeService) {
      await new Promise<void>(resolve => this.serviceSignal.addEventListener('abort', () => resolve(), { once: true }))
      if (phase === 'scan') return [] // The next checkpoint observes shutdown.
      this.serviceSignal.throwIfAborted()
    })
    try {
      const running = await mountService({ importConcurrency: 1 })
      await waitFor(() => blocked.mock.calls.length > 0)
      // A hard stop here must still consume the attempt.
      expect(await recordAttempts(jobId)).toBe(MAX_RESUME_ATTEMPTS)
      await running.fiber.dispose()
      expect(await recordAttempts(jobId)).toBe(MAX_RESUME_ATTEMPTS - 1)
    } finally { blocked.mockRestore() }

    const { service } = await mountService()
    const status = () => phase === 'reindex' ? service.reindexJobStatus(jobId) : service.directoryImportStatus(jobId)
    await waitFor(() => status()?.done === true)
    expect(status()).toMatchObject({ errors: [], imported: 1 })
    expect(await pendingRecords()).toEqual([])
  })

  it.each(['flat', 'tree'] as const)('keeps a failed file charged when shutdown interrupts the rest of a recovered %s import', async kind => {
    const first = await mountService()
    const { id: baseId } = await first.service.createBase({ name: 'failed recovery' })
    const path = join(home, 'failed')
    await writeSourceFile(path, 'one.md', 'first')
    await writeSourceFile(path, 'two.md', 'second')
    const root = kind === 'tree' ? await first.service.createDirectory(baseId, basename(path)) : undefined
    if (root) await first.service.setBaseSourcePath(baseId, root.id, await realpath(path))
    await first.fiber.dispose()
    const jobId = randomUUID()
    await records().remember({ jobId, baseId, kind, sourceId: root?.id, path: await realpath(path), attempts: MAX_RESUME_ATTEMPTS - 1 })
    const prototype = KnowledgeService.prototype as unknown as { ingestPathFile(): Promise<unknown> }
    const ingest = vi.spyOn(prototype, 'ingestPathFile').mockRejectedValueOnce(new Error('source unavailable'))
      .mockImplementationOnce(async function (this: KnowledgeService) {
        await new Promise<void>(resolve => this.serviceSignal.addEventListener('abort', () => resolve(), { once: true }))
        this.serviceSignal.throwIfAborted()
      })
    try {
      const running = await mountService({ importConcurrency: 1 })
      await waitFor(() => ingest.mock.calls.length === 2)
      await running.fiber.dispose()
      expect(await recordAttempts(jobId)).toBe(MAX_RESUME_ATTEMPTS)
    } finally { ingest.mockRestore() }
  })

  it('leaves replaced, quota-stopped and cancelled checkpoints alone when a shutdown drains late', async () => {
    const store = records()
    const jobId = randomUUID()
    const charged = MAX_RESUME_ATTEMPTS
    await store.remember({ jobId, baseId: 'saved', kind: 'flat', path: home, attempts: charged, startedAt: 20 })
    await store.suspend(jobId, charged, 10)
    expect(await recordAttempts(jobId)).toBe(charged)
    await store.markFailed(jobId, 'out of space', 'quota')
    await store.suspend(jobId, charged, 20)
    expect(await store.owned(jobId)).toMatchObject({ attempts: charged, quotaStopped: true })
    await store.forget(jobId)
    await store.suspend(jobId, charged, 20)
    expect(await pendingRecords()).toEqual([])
  })

  it('keeps the record when a graceful teardown interrupts a running flat import', async () => {
    const source = join(home, 'teardown-source')
    await mkdir(source, { recursive: true })
    for (let index = 0; index < 150; index += 1) {
      await writeFile(join(source, `doc-${String(index).padStart(3, '0')}.md`), `# Doc ${index}\n\n${'body '.repeat(400)}`)
    }
    const first = await mountService({ importConcurrency: 1 } as Partial<Config>)
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'teardown' })
    const job = await first.service.importDirectory({ baseId: base.id, path: source })
    // Dispose without waiting for the scan: teardown cancels the job, but the
    // durable intent must survive so the next boot can finish the same files.
    await first.fiber.dispose()
    await waitFor(() => first.service.importJobs().find(entry => entry.jobId === job.jobId)?.done === true)
    expect(await pendingRecords()).toContain(`${job.jobId}.json`)

    const second = await mountService({ importConcurrency: 1 } as Partial<Config>)
    await waitFor(() => second.service.listDocuments(base.id).filter(doc => doc.sourceType === 'file').length === 150, 60_000)
    await waitFor(async () => !(await pendingRecords()).includes(`${job.jobId}.json`), 30_000)
  }, 90_000)

  it('repairs an incomplete same-hash document when recovery is disabled but directory resume is enabled', async () => {
    const source = join(home, 'repair-source')
    const file = await writeSourceFile(source, 'a.md', '# A\n\nrecoverable body')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'repair' })
    const started = await first.service.importDirectory({ baseId: base.id, path: source })
    await waitFor(() => first.service.importJobs().find(job => job.jobId === started.jobId)?.done === true)
    const documents = first.service.listDocuments(base.id)
    expect(documents).toHaveLength(1)
    const original = documents[0]!
    expect(original.chunkCount).toBeGreaterThan(0)

    // Simulate a crash after the placeholder was durable but before the index
    // settled: bytes/hash/raw copy are intact, only the document state is not.
    const store = (first.service as unknown as {
      store: { getDocument(id: string): KnowledgeDocument | undefined; putDocument(doc: KnowledgeDocument): Promise<void> }
    }).store
    const current = store.getDocument(original.id)!
    await store.putDocument({ ...current, chunkCount: 0, incomplete: true, embeddingError: undefined, errorCode: undefined })
    // Document recovery stays global (disabled); the base opts directory resume
    // in so boot must repair the file through the flat-import resume path.
    await first.service.renameBase(base.id, { config: { resumeInterruptedOnStartup: true } })
    const jobId = randomUUID()
    await records().remember({ jobId, kind: 'flat', baseId: base.id, path: await realpath(source) })
    await first.fiber.dispose()

    const second = await mountService({ resumeInterruptedOnStartup: false })
    await waitFor(() => {
      const doc = second.service.listDocuments(base.id)[0]
      // A settled lexical-only repair must have searchable chunks.
      return doc !== undefined && doc.chunkCount > 0
    }, 30_000)
    await waitFor(async () => !(await pendingRecords()).includes(`${jobId}.json`), 30_000)
    expect(second.service.getDocument(original.id).sourcePath).toBe(await realpath(file))
    expect(second.service.getDocument(original.id).rawText).toContain('recoverable body')
  }, 60_000)

  it.each(['delete', 'repoint'])('does not recreate an abandoned source after a queued %s', async change => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const { id: baseId } = await service.createBase({ name: 'queued change' })
    const source = join(home, 'old')
    const target = join(home, 'new')
    await writeSourceFile(source, 'policy.md', 'abandoned')
    await writeSourceFile(target, 'other.md', 'replacement')
    const { sourceId } = await service.importDirectoryTree(baseId, source)
    const jobId = randomUUID()
    await records().remember({ jobId, baseId, kind: 'tree', path: await realpath(source), sourceId })
    const internal = service as unknown as {
      withDirectorySyncLock(baseId: string, task: () => Promise<void>): Promise<void>
      queueResumePass(): Promise<void>
    }
    let release!: () => void
    const hold = new Promise<void>(resolve => { release = resolve })
    const lock = internal.withDirectorySyncLock(baseId, () => hold)
    const mutation = change === 'delete'
      ? service.deleteDocument(sourceId!, { recursive: true })
      : service.setBaseSourcePath(baseId, sourceId!, target)
    const resume = internal.queueResumePass()
    try {
      await waitFor(() => service.directoryImportStatus(jobId)?.done === false)
    } finally { release() }
    await Promise.all([lock, mutation, resume])
    const roots = service.listDocuments(baseId).filter(doc => doc.sourceType === 'directory')
    expect(roots.map(row => row.sourcePath)).toEqual(change === 'delete' ? [] : [await realpath(target)])
    expect(service.directoryImportStatus(jobId)).toMatchObject({ done: true, cancelled: true, imported: 0 })
    expect(await pendingRecords()).toEqual([])
  }, 15_000)

  it('drops a tree record whose persisted sourceId no longer matches the root', async () => {
    const source = join(home, 'stale-tree-source')
    await writeSourceFile(source, 'a.md', '# A')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'stale-tree' })
    const canonical = await realpath(source)
    const jobId = randomUUID()
    await records().remember({
      jobId,
      kind: 'tree',
      baseId: base.id,
      path: canonical,
      sourceId: 'root-that-no-longer-exists',
    })
    await first.fiber.dispose()

    const second = await mountService()
    await waitFor(async () => !(await pendingRecords()).includes(`${jobId}.json`))
    expect(second.service.listDocuments(base.id)).toHaveLength(0)
  }, 30_000)

  it('rejects admission before exposing a job when the journal cannot be written', async () => {
    const source = join(home, 'registration-source')
    await writeSourceFile(source, 'a.md', '# Document')
    const { service } = await mountService()
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'durable admission' })
    const denied = vi.spyOn(DirectoryImportResumeStore.prototype, 'remember').mockRejectedValue(new Error('journal unavailable'))
    try {
      await expect(service.importDirectory({ baseId: base.id, path: source })).rejects.toThrow(/could not save the processing job/i)
      await expect(service.startReindexBase(base.id)).rejects.toThrow(/could not save the processing job/i)
      await expect(service.importDirectoryTree(base.id, source)).rejects.toThrow(/could not save the processing job/i)
      expect(service.importJobs()).toHaveLength(0)
      expect(service.listDocuments(base.id)).toHaveLength(0)
    } finally { denied.mockRestore() }
  })

  it.each(['flat', 'tree'])('checks the original payer before rebuilding a quota-blocked %s update', async kind => {
    const source = join(home, 'tracked-' + kind)
    const file = await writeSourceFile(source, 'entry.md', 'original')
    const first = await mountService()
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'tracked quota' })
    const run = async (user: string) => {
      const { jobId } = kind === 'tree' ? await first.service.importDirectoryTree(base.id, source, undefined, user)
        : await first.service.importDirectory({ baseId: base.id, path: source, importedBy: user })
      if (kind === 'flat') await waitFor(() => first.service.directoryImportStatus(jobId!)?.done === true)
      return jobId
    }
    await run('owner')
    const row = first.service.listDocuments(base.id).find(doc => doc.sourceType === 'file')!
    const used = (await first.service.beginStorageQuota('owner'))!.usedBytes
    first.service.setUserControls('owner', { storageLimitBytes: used + 1 })
    await writeFile(file, 'updated document contents')
    const jobId = await run('operator')
    expect(await records().owned(jobId!)).toMatchObject({ quotaStopped: true })
    await first.fiber.dispose()
    const second = await mountService()
    await waitForBootResumePass()
    const record = await records().owned(jobId!)
    expect(record).toMatchObject({ attempts: 0, quotaStopped: true })
    expect(second.service.getDocument(row.id).rawText).toBe('original')
    // Only the growth needs funding, not a second copy of the original.
    second.service.setUserControls('owner', { storageLimitBytes: used + 256 })
    await second.fiber.dispose()
    const third = await mountService()
    await waitFor(() => third.service.getDocument(row.id).rawText === 'updated document contents')
    await waitFor(async () => !await records().owned(jobId!))
  })

  it.each(['flat', 'tree'])('defers an unchanged %s PDF after quota rejection without buying another extraction', async kind => {
    const source = join(home, 'quota-' + kind)
    await writeSourceFile(source, 'entry.pdf', '%PDF-1.7 original')
    const config = { documentProcessorProvider: 'mineru' as const, mineruApiKey: 'fixture', imageCaptionProvider: 'off' as const }
    const submit = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru')
      .mockResolvedValue('Long extracted text '.repeat(500))
    try {
      const first = await mountService(config)
      await waitForBootResumePass()
      const base = await first.service.createBase({ name: 'quota PDF' })
      first.service.setUserControls('importer', { storageLimitBytes: 8192 })
      const { jobId } = kind === 'tree' ? await first.service.importDirectoryTree(base.id, source, undefined, 'importer')
        : await first.service.importDirectory({ baseId: base.id, path: source, importedBy: 'importer' })
      await waitFor(() => first.service.importJobs().some(job => job.jobId === jobId && job.done))
      expect(submit).toHaveBeenCalledOnce()
      await first.fiber.dispose()
      const second = await mountService(config)
      await waitForBootResumePass()
      expect(submit).toHaveBeenCalledOnce()
      expect((await records().list())[0]).toMatchObject({ jobId, attempts: 0, quotaStopped: true })
      expect(second.service.importJobs().find(row => row.jobId === jobId)).toMatchObject({ done: true, partial: true })
      if (kind === 'tree') second.service.setUserControls('importer', { storageLimitBytes: 1_000_000 })
      else {
        await writeSourceFile(source, 'entry.pdf', '%PDF-1.7 modified')
        submit.mockResolvedValue('Short result')
      }
      await second.fiber.dispose()
      const third = await mountService(config)
      await waitForBootResumePass()
      await waitFor(async () => (await pendingRecords()).length === 0)
      expect(submit).toHaveBeenCalledTimes(2)
      expect(third.service.listDocuments(base.id).some(row => row.chunkCount > 0)).toBe(true)
    } finally { submit.mockRestore() }
  })

  it('stops a fresh tree on actual quota exhaustion and keeps the remainder cancellable', async () => {
    const source = join(home, 'tree-quota')
    for (let i = 0; i < 4; i++) await writeSourceFile(source, i + '.md', 'entry ' + i)
    const { service } = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'quota' })
    service.setUserControls('importer', { storageLimitBytes: 1024 })
    const result = await service.importDirectoryTree(base.id, source, undefined, 'importer')
    expect(result.sync).toMatchObject({ status: 'partial', failed: 1, unprocessed: 3 })
    expect(service.getDirectoryRescan(result.sourceId).last).toMatchObject({ status: 'partial', failed: 1, unprocessed: 3 })
    const job = service.importJobs().find(job => job.jobId === result.jobId)!
    expect(job).toMatchObject({ partial: true, unprocessed: 3, sourceId: result.sourceId })
    expect(await service.pipelineSnapshot(base.id)).toMatchObject({
      scanning: { unit: 'items', total: 5, done: false },
      import: { total: 5, imported: 1, failed: 1, unprocessed: 3, partial: true },
    })
    const other = join(home, 'another-tree')
    for (let i = 0; i < 4; i++) await writeSourceFile(other, i + '.md', 'different entry ' + i)
    service.setUserControls('importer', { storageLimitBytes: 1536 })
    const second = await service.importFromPath(base.id, other, 'importer')
    expect(second.jobId).toBeTruthy()
    expect(second.jobId).not.toBe(result.jobId)
    expect(await pendingRecords()).toContain(job.jobId + '.json')
    await service.cancelDirectoryImport(second.jobId!)
    expect(await pendingRecords()).not.toContain(second.jobId + '.json')
    expect(await pendingRecords()).toContain(job.jobId + '.json')
    await service.cancelDirectoryImport(job.jobId)
    expect(await pendingRecords()).not.toContain(job.jobId + '.json')
  })

  it('retires a prior quota stop only after a matching manual tree retry', async () => {
    const source = join(home, 'manual-tree')
    for (let i = 0; i < 4; i++) await writeSourceFile(source, i + '.md', 'entry ' + i)
    const { service, fiber } = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'quota' })
    service.setUserControls('importer', { storageLimitBytes: 1024 })
    const first = await service.importFromPath(base.id, source, 'importer')
    expect(first.jobId).toBeTruthy()
    const second = await service.importFromPath(base.id, source, 'importer')
    expect(second.jobId).toBeTruthy()
    expect(await pendingRecords()).toEqual([second.jobId + '.json'])
    service.setUserControls('importer', { storageLimitBytes: 100_000 })
    const done = await service.importFromPath(base.id, source, 'importer')
    expect(done.sync?.failed).toBe(0)
    expect(done.jobId).toBeUndefined()
    expect(await pendingRecords()).toEqual([])
    await fiber.dispose()
    await writeSourceFile(source, 'after.md', 'added after the completed manual scan')
    const reopened = await mountService()
    await waitForBootResumePass()
    expect(reopened.service.listDocuments(base.id)).toHaveLength(5)
    expect(reopened.service.importJobs()).toHaveLength(0)
  })

  it.each(['flat', 'tree'])('retires a %s quota stop after a manual retry with automatic recovery off', async kind => {
    const source = join(home, 'manual-' + kind)
    for (let i = 0; i < 4; i++) await writeSourceFile(source, i + '.md', 'entry ' + i)
    const first = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const base = await first.service.createBase({ name: 'quota', config: { resumeInterruptedOnStartup: false } })
    const run = async (service: KnowledgeService) => {
      if (kind === 'tree') return (await service.importFromPath(base.id, source, 'importer')).jobId
      const { jobId } = await service.importDirectory({ baseId: base.id, path: source, importedBy: 'importer' })
      await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
      return jobId
    }
    first.service.setUserControls('importer', { storageLimitBytes: 1024 })
    const initial = await run(first.service)
    expect(await pendingRecords()).toEqual([initial + '.json'])
    await first.fiber.dispose()
    const manual = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    expect(manual.service.importJobs()).toHaveLength(0)
    manual.service.setUserControls('importer', { storageLimitBytes: 1024 })
    const second = await run(manual.service)
    expect(await pendingRecords()).toEqual([second + '.json'])
    manual.service.setUserControls('importer', { storageLimitBytes: 100_000 })
    await run(manual.service)
    expect(await pendingRecords()).toEqual([])
    await manual.service.renameBase(base.id, { config: { resumeInterruptedOnStartup: true } })
    await manual.fiber.dispose()
    await writeSourceFile(source, 'extra.md', 'after the completed manual import')
    const reopened = await mountService()
    await waitForBootResumePass()
    expect(reopened.service.listDocuments(base.id)).toHaveLength(kind === 'flat' ? 4 : 5)
    expect(reopened.service.importJobs()).toHaveLength(0)
  })

  it('keeps quota-stopped files visible and lets the owner discard the saved remainder', async () => {
    const source = join(home, 'limited')
    for (let i = 0; i < 4; i++) await writeSourceFile(source, i + '.md', 'entry ' + i)
    const { service } = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'quota' })
    service.setUserControls('importer', { storageLimitBytes: 1 })
    const { jobId } = await service.importDirectory({ baseId: base.id, path: source, importedBy: 'importer' })
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    expect(service.directoryImportStatus(jobId)).toMatchObject({ partial: true, unprocessed: 3, imported: 0 })
    expect(service.importJobs().find(job => job.jobId === jobId)).toMatchObject({ partial: true, unprocessed: 3 })
    expect(await pendingRecords()).toContain(jobId + '.json')
    const history = service as unknown as { jobs: Map<string, unknown>; pruneJobs(): void }
    for (let i = 0; i < 50; i++) history.jobs.set('completed-' + i, { done: true })
    history.pruneJobs()
    expect(history.jobs.has('completed-0')).toBe(false)
    expect(service.directoryImportStatus(jobId)).toMatchObject({ partial: true, done: true })
    await service.cancelDirectoryImport(jobId)
    expect(await pendingRecords()).not.toContain(jobId + '.json')
  })

  it('reuses completed PDF extraction on a manual folder retry but honors explicit file reparse', async () => {
    const source = join(home, 'manual-pdf')
    await writeSourceFile(source, 'policy.pdf', '%PDF-1.7 original')
    const submit = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru')
      .mockResolvedValueOnce('First version').mockResolvedValue('Revised version')
    try {
      const { service } = await mountService({ documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', imageCaptionProvider: 'off' })
      await waitForBootResumePass()
      const { id } = await service.createBase({ name: 'folder retry' })
      const { sourceId } = await service.importDirectoryTree(id, source)
      const file = service.listDocuments(id).find(row => row.sourceType === 'file')!
      await writeSourceFile(source, 'policy.pdf', '%PDF-1.7 changed')
      const internal = service as unknown as { buildChunks(...args: unknown[]): Promise<unknown> }
      vi.spyOn(internal, 'buildChunks').mockResolvedValueOnce({ chunks: [], embeddingError: 'offline' })
      await service.reindexDocument(sourceId)
      expect(service.getDocument(file.id).rawText).toBe('First version')
      expect(submit).toHaveBeenCalledTimes(2)
      await service.reindexDocument(sourceId)
      expect(service.getDocument(file.id).rawText).toBe('Revised version')
      expect(submit).toHaveBeenCalledTimes(2)
      await service.reindexDocument(file.id, { mode: 'reparse' })
      expect(submit).toHaveBeenCalledTimes(3)
    } finally { submit.mockRestore() }
  })

  it('retries publication of an extracted replacement without another cloud job', async () => {
    const submit = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru')
      .mockResolvedValueOnce('First publication').mockResolvedValueOnce('Updated publication')
    try {
      const { service } = await mountService({ documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', imageCaptionProvider: 'off' })
      await waitForBootResumePass()
      const { id: baseId } = await service.createBase({ name: 'replacements' })
      const upload = (version: string) => service.addFileDocument({
        baseId, fileName: 'policy.pdf', conflict: 'replace', contentBase64: Buffer.from('%PDF-1.7 ' + version).toString('base64'),
      })
      const old = await upload('v1')
      await service.waitForIdle()
      const internals = service as unknown as { buildChunks(...args: unknown[]): Promise<unknown> }
      const fail = vi.spyOn(internals, 'buildChunks').mockRejectedValueOnce(new Error('embedding offline'))
      try {
        await expect(upload('v2')).rejects.toThrow('embedding offline')
        expect(service.getDocument(old.id).rawText).toBe('First publication')
      } finally { fail.mockRestore() }
      const published = await upload('v2')
      expect(published.id).not.toBe(old.id)
      expect(published.rawText).toBe('Updated publication')
      expect(published.processing?.reused).toBe(true)
      expect(submit).toHaveBeenCalledTimes(2)
    } finally { submit.mockRestore() }
  })

  it('counts a retained failed submission against the directory file limit', async () => {
    const source = join(home, 'capped-reply')
    await writeSourceFile(source, 'a.pdf', '%PDF-1.7')
    await writeSourceFile(source, 'b.txt', 'later')
    const remote = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru')
      .mockRejectedValueOnce(Object.assign(new Error('lost reply'), { code: 'submission_unknown' }))
    try {
      const { service } = await mountService({ documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', imageCaptionProvider: 'off' })
      await waitForBootResumePass()
      Object.assign(service, { directoryMaxFiles: 1 })
      const { id } = await service.createBase({ name: 'capped' })
      const { sync } = await service.importDirectoryTree(id, source)
      expect(remote).toHaveBeenCalledOnce()
      expect(sync.items).toContainEqual(expect.objectContaining({ relativePath: 'b.txt', error: expect.objectContaining({ code: 'max_files' }) }))
      const files = service.listDocuments(id).filter(row => row.sourceType === 'file')
      expect(files).toHaveLength(1)
      expect(files[0]).toMatchObject({ title: 'a.pdf', status: 'failed' })
      expect(sync.items.find(item => item.relativePath === 'a.pdf')?.documentId).toBe(files[0]!.id)
    } finally { remote.mockRestore() }
  })

  it('holds an ambiguous MinerU receipt across a flat restart and recreated path until explicit reparse', async () => {
    const source = join(home, 'lost-reply')
    await writeSourceFile(source, 'scan.pdf', '%PDF-1.7')
    const config = { documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', imageCaptionProvider: 'off' } as const
    const remote = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru')
      .mockRejectedValueOnce(Object.assign(new Error('lost reply'), { code: 'submission_unknown' }))
      .mockResolvedValue('verified response')
    try {
      const first = await mountService(config)
      await waitForBootResumePass()
      const { id: baseId } = await first.service.createBase({ name: 'lost reply' })
      const jobId = randomUUID()
      await records().remember({ jobId, kind: 'flat', baseId, path: await realpath(source) })
      await (first.service as unknown as { queueResumePass(): Promise<void> }).queueResumePass()
      expect(remote).toHaveBeenCalledTimes(1)
      const row = first.service.listDocuments(baseId)[0]!
      expect((first.service as unknown as { store: import('../src/knowledge/store.js').Store }).store.getDocument(row.id)).toMatchObject({ errorCode: 'parse_failed', incomplete: false })
      await first.service.deleteDocument(row.id)
      await first.fiber.dispose()
      const { service } = await mountService(config)
      await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
      const next = service.listDocuments(baseId)[0]!
      expect(next.id).not.toBe(row.id)
      await expect(service.reindexDocument(next.id)).rejects.toMatchObject({ code: 'submission_unknown' })
      expect(remote).toHaveBeenCalledTimes(1)
      await expect(service.reindexDocument(next.id, { mode: 'reparse', retrySubmission: true })).resolves.toMatchObject({ rawText: 'verified response' })
      expect(remote).toHaveBeenCalledTimes(2)
    } finally { remote.mockRestore() }
  })

  it('blocks a second automatic rescan of a changed PDF after a lost reply', async () => {
    const source = join(home, 'scan-retry')
    const path = await writeSourceFile(source, 'manual.pdf', '%PDF-1.7')
    const remote = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru')
      .mockResolvedValueOnce('first publication')
      .mockRejectedValue(Object.assign(new Error('lost reply'), { code: 'submission_unknown' }))
    try {
      const { service } = await mountService({ documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', imageCaptionProvider: 'off' })
      const { id: baseId } = await service.createBase({ name: 'scan retry' })
      const tree = await service.importDirectoryTree(baseId, source)
      await writeFile(path, '%PDF-1.7 changed')
      for (let i = 0; i < 2; i++) expect((await service.reindexDocument(tree.sourceId)).sync?.failed).toBe(1)
      expect(remote).toHaveBeenCalledTimes(2)
    } finally { remote.mockRestore() }
  })

  it.each(['edited', 'missing'])('repairs a matching digest from the saved bytes when the other path is %s', async change => {
    const body = 'the original article'
    const other = await writeSourceFile(join(home, 'other'), 'a.md', body)
    const source = join(home, 'incoming')
    await writeSourceFile(source, 'b.md', body)
    const { service } = await mountService()
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'repair snapshot' })
    await service.importFromPath(base.id, other)
    await service.waitForIdle()
    const internal = service as unknown as { store: import('../src/knowledge/store.js').Store; queueResumePass(): Promise<void> }
    const original = internal.store.getDocument(service.listDocuments(base.id)[0]!.id)!
    await internal.store.putDocument({ ...original, embeddingError: 'interrupted' })
    if (change === 'edited') await writeFile(other, 'different live content')
    else await rm(other)
    const jobId = randomUUID()
    await records().remember({ jobId, kind: 'flat', baseId: base.id, path: await realpath(source) })
    await internal.queueResumePass()
    expect(service.directoryImportStatus(jobId)).toMatchObject({ imported: 1, errors: [] })
    expect(service.listDocuments(base.id)).toHaveLength(1)
    expect(internal.store.getDocument(original.id)).toMatchObject({
      rawText: body, sourceHash: original.sourceHash, sourcePath: original.sourcePath,
    })
  })

  it('stops a resumed flat job on quota failure repairing an untracked duplicate', async () => {
    const source = join(home, 'same-content')
    await writeSourceFile(source, 'a.md', 'duplicate content')
    await writeSourceFile(source, 'b.md', 'second file')
    const { service } = await mountService({ importConcurrency: 1 })
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'repair budget' })
    const { id } = await service.addFileDocument({ baseId: base.id, fileName: 'uploaded.md',
      contentBase64: Buffer.from('duplicate content').toString('base64') })
    await service.waitForIdle()
    const internal = service as unknown as { store: import('../src/knowledge/store.js').Store; queueResumePass(): Promise<void> }
    await internal.store.putDocument({ ...internal.store.getDocument(id)!, embeddingError: 'interrupted' })
    const repair = vi.spyOn(service, 'reindexDocument').mockRejectedValueOnce(new AuthError(403, 'storage_quota_exceeded', 'Quota exceeded'))
    const jobId = randomUUID()
    await records().remember({ jobId, kind: 'flat', baseId: base.id, path: await realpath(source), importedBy: 'importer' })
    await internal.queueResumePass()
    expect(repair).toHaveBeenCalledTimes(1)
    expect(service.directoryImportStatus(jobId)).toMatchObject({ partial: true, unprocessed: 1, quotaExhausted: true, imported: 0 })
    expect(service.listDocuments(base.id)).toHaveLength(1)
  })

  it('credits one placeholder once when deleting it while a path parser is running', async () => {
    const { service } = await mountService()
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'delete race' })
    const file = await writeSourceFile(home, 'being-read.md', 'unpublished')
    const internal = service as unknown as {
      extractDocumentText(input: { signal: AbortSignal }): Promise<never>
      captureQuotaCredits(docs: KnowledgeDocument[]): Promise<unknown>
    }
    const capture = vi.spyOn(internal, 'captureQuotaCredits')
    let started!: () => void
    const parsing = new Promise<void>(resolve => { started = resolve })
    vi.spyOn(internal, 'extractDocumentText').mockImplementation(({ signal }) => new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      started()
    }))
    const failed = service.importFileFromPath(base.id, file, 'importer').catch(error => error)
    await parsing
    await service.deleteDocument(service.listDocuments(base.id)[0]!.id)
    expect(await failed).toMatchObject({ name: 'AbortError' })
    expect(capture).toHaveBeenCalledTimes(1)
    expect(service.listDocuments(base.id)).toEqual([])
  })

  it('refuses to start a flat import once a base delete has begun', async () => {
    const source = join(home, 'delete-race-source')
    await writeSourceFile(source, 'a.md', '# A')
    const { service } = await mountService()
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'delete-race' })
    const deleting = service.deleteBase(base.id)
    await expect(service.importDirectory({ baseId: base.id, path: source }))
      .rejects.toThrow(/being deleted|not found/)
    await deleting
    expect(service.listBases()).toHaveLength(0)
  })

  it('does not let a finished concurrent import remove another job record', async () => {
    const slow = join(home, 'slow-source')
    await mkdir(slow, { recursive: true })
    for (let index = 0; index < 180; index += 1) {
      await writeFile(join(slow, `doc-${String(index).padStart(3, '0')}.md`), `# Doc ${index}\n\n${'body '.repeat(600)}`)
    }
    const fast = join(home, 'fast-source')
    await writeSourceFile(fast, 'only.md', '# Only\n\none file')

    const { service } = await mountService({ importConcurrency: 1 } as Partial<Config>)
    await waitForBootResumePass()
    const base = await service.createBase({ name: 'concurrent' })
    const slowJob = await service.importDirectory({ baseId: base.id, path: slow })
    const fastJob = await service.importDirectory({ baseId: base.id, path: fast })
    await waitFor(() => service.importJobs().find(job => job.jobId === fastJob.jobId)?.done === true)
    expect(await pendingRecords()).toContain(`${slowJob.jobId}.json`)
    await service.cancelDirectoryImport(slowJob.jobId)
    expect(await pendingRecords()).not.toContain(`${slowJob.jobId}.json`)
    await waitFor(() => service.importJobs().every(job => job.done))
  }, 30_000)
})
