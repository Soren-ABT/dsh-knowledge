/**
 * Durable intent records for directory imports that a hard kill interrupted.
 *
 * A record is written before the first source file is read, so the next process
 * can resume the same flat job or directory-tree sync instead of asking the
 * operator to rediscover it. Records are one file per job
 * (`<DSH_HOME>/storages/knowledge-resume/<jobId>.json`), so a completion or a
 * concurrent import can only remove its own intent.
 *
 * The store also owns the resume lock. Two processes sharing one DSH_HOME must
 * not import the same tree twice; the lock is keyed by store identity and is
 * considered stale when its owner process is gone (same host) or it is older
 * than a day (another host, where PID checks are meaningless). A live PID alone
 * is not proof of ownership: the OS reuses PIDs, so lock records also carry the
 * process start identity (Linux `/proc/<pid>/stat` starttime) and a lock is only
 * live while that identity matches the current process behind the PID.
 * @module dsh-knowledge/knowledge/import-resume
 */

import { constants } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { soleProfileStore } from './storage-owner.js'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, link, lstat, mkdir, open, readdir, readFile, rename, rm, stat, unlink } from 'node:fs/promises'
import type { Dirent, Stats } from 'node:fs'
import type { FileHandle } from 'node:fs/promises'
import { hostname } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'

/** Flat `importDirectory` job or a nested `importDirectoryTree`/`importFromPath` sync. */
export type DirectoryImportKind = 'flat' | 'tree' | 'reindex'

export interface ReindexPlan {
  readonly roots: readonly string[]
  readonly mode: 'full' | 'damaged' | 'backfill'
}

/** Stable identity of the store/profile that wrote a record. */
export interface ResumeStoreIdentity {
  readonly home: string
  readonly chunkStorePath: string
}

export interface ResumeRecord {
  readonly version: 1
  readonly jobId: string
  readonly kind: DirectoryImportKind
  readonly plan?: ReindexPlan
  readonly baseId: string
  readonly path: string
  /** Tree root container id; absent for a flat job. */
  readonly sourceId?: string
  readonly directoryIdentity?: string
  /** Parent directory supplied to the original tree import, when any. */
  readonly parentDirectoryId?: string
  /** Initiator for completion notices. Directory imports also use it for attribution. */
  readonly importedBy?: string
  readonly processingAsAdmin?: boolean
  readonly requiresAD?: boolean
  readonly attempts: number
  readonly startedAt: number
  readonly updatedAt: number
  readonly lastAttemptAt?: number
  readonly lastError?: string
  readonly quotaStopped?: true
  /** Last rejected file, including the minimum space its measured output needs. */
  readonly quotaBlock?: { path: string; sourceHash: string; requiredBytes: number; documentId?: string }
  /** Work finished but removal failed. This record only permits cleanup. */
  readonly retired?: true
  readonly store: ResumeStoreIdentity
}

export interface ResumeRecordInput {
  readonly jobId: string
  readonly kind: DirectoryImportKind
  readonly plan?: ReindexPlan
  readonly baseId: string
  readonly path: string
  readonly sourceId?: string
  readonly directoryIdentity?: string
  readonly parentDirectoryId?: string
  readonly importedBy?: string
  readonly processingAsAdmin?: boolean
  readonly requiresAD?: boolean
  readonly attempts?: number
  readonly startedAt?: number
}

/** A persistent failure must not retry on every boot forever. */
export const MAX_RESUME_ATTEMPTS = 3

const RESUME_DIRECTORY = 'knowledge-resume'
const LEGACY_RESUME_FILE = 'knowledge-resume.json'
const LOCK_STALE_MS = 24 * 60 * 60_000
const UNREADABLE_LOCK_STALE_MS = 60_000
const TEMP_STALE_MS = 10 * 60_000
const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/

export interface ResumeLock {
  release(): Promise<void>
}

/**
 * Start-time identity of a process: field 22 (`starttime`, in clock ticks since
 * boot) of `/proc/<pid>/stat` on Linux. The PID alone can be reused by a live
 * process after a crash, so a lock written by the dead owner would otherwise
 * never be reclaimed. Returns undefined where `/proc` is unavailable (macOS,
 * Windows) or the process is gone; those hosts keep the PID/age fallbacks.
 */
