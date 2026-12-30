import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { CitationBackfill } from '../src/knowledge/citation-backfill.js'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { documentRevision } from '../src/knowledge/publication.js'
import type { Store } from '../src/knowledge/store.js'
import type { KnowledgeDocument } from '../src/knowledge/types.js'

const baseDoc: KnowledgeDocument = {
  id: 'a',
  baseId: 'library',
  sourceType: 'file',
  title: 'Contract',
  fileName: 'A.pdf',
  mimeType: 'application/pdf',
  rawFilePath: 'doc.pdf',
  contentHash: 'v1',
  charCount: 8,
  chunkCount: 1,
  createdAt: 1000,
  updatedAt: 1000,
}
const page = { width: 100, height: 100, words: [{ text: 'signed', line: 1, x: 0.11, y: 0.42, w: 0.2, h: 0.04 }] }

function makeStore(db: ChunkDatabase, docs: Map<string, KnowledgeDocument>): Store {
  return {
    citationWords: db.citationWords,
    listDocuments: () => [...docs.values()],
    getDocument: (id: string) => docs.get(id),
  } as unknown as Store
}

it('survives reopen, invalidates all pages atomically on any publication change and rejects old completions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'words-'))
  const path = join(dir, 'test.sqlite')
  let db = new ChunkDatabase(path)
  try {
    let current = { ...baseDoc }
    const pub = () => documentRevision(current)
    const first = db.citationWords.generation(current.id, pub())!
    expect(db.citationWords.save(current.id, first.token, 0, 'eng', page)).toBe(true)
    db.citationWords.advance(current.id, first, 2)
    db.close()

    db = new ChunkDatabase(path)
    const cache = db.citationWords
    expect(cache.generation(current.id, pub())).toEqual({ token: first.token, nextPage: 1 })
    expect(cache.read(current.id, first.token, 0, 'eng')).toEqual(page)
    expect(cache.read(current.id, first.token, 0, 'spa')).toBeUndefined()
    expect(cache.read(current.id, first.token, 1, 'eng')).toBeUndefined()

    for (const change of [{ fileName: 'B.pdf' }, { title: 'Revised' }, { contentHash: 'v2' }, { charCount: 12 }]) {
      const was = cache.generation(current.id, pub())!
      current = { ...current, ...change }
      const now = cache.generation(current.id, pub())!
      expect(now.nextPage).toBe(0)
      expect(now.token).not.toBe(was.token)
      expect(cache.read(current.id, now.token, 0, 'eng')).toBeUndefined()
      expect(cache.save(current.id, was.token, 0, 'eng', page)).toBe(false)
      expect(cache.save(current.id, now.token, 0, 'eng', page)).toBe(true)
    }

    const beforeDelete = cache.generation(current.id, pub())!
    cache.invalidate(current.id)
    const afterRecreate = cache.generation(current.id, pub())!
    expect(afterRecreate.token).not.toBe(beforeDelete.token)
    expect(cache.save(current.id, beforeDelete.token, 0, 'eng', page)).toBe(false)
    expect(cache.read(current.id, afterRecreate.token, 0, 'eng')).toBeUndefined()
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
    const docs = new Map<string, KnowledgeDocument>([[baseDoc.id, { ...baseDoc }]])
    const token = db.citationWords.generation(baseDoc.id, documentRevision(baseDoc))!.token
    const seen: number[] = []
    const run = (time: number, fail: boolean) => {
      const store = makeStore(db, docs)
      return new CitationBackfill().tick(store, () => true, () => true, async (_doc, first, _signal, advance) => {
        for (let p = first; p < 3; p++) {
          seen.push(p)
          if (!advance(3, p === 1 && fail)) break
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
    expect(db.citationWords.due(baseDoc.id, token, now + 900_000)).toBeUndefined()

    const renamed = { ...baseDoc, fileName: 'renamed.pdf' }
    docs.set(baseDoc.id, renamed)
    const current = db.citationWords.generation(baseDoc.id, documentRevision(renamed))!
    expect(db.citationWords.advance(baseDoc.id, { token, nextPage: 0 }, 3, now)).toBe(false)
    expect(db.citationWords.advance(baseDoc.id, current, 3, now)).toBe(true)

    db.citationWords.invalidate(baseDoc.id)
    expect(db.citationWords.due(baseDoc.id, current.token, now)).toBeUndefined()
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('yields to interactive work and resumes the uncommitted page', async () => {
  const db = new ChunkDatabase(':memory:')
  try {
    const docs = new Map<string, KnowledgeDocument>([[baseDoc.id, { ...baseDoc }]])
    const store = makeStore(db, docs)
    const pub = documentRevision(baseDoc)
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
    expect(db.citationWords.generation(baseDoc.id, pub)?.nextPage).toBe(0)
    await Promise.all([tick(), tick()])
    expect(db.citationWords.generation(baseDoc.id, pub)?.nextPage).toBe(1)
    await tick()
    expect(run.mock.calls.map(call => call[1])).toEqual([0, 0, 1])
    expect(db.citationWords.generation(baseDoc.id, pub)?.nextPage).toBe(-1)
    epoch.abort()
    await tick()
    expect(run).toHaveBeenCalledTimes(3)
  } finally {
    db.close()
  }
})
