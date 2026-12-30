import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase, hashEmbeddingText } from '../src/knowledge/chunkdb.js'
import type { KnowledgeChunk } from '../src/knowledge/types.js'
import { VectorScores } from '../src/knowledge/vector-score.js'

function row(i: number, embedding: number[] = [1, 0]): KnowledgeChunk {
  return { id: 'id-' + i, docId: 'doc', baseId: 'b', index: i, text: 'invoice ' + i, embedding, embeddingModel: 'test' }
}

async function diskStore() {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-vector-'))
  const db = new ChunkDatabase(join(dir, 'chunks.sqlite'))
  let closed = false
  const close = () => {
    if (!closed) db.close()
    closed = true
  }
  onTestFinished(async () => {
    vi.restoreAllMocks()
    close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  db.putChunkBatch(Array.from({ length: 640 }, (_, i) => row(i)))
  // Force each checkpoint to yield, independent of CPU speed.
  let now = 0
  vi.spyOn(performance, 'now').mockImplementation(() => (now += 10))
  return { db, close }
}

describe('SQLite vector snapshot', () => {
  it('shares only a waiting, compatible exact scan and isolates overlapping winners', async () => {
    const { db } = await diskStore()
    const batches = vi.spyOn(VectorScores.prototype, 'acceptBatch')
    const active = db.vector([1, 0], ['b'], 1)
    const waiting = [[0, 1], [1, 0], [1, 0], [1, 1], [0, 1]].map(q => db.vector(q, ['b'], 1))
    const hidden = db.vector([1, 0], ['b'], 1, { embeddingModel: 'different' })
    const narrow = db.vector([1, 0], ['b'], 1, { includeEmbeddings: false })
    db.putChunkBatch([row(0, [0, 1])])
    const [before, a, b, c, d, e, miss, projected] = await Promise.all([active, ...waiting, hidden, narrow])
    expect([before, a, b, c, d, e].map(r => r.hits[0].id)).toEqual(['id-0', 'id-0', 'id-1', 'id-1', 'id-0', 'id-0'])
    expect(miss.hits).toEqual([])
    expect(projected.hits[0].embedding).toBeUndefined()
    expect(b.hits[0].embedding).not.toBe(c.hits[0].embedding)
    const passes = [...new Set(batches.mock.contexts)]
    expect(passes.map(s => (s as VectorScores).queries.length)).toEqual([1, 4, 1, 1])
  })

  it.each(['UTF-8', 'UTF-16le'])('matches direct document seeks across sparse binary batches in %s', async encoding => {
    const dir = await mkdtemp(join(tmpdir(), 'knowledge-binary-batch-'))
    const path = join(dir, 'chunks.sqlite')
    const raw = new DatabaseSync(path)
    raw.exec(`PRAGMA encoding='${encoding}'; CREATE TABLE encoding_marker(id INTEGER)`)
    const db = new ChunkDatabase(path)
    onTestFinished(async () => {
      db.close()
      raw.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 5 })
    })
    // Embedded NUL bytes, BOM-like prefixes and invalid UTF-8 sequences
    // must survive the SQL aggregate bit for bit.
    const data = new Uint32Array([0x3f00feff, 0x4000fffe, 0xbf0080ff, 0x3f000000, 0x3fbfbbef])
    const vector = Array.from(new Float32Array(data.buffer))
    db.putChunkBatch(Array.from({ length: 649 }, (_, i) => ({
      ...row(i, i % 9 ? vector.map((v, j) => v + j / (i + 1)) : [1, 2]),
      baseId: i % 5 ? 'b' : 'a',
      embeddingModel: i < 200 ? 'older' : i % 7 ? 'test' : undefined,
    })))
    raw.exec(`
      UPDATE chunk SET rowid = -200 WHERE chunk_id = 'id-233';
      UPDATE chunk SET rowid = 0 WHERE chunk_id = 'id-239';
      UPDATE chunk SET rowid = 4294967297 WHERE chunk_id = 'id-300';
      UPDATE chunk SET embedding = x'818283' WHERE chunk_id = 'id-280';
      UPDATE chunk SET embedding = NULL WHERE chunk_id = 'id-301';
    `)
    for (const embeddingModel of [undefined, 'test', 'not-present']) {
      const args = { embeddingModel, includeEmbeddings: false }
      const uniform = [vector, vector.map(v => -v), vector.slice().reverse()]
      for (const queries of [uniform, [...uniform, [1, 2]]]) {
        const direct = await db.vectorMany(queries, ['a', 'b'], 700, { ...args, docIds: ['doc'] })
        const batches = await db.vectorMany(queries, ['a', 'b'], 700, args)
        expect(batches).toEqual(direct)
        if (!embeddingModel) {
          expect(batches[0].total).toBe(647)
          const ids = batches[0].hits.map(hit => hit.id)
          expect(ids).toEqual(expect.arrayContaining(['id-233', 'id-239', 'id-300']))
        }
      }
    }
  })

  it('keeps scan and hydration consistent during a concurrent update and queues the next snapshot', async () => {
    const { db } = await diskStore()
    const first = db.vector([1, 0], ['b'], 1)
    const second = db.vector([1, 0], ['b'], 1)
    db.putChunkBatch([{ ...row(0, [0, 1]), text: 'replaced' }])
    expect(db.reclaimSpace().vacuumed).toBe(false)
    const [old, next] = await Promise.all([first, second])
    expect(old.hits[0]).toMatchObject({ id: 'id-0', text: 'invoice 0', embedding: [1, 0], score: 1 })
    expect(next.hits[0].id).toBe('id-1')
    expect((await db.vector([0, 1], ['b'], 1)).hits[0].text).toBe('replaced')
  })

  it('checks cancellation in excluded ranges and releases the snapshot on failure', async () => {
    const { db } = await diskStore()
    const cancel = new AbortController()
    const request = db.vector([1, 0], ['b'], 1, { excludeDocIds: ['doc'] }, undefined, cancel.signal)
    cancel.abort()
    await expect(request).rejects.toMatchObject({ name: 'AbortError' })
    await expect(db.vector([1, 0], ['b'], 1)).resolves.toMatchObject({ total: 640 })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
    const expired = db.vector([1, 0], ['b'], 1, { embeddingModel: 'other' }, 10)
    clock.mockReturnValue(11)
    await expect(expired).rejects.toMatchObject({ name: 'TimeoutError' })
    clock.mockRestore()
    await expect(db.vector([1, 0], ['b'], 1)).resolves.toMatchObject({ total: 640 })
  })

  it('releases the reader on shutdown and refuses pending work', async () => {
    const { db, close } = await diskStore()
    const first = db.vector([1, 0], ['b'], 1)
    const next = db.vector([1, 0], ['b'], 1)
    close()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    await expect(next).rejects.toMatchObject({ name: 'AbortError' })
    await expect(db.vector([1, 0], ['b'], 1)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('drops timed-out and cancelled requests without waiting for the active scan', async () => {
    const { db } = await diskStore()
    let finished = false
    const first = db.vector([1, 0], ['b'], 1).finally(() => { finished = true })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      const cancel = new AbortController()
      const queued = db.vector([1, 0], ['b'], 1, undefined, undefined, cancel.signal)
      const expired = db.vector([1, 0], ['b'], 1, undefined, Date.now() + 100)
      cancel.abort()
      await expect(queued).rejects.toMatchObject({ name: 'AbortError' })
      vi.advanceTimersByTime(100)
      await expect(expired).rejects.toMatchObject({ name: 'TimeoutError' })
      expect(finished).toBe(false)
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
    expect((await first).hits[0].id).toBe('id-0')
    expect((await db.vector([1, 0], ['b'], 1)).total).toBe(640)
  })

  it('preserves base and row order for tied scores even on unordered document seeks', async () => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    db.putChunkBatch(['a', 'b', 'a', 'b', 'b', 'c', 'c'].map((baseId, i) => ({
      ...row(i), docId: i % 3 === 0 ? 'z' : 'a', index: 10 - i, baseId,
    })))
    const docIds = ['a', 'z', 'a', 'missing']
    const filter = { docIds, embeddingModel: 'test' }
    const result = await db.vector([1, 0], ['b', 'a', 'b'], 4, filter)
    expect(result.total).toBe(5)
    expect(result.hits.map(hit => hit.id)).toEqual(['id-1', 'id-3', 'id-4', 'id-0'])
    const blocked = await db.vector([1, 0], ['b', 'a'], 3, { ...filter, excludeDocIds: ['z'] })
    expect(blocked.hits.map(hit => hit.id)).toEqual(['id-1', 'id-4', 'id-2'])
  })

  it.each([1, 2, 3, 4, 5])('matches exhaustive float32 cosine for %i variants, ties and scopes', async n => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    const vector = (seed: number, length = 513) => Array.from({ length }, (_, i) => Math.sin((seed + 2) * (i + 1)))
    const rows = Array.from({ length: 74 }, (_, i) => ({
      ...row(i, i % 11 === 0 ? [1] : vector(i % 9)), baseId: i % 2 ? 'b' : 'a',
      docId: 'doc-' + (i % 5), embeddingModel: i % 13 === 0 ? 'old' : i % 7 === 0 ? undefined : 'test',
    }))
    db.putChunkBatch(rows)
    const selected = ['b', 'a'].flatMap(base => rows.filter(r => r.baseId === base && r.docId !== 'doc-1' && r.embeddingModel !== 'old'))
    const queries = [...Array.from({ length: n }, (_, i) => vector(i + 1)), [1]]
    const results = await db.vectorMany(queries, ['b', 'a', 'b'], 8,
      { excludeDocIds: ['doc-1'], embeddingModel: 'test', includeEmbeddings: false })
    for (const [index, q] of queries.entries()) {
      const query = Float32Array.from(q)
      const reference = selected.filter(r => r.embedding!.length === q.length).map(r => {
        const v = Float32Array.from(r.embedding!)
        const dot = (a: Float32Array, b: Float32Array) => a.reduce((s, x, i) => s + x * b[i], 0)
        const norm = Math.sqrt(dot(query, query)) * Math.sqrt(dot(v, v))
        return { id: r.id, score: Math.max(0, Math.min(1, dot(query, v) / norm)) }
      }).sort((a, b) => b.score - a.score).slice(0, 8)
      expect(results[index].total).toBe(selected.length)
      expect(results[index].hits.map(({ id, score }) => ({ id, score }))).toEqual(reference)
      expect(results[index].hits.every(hit => hit.embedding === undefined)).toBe(true)
    }
  })
})

describe('vector storage projections', () => {
  it('reports dimensions and model counts without loading a sample vector', () => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    db.putChunkBatch([{ ...row(0), embedding: undefined, embeddingModel: undefined }, { ...row(1), baseId: 'other' }])
    expect(db.chunkStats(['b'])).toEqual({ count: 1, embedded: false, embeddingModelCounts: [] })
    db.putChunkBatch([row(2, [2, 3, 4]), row(3, [1, 2, 3])])
    expect(db.chunkStats(['b'])).toEqual({
      count: 3, embedded: true, dimensions: 3, embeddingModelCounts: [{ baseId: 'b', model: 'test', count: 2 }],
    })
  })

  it('upgrades the document index once and handles overlapping ranges beyond SQL expression limits', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'vector-legacy-'))
    const path = join(dir, 'legacy.sqlite')
    const original = new ChunkDatabase(path)
    original.putChunkBatch([row(0), row(1), row(2)])
    original.close()
    const raw = new DatabaseSync(path)
    raw.exec('DROP INDEX chunk_doc_position; CREATE INDEX chunk_doc_idx ON chunk(doc_id)')
    raw.close()
    const upgraded = new ChunkDatabase(path)
    try {
      const ranges = Array.from({ length: 1500 }, (_, i) => ({ docId: 'doc', fromIdx: i % 2, toIdx: 2 }))
      expect(upgraded.listChunksByIndexRanges(ranges)).toEqual([row(0), row(1), row(2)])
      expect((await upgraded.lexical('invoice', ['b'], 10)).hits).toHaveLength(3)
    } finally {
      upgraded.close()
      await rm(dir, { recursive: true, force: true, maxRetries: 5 })
    }
  })

  it('respects offset-only reads and skips embeddings on context and lexical reads', async () => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    db.putChunkBatch(Array.from({ length: 5 }, (_, i) => row(i)))
    expect(db.getChunk('id-3')).toEqual(row(3))
    expect(db.getChunk('id-3', false)).toEqual({ ...row(3), embedding: undefined })
    expect(db.listChunksByIndexRange('doc', 1, 2, false))
      .toEqual([1, 2].map(i => ({ ...row(i), embedding: undefined })))
    expect(db.listChunksByDoc('doc', undefined, 3)).toEqual([row(3), row(4)])
    expect(db.listChunksByDoc('doc', 2, 3, false).every(c => !c.embedding)).toBe(true)
    const range = [{ docId: 'doc', fromIdx: 2, toIdx: 3 }]
    expect(db.listChunksByIndexRanges(range)).toEqual([row(2), row(3)])
    expect(db.listChunksByIndexRanges(range, false).map(c => [c.index, c.embedding, c.embeddingModel]))
      .toEqual([[2, undefined, 'test'], [3, undefined, 'test']])
    for (const keyword of ['invoice', 'in']) {
      const response = await db.lexical(keyword, ['b'], 2, { includeEmbeddings: false })
      expect(response.hits).toHaveLength(2)
      expect(response.hits.every(hit => !hit.embedding)).toBe(true)
    }
  })

  it('uses a single committed embedding per hash before trying staged data', () => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    const common = 'repeated header'
    const id = hashEmbeddingText(common)
    const pending = hashEmbeddingText('pending')
    db.putChunkBatch(Array.from({ length: 300 }, (_, i) => ({ ...row(i), text: common })))
    db.stageDocumentGeneration({
      id: 'doc', baseId: 'b', title: 'doc', sourceType: 'text', charCount: 5, chunkCount: 2, createdAt: 1, updatedAt: 2,
    }, [{ ...row(0, [0, 1]), text: common }, { ...row(1, [0.5, 0.5]), text: 'pending' }])
    let hydrated = 0
    vi.stubGlobal('Float32Array', new Proxy(Float32Array, {
      construct(type, args) { hydrated++; return Reflect.construct(type, args) },
    }))
    try {
      const vectors = db.listEmbeddingVectorsByHashes([...Array(1001).fill(id), pending], 'test')
      expect(vectors).toEqual(new Map([[id, [1, 0]], [pending, [0.5, 0.5]]]))
      expect(hydrated).toBe(2)
    } finally { vi.unstubAllGlobals() }
  })
})