export async function processStartIdentity(pid: number): Promise<string | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined
  let stat: string
  try {
    stat = await readFile(`/proc/${pid}/stat`, 'utf8')
  } catch {
    return undefined
  }
  // `comm` (field 2) may contain spaces and parentheses, so split after the
  // final `)`. The next field is state (field 3); starttime is field 22.
  const end = stat.lastIndexOf(')')
  if (end < 0) return undefined
  const fields = stat.slice(end + 2).trim().split(/\s+/)
  const starttime = fields[19]
  return starttime !== undefined && /^\d+$/.test(starttime) ? starttime : undefined
}

interface LockSnapshot {
  readonly dev: number
  readonly ino: number
  readonly mtimeMs: number
  readonly text: string
}

function normalizedIdentity(identity: ResumeStoreIdentity): ResumeStoreIdentity {
  return { home: resolve(identity.home), chunkStorePath: resolve(identity.chunkStorePath) }
}

function isKind(value: unknown): value is DirectoryImportKind {
  return value === 'flat' || value === 'tree' || value === 'reindex'
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function parseRecord(value: unknown): ResumeRecord | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const record = value as Partial<ResumeRecord>
  if (record.version !== 1 || typeof record.jobId !== 'string' || !JOB_ID.test(record.jobId)) return undefined
  if (!isKind(record.kind)) return undefined
  if (record.kind === 'reindex') {
    const plan = record.plan
    if (!plan || !Array.isArray(plan.roots) || !['damaged', 'full', 'backfill'].includes(plan.mode)
      || plan.roots.some(id => typeof id !== 'string' || !JOB_ID.test(id))
      || new Set(plan.roots).size !== plan.roots.length) return undefined
  }
  if (typeof record.baseId !== 'string' || record.baseId.trim() === '') return undefined
  if (typeof record.path !== 'string' || record.path.trim() === '') return undefined
  if (typeof record.store !== 'object' || record.store === null
    || typeof record.store.home !== 'string' || typeof record.store.chunkStorePath !== 'string') return undefined
  const { attempts, startedAt, updatedAt } = record
  if (typeof attempts !== 'number' || !Number.isInteger(attempts) || attempts < 0) return undefined
  if (!isFiniteNumber(startedAt) || !isFiniteNumber(updatedAt)) return undefined
  if (record.directoryIdentity !== undefined && (record.kind !== 'flat' || typeof record.directoryIdentity !== 'string'
    || !/^[a-f0-9]{64}$/.test(record.directoryIdentity))) return undefined
  if (record.sourceId !== undefined && typeof record.sourceId !== 'string') return undefined
  if (record.parentDirectoryId !== undefined && typeof record.parentDirectoryId !== 'string') return undefined
  if (record.requiresAD !== undefined && (typeof record.requiresAD !== 'boolean' || !record.importedBy
    || record.plan?.mode === 'backfill' || (!record.requiresAD && record.processingAsAdmin !== undefined))) return undefined
  if (record.processingAsAdmin !== undefined &&
    (typeof record.processingAsAdmin !== 'boolean' || !record.importedBy || record.kind === 'reindex')) return undefined
  if (record.importedBy !== undefined && (typeof record.importedBy !== 'string' || record.importedBy === '')) return undefined
  if (record.lastAttemptAt !== undefined && !isFiniteNumber(record.lastAttemptAt)) return undefined
  if (record.retired !== undefined && (record.retired !== true || record.attempts !== MAX_RESUME_ATTEMPTS)) return undefined
  if (record.quotaStopped !== undefined && (record.quotaStopped !== true || record.kind === 'reindex')) return undefined
  const block = record.quotaBlock
  if (block !== undefined && (!record.quotaStopped || !block || typeof block.path !== 'string'
    || (block.documentId !== undefined && (typeof block.documentId !== 'string' || !JOB_ID.test(block.documentId)))
    || typeof block.sourceHash !== 'string' || !/^[a-f0-9]{64}$/.test(block.sourceHash)
    || !Number.isSafeInteger(block.requiredBytes) || block.requiredBytes <= 0)) return undefined
  if (record.lastError !== undefined && typeof record.lastError !== 'string') return undefined
  return {
    version: 1,
    jobId: record.jobId,
    kind: record.kind,
    baseId: record.baseId,
    path: record.path,
    ...(record.directoryIdentity ? { directoryIdentity: record.directoryIdentity } : {}),
    ...(record.kind === 'reindex' ? { plan: record.plan } : {}),
    ...(record.sourceId !== undefined ? { sourceId: record.sourceId } : {}),
    ...(record.parentDirectoryId !== undefined ? { parentDirectoryId: record.parentDirectoryId } : {}),
    ...(record.importedBy !== undefined ? { importedBy: record.importedBy } : {}),
    ...(record.processingAsAdmin !== undefined ? { processingAsAdmin: record.processingAsAdmin } : {}),
    ...(record.requiresAD !== undefined ? { requiresAD: record.requiresAD } : {}),
    attempts,
    startedAt,
    updatedAt,
    ...(record.lastAttemptAt !== undefined ? { lastAttemptAt: record.lastAttemptAt } : {}),
    ...(record.retired ? { retired: true } : {}),
    ...(record.quotaStopped ? { quotaStopped: true, quotaBlock: block } : {}),
    ...(record.lastError !== undefined ? { lastError: record.lastError } : {}),
    store: { home: record.store.home, chunkStorePath: record.store.chunkStorePath },
  }
}

