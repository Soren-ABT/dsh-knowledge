import { mkdtempSync, renameSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { WalCheckpoint } from '../src/knowledge/wal-checkpoint.js'

const closes: Array<() => void> = []
afterEach(() => { while (closes.length) closes.pop()!() })

function pathForStore(): string {
  const dir = mkdtempSync(join(tmpdir(), 'kb checkpoint '))
  closes.push(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'chunks with spaces.sqlite')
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
  await Promise.all([pass, checkpoint.drain()])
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
  await checkpoint.run()
  expect(walSize(path)).toBeGreaterThan(0)
  expect(count()).toBe(1)
  reader.exec('COMMIT')
  await checkpoint.run()
  expect(walSize(path)).toBe(0)
  expect(count()).toBe(2)
})

it('retires queued maintenance and never creates a missing file or changes a replacement', async () => {
  const path = pathForStore()
  const original = new DatabaseSync(path)
  original.exec('CREATE TABLE original(value TEXT)')
  original.close()
  const checkpoint = new WalCheckpoint(path)
  const pass = checkpoint.run()
  checkpoint.retire()
  await pass
  renameSync(path, path + '.old')
  await checkpoint.run()
  expect(statSync(path, { throwIfNoEntry: false })).toBeUndefined()
  const replacement = seed(path), before = walSize(path)
  expect(before).toBeGreaterThan(0)
  await checkpoint.run()
  expect(walSize(path)).toBe(before)
  expect(replacement.prepare('SELECT value FROM passage').get()?.value).toBe('1')
})

it('retireAsync stops an active checkpoint pass cleanly without blocking the event loop', async () => {
  const path = pathForStore(), db = seed(path), checkpoint = new WalCheckpoint(path)
  const pass = checkpoint.run()
  await checkpoint.retireAsync(250)
  await pass
  expect(checkpoint.busy).toBe(false)
  expect(db.prepare('SELECT value FROM passage').get()?.value).toBe('1')
})

it('ChunkDatabase keeps SQLite wal_autocheckpoint enabled and closes cleanly via closeAsync', async () => {
  const path = pathForStore()
  const chunkDb = new ChunkDatabase(path)
  const raw = (chunkDb as unknown as { db: DatabaseSync }).db
  const auto = raw.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint: number }
  expect(auto.wal_autocheckpoint).toBeGreaterThan(0)
  expect(chunkDb.storageIdentity()).toMatch(/^[0-9a-f]{32}$/)
  expect(chunkDb.hasStoredContent()).toBe(false)
  await chunkDb.closeAsync()
})
