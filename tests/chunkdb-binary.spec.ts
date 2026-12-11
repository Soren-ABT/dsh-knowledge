import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'

const original = process.env.KB_VECTOR_CACHE_LIMIT

afterEach(() => {
  vi.unstubAllEnvs()
  if (original === undefined) delete process.env.KB_VECTOR_CACHE_LIMIT
  else process.env.KB_VECTOR_CACHE_LIMIT = original
  vi.resetModules()
})

describe('ChunkDatabase binary coarse lane', () => {
  it('bounds all cached bases and scores the uncached tail without dropping the last hit', async () => {
    vi.stubEnv('KB_VECTOR_CACHE_BYTES', '24000')
    vi.resetModules()
    const { ChunkDatabase } = await import('../src/knowledge/chunkdb.js')
    const db = new ChunkDatabase(':memory:')
    try {
      const state = db as unknown as { vectorCache: Map<string, { bytes: number }> }
      for (let n = 0; n < 6; n++) {
        const baseId = 'base' + n
        db.putChunkBatch(Array.from({ length: 750 }, (_, i) => ({
          id: baseId + i, docId: 'd' + n, baseId, index: i, text: 'a', embedding: i === 749 ? [1, 0] : [-1, 0],
        })))
        for (let pass = 0; pass < 2; pass++) {
          expect(await db.vector([1, 0], [baseId], 1)).toMatchObject({ total: 750, hits: [{ id: baseId + 749 }] })
          expect([...state.vectorCache.values()].reduce((sum, cache) => sum + cache.bytes, 0)).toBeLessThanOrEqual(24000)
        }
      }
      const stop = new AbortController()
      setImmediate(() => stop.abort())
      await expect(db.vector([1, 0], ['base0'], 5, undefined, undefined, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
    } finally { db.close() }
  })

  it('uses Hamming candidates and exact rescoring when the cache limit is exceeded', async () => {
    process.env.KB_VECTOR_CACHE_LIMIT = '1'
    vi.resetModules()
    const { ChunkDatabase } = await import('../src/knowledge/chunkdb.js')
    const db = new ChunkDatabase(':memory:')
    db.putChunkBatch([
      { id: 'a', docId: 'd1', baseId: 'b1', index: 0, text: 'a', embedding: [1, 0, 0, 0], embeddingModel: 'm' },
      { id: 'b', docId: 'd1', baseId: 'b1', index: 1, text: 'b', embedding: [0, 1, 0, 0], embeddingModel: 'm' },
      { id: 'c', docId: 'd2', baseId: 'b1', index: 2, text: 'c', embedding: [0, 0, 1, 0], embeddingModel: 'm' },
    ])
    const ranked = await db.vector([1, 0, 0, 0], ['b1'], 3)
    expect(ranked.hits[0]?.id).toBe('a')
    expect(ranked.hits[0]!.score).toBeGreaterThan(ranked.hits[1]!.score)
    const filtered = await db.vector([1, 0, 0, 0], ['b1'], 3, { excludeDocIds: ['d1'] })
    expect(filtered.hits.map(hit => hit.id)).toEqual(['c'])
    db.close()
  })

  it.each(['1', '500'])('reflects publication, deletion and access filtering immediately at cache limit %s', async limit => {
    process.env.KB_VECTOR_CACHE_LIMIT = limit
    vi.resetModules()
    const { ChunkDatabase } = await import('../src/knowledge/chunkdb.js')
    const db = new ChunkDatabase(':memory:')
    const row = (id: string, docId: string, embedding: number[]) => ({ id, docId, baseId: 'b', index: 0, text: id, embedding })
    try {
      db.putChunkBatch([row('a', 'old', [-1, 0]), row('b', 'other', [0.5, 1])])
      expect((await db.vector([1, 0], ['b'], 1)).hits[0]?.id).toBe('b')
      db.putChunks([row('new', 'added', [1, 0])])
      expect((await db.vector([1, 0], ['b'], 1)).hits[0]?.id).toBe('new')
      expect(await db.vector([1, 0], ['b'], 1, { docIds: ['old'] })).toMatchObject({ total: 1, hits: [{ id: 'a' }] })
      const doc = { id: 'added', title: 'new', baseId: 'b', sourceType: 'text' as const, charCount: 10, chunkCount: 1, createdAt: 1 }
      db.publishDocumentGeneration(doc, [row('replacement', 'added', [1, 0, 0])], 1, doc)
      expect((await db.vector([1, 0, 0], ['b'], 1)).hits[0]?.id).toBe('replacement')
      expect((await db.vector([1, 0], ['b'], 3)).hits.map(hit => hit.id)).toEqual(['b', 'a'])
      await db.deleteChunks('added', 'b')
      expect(await db.vector([1, 0, 0], ['b'], 3)).toMatchObject({ total: 2, hits: [] })
      await db.deleteChunksByBase('b')
      expect(await db.vector([1, 0], ['b'], 3)).toEqual({ total: 0, hits: [] })
    } finally { db.close() }
  })

  it('sees a second writer immediately and resumes a time-limited cold scan without duplicate vectors', async () => {
    process.env.KB_VECTOR_CACHE_LIMIT = '1'
    vi.resetModules()
    const { ChunkDatabase } = await import('../src/knowledge/chunkdb.js')
    const dir = await mkdtemp(join(tmpdir(), 'kb-writers-'))
    const path = join(dir, 'chunks.sqlite')
    const first = new ChunkDatabase(path)
    const second = new ChunkDatabase(path)
    try {
      first.putChunks(Array.from({ length: 300 }, (_, index) => ({
        id: String(index), docId: 'original', baseId: 'b', index, text: 'original', embedding: [-1, 0],
      })))
      const now = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(1_000)
      try { await expect(first.vector([1, 0], ['b'], 1, undefined, 30)).rejects.toMatchObject({ name: 'TimeoutError' }) }
      finally { now.mockRestore() }
      expect((await first.vector([1, 0], ['b'], 1)).total).toBe(300)
      second.putChunks([{ id: 'wanted', docId: 'new', baseId: 'b', index: 0, text: 'new', embedding: [1, 0] }])
      expect(await first.vector([1, 0], ['b'], 1)).toMatchObject({ total: 301, hits: [{ id: 'wanted' }] })
    } finally { second.close(); first.close(); await rm(dir, { recursive: true, force: true }) }
  })
})