function isErrno(error: unknown, code: string): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === code
}

/**
 * One directory of per-job records plus the per-store resume lock.
 *
 * All writes are temp-file + rename with `O_EXCL|O_NOFOLLOW`, mode 0600, so a
 * symlink planted in the storage directory cannot capture the write and a
 * crashed writer cannot leave a half-written record visible.
 */
export class DirectoryImportResumeStore {
  private readonly identity: ResumeStoreIdentity
  private permissionsWarned = false

  constructor(
    identity: ResumeStoreIdentity,
    private readonly log: (message: string) => void,
  ) {
    this.identity = normalizedIdentity(identity)
  }

  /** Directory holding this store's records. */
  get directory(): string {
    return join(this.identity.home, 'storages', RESUME_DIRECTORY)
  }

  /** Fast read-only probe so clean startups without saved jobs or a legacy
   * file do not create directories or lock files on disk. */
  async hasPendingWork(): Promise<boolean> {
    try {
      await lstat(join(this.identity.home, 'storages', LEGACY_RESUME_FILE))
      return true
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) return true
    }
    try {
      const entries = await readdir(this.directory, { withFileTypes: true })
      return entries.some(entry => entry.isFile() && entry.name.endsWith('.json'))
    } catch (error) {
      return !isErrno(error, 'ENOENT')
    }
  }

  /** Whether a record was written by this store/profile. */
  matchesIdentity(record: ResumeRecord): boolean {
    return record.store.home === this.identity.home
      && record.store.chunkStorePath === this.identity.chunkStorePath
  }

  /** Resolve a saved ID for the same base authorization used by live jobs. */
  async owned(jobId: string): Promise<ResumeRecord | undefined> {
    if (!JOB_ID.test(jobId)) return undefined
    const record = await this.readOne(jobId)
    return record && this.matchesIdentity(record) ? record : undefined
  }

  /** Write (or rewrite) the intent for one job. */
  async remember(input: ResumeRecordInput): Promise<void> {
    if (!JOB_ID.test(input.jobId)) throw new Error(`invalid import job id: ${input.jobId}`)
    if (!isKind(input.kind)) throw new Error(`invalid import kind: ${String(input.kind)}`)
    if (typeof input.baseId !== 'string' || input.baseId.trim() === '') throw new Error('import resume requires a base id')
    if (!isAbsolute(input.path)) throw new Error(`import resume path must be absolute: ${input.path}`)
    const attempts = input.attempts ?? 0
    if (!Number.isInteger(attempts) || attempts < 0) throw new Error(`invalid import resume attempt count: ${attempts}`)
    const now = Date.now()
    const existing = await this.readOne(input.jobId)
    if (existing !== undefined && !this.matchesIdentity(existing)) {
      throw new Error(`refusing to overwrite import resume record ${input.jobId}: it belongs to another store/profile`)
    }
    if (existing?.retired) throw new Error(`cannot reopen retired job ${input.jobId}`)
    const record: ResumeRecord = {
      version: 1,
      jobId: input.jobId,
      kind: input.kind,
      baseId: input.baseId,
      path: input.path,
      ...(input.directoryIdentity ? { directoryIdentity: input.directoryIdentity } : {}),
      ...(input.kind === 'reindex' ? { plan: input.plan } : {}),
      ...(input.sourceId !== undefined ? { sourceId: input.sourceId } : {}),
      ...(input.parentDirectoryId !== undefined ? { parentDirectoryId: input.parentDirectoryId } : {}),
      ...(input.importedBy !== undefined ? { importedBy: input.importedBy } : {}),
      ...(input.processingAsAdmin !== undefined ? { processingAsAdmin: input.processingAsAdmin } : {}),
      ...(input.requiresAD !== undefined ? { requiresAD: input.requiresAD } : {}),
      attempts,
      startedAt: input.startedAt ?? now,
      updatedAt: now,
      store: this.identity,
    }
    if (parseRecord(record) === undefined) throw new Error(`invalid import resume record: ${input.jobId}`)
    await this.writeRecord(record)
  }

  /**
   * Remove one job's record. A record belonging to another store is never
   * touched, even when the job id happens to match.
   */
  async forget(jobId: string, strict = false): Promise<void> {
    if (!JOB_ID.test(jobId)) return
    let record: ResumeRecord | undefined
    try {
      record = await this.readOne(jobId)
    } catch (error) {
      if (strict) throw new Error('Unable to confirm removal of the interrupted import', { cause: error })
      this.log(`could not read import resume record ${jobId}; retaining it: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    if (!record) return
    if (!this.matchesIdentity(record)) {
      if (strict) throw new Error('Unable to confirm removal of the interrupted import')
      this.log(`refusing to delete import resume record ${jobId}: it belongs to another store/profile`)
      return
    }
    await rm(join(this.directory, `${jobId}.json`), { force: true })
  }

  /**
   * Load records for boot. Corrupt or structurally invalid files are moved
   * aside (never deleted) so an operator can inspect them; stale temp files
   * from a crashed atomic write are removed.
   */
  async list(): Promise<ResumeRecord[]> {
    await this.ensureDirectory()
    await this.cleanupTemps()
    let entries: Dirent[]
    try {
      entries = await readdir(this.directory, { withFileTypes: true })
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return []
      throw error
    }
    const records: ResumeRecord[] = []
    for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
      if (!entry.isFile() || !entry.name.endsWith('.json')) continue
      const file = join(this.directory, entry.name)
      let text: string
      try {
        text = await readFile(file, 'utf8')
      } catch (error) {
        // A transient read failure (EACCES, EMFILE) is not corruption: keep
        // the record for the next boot instead of renaming it away.
        this.log(`could not read import resume record ${entry.name}; retaining it: ${error instanceof Error ? error.message : String(error)}`)
        continue
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch (error) {
        await this.quarantine(file, `corrupt JSON (${error instanceof Error ? error.message : String(error)})`)
        continue
      }
      const record = parseRecord(parsed)
      if (record === undefined) {
        await this.quarantine(file, 'invalid record shape')
        continue
      }
      if (`${record.jobId}.json` !== entry.name) {
        await this.quarantine(file, 'record filename does not match its job id')
        continue
      }
      // The old filename is the migration commit marker. Consuming the
      // new record while it remains would reauthorize a completed import.
      if (/^legacy-[0-9a-f]{64}$/.test(record.jobId)) {
        try {
          await lstat(join(this.identity.home, 'storages', LEGACY_RESUME_FILE))
          continue
        } catch (error) {
          if (!isErrno(error, 'ENOENT')) continue
        }
      }
      records.push(record)
    }
    return records.sort((left, right) => left.startedAt - right.startedAt || left.jobId.localeCompare(right.jobId))
  }

  /** Increment the attempt counter before actually retrying. */
  async incrementAttempt(record: ResumeRecord): Promise<ResumeRecord | undefined> {
    const current = await this.readOne(record.jobId)
    if (current === undefined || current.retired || !this.matchesIdentity(current)) return undefined
    const now = Date.now()
    const { lastError: _previousError, quotaStopped: _previousStop, quotaBlock: _previousBlock, ...rest } = current
    const next: ResumeRecord = {
      ...rest,
      attempts: current.attempts + 1,
      updatedAt: now,
      lastAttemptAt: now,
    }
    await this.writeRecord(next)
    return next
  }

  /** A confirmed suspension is not a failed recovery. A crash
   * before this write still counts, so restart loops remain bounded. */
  async suspend(jobId: string, charged?: number, startedAt?: number): Promise<ResumeRecord | undefined> {
    const current = await this.owned(jobId)
    if (!current || current.retired || current.quotaStopped || !charged || current.attempts !== charged
      || (startedAt !== undefined && current.startedAt !== startedAt)) return current
    const next = { ...current, attempts: charged - 1, updatedAt: Date.now() }
    await this.writeRecord(next)
    return next
  }

  /** Remember the last failure without consuming another attempt. */
  async markFailed(jobId: string, message: string, reason: 'retry' | 'terminal' | 'quota' = 'retry', quotaBlock?: ResumeRecord['quotaBlock']): Promise<void> {
    const current = await this.readOne(jobId)
    if (current === undefined || current.retired || !this.matchesIdentity(current)) return
    await this.writeRecord({
      ...current,
      updatedAt: Date.now(),
      lastError: message.slice(0, 2_000),
      ...(reason === 'quota' ? { quotaStopped: true, quotaBlock } : {}),
      ...(reason === 'terminal' ? {
        retired: true, attempts: MAX_RESUME_ATTEMPTS,
        ...(current.plan && { plan: { ...current.plan, roots: [] } }),
      } : {}),
    })
  }

  /**
   * Acquire the per-store resume lock. Returns `undefined` when another live
   * process owns it; a lock from a dead or recycled PID (same host) or one
   * older than a day is reclaimed.
   *
   * Keep a stable per-store SQLite write lock through release. The public
   * lease name may disappear during stale reclamation, so it cannot also
   * serialize contenders. The OS releases the guard on process death.
   */
  async acquireLock(): Promise<ResumeLock | undefined> {
    await this.ensureDirectory()
    const file = this.lockPath()
    const guard = new DatabaseSync(this.lockPath('guard'))
    let held = false
    try {
      try {
        guard.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
      } catch (error) {
        if ((((error as { errcode?: number }).errcode ?? 0) & 0xff) === 5) return undefined // SQLITE_BUSY / extended busy
        throw error
      }
      const lease = await this.claimLease(file)
      if (!lease) return undefined
      held = true
      return {
        release: async () => {
          if (!held) return
          held = false
          try { await lease.release() } finally { guard.close() }
        },
      }
    } finally {
      if (!held) guard.close()
    }
  }

  private async claimLease(file: string): Promise<ResumeLock | undefined> {
    const startId = await processStartIdentity(process.pid)
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const token = randomUUID()
      // Prepare a private inode before claiming the public name. A crash
      // during the write leaves only a disposable temp, never an unreadable
      // lease blocking the next process's only recovery pass.
      const temporary = `${file}.${process.pid}.${token}.tmp`
      let handle: FileHandle | undefined
      try {
        handle = await open(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600)
        await handle.writeFile(JSON.stringify({
          token,
          pid: process.pid,
          ...(startId !== undefined ? { startId } : {}),
          host: hostname(),
          createdAt: Date.now(),
          store: this.identity,
        }), 'utf8')
        await handle.chmod(0o600)
        await handle.sync()
        await handle.close()
        await link(temporary, file)
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) {
          this.log(`could not acquire the import resume lock: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        }
        if (attempt >= 2) return undefined
        const snapshot = await this.snapshotLock(file)
        if (snapshot === undefined) continue // vanished; retry the exclusive link
        if (!(await this.snapshotIsStale(snapshot))) return undefined
        if (!(await this.reclaimStaleLock(file, snapshot))) return undefined
        continue
      } finally {
        if (handle !== undefined) {
          await handle.close().catch(() => undefined)
          await unlink(temporary).catch(() => undefined)
        }
      }
      return {
        release: async () => {
          try {
            const parsed = JSON.parse(await readFile(file, 'utf8')) as { token?: unknown }
            if (parsed.token !== token) return
          } catch {
            return
          }
          await rm(file, { force: true }).catch(() => undefined)
        },
      }
    }
    return undefined
  }

  private lockPath(kind: 'guard' | 'resume' = 'resume'): string {
    // Keyed by store path: two stores may share a DSH_HOME without blocking
    // each other's resume passes.
    const key = createHash('sha256').update(this.identity.chunkStorePath).digest('hex').slice(0, 16)
    return join(this.directory, kind === 'guard' ? `.guard-${key}.sqlite` : `.resume-${key}.lock`)
  }

  /** Consistent inode + bytes snapshot; `open` keeps the same inode even if the
   *  path is renamed underneath us. */
  private async snapshotLock(file: string): Promise<LockSnapshot | undefined> {
    let handle: FileHandle | undefined
    try {
      handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW)
      const info = await handle.stat()
      const text = await handle.readFile('utf8')
      return { dev: info.dev, ino: info.ino, mtimeMs: info.mtimeMs, text }
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined
      // An unreadable/symlinked lock is left for the age fallback on the next
      // pass instead of being removed blind.
      this.log(`could not inspect the import resume lock: ${error instanceof Error ? error.message : String(error)}`)
      return undefined
    } finally {
      if (handle !== undefined) await handle.close().catch(() => undefined)
    }
  }

  private async snapshotIsStale(snapshot: LockSnapshot): Promise<boolean> {
    let parsed: { pid?: unknown; host?: unknown; createdAt?: unknown; startId?: unknown } | undefined
    try {
      parsed = JSON.parse(snapshot.text) as typeof parsed
    } catch {
      // A crash between O_EXCL creation and the write leaves an empty file.
      return Date.now() - snapshot.mtimeMs > UNREADABLE_LOCK_STALE_MS
    }
    const createdAt = isFiniteNumber(parsed?.createdAt) ? parsed!.createdAt! : snapshot.mtimeMs
    // PID liveness wins over age on the same host: a 50k-file import can run
    // longer than the age fallback, and stealing a live lock would resume the
    // same tree twice. The age fallback is only for another host, where PID
    // checks are meaningless.
    if (parsed?.host === hostname() && Number.isInteger(parsed?.pid)) {
      const pid = parsed.pid as number
      try {
        process.kill(pid, 0)
      } catch (error) {
        return isErrno(error, 'ESRCH')
      }
      // The PID exists, but it may belong to a different process that reused
      // the crashed owner's number. Only a matching start identity proves the
      // original owner is still alive. Records from older builds have no
      // startId; they cannot prove ownership, so they fall through to the age
      // fallback instead of staying live forever behind a recycled PID.
      const recorded = typeof parsed.startId === 'string' && parsed.startId !== '' ? parsed.startId : undefined
      if (recorded === undefined) return Date.now() - createdAt > LOCK_STALE_MS
      const current = await processStartIdentity(pid)
      // On a Linux host the exact start identity decides: a mismatch is a
      // recycled PID and an exact match is the live owner. If /proc is
      // unreadable there is no proof either way; age is the bounded fallback.
      if (current === undefined) return Date.now() - createdAt > LOCK_STALE_MS
      return current !== recorded
    }
    return Date.now() - createdAt > LOCK_STALE_MS
  }

  /**
   * Rename the judged-stale lock aside, then prove the moved inode/bytes are
   * still the snapshot. Returns true only when it is safe to retry creation.
   */
  private async reclaimStaleLock(file: string, snapshot: LockSnapshot): Promise<boolean> {
    const tombstone = `${file}.stale-${process.pid}-${randomUUID()}`
    try {
      await rename(file, tombstone)
    } catch (error) {
      // Someone else already reclaimed it; the next exclusive link decides.
      return isErrno(error, 'ENOENT')
    }
    let moved: Stats
    let text: string
    try {
      moved = await stat(tombstone)
      text = await readFile(tombstone, 'utf8')
    } catch (error) {
      this.log(`could not verify a reclaimed import resume lock: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
    const same = moved.ino === snapshot.ino && moved.dev === snapshot.dev && text === snapshot.text
    if (!same) {
      // We raced another boot and moved its fresh lock. Put it back without
      // overwriting a newer lease; if one already exists, leave it alone.
      try {
        await link(tombstone, file)
      } catch {
        // A newer lock is already in place; this temporary absence is harmless.
      }
      await unlink(tombstone).catch(() => undefined)
      this.log('kept a concurrently replaced import resume lock; this boot will not reclaim it')
      return false
    }
    await unlink(tombstone).catch(() => undefined)
    return true
  }

  private async readOne(jobId: string): Promise<ResumeRecord | undefined> {
    await this.ensureDirectory()
    try {
      const record = parseRecord(JSON.parse(await readFile(join(this.directory, `${jobId}.json`), 'utf8')))
      if (record?.jobId !== jobId) throw new Error('Invalid saved job')
      return record
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return undefined
      throw new Error('Unable to verify the saved processing job', { cause: error })
    }
  }

  private async ensureDirectory(): Promise<void> {
    // `storages` is shared with the rest of DSH; only set its mode when this
    // process creates it, never chmod a directory another component owns.
    const storages = join(this.identity.home, 'storages')
    await mkdir(storages, { recursive: true, mode: 0o700 })
    await this.ensureDirectoryEntry(storages, 'storages')
    await this.ensureDirectoryEntry(this.directory, 'knowledge-resume', true)
  }

  /**
   * Harden the resume directory on every use, not only on first creation. A
   * symlink (or a planted regular file) in the storage tree must not redirect
   * record writes; an existing world/group-readable directory is warned about
   * so an operator can fix permissions without the plugin silently writing
   * private source paths into it.
   */
  private async ensureDirectoryEntry(path: string, label: string, ownerOnly = false): Promise<void> {
    let info
    try {
      info = await lstat(path)
    } catch (error) {
      if (!isErrno(error, 'ENOENT')) throw error
      info = undefined
    }
    if (info === undefined) {
      try {
        await mkdir(path, { mode: 0o700 })
        await chmod(path, 0o700)
      } catch (error) {
        if (!isErrno(error, 'EEXIST')) throw error
        // Another boot created it between lstat and mkdir; verify that entry.
        info = await lstat(path)
      }
    }
    if (info !== undefined) {
      if (info.isSymbolicLink()) {
        throw new Error(`refusing to use the ${label} directory ${path}: it is a symbolic link`)
      }
      if (!info.isDirectory()) {
        throw new Error(`refusing to use the ${label} path ${path}: it is not a directory`)
      }
      if (ownerOnly && (info.mode & 0o077) !== 0 && !this.permissionsWarned) {
        this.permissionsWarned = true
        this.log(`the ${label} directory ${path} is accessible by group/others (mode ${(info.mode & 0o777).toString(8)}); consider chmod 700`)
      }
    }
  }

  private async writeRecord(record: ResumeRecord): Promise<void> {
    await this.ensureDirectory()
    const file = join(this.directory, `${record.jobId}.json`)
    const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`
    let handle: FileHandle | undefined
    try {
      handle = await open(
        temporary,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
        0o600,
      )
      await handle.writeFile(JSON.stringify(record), 'utf8')
      await handle.chmod(0o600)
      await handle.sync()
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    } finally {
      // A failed close must not mask the write error or leave the rename
      // pending; the temp file is already removed by the catch above.
      if (handle !== undefined) await handle.close().catch(() => undefined)
    }
    try {
      await rename(temporary, file)
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async cleanupTemps(): Promise<void> {
    let entries: Dirent[]
    try {
      entries = await readdir(this.directory, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith('.tmp')) continue
      const file = join(this.directory, entry.name)
      try {
        const info = await stat(file)
        if (Date.now() - info.mtimeMs < TEMP_STALE_MS) continue
        await unlink(file)
        this.log(`removed a stale import resume temp file: ${entry.name}`)
      } catch {
        // Another writer may have renamed/removed it first.
      }
    }
  }

  /**
   * Adopt the single `knowledge-resume.json` written by 0.9.21. It has no store
   * identity or kind. Only the boot pass holding the recovery lock may
   * claim it. A read-only listing must never change database ownership.
   */
  async migrateLegacy(material: string | undefined, hasBase: (id: string) => boolean): Promise<void> {
    const legacy = join(this.identity.home, 'storages', LEGACY_RESUME_FILE)
    let text: string
    try {
      text = await readFile(legacy, 'utf8')
    } catch (error) {
      if (isErrno(error, 'ENOENT')) return
      this.log(`could not read the 0.9.21 import resume record; leaving it in place: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch (error) {
      await this.quarantine(legacy, `corrupt legacy resume record (${error instanceof Error ? error.message : String(error)})`)
      return
    }
    const old = typeof parsed === 'object' && parsed !== null ? parsed as { baseId?: unknown; path?: unknown; startedAt?: unknown } : undefined
    if (old === undefined || typeof old.baseId !== 'string' || old.baseId.trim() === ''
      || typeof old.path !== 'string' || !isAbsolute(old.path)) {
      await this.quarantine(legacy, 'invalid legacy resume record')
      return
    }
    try {
      if (!hasBase(old.baseId) || !await soleProfileStore(this.identity.home, this.identity.chunkStorePath, material)) {
        this.log('Legacy knowledge-resume.json has no confirmed database owner. Saved for manual recovery.')
        return
      }
    } catch (error) {
      this.log(`Could not verify legacy import ownership. Saved for manual recovery: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    // A hard stop after the new intent lands must not create a second
    // attempt budget. Reuse the original record, including a terminal one.
    const startedAt = isFiniteNumber(old.startedAt) ? old.startedAt : undefined
    const key = JSON.stringify([this.identity, old.baseId, old.path, startedAt])
    const jobId = 'legacy-' + createHash('sha256').update(key).digest('hex')
    try {
      const existing = await this.readOne(jobId)
      if (!existing) {
        await this.remember({ jobId, kind: 'flat', baseId: old.baseId, path: old.path, startedAt })
      } else if (!this.matchesIdentity(existing) || existing.kind !== 'flat' || existing.baseId !== old.baseId
        || existing.path !== old.path || (startedAt !== undefined && existing.startedAt !== startedAt)) {
        throw new Error('Conflicting migration record')
      }
      await rm(legacy, { force: true })
      this.log('migrated the 0.9.21 import resume record to a per-job record')
    } catch (error) {
      this.log(`could not migrate the 0.9.21 import resume record; leaving it in place: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  private async quarantine(file: string, reason: string): Promise<void> {
    const target = `${file}.corrupt-${Date.now()}-${randomUUID().slice(0, 8)}`
    try {
      await rename(file, target)
      this.log(`quarantined an import resume record (${reason}) as ${target}`)
    } catch (error) {
      this.log(`could not quarantine an import resume record (${reason}): ${error instanceof Error ? error.message : String(error)}`)
    }
  }
}

// Root diagnostics describe the scan, not an attempted file. Retain the
// existing error detail wire format without counting warnings toward ETA.
export function failedItems(job: { kind: string; failed?: number; errors: readonly { file: string }[] }): number {
  if (job.failed !== undefined) return job.failed
  return job.kind === 'directory' ? job.errors.reduce((n, item) => n + Number(item.file !== '.'), 0) : job.errors.length
}
