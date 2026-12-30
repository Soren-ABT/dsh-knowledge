/**
 * Resume-store hardening: lock reclamation is serialized, and the
 * record directory is refused when a symlink/non-directory would redirect
 * writes. These are unit tests over the durable store (no service mount).
 */
import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { DirectoryImportResumeStore, processStartIdentity, type ResumeRecord, type ResumeStoreIdentity } from '../src/knowledge/import-resume.js'
import { Config, KnowledgeService } from '../src/knowledge/index.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const homes: string[] = []
const disposers: Array<() => Promise<void> | void> = []

afterEach(async () => {
  vi.restoreAllMocks()
  while (disposers.length > 0) await disposers.pop()!()
  vi.unstubAllEnvs()
  while (homes.length > 0) await rm(homes.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const sourcePath = (home: string): string => join(home, 'source')

async function fixture(): Promise<{ home: string; identity: ResumeStoreIdentity; logs: string[]; store: DirectoryImportResumeStore; lockPath: string }> {
  const home = await mkdtemp(join(tmpdir(), 'dsh-resume-hardening-'))
  homes.push(home)
  const identity = { home: resolve(home), chunkStorePath: resolve(join(home, 'storages', 'chunks.sqlite')) }
  const logs: string[] = []
  const store = new DirectoryImportResumeStore(identity, message => { logs.push(message) })
  const key = createHash('sha256').update(identity.chunkStorePath).digest('hex').slice(0, 16)
  const lockPath = join(home, 'storages', 'knowledge-resume', `.resume-${key}.lock`)
  return { home, identity, logs, store, lockPath }
}

describe('resume lock reclamation', () => {
  it('recovers immediately after an interrupted private lease write and leaves no extra links', async () => {
    const { home, store, lockPath } = await fixture()
    const directory = join(home, 'storages', 'knowledge-resume')
    await mkdir(directory, { recursive: true })
    const interrupted = `${lockPath}.42.${randomUUID()}.tmp`
    await writeFile(interrupted, '{"token":')
    const lock = await store.acquireLock()
    expect(lock).toBeDefined()
    expect(JSON.parse(await readFile(lockPath, 'utf8')).pid).toBe(process.pid)
    expect((await stat(lockPath)).nlink).toBe(1)
    expect(await store.acquireLock()).toBeUndefined()
    await lock!.release()
    expect(await readdir(directory)).toHaveLength(2)
    expect(await readdir(directory)).toContainEqual(expect.stringMatching(/^\.guard-\w+\.sqlite$/))
    expect(existsSync(interrupted)).toBe(true)
  })

  it.skipIf(process.platform !== 'linux')('reads the start identity from field 22 of /proc/<pid>/stat', async () => {
    const raw = await readFile(`/proc/${process.pid}/stat`, 'utf8')
    const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)
    expect(await processStartIdentity(process.pid)).toBe(fields[19])
  })

  it.skipIf(process.platform !== 'linux')('reclaims a lock whose live PID was reused with a different start identity', async () => {
    const { home, identity, lockPath } = await fixture()
    await mkdir(join(home, 'storages', 'knowledge-resume'), { recursive: true })
    const liveStart = await processStartIdentity(process.pid)
    expect(liveStart).toBeDefined()
    await writeFile(lockPath, JSON.stringify({
      token: 'recycled-token',
      pid: process.pid, // a live process, but not the one that wrote the lock
      startId: `${liveStart}0`,
      host: hostname(),
      createdAt: Date.now(),
      store: identity,
    }))
    const store = new DirectoryImportResumeStore(identity, () => undefined)
    const lock = await store.acquireLock()
    expect(lock).toBeDefined()
    await lock!.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  it.skipIf(process.platform !== 'linux')('does not reclaim a lock whose live PID and start identity match', async () => {
    const { home, identity, lockPath } = await fixture()
    await mkdir(join(home, 'storages', 'knowledge-resume'), { recursive: true })
    const startId = await processStartIdentity(process.pid)
    expect(startId).toBeDefined()
    await writeFile(lockPath, JSON.stringify({
      token: 'live-token',
      pid: process.pid,
      startId,
      host: hostname(),
      createdAt: Date.now() - 2 * 24 * 60 * 60_000,
      store: identity,
    }))
    const store = new DirectoryImportResumeStore(identity, () => undefined)
    expect(await store.acquireLock()).toBeUndefined()
    // The lock is still there for its real owner; it was not stolen by age.
    expect(existsSync(lockPath)).toBe(true)
  })

  it('records the owner start identity in a new lock', async () => {
    const { identity, lockPath } = await fixture()
    const store = new DirectoryImportResumeStore(identity, () => undefined)
    const lock = await store.acquireLock()
    expect(lock).toBeDefined()
    try {
      const content = JSON.parse(await readFile(lockPath, 'utf8')) as { pid?: number; startId?: string }
      expect(content.pid).toBe(process.pid)
      expect(content.startId).toBe(await processStartIdentity(process.pid))
    } finally {
      await lock!.release()
    }
  })

  it('reclaims an old lock with a live PID but no recorded start identity', async () => {
    const { home, identity, lockPath } = await fixture()
    await mkdir(join(home, 'storages', 'knowledge-resume'), { recursive: true })
    // A lock written by an older build (no startId) whose PID was recycled by
    // a live process. PID liveness alone cannot prove ownership, so the age
    // fallback must reclaim it instead of trusting the number forever.
    await writeFile(lockPath, JSON.stringify({
      token: 'legacy-stale-token',
      pid: process.pid,
      host: hostname(),
      createdAt: Date.now() - 2 * 24 * 60 * 60_000,
      store: identity,
    }))
    const store = new DirectoryImportResumeStore(identity, () => undefined)
    const lock = await store.acquireLock()
    expect(lock).toBeDefined()
    await lock!.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  it('keeps a fresh lock with a live PID but no recorded start identity', async () => {
    const { home, identity, lockPath } = await fixture()
    await mkdir(join(home, 'storages', 'knowledge-resume'), { recursive: true })
    await writeFile(lockPath, JSON.stringify({
      token: 'legacy-live-token',
      pid: process.pid,
      host: hostname(),
      createdAt: Date.now(),
      store: identity,
    }))
    const store = new DirectoryImportResumeStore(identity, () => undefined)
    expect(await store.acquireLock()).toBeUndefined()
    expect(existsSync(lockPath)).toBe(true)
  })

  it('reclaims a stale lock from a dead PID exactly once under a concurrent boot', async () => {
    const { home, identity, lockPath } = await fixture()
    await mkdir(join(home, 'storages', 'knowledge-resume'), { recursive: true })
    await writeFile(lockPath, JSON.stringify({
      token: 'stale-token',
      pid: 2_147_483_646, // outside Linux pid_max, so kill(pid, 0) is ESRCH
      host: hostname(),
      createdAt: Date.now() - 2 * 24 * 60 * 60_000,
      store: identity,
    }))
    const first = new DirectoryImportResumeStore(identity, () => undefined)
    const second = new DirectoryImportResumeStore(identity, () => undefined)
    const contenders = await Promise.all([first.acquireLock(), second.acquireLock()])
    const held = contenders.filter((lock): lock is NonNullable<typeof lock> => lock !== undefined)
    expect(held).toHaveLength(1)
    await held[0]!.release()
    const again = await first.acquireLock()
    expect(again).toBeDefined()
    await again!.release()
    expect(existsSync(lockPath)).toBe(false)
  })

  it('excludes a third boot even while the stale lease name is absent', async () => {
    const { home, identity, lockPath } = await fixture()
    await mkdir(join(home, 'storages', 'knowledge-resume'), { recursive: true })
    await writeFile(lockPath, JSON.stringify({ token: 'old', pid: 2_147_483_646, host: hostname(),
      createdAt: Date.now() - 2 * 24 * 60 * 60_000, store: identity }))
    const openStore = () => new DirectoryImportResumeStore(identity, () => undefined)
    const first = openStore()
    const internal = first as unknown as { reclaimStaleLock(file: string, snapshot: unknown): Promise<boolean> }
    const reclaim = internal.reclaimStaleLock.bind(first)
    let checked = false
    internal.reclaimStaleLock = async (file, snapshot) => {
      expect(await openStore().acquireLock()).toBeUndefined()
      const cleared = await reclaim(file, snapshot)
      expect(existsSync(file)).toBe(false)
      expect(await openStore().acquireLock()).toBeUndefined()
      checked = true
      return cleared
    }
    const lease = await first.acquireLock()
    expect(checked).toBe(true)
    expect(lease).toBeDefined()
    await lease!.release()
    await lease!.release()
  })

  it('does not remove a lock whose bytes were replaced after the stale read', async () => {
    const { home, identity, lockPath } = await fixture()
    await mkdir(join(home, 'storages', 'knowledge-resume'), { recursive: true })
    await writeFile(lockPath, JSON.stringify({
      token: 'stale-token',
      pid: 2_147_483_646,
      host: hostname(),
      createdAt: Date.now() - 2 * 24 * 60 * 60_000,
      store: identity,
    }))
    const store = new DirectoryImportResumeStore(identity, () => undefined)
    const internals = store as unknown as {
      snapshotLock(file: string): Promise<{ dev: number; ino: number; mtimeMs: number; text: string } | undefined>
    }
    const snapshot = internals.snapshotLock.bind(store)
    let replaced = false
    internals.snapshotLock = async (file: string) => {
      const result = await snapshot(file)
      if (result !== undefined && !replaced) {
        replaced = true
        await writeFile(file, JSON.stringify({
          token: 'live-token', pid: process.pid, host: hostname(), createdAt: Date.now(), store: identity,
        }))
      }
      return result
    }
    const lock = await store.acquireLock()
    expect(lock).toBeUndefined()
    expect(replaced).toBe(true)
    const content = JSON.parse(await readFile(lockPath, 'utf8')) as { token?: string }
    expect(content.token).toBe('live-token')
  })
})

describe('resume directory hardening', () => {
  it.skipIf(process.platform === 'win32')('creates the record directory owner-only (0700)', async () => {
    const { home, store } = await fixture()
    await store.remember({ jobId: randomUUID(), kind: 'flat', baseId: 'base', path: sourcePath(home) })
    expect((await stat(join(home, 'storages', 'knowledge-resume'))).mode & 0o777).toBe(0o700)
  })

  it.skipIf(process.platform === 'win32')('refuses a symlinked resume directory instead of writing through it', async () => {
    const { home, store } = await fixture()
    const outside = join(home, 'outside')
    await mkdir(outside, { recursive: true })
    await mkdir(join(home, 'storages'), { recursive: true })
    await symlink(outside, join(home, 'storages', 'knowledge-resume'), 'dir')
    const jobId = randomUUID()
    await expect(store.remember({ jobId, kind: 'flat', baseId: 'base', path: sourcePath(home) }))
      .rejects.toThrow(/symbolic link/)
    expect(existsSync(join(outside, `${jobId}.json`))).toBe(false)
  })

  it('refuses a resume path that is a regular file', async () => {
    const { home, store } = await fixture()
    await mkdir(join(home, 'storages'), { recursive: true })
    await writeFile(join(home, 'storages', 'knowledge-resume'), 'not a directory')
    const jobId = randomUUID()
    await expect(store.remember({ jobId, kind: 'flat', baseId: 'base', path: sourcePath(home) }))
      .rejects.toThrow(/not a directory/)
    await expect(store.owned(jobId)).rejects.toThrow(/not a directory/)
    await expect(store.forget(jobId, true)).rejects.toThrow(/Unable to confirm removal/)
  })

  it.skipIf(process.platform === 'win32')('warns when an existing resume directory is group/other-accessible', async () => {
    const { home, logs, store } = await fixture()
    const directory = join(home, 'storages', 'knowledge-resume')
    await mkdir(directory, { recursive: true })
    await chmod(directory, 0o755)
    await store.remember({ jobId: randomUUID(), kind: 'flat', baseId: 'base', path: sourcePath(home) })
    expect(logs.some(message => message.includes('accessible by group/others'))).toBe(true)
  })
})

describe('runResumedRecord reindex plan preservation', () => {
  async function mountService(): Promise<KnowledgeService> {
    const ctx = new Context()
    ctx.provide('webServer', { register: () => () => {} })
    const fiber = await ctx.plugin(KnowledgeService, Config({ embeddingProvider: 'none' } as Config))
    disposers.push(() => fiber.dispose())
    const service = ctx.get('knowledge') as unknown as KnowledgeService
    await service.whenReady()
    return service
  }

  function makeReindexRecord(baseId: string, plan: NonNullable<ResumeRecord['plan']>): ResumeRecord {
    const now = Date.now()
    return {
      version: 1,
      jobId: randomUUID(),
      kind: 'reindex',
      plan,
      baseId,
      path: baseId,
      attempts: 1,
      startedAt: now,
      updatedAt: now,
      store: { home: '/tmp/test', chunkStorePath: '/tmp/test/chunks.sqlite' },
    }
  }

  it('honors record.plan.roots and mode=damaged without folding nested damaged leaves into manual parent folders', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'Resumed Damaged Plan Base' })
    const folder = await service.createDirectory(base.id, 'Manual Folder')

    const healthy = await service.addTextDocument({
      baseId: base.id, title: 'Healthy Leaf', content: 'Healthy indexed document body', parentDirectoryId: folder.id,
    })
    const damagedPlanned = await service.addTextDocument({
      baseId: base.id, title: 'Damaged Planned Leaf', content: 'Damaged leaf in explicit plan roots', parentDirectoryId: folder.id,
    })
    const damagedUnplanned = await service.addTextDocument({
      baseId: base.id, title: 'Damaged Unplanned Leaf', content: 'Damaged leaf outside explicit plan roots', parentDirectoryId: folder.id,
    })

    const internal = service as unknown as {
      requireStore(): {
        getDocument(id: string): Record<string, unknown> | undefined
        putDocument(doc: Record<string, unknown>): Promise<void>
        deleteChunks(docId: string, baseId: string): Promise<void>
      }
      runResumedRecord(record: ResumeRecord): Promise<void>
      reindexTarget(id: string, options: Record<string, unknown>): Promise<unknown>
    }
    const store = internal.requireStore()
    for (const id of [damagedPlanned.id, damagedUnplanned.id]) {
      await store.deleteChunks(id, base.id)
      const doc = store.getDocument(id)!
      await store.putDocument({ ...doc, chunkCount: 0, errorCode: 'embedding_provider', embeddingError: 'simulated failure' })
    }

    const reindexSpy = vi.spyOn(internal, 'reindexTarget')

    // 1. Explicit roots + mode: 'damaged' repairs only the damaged root in plan,
    // skipping healthy docs in roots and ignoring damaged docs outside roots.
    const scopedRecord = makeReindexRecord(base.id, { mode: 'damaged', roots: [healthy.id, damagedPlanned.id] })
    await internal.runResumedRecord(scopedRecord)

    expect(reindexSpy.mock.calls.map(call => call[0])).toEqual([damagedPlanned.id])
    expect(service.listDocuments(base.id).find(d => d.id === damagedPlanned.id)?.chunkCount).toBeGreaterThan(0)
    expect(service.listDocuments(base.id).find(d => d.id === damagedUnplanned.id)?.chunkCount).toBe(0)
    expect(service.reindexJobStatus(scopedRecord.jobId)).toMatchObject({
      done: true, total: 2, imported: 1, skipped: 1,
    })

    reindexSpy.mockClear()

    // 2. Explicit empty roots (mode: 'damaged' and mode: 'full') must reindex
    // 0 documents rather than falling back to a full-base scan.
    const emptyDamagedRecord = makeReindexRecord(base.id, { mode: 'damaged', roots: [] })
    await internal.runResumedRecord(emptyDamagedRecord)

    expect(reindexSpy).not.toHaveBeenCalled()
    expect(service.listDocuments(base.id).find(d => d.id === damagedUnplanned.id)?.chunkCount).toBe(0)
    expect(service.reindexJobStatus(emptyDamagedRecord.jobId)).toMatchObject({
      done: true, total: 0, imported: 0, skipped: 0,
    })

    const emptyFullRecord = makeReindexRecord(base.id, { mode: 'full', roots: [] })
    await internal.runResumedRecord(emptyFullRecord)

    expect(reindexSpy).not.toHaveBeenCalled()
    expect(service.reindexJobStatus(emptyFullRecord.jobId)).toMatchObject({
      done: true, total: 0, imported: 0, skipped: 0,
    })
  })

  it('honors explicit record.plan.roots for resumed full reindex records', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'Resumed Full Plan Base' })
    const docA = await service.addTextDocument({ baseId: base.id, title: 'Doc A', content: 'Content for document A' })
    const docB = await service.addTextDocument({ baseId: base.id, title: 'Doc B', content: 'Content for document B' })

    const internal = service as unknown as {
      runResumedRecord(record: ResumeRecord): Promise<void>
      reindexTarget(id: string, options: Record<string, unknown>): Promise<unknown>
    }
    const reindexSpy = vi.spyOn(internal, 'reindexTarget')

    const record = makeReindexRecord(base.id, { mode: 'full', roots: [docA.id] })
    await internal.runResumedRecord(record)

    expect(reindexSpy.mock.calls.map(call => call[0])).toEqual([docA.id])
    expect(reindexSpy.mock.calls.some(call => call[0] === docB.id)).toBe(false)
    expect(service.reindexJobStatus(record.jobId)).toMatchObject({
      done: true, total: 1, imported: 1, skipped: 0,
    })
  })
})

