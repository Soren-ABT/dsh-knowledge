import { afterEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import {
  CHUNK_STORAGE_BYTES,
  DOCUMENT_ROW_BYTES,
  ESTIMATE_CHARS_PER_TOKEN,
  UPLOAD_FILE_OVERHEAD_BYTES,
  chunkCharacterBudget,
  estimateFileChunkCount,
  estimateFileStorageBytes,
  estimatePathChunkCount,
  estimatePathImportBytes,
  storedDocumentBytes,
} from '../src/knowledge/storage-estimate.js'
import { materialRoot, soleProfileStore } from '../src/knowledge/storage-owner.js'
import { RawFileStorage } from '../src/knowledge/store.js'

const dirs: string[] = []
afterEach(async () => {
  while (dirs.length > 0) await rm(dirs.pop()!, { recursive: true, force: true })
})

describe('storage estimate arithmetic', () => {
  it('uses the same per-document formula as storedDocumentBytes', () => {
    expect(UPLOAD_FILE_OVERHEAD_BYTES).toBe(DOCUMENT_ROW_BYTES)
    const size = 8192
    const chunks = estimateFileChunkCount(size, 1024)
    expect(estimateFileStorageBytes(size, 1024)).toBe(storedDocumentBytes(size, size, chunks))
    expect(estimateFileStorageBytes(0, 1024)).toBe(DOCUMENT_ROW_BYTES)
  })

  it('converts token budget to character budget before estimating chunks', () => {
    expect(chunkCharacterBudget(1000)).toBe(Math.round(1000 * ESTIMATE_CHARS_PER_TOKEN))
    expect(estimateFileChunkCount(0, 1000)).toBe(0)
    expect(estimateFileChunkCount(100, 1000)).toBe(1)
    expect(estimateFileChunkCount(7001, 1000)).toBe(3)
  })

  it('uses per-file chunk ceilings and charges 512-byte directory rows', () => {
    const budget = chunkCharacterBudget(1000) // 3500 chars
    const fileBytes = [budget + 100, budget + 100, budget + 100]
    expect(estimatePathChunkCount(3, fileBytes.reduce((a, b) => a + b, 0), 1000, fileBytes)).toBe(6)
    const totalBytes = fileBytes.reduce((a, b) => a + b, 0)
    expect(estimatePathImportBytes(3, totalBytes, 1000, { directories: 2, fileBytes })).toBe(
      totalBytes * 2 + (3 + 2) * DOCUMENT_ROW_BYTES + 6 * CHUNK_STORAGE_BYTES,
    )
  })
})

describe('storage ownership isolation', () => {
  it('isolates a second SQLite database in the same directory and rejects identity mismatch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-owner-'))
    dirs.push(dir)
    const primaryDb = join(dir, 'primary.sqlite')
    const secondaryDb = join(dir, 'secondary.sqlite')
    for (const file of [primaryDb, secondaryDb]) {
      const db = new DatabaseSync(file)
      db.exec('CREATE TABLE chunk (chunk_id TEXT PRIMARY KEY)')
      db.close()
    }
    const idA = 'a'.repeat(32)
    const idB = 'b'.repeat(32)
    const rootA = await materialRoot(primaryDb, idA, false)
    expect(rootA).toBe(dir)
    // Same database with wrong identity must be rejected.
    await expect(materialRoot(primaryDb, idB, false)).rejects.toThrow(/ownership does not match/)
    // A second database in the same directory gets an isolated material root.
    const rootB = await materialRoot(secondaryDb, idB, false)
    expect(rootB).not.toBe(dir)
    expect(rootB).toContain('knowledge-stores')
    // Reopening secondary with the same identity succeeds.
    expect(await materialRoot(secondaryDb, idB, true)).toBe(rootB)
    // Reopening secondary with a wrong identity fails.
    await expect(materialRoot(secondaryDb, idA, true)).rejects.toThrow(/ownership does not match/)
  })

  it('checks soleProfileStore accurately when another knowledge database exists alongside', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kb-sole-'))
    dirs.push(home)
    const storages = join(home, 'storages')
    await mkdir(storages, { recursive: true })
    const dbPath = join(storages, 'knowledge-chunks.sqlite')
    const db = new DatabaseSync(dbPath)
    db.exec('CREATE TABLE chunk (chunk_id TEXT PRIMARY KEY)')
    db.close()
    expect(await soleProfileStore(home, dbPath, storages)).toBe(true)

    const otherPath = join(storages, 'other-knowledge.sqlite')
    const other = new DatabaseSync(otherPath)
    other.exec('CREATE TABLE chunk (chunk_id TEXT PRIMARY KEY)')
    other.close()
    expect(await soleProfileStore(home, dbPath, storages)).toBe(false)
  })
})

describe('RawFileStorage atomic writes', () => {
  it('writes atomically via temp + rename, reports size, and hides stale .tmp files', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-raw-atomic-'))
    dirs.push(dir)
    const raw = new RawFileStorage(dir)
    const rel = await raw.write('base-1', 'doc-1', '.txt', Buffer.from('hello atomic world'))
    expect(rel).toBe('base-1/doc-1.txt')
    expect(await raw.size(rel)).toBe(18)
    expect(Buffer.from((await raw.read(rel))!).toString('utf8')).toBe('hello atomic world')

    // Overwrite atomically
    await raw.write('base-1', 'doc-1', '.txt', Buffer.from('updated content'))
    expect(Buffer.from((await raw.read(rel))!).toString('utf8')).toBe('updated content')

    // No temp files left behind
    const entries = await readdir(join(dir, 'base-1'))
    expect(entries).toEqual(['doc-1.txt'])

    // Stale .tmp files are ignored by listAll
    await writeFile(join(dir, 'base-1', 'stale.tmp'), 'partial')
    expect(await raw.listAll()).toEqual(['base-1/doc-1.txt'])
  })
})
