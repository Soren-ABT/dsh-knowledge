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
import { afterEach, describe, expect, it } from 'vitest'
import { DirectoryImportResumeStore, processStartIdentity, type ResumeStoreIdentity } from '../src/knowledge/import-resume.js'

const homes: string[] = []

afterEach(async () => {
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

  it('reads the start identity from field 22 of /proc/<pid>/stat', async () => {
    if (process.platform !== 'linux') return
    const raw = await readFile(`/proc/${process.pid}/stat`, 'utf8')
    const fields = raw.slice(raw.lastIndexOf(')') + 2).trim().split(/\s+/)
    expect(await processStartIdentity(process.pid)).toBe(fields[19])
  })

  it('reclaims a lock whose live PID was reused with a different start identity', async () => {
    if (process.platform !== 'linux') return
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

  it('does not reclaim a lock whose live PID and start identity match', async () => {
    if (process.platform !== 'linux') return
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
    // Deterministic race: the stale snapshot is taken, then another boot
    // installs a fresh live lease before the rename. The reclaimer must verify
    // the moved inode and put the live lease back rather than deleting it.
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
  it('creates the record directory owner-only (0700)', async () => {
    if (process.platform === 'win32') return
    const { home, store } = await fixture()
    await store.remember({ jobId: randomUUID(), kind: 'flat', baseId: 'base', path: sourcePath(home) })
    expect((await stat(join(home, 'storages', 'knowledge-resume'))).mode & 0o777).toBe(0o700)
  })

  it('refuses a symlinked resume directory instead of writing through it', async () => {
    if (process.platform === 'win32') return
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

  it('warns when an existing resume directory is group/other-accessible', async () => {
    if (process.platform === 'win32') return
    const { home, logs, store } = await fixture()
    const directory = join(home, 'storages', 'knowledge-resume')
    await mkdir(directory, { recursive: true })
    // mkdir filters its mode through the test runner's umask.
    await chmod(directory, 0o755)
    await store.remember({ jobId: randomUUID(), kind: 'flat', baseId: 'base', path: sourcePath(home) })
    expect(logs.some(message => message.includes('accessible by group/others'))).toBe(true)
  })
})