describe('tree and reindex resume checkpoint lifecycle', () => {
  async function mountPersistentService(): Promise<{ service: KnowledgeService; home: string; resumeStore: DirectoryImportResumeStore }> {
    const home = await mkdtemp(join(tmpdir(), 'dsh-resume-service-'))
    homes.push(home)
    vi.stubEnv('DSH_HOME', home)
    const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
    let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
    const ctx = new Context()
    ctx.provide('webServer', { register: () => () => {} })
    ctx.provide('storageDomain', {
      open: async () => ({
        name: 'knowledge',
        global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
        table: (name: keyof typeof tables) => tables[name],
        close: async () => {},
      }),
    })
    const chunkStorePath = join(home, 'storages', 'chunks.sqlite')
    const fiber = await ctx.plugin(KnowledgeService, Config({
      embeddingProvider: 'none',
      chunkStorePath,
      resumeInterruptedOnStartup: false,
    } as Config))
    disposers.push(() => fiber.dispose())
    const service = ctx.get('knowledge') as unknown as KnowledgeService
    await service.whenReady()
    const resumeStore = (service as unknown as { resumeStore: DirectoryImportResumeStore }).resumeStore
    return { service, home, resumeStore }
  }

  it('persists a tree checkpoint with sourceId and parentDirectoryId during importDirectoryTree and forgets it on completion', async () => {
    const { service, home, resumeStore } = await mountPersistentService()
    const base = await service.createBase({ name: 'Tree Checkpoint Base' })
    const parent = await service.createDirectory(base.id, 'Parent Folder')
    const srcDir = join(home, 'tree-src')
    await mkdir(srcDir, { recursive: true })
    await writeFile(join(srcDir, 'alpha.txt'), 'Tree checkpoint file body')

    const internal = service as unknown as {
      syncDirectorySource(root: { id: string }, sourcePath: string, mode: 'created' | 'synced'): Promise<unknown>
    }
    const origSync = internal.syncDirectorySource.bind(service)
    let observed: ResumeRecord[] = []
    internal.syncDirectorySource = async (root, dirPath, mode) => {
      observed = await resumeStore.list()
      return origSync(root, dirPath, mode)
    }

    const result = await service.importDirectoryTree(base.id, srcDir, parent.id)
    expect(observed).toHaveLength(1)
    expect(observed[0]).toMatchObject({
      kind: 'tree',
      baseId: base.id,
      sourceId: result.sourceId,
      parentDirectoryId: parent.id,
    })
    expect(await resumeStore.list()).toEqual([])
  })

  it('persists reindex plan checkpoints and forgets them on completion, cancellation, and base deletion', async () => {
    const { service, home, resumeStore } = await mountPersistentService()
    const base = await service.createBase({ name: 'Reindex Checkpoint Base' })
    const otherBase = await service.createBase({ name: 'Other Base' })
    const folder = await service.createDirectory(base.id, 'Manual Folder')
    const doc = await service.addTextDocument({
      baseId: base.id, title: 'Damaged Leaf', content: 'Body for damaged leaf', parentDirectoryId: folder.id,
    })

    const internal = service as unknown as {
      requireStore(): {
        getDocument(id: string): Record<string, unknown> | undefined
        putDocument(doc: Record<string, unknown>): Promise<void>
        deleteChunks(docId: string, baseId: string): Promise<void>
      }
      reindexTarget(id: string, options: Record<string, unknown>): Promise<unknown>
    }
    const store = internal.requireStore()
    await store.deleteChunks(doc.id, base.id)
    await store.putDocument({ ...store.getDocument(doc.id)!, chunkCount: 0, errorCode: 'embedding_provider', embeddingError: 'failed' })

    // 1. Normal completion: checkpoint written with damaged plan, then forgotten on finish.
    const origReindex = internal.reindexTarget.bind(service)
    let release!: () => void
    let entered!: () => void
    const onEnter = new Promise<void>(r => { entered = r })
    const gate = new Promise<void>(r => { release = r })
    internal.reindexTarget = async (id, options) => {
      entered()
      await gate
      return origReindex(id, options)
    }

    const started = await service.startReindexBase(base.id, { damagedOnly: true })
    await onEnter
    const duringDamaged = await resumeStore.list()
    expect(duringDamaged).toHaveLength(1)
    expect(duringDamaged[0]).toMatchObject({
      jobId: started.jobId,
      kind: 'reindex',
      baseId: base.id,
      plan: { mode: 'damaged', roots: [doc.id] },
    })
    release()
    await service.waitForIdle()
    expect(await resumeStore.list()).toEqual([])

    // 2. Cancellation: cancelReindexJob forgets the checkpoint promptly.
    let releaseCancel!: () => void
    let enteredCancel!: () => void
    const onEnterCancel = new Promise<void>(r => { enteredCancel = r })
    const cancelGate = new Promise<void>(r => { releaseCancel = r })
    internal.reindexTarget = async (id, options) => {
      enteredCancel()
      await cancelGate
      return origReindex(id, options)
    }
    const topDoc = await service.addTextDocument({ baseId: base.id, title: 'Top Doc', content: 'Top-level body' })
    const cancelled = await service.startReindexBase(base.id)
    await onEnterCancel
    const duringFull = await resumeStore.list()
    expect(duringFull).toHaveLength(1)
    expect(duringFull[0]).toMatchObject({
      jobId: cancelled.jobId,
      kind: 'reindex',
      baseId: base.id,
      plan: { mode: 'full', roots: expect.arrayContaining([folder.id, topDoc.id]) },
    })
    service.cancelReindexJob(cancelled.jobId)
    releaseCancel()
    await service.waitForIdle()
    expect(await resumeStore.list()).toEqual([])

    // 3. Base deletion: deleteBaseUnlocked removes records for the deleted base only.
    const baseTreeId = randomUUID()
    const baseReindexId = randomUUID()
    const otherReindexId = randomUUID()
    await resumeStore.remember({ jobId: baseTreeId, kind: 'tree', baseId: base.id, path: join(home, 'tree-a') })
    await resumeStore.remember({ jobId: baseReindexId, kind: 'reindex', plan: { mode: 'full', roots: [topDoc.id] }, baseId: base.id, path: join(home, 'storages') })
    await resumeStore.remember({ jobId: otherReindexId, kind: 'reindex', plan: { mode: 'full', roots: [] }, baseId: otherBase.id, path: join(home, 'storages') })

    await service.deleteBase(base.id)
    const remaining = await resumeStore.list()
    expect(remaining.map(r => r.jobId)).toEqual([otherReindexId])
  })
})
