import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CitationBackfill } from '../src/knowledge/citation-backfill.js'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import type { Store } from '../src/knowledge/store.js'

const doc = { id: 'a', baseId: 'library', sourceType: 'file' as const, title: 'Contract',
  fileName: 'A.pdf', rawFilePath: 'doc.pdf', sourceHash: 'v1', charCount: 8, chunkCount: 1, createdAt: 1000 }
const page = { width: 100, height: 100, words: [{ text: 'signed', line: 1, x: .11, y: .42, w: .2, h: .04 }] }

it('survives reopen, invalidates all pages atomically on any publication change and rejects old completions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'words-'))
  const path = join(dir, 'test.sqlite')
  let db = new ChunkDatabase(path)
  try {
    db.putDocumentRow(doc)
    const first = db.citationWords.generation(doc.id)!
    expect(db.citationWords.save(doc.id, first.token, 0, 'eng', page)).toBe(true)
    db.citationWords.advance(doc.id, first, 2)
    db.close()
    db = new ChunkDatabase(path)
    const cache = db.citationWords
    expect(cache.generation(doc.id)).toEqual({ token: first.token, nextPage: 1 })
    expect(cache.read(doc.id, first.token, 0, 'eng')).toEqual(page)
    expect(cache.read(doc.id, first.token, 0, 'spa')).toBeUndefined()
    expect(cache.read(doc.id, first.token, 1, 'eng')).toBeUndefined()
    let current = { ...doc }
    for (const change of [{ fileName: 'B.pdf' }, { title: 'Revised' }, { sourceHash: 'v2' }, { charCount: 12 }]) {
      const was = cache.generation(doc.id)!
      current = { ...current, ...change }
      db.putDocumentRow(current)
      const now = cache.generation(doc.id)!
      expect(now.nextPage).toBe(0)
      expect(now.token).not.toBe(was.token)
      expect(cache.read(doc.id, now.token, 0, 'eng')).toBeUndefined()
      expect(cache.save(doc.id, was.token, 0, 'eng', page)).toBe(false)
      expect(cache.save(doc.id, now.token, 0, 'eng', page)).toBe(true)
    }
    const beforeDelete = cache.generation(doc.id)!
    db.deleteDocumentRow(doc.id)
    expect(cache.generation(doc.id)).toBeUndefined()
    db.putDocumentRow(current)
    expect(cache.save(doc.id, beforeDelete.token, 0, 'eng', page)).toBe(false)
    expect(cache.read(doc.id, cache.generation(doc.id)!.token, 0, 'eng')).toBeUndefined()
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('persists missed pages, finishes later pages and retries only the missed pages while idle', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'deferred-'))
  const path = join(dir, 'test.sqlite')
  let db = new ChunkDatabase(path)
  try {
    const lifetime = new AbortController()
    const now = Date.now() + 60_000
    db.putDocumentRow(doc)
    const token = db.citationWords.generation(doc.id)!.token
    const seen: number[] = []
    const run = (time: number, fail: boolean) => {
      const store = { citationWords: db.citationWords, citationBatch: db.citationBatch.bind(db),
        getDocumentHeader: db.getDocumentHeaderRow.bind(db) } as unknown as Store
      return new CitationBackfill().tick(store, () => true, () => true, async (_doc, first, _signal, advance) => {
        for (let page = first; page < 3; page++) {
          seen.push(page)
          if (!advance(3, page === 1 && fail)) break
        }
      }, lifetime.signal, time)
    }
    await run(now, true)
    expect(seen).toEqual([0, 1, 2])
    db.close()
    db = new ChunkDatabase(path)
    await run(now + 299_999, false)
    expect(seen).toEqual([0, 1, 2])
    await run(now + 300_000, true)
    await run(now + 300_001, true)
    await run(now + 600_000, false)
    await run(now + 900_000, false)
    expect(seen).toEqual([0, 1, 2, 1, 1])
    expect(db.citationWords.due(doc.id, token, now + 900_000)).toBeUndefined()
    db.putDocumentRow({ ...doc, fileName: 'renamed.pdf' })
    expect(db.citationWords.advance(doc.id, { token, nextPage: 0 }, 3, now)).toBe(false)
    const current = db.citationWords.generation(doc.id)!
    expect(db.citationWords.advance(doc.id, current, 3, now)).toBe(true)
    db.deleteDocumentRow(doc.id)
    expect(db.citationWords.due(doc.id, current.token, now)).toBeUndefined()
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('yields to interactive work and resumes the uncommitted page', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    db.putDocumentRow(doc)
    const store = { citationWords: db.citationWords, citationBatch: db.citationBatch.bind(db),
      getDocumentHeader: db.getDocumentHeaderRow.bind(db) } as unknown as Store
    const work = new CitationBackfill()
    const epoch = new AbortController()
    const run = vi.fn(async (_doc: unknown, _page: number, signal: AbortSignal, advance: (count: number) => boolean) => {
      if (run.mock.calls.length === 1) work.foreground()
      signal.throwIfAborted()
      advance(2)
    })
    const tick = (idle = true, enabled = true) => work.tick(store, () => idle, () => enabled, run, epoch.signal, Date.now() + 60_000)
    await tick(false)
    expect(run).not.toHaveBeenCalled()
    await tick()
    expect(db.citationWords.generation(doc.id)?.nextPage).toBe(0)
    await Promise.all([tick(), tick()])
    expect(db.citationWords.generation(doc.id)?.nextPage).toBe(1)
    await tick()
    expect(run.mock.calls.map(call => call[1])).toEqual([0, 0, 1])
    expect(db.citationWords.generation(doc.id)?.nextPage).toBe(-1)
    epoch.abort()
    await tick()
    expect(run).toHaveBeenCalledTimes(3)
  } finally { db.close() }
})
