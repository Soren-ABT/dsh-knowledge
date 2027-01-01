import { mkdtempSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { WalCheckpoint } from '../src/knowledge/wal-checkpoint.js'

const closes: Array<() => void> = []
afterEach(() => { while (closes.length) closes.pop()!() })

function pathForStore(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb checkpoint '))
  closes.push(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'chunks 测试 #100%.sqlite')
}
function seed(path: string) {
  const db = new DatabaseSync(path)
  closes.push(() => db.close())
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE passage(value TEXT); INSERT INTO passage VALUES (1)')
  return db
}
function walSize(path: string) { return statSync(path + '-wal', { throwIfNoEntry: false })?.size ?? 0 }

it('coalesces background passes and truncates without losing committed rows', async () => {
  const path = pathForStore(), db = seed(path), checkpoint = new WalCheckpoint(path)
  expect(walSize(path)).toBeGreaterThan(0)
  const pass = checkpoint.run()
  expect(checkpoint.busy).toBe(true)
  expect(checkpoint.run()).toBe(pass)
  await pass
  expect(checkpoint.busy).toBe(false)
  expect(walSize(path)).toBe(0)
  expect(db.prepare('SELECT value FROM passage').get()?.value).toBe('1')
})

it('leaves an active reader on its snapshot, then reclaims space on the next pass', async () => {
  const path = pathForStore(), writer = seed(path), reader = new DatabaseSync(path, { readOnly: true })
  closes.push(() => reader.close())
  const checkpoint = new WalCheckpoint(path)
  reader.exec('BEGIN')
  const count = () => reader.prepare('SELECT count(*) AS n FROM passage').get()?.n
  expect(count()).toBe(1)
  writer.exec('INSERT INTO passage VALUES (2)')
  expect(await checkpoint.run()).toBe('blocked')
  expect(walSize(path)).toBeGreaterThan(0)
  expect(count()).toBe(1)
  reader.exec('COMMIT')
  expect(await checkpoint.run()).toBe('done')
  expect(walSize(path)).toBe(0)
  expect(count()).toBe(2)
})

it('yields to an uncommitted writer and preserves both transactions on reopen', async () => {
  const path = pathForStore(), db = seed(path), checkpoint = new WalCheckpoint(path)
  db.exec('BEGIN IMMEDIATE; INSERT INTO passage VALUES (2)')
  // PASSIVE can copy all committed frames, but TRUNCATE cannot take the lock.
  expect(await checkpoint.run()).toBe('blocked')
  expect(walSize(path)).toBeGreaterThan(0)
  db.exec('COMMIT')
  await checkpoint.run()
  expect(walSize(path)).toBe(0)
  const reopened = new DatabaseSync(path, { readOnly: true })
  closes.push(() => reopened.close())
  expect(reopened.prepare('SELECT value FROM passage ORDER BY value').all()).toEqual([{ value: '1' }, { value: '2' }])
  expect(reopened.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
})

it('never creates a missing file or changes a replacement', async () => {
  const path = pathForStore()
  const original = new DatabaseSync(path)
  original.exec('CREATE TABLE original(value TEXT)')
  original.close()
  const checkpoint = new WalCheckpoint(path)
  renameSync(path, path + '.old')
  await checkpoint.run()
  expect(statSync(path, { throwIfNoEntry: false })).toBeUndefined()
  const replacement = seed(path), before = walSize(path)
  expect(before).toBeGreaterThan(0)
  await checkpoint.run()
  expect(walSize(path)).toBe(before)
  expect(replacement.prepare('SELECT value FROM passage').get()?.value).toBe('1')
})

it('cancels queued work on close and cannot reopen a retired store', async () => {
  const path = pathForStore(), db = seed(path), checkpoint = new WalCheckpoint(path)
  const pass = checkpoint.run()
  await checkpoint.close()
  await pass
  expect(checkpoint.busy).toBe(false)
  const late = checkpoint.run()
  expect(checkpoint.busy).toBe(false)
  await late
  expect(db.prepare('SELECT value FROM passage').get()?.value).toBe('1')
})

it('skips small and in-memory databases and removes the periodic check on close', async () => {
  expect(WalCheckpoint.watch(':memory:')).toBeUndefined()
  const path = pathForStore()
  seed(path)
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const checkpoint = WalCheckpoint.watch(path)!
  try {
    const check = vi.spyOn(checkpoint, 'checkSize')
    const run = vi.spyOn(checkpoint, 'run')
    vi.advanceTimersByTime(30_000)
    expect(check).toHaveBeenCalledTimes(1)
    await check.mock.results[0].value
    expect(run).not.toHaveBeenCalled()
    await checkpoint.close()
    vi.advanceTimersByTime(60_000)
    expect(check).toHaveBeenCalledTimes(1)
  } finally {
    await checkpoint.close()
    vi.useRealTimers()
  }
})

it('ChunkDatabase keeps automatic checkpoints enabled and drains maintenance on close', async () => {
  const path = pathForStore()
  const chunkDb = new ChunkDatabase(path)
  const { db, backgroundCheckpoint } = chunkDb as unknown as { db: DatabaseSync; backgroundCheckpoint: WalCheckpoint }
  try {
    expect(db.prepare('PRAGMA wal_autocheckpoint').get()?.wal_autocheckpoint).toBeGreaterThan(0)
    void backgroundCheckpoint.run()
    expect(backgroundCheckpoint.busy).toBe(true)
    expect(chunkDb.reclaimSpace()).toEqual({ vacuumed: false, reclaimedBytes: 0 })
  } finally {
    await chunkDb.close()
  }
  expect(backgroundCheckpoint.busy).toBe(false)
})

it('releases a real oversized WAL left by a bulk write', async () => {
  const path = pathForStore(), db = seed(path), checkpoint = new WalCheckpoint(path)
  db.exec('INSERT INTO passage VALUES (zeroblob(67108864))')
  expect(walSize(path)).toBeGreaterThan(64 * 1024 * 1024)
  await checkpoint.checkSize()
  expect(walSize(path)).toBe(0)
  expect(db.prepare('SELECT sum(length(value)) AS n FROM passage').get()?.n).toBe(67108865)
})

it('skips at most one check after repeated stalls, and notices large growth immediately', async () => {
  const path = pathForStore(), db = seed(path), checkpoint = new WalCheckpoint(path)
  db.exec('PRAGMA wal_autocheckpoint=1000; PRAGMA wal_checkpoint(TRUNCATE)')
  const reader = new DatabaseSync(path, { readOnly: true })
  closes.push(() => reader.close())
  reader.exec('BEGIN')
  const count = reader.prepare('SELECT count(*) n FROM passage')
  expect(count.get()?.n).toBe(1)
  const bulk = () => db.exec(`WITH RECURSIVE n(k) AS (VALUES(1) UNION ALL SELECT k+1 FROM n WHERE k<1024)
    INSERT INTO passage SELECT zeroblob(65536) FROM n`)
  bulk()
  const run = vi.spyOn(checkpoint, 'run')
  await checkpoint.checkSize()
  await checkpoint.checkSize()
  expect(run).toHaveBeenCalledTimes(2)
  bulk()
  await checkpoint.checkSize()
  expect(run).toHaveBeenCalledTimes(3)
  await checkpoint.checkSize()
  expect(run).toHaveBeenCalledTimes(4)
  db.exec('INSERT INTO passage VALUES (2)')
  await checkpoint.checkSize()
  expect(run).toHaveBeenCalledTimes(4)
  await checkpoint.checkSize()
  expect(run).toHaveBeenCalledTimes(5)
  expect(count.get()?.n).toBe(1)
  reader.exec('COMMIT')
  // Ending the snapshot does not change the WAL size. Do not defer forever.
  await checkpoint.checkSize()
  expect(run).toHaveBeenCalledTimes(5)
  await checkpoint.checkSize()
  expect(run).toHaveBeenCalledTimes(6)
  expect(walSize(path)).toBe(0)
  expect(count.get()?.n).toBe(2050)
})
