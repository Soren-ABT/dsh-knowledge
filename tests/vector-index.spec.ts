import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { BLOCK_ROWS, DenseShortlist, packPage, QuantizedCandidates } from '../src/knowledge/vector-quantization.js'
import type { KnowledgeChunk } from '../src/knowledge/types.js'

const int8 = { vectorMode: 'int8', embeddingModel: 'test' } as const
const vector = (seed: number, dimensions = 33) =>
  Array.from({ length: dimensions }, (_, i) => Math.sin((seed + 17) * (i + 13) * 317.826))
const row = (i: number, embedding: number[] = [1, 0]): KnowledgeChunk => ({
  id: 'k' + i, baseId: 'a', docId: 'd' + Math.floor(i / 20), index: i, text: 'item ' + i,
  embedding, embeddingModel: 'test',
})
const rows = (n: number) => Array.from({ length: n }, (_, i) => row(i))
const tick = () => new Promise<void>(resolve => setImmediate(resolve))

async function fileStore(n = 640) {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-index-'))
  const path = join(dir, 'chunks.sqlite')
  const db = new ChunkDatabase(path)
  const raw = new DatabaseSync(path)
  const exists = () => !!raw.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'vector_page_v2'").get()
  const dirty = () => raw.prepare('SELECT count(*) AS n FROM vector_dirty_v2').get()?.n
  let closed = false
  const close = () => {
    if (!closed) db.close()
    closed = true
  }
  onTestFinished(async () => {
    vi.restoreAllMocks()
    close()
    raw.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  if (n) db.putChunkBatch(rows(n))
  return { db, raw, path, exists, dirty, close }
}

function forceSlices() {
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => (now += 10))
}

/** A single large component sets the int8 scale. Individually small
 * positive components disappear, while alternating, slightly larger
 * components round up. Their true cosine order is reversed by rounding. */
function sparseFamily(dim: number, relevant: number, others: number) {
  const query = [1, ...Array(dim - 1).fill(1 / Math.sqrt(dim - 1))]
  const chunks = Array.from({ length: relevant + others }, (_, i) =>
    row(i, [1, ...Array.from({ length: dim - 1 }, (_, j) =>
      i < relevant ? 0.0039 - i * 1e-7 : (i + j) % 2 ? 0.00395 + i * 1e-8 : 0)]))
  return { query, chunks }
}

describe('optional int8 vector pages', () => {
  it.each([16, 128, 512, 1024])('falls back if discarded %i-dimensional residuals could change the top K', async dim => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    const { query, chunks } = sparseFamily(dim, 200, 900)
    db.putChunkBatch(chunks)
    await db.prepareVectorIndex()
    const exact = await db.vector(query, ['a'], 10, { includeEmbeddings: false })
    expect(exact.hits.map(hit => hit.id)).toEqual(rows(10).map(hit => hit.id))
    const guarded = await db.vector(query, ['a'], 10, { ...int8, includeEmbeddings: false })
    expect(guarded).toEqual({ ...exact, vectorMode: 'exact' })
  })

  it('extends a retained shortlist once, pooling ids across queries and preserving the exact order', async () => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    const { query, chunks } = sparseFamily(128, 24, 150)
    db.putChunkBatch([...chunks, ...Array.from({ length: 200 }, (_, i) => row(i + 174, query.map(x => -x)))])
    await db.prepareVectorIndex()
    const queries = [query, query.map(x => 3 * x)]
    const exact = await db.vectorMany(queries, ['a'], 10)
    const fast = await db.vectorMany(queries, ['a'], 10, int8)
    expect(fast).toEqual(exact.map(result => ({ ...result, vectorMode: 'int8', reranked: 174 })))
  })

  it('keeps the source intact and rebuilds v1 pages lacking residual bounds before use', async () => {
    const { db, raw, exists } = await fileStore(220)
    const exact = await db.vector([1, 0], ['a'], 4)
    raw.exec(`
      CREATE TABLE vector_page_v1(block INTEGER, data BLOB);
      CREATE TABLE vector_dirty_v1(block INTEGER PRIMARY KEY);
      CREATE TRIGGER vector_update_v1 AFTER UPDATE OF embedding ON chunk
      BEGIN DELETE FROM vector_page_v1; END;
      INSERT INTO chunk_meta(key, value) VALUES('vector_int8_v1','-1');
    `)
    expect(exists()).toBe(false)
    expect(await db.vector([1, 0], ['a'], 4, int8)).toEqual({ ...exact, vectorMode: 'exact' })
    await db.prepareVectorIndex()
    expect(exists()).toBe(true)
    expect(raw.prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'vector_*_v1'").get()).toBeUndefined()
    expect(raw.prepare("SELECT 1 FROM chunk_meta WHERE key = 'vector_int8_v1'").get()).toBeUndefined()
    expect(await db.vector([1, 0], ['a'], 4, int8)).toEqual({ ...exact, vectorMode: 'int8', reranked: 220 })
    db.putChunkBatch([row(0, [0, 1])])
    expect((await db.vector([0, 1], ['a'], 1, int8)).hits[0].id).toBe('k0')
  })

  it('does no indexing by default or for document selections and warms after an eligible read', async () => {
    const { db, exists } = await fileStore(220)
    const exact = await db.vector([1, 0], ['a'], 4)
    expect(exact.vectorMode).toBeUndefined()
    expect(await db.vector([1, 0], ['a'], 4, { ...int8, docIds: ['d1'] }))
      .toMatchObject({ vectorMode: 'exact', total: 20, hits: expect.arrayContaining([expect.objectContaining({ docId: 'd1' })]) })
    expect(await db.vector([1, 0], ['a'], 4, { ...int8, excludeDocIds: ['d1'] }))
      .toMatchObject({ vectorMode: 'exact', total: 200 })
    await tick()
    expect(exists()).toBe(false)
    expect(await db.vector([1, 0], ['a'], 4, int8)).toEqual({ ...exact, vectorMode: 'exact' })
    for (let i = 0; i < 8; i++) await tick()
    expect(exists()).toBe(true)
    expect(await db.vector([1, 0], ['a'], 4, int8)).toEqual({ ...exact, vectorMode: 'int8', reranked: 220 })
    db.dropVectorIndex()
    db.dropVectorIndex()
    expect(exists()).toBe(false)
    expect(await db.vector([1, 0], ['a'], 4)).toEqual(exact)
  })

  it('excludes before ranking and counts each allowed row once across omitted, dirty and shared blocks', async () => {
    const { db, raw, dirty } = await fileStore(0)
    const chunks = Array.from({ length: 896 }, (_, i) => ({
      ...row(i, i % 113 === 0 ? vector(1, 8193) : i % 9 ? vector(i) : [1]),
      baseId: i % 5 === 0 ? 'hidden' : i % 3 ? 'a' : 'b',
      embeddingModel: i % 7 === 0 ? 'other' : i % 11 === 0 ? undefined : 'test',
    }))
    // Put all perfect matches in excluded docs across a block boundary.
    for (const i of [121, 127, 129, 131]) chunks[i].embedding = vector(101)
    db.putChunkBatch(chunks)
    raw.exec("UPDATE chunk SET doc_id = 'foreign' WHERE base_id = 'hidden'")
    await db.prepareVectorIndex()
    const indexed = await db.vector(vector(101), ['a'], 10, int8)
    expect(indexed.vectorMode).toBe('int8')
    expect(await db.vector(vector(101), ['a'], 10, { ...int8, excludeDocIds: ['foreign'] })).toEqual(indexed)
    raw.exec(`UPDATE chunk SET embedding = embedding WHERE chunk_id IN ('k5','k380');
      UPDATE chunk SET embedding = x'abcdef' WHERE chunk_id = 'k60'`)
    expect(dirty()).toBe(2)
    const scope = ['b', 'a', 'b']
    const queries = [vector(101), vector(202), [1]]
    const excludeDocIds = ['d6', 'd6', 'd23', 'missing']
    const options = { embeddingModel: 'test', includeEmbeddings: false }
    const allowed = [...new Set(chunks.map(chunk => chunk.docId))].filter(id => !excludeDocIds.includes(id))
    const reference = await db.vectorMany(queries, scope, 10, { ...options, docIds: allowed })
    const fast = await db.vectorMany(queries, scope, 10, { ...options, excludeDocIds, vectorMode: 'int8' })
    expect(fast[0].reranked).toBeLessThan(fast[0].total)
    expect(fast).toEqual(reference.map(result => ({ ...result, vectorMode: 'int8', reranked: fast[0].reranked })))
    expect(fast[0].hits.every(hit => !excludeDocIds.includes(hit.docId))).toBe(true)
  })

  it('pins exclusion seeks, pages and source patches together and releases the reader on abort', async () => {
    const { db, raw } = await fileStore(0)
    db.putChunkBatch(rows(640).map((chunk, i) => ({ ...chunk, docId: i < 150 ? 'skip' : 'keep' })))
    await db.prepareVectorIndex()
    forceSlices()
    const filter = { ...int8, excludeDocIds: ['skip'] }
    const run = (signal?: AbortSignal) => db.vector([1, 0], ['a'], 1, filter, undefined, signal)
    const first = run()
    // A doc-id edit alone does not invalidate vector codes.
    raw.exec("UPDATE chunk SET doc_id = 'skip' WHERE chunk_id = 'k150'")
    const cancel = new AbortController()
    const stopped = run(cancel.signal)
    cancel.abort()
    await expect(stopped).rejects.toMatchObject({ name: 'AbortError' })
    await expect(first).resolves.toMatchObject({ total: 490, vectorMode: 'int8', hits: [{ id: 'k150' }] })
    // Interrupt at different checkpoints in the seek, page and replay
    // loops. Each call must release its reader for the following one.
    for (const delay of [0, 1, 3, 6, 10]) {
      const active = new AbortController()
      const interrupted = run(active.signal)
      for (let i = 0; i < delay; i++) await tick()
      active.abort()
      await expect(interrupted).rejects.toMatchObject({ name: 'AbortError' })
    }
    await expect(run()).resolves.toMatchObject({ total: 489, vectorMode: 'int8', hits: [{ id: 'k151' }] })
    await expect(db.vector([1, 0], ['a'], 1, { ...int8, excludeDocIds: ['keep', 'skip'] }))
      .resolves.toMatchObject({ total: 0, vectorMode: 'exact', hits: [] })
  })

  it('uses bounded exact fallback when exclusions are broad or touch the whole scope', async () => {
    const { db } = await fileStore(0)
    db.putChunkBatch(rows(66 * BLOCK_ROWS).map((chunk, i) => ({
      ...chunk, docId: i % BLOCK_ROWS ? 'keep' : i < 65 * BLOCK_ROWS ? 'skip' : 'other',
    })))
    await db.prepareVectorIndex()
    for (const excludeDocIds of [['skip'], ['keep', 'skip', 'other'], ['x'.repeat(17000)]]) {
      const exact = await db.vector([1, 0], ['a'], 3, { excludeDocIds })
      const actual = await db.vector([1, 0], ['a'], 3, { ...int8, excludeDocIds })
      expect(actual).toEqual({ ...exact, vectorMode: 'exact' })
    }
  })

  it('uses exact cosine for the pooled shortlist and preserves base, model, legacy and dimension semantics', async () => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    db.putChunkBatch(Array.from({ length: 4301 }, (_, i) => ({
      ...row(i, vector(i, i % 9 ? 33 : 7)), baseId: i % 11 === 0 ? 'hidden' : i % 3 ? 'a' : 'b',
      embeddingModel: i % 17 === 0 ? 'other' : i % 7 === 0 ? undefined : 'test',
    })))
    await db.prepareVectorIndex()
    const queries = [vector(123), vector(492), vector(710, 7), vector(817)]
    const scope = ['b', 'a', 'a']
    for (const model of [undefined, 'test', 'other', 'legacy-only']) {
      const options = { embeddingModel: model, includeEmbeddings: false }
      const exact = await db.vectorMany(queries, scope, 10, options)
      const fast = await db.vectorMany(queries, scope, 10, { ...options, vectorMode: 'int8' })
      expect(fast[0].reranked).toBeLessThan(fast[0].total)
      for (const [i, result] of fast.entries()) {
        expect(result).toEqual({ ...exact[i], vectorMode: 'int8', reranked: fast[0].reranked })
        expect(result.hits.every(hit => hit.embedding === undefined)).toBe(true)
      }
    }
    const unsupported = await db.vectorMany([...queries, vector(91)], scope, 10, int8)
    expect(unsupported.every(result => result.vectorMode === 'exact')).toBe(true)
    expect((await db.vector(vector(1), scope, 257, int8)).vectorMode).toBe('exact')
  })

  it('preserves signed, non-unit, extreme, invalid and unsupported vectors and excludes malformed blobs', async () => {
    const { db, raw } = await fileStore(0)
    db.putChunkBatch([
      row(0, [1e-45, 1e-45]), row(1, [3e38, -3e38]), row(2, [0, 0]), row(3, [NaN, 1]),
      row(4, [1, Infinity]), row(5, [0, -4]), row(6, []), row(7), row(8, vector(4, 8193)),
      { ...row(9), embedding: undefined },
    ])
    raw.exec("UPDATE chunk SET embedding = x'abcdef' WHERE chunk_id = 'k7'")
    await db.prepareVectorIndex()
    for (const q of [[1, 2], [0, 0], [Infinity, 1]]) {
      const exact = await db.vector(q, ['a'], 9)
      expect(exact.total).toBe(7)
      expect(await db.vector(q, ['a'], 9, int8)).toEqual({ ...exact, vectorMode: 'int8', reranked: 6 })
    }
    expect(await db.vector(vector(4, 8193), ['a'], 1, int8)).toMatchObject({ total: 7, vectorMode: 'exact' })
  })

  it('stops reading pages once the dense fallback is inevitable, even before collection', () => {
    const values = new Float32Array([1, 0])
    const bytes = packPage(Array.from({ length: BLOCK_ROWS }, (_, i) => ({
      seq: i + 1, base: 'a', model: 'test', blob: new Uint8Array(values.buffer),
    })), 2)
    const shortlist = new QuantizedCandidates([{ values, norm: 1, winners: [] }])
    for (let i = 0; i < 64; i++) shortlist.accept(i, 0, 2, BLOCK_ROWS, bytes)
    expect(() => shortlist.accept(64, 0, 2, BLOCK_ROWS, bytes)).toThrow(DenseShortlist)
    // Filling the dense buffer alone does not imply fallback. A slightly
    // weaker cohort can still be ruled out by subsequent exact winners.
    const nearby = new Float32Array([1, 0.09])
    const similar = new QuantizedCandidates([{ values: nearby, norm: Math.hypot(...nearby), winners: [] }])
    for (let i = 0; i < 65; i++) similar.accept(i, 0, 2, BLOCK_ROWS, bytes)
  })

  it('recovers the winner beyond the ordinary heap cap and falls back on oversized duplicate sets', async () => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    const tooClose = Array.from({ length: 1700 }, (_, i) => row(i, [1, i === 1699 ? 0 : 0.001]))
    db.putChunkBatch(tooClose)
    await db.prepareVectorIndex()
    const first = await db.vector([1, 0], ['a'], 1, int8)
    expect(first).toMatchObject({ reranked: 1700, vectorMode: 'int8', hits: [{ id: 'k1699', score: 1 }] })
    // The same dense family also needs protection for less similar queries.
    for (const q of [[1, -0.2], [1, -0.7], [0, 1]]) {
      expect(await db.vector(q, ['a'], 10, int8))
        .toEqual({ ...await db.vector(q, ['a'], 10), vectorMode: 'exact' })
    }
    db.putChunkBatch(Array.from({ length: 7000 }, (_, i) => row(i + 1700, [1, 0.001])))
    await db.prepareVectorIndex()
    expect(await db.vector([1, 0], ['a'], 1, int8)).toMatchObject({
      vectorMode: 'exact', hits: [{ id: 'k1699', score: 1 }],
    })
  })

  it('patches small cross-connection writes, model moves, deletes and reused ids, including after restart and VACUUM', async () => {
    const { db, raw, path, dirty, close } = await fileStore()
    await db.prepareVectorIndex()
    raw.exec(`
      UPDATE chunk SET base_id = 'hidden' WHERE chunk_id = 'k0';
      UPDATE chunk SET embedding_model = 'other' WHERE chunk_id = 'k1';
      UPDATE chunk SET embedding = NULL WHERE chunk_id = 'k2';
      DELETE FROM chunk WHERE chunk_id = 'k639';
    `)
    db.putChunkBatch([row(901, [0, 1])])
    expect(dirty()).toBe(2)
    const changed = await db.vector([0, 1], ['a'], 1, int8)
    expect(changed).toMatchObject({ total: 637, vectorMode: 'int8', hits: [{ id: 'k901', score: 1 }] })
    await db.prepareVectorIndex()
    expect(dirty()).toBe(0)
    raw.exec("DELETE FROM chunk WHERE chunk_id = 'k3'")
    await db.prepareVectorIndex()
    close()
    raw.exec('VACUUM')
    const other = new ChunkDatabase(path)
    try {
      const expected = await other.vector([1, 0], ['a'], 3, { embeddingModel: 'test' })
      expect(expected.hits[0].id).toBe('k4')
      expect(await other.vector([1, 0], ['a'], 3, int8))
        .toMatchObject({ ...expected, total: 636, vectorMode: 'int8' })
    } finally { other.close() }
  })

  it('streams large dirty ranges and falls back when the entire scope is invalidated', async () => {
    const { db, dirty, raw } = await fileStore(2048)
    await db.prepareVectorIndex()
    raw.exec("UPDATE chunk SET embedding_model = 'old' WHERE fts_rowid BETWEEN 1 AND 1152")
    expect(dirty()).toBe(9)
    const expected = await db.vector([1, 0], ['a'], 10, { embeddingModel: 'test' })
    expect(await db.vector([1, 0], ['a'], 10, int8)).toMatchObject({ ...expected, total: 896, vectorMode: 'int8' })
    raw.exec('UPDATE chunk SET embedding = embedding')
    expect(await db.vector([1, 0], ['a'], 10, int8)).toMatchObject({ ...expected, vectorMode: 'exact' })
  })

  it('resumes from a partially built sparse database', async () => {
    const { db, raw, path, close, dirty } = await fileStore(2048)
    raw.exec('DELETE FROM chunk WHERE fts_rowid % 7 = 0')
    const cancelled = new AbortController()
    const build = db.prepareVectorIndex(cancelled.signal)
    cancelled.abort()
    await expect(build).rejects.toMatchObject({ name: 'AbortError' })
    const marker = () => raw.prepare("SELECT value FROM chunk_meta WHERE key = 'vector_int8_v2'").get()?.value
    expect(Number(marker())).toBeGreaterThan(0)
    close()
    const other = new ChunkDatabase(path)
    try {
      raw.exec("UPDATE chunk SET embedding_model = 'old' WHERE fts_rowid = 1")
      await other.prepareVectorIndex()
      expect(marker()).toBe('-1')
      expect(dirty()).toBe(0)
      const expected = await other.vector([1, 0], ['a'], 10, { embeddingModel: 'test' })
      expect(await other.vector([1, 0], ['a'], 10, int8)).toMatchObject({ ...expected, vectorMode: 'int8' })
      raw.exec("UPDATE chunk SET embedding_model = NULL WHERE fts_rowid % 80 = 0")
      expect(Number(dirty())).toBeGreaterThan(8)
      expect(await other.vector([1, 0], ['a'], 10, int8)).toMatchObject({ ...expected, vectorMode: 'exact' })
      await other.prepareVectorIndex()
      expect(await other.vector([1, 0], ['a'], 10, int8)).toMatchObject({ ...expected, vectorMode: 'int8' })
    } finally { other.close() }
  })

  it('keeps pages, exact reranking and winner hydration on one snapshot', async () => {
    const { db } = await fileStore()
    await db.prepareVectorIndex()
    forceSlices()
    const first = db.vector([1, 0], ['a'], 1, int8)
    const second = db.vector([1, 0], ['a'], 1, int8)
    db.putChunkBatch([{ ...row(0, [0, 1]), text: 'edited' }])
    expect(db.reclaimSpace().vacuumed).toBe(false)
    expect(await first).toMatchObject({ vectorMode: 'int8', hits: [{ id: 'k0', text: 'item 0', embedding: [1, 0] }] })
    expect(await second).toMatchObject({ vectorMode: 'int8', hits: [{ id: 'k1' }] })
  })

  it('honors abort, deadline, shutdown, and explicit-build cancellation without hiding them as fallback', async () => {
    const { db, close } = await fileStore()
    await db.prepareVectorIndex()
    forceSlices()
    const cancel = new AbortController()
    const active = db.vector([1, 0], ['a'], 1, int8, undefined, cancel.signal)
    cancel.abort()
    await expect(active).rejects.toMatchObject({ name: 'AbortError' })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1)
    const expired = db.vector([1, 0], ['a'], 1, int8, 10)
    clock.mockReturnValue(10)
    await expect(expired).rejects.toMatchObject({ name: 'TimeoutError' })
    clock.mockRestore()
    const last = db.vector([1, 0], ['a'], 1, int8)
    close()
    await expect(last).rejects.toMatchObject({ name: 'AbortError' })
    await expect(db.prepareVectorIndex()).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('a drop cancels active builders and stale requests across instances', async () => {
    const { db, path, exists } = await fileStore()
    const other = new ChunkDatabase(path)
    try {
      const pending = db.prepareVectorIndex()
      other.dropVectorIndex()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
      forceSlices()
      const active = db.vector([1, 0], ['a'], 1, int8)
      const queued = db.vector([1, 0], ['a'], 1, int8)
      other.dropVectorIndex()
      await Promise.all([active, queued])
      await tick()
      await tick()
      expect(exists()).toBe(false)
      await db.prepareVectorIndex()
      expect(exists()).toBe(true)
      const read = db.vector([1, 0], ['a'], 1, int8)
      db.dropVectorIndex()
      expect(await read).toMatchObject({ hits: [{ id: 'k0' }] })
      await tick()
      expect(exists()).toBe(false)
    } finally { other.close() }
  })

  it('does not wait behind a writer and retries when the lock is released', async () => {
    const { db, raw, exists } = await fileStore()
    raw.exec('BEGIN IMMEDIATE')
    try {
      const start = performance.now()
      expect((await db.vector([1, 0], ['a'], 1, int8)).vectorMode).toBe('exact')
      await tick()
      expect(performance.now() - start).toBeLessThan(1000)
      expect(exists()).toBe(false)
    } finally { raw.exec('ROLLBACK') }
    await db.prepareVectorIndex()
    expect((await db.vector([1, 0], ['a'], 1, int8)).vectorMode).toBe('int8')
  })

  it('defers locked cleanup, cancels stale work and preserves a later opt-in', async () => {
    const { db, raw, exists, close } = await fileStore()
    await db.prepareVectorIndex()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const lockedDrop = () => {
      raw.exec('BEGIN IMMEDIATE')
      try {
        const start = performance.now()
        db.dropVectorIndex()
        expect(performance.now() - start).toBeLessThan(1000)
        expect(exists()).toBe(true)
        expect(vi.getTimerCount()).toBe(1)
      } finally { raw.exec('ROLLBACK') }
    }
    try {
      lockedDrop()
      vi.advanceTimersByTime(100)
      expect(exists()).toBe(false)
      const halfBuilt = db.prepareVectorIndex()
      lockedDrop()
      await expect(halfBuilt).rejects.toMatchObject({ name: 'AbortError' })
      await db.prepareVectorIndex()
      vi.advanceTimersByTime(5000)
      expect(exists()).toBe(true)
      expect(vi.getTimerCount()).toBe(0)
      lockedDrop()
      close()
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it('falls back safely when a page is malformed and rebuilds after explicit disposal', async () => {
    const { db, raw } = await fileStore()
    await db.prepareVectorIndex()
    raw.exec("UPDATE vector_page_v2 SET data = x'00' WHERE block = 0")
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const exact = await db.vector([1, 0], ['a'], 10)
    expect(await db.vector([1, 0], ['a'], 10, int8)).toEqual({ ...exact, vectorMode: 'exact' })
    expect(warn).toHaveBeenCalledOnce()
    db.dropVectorIndex()
    await db.prepareVectorIndex()
    expect(await db.vector([1, 0], ['a'], 10, int8)).toMatchObject({ ...exact, vectorMode: 'int8' })
  })
})
