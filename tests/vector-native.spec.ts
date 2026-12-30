import { mkdtemp, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import * as native from '../src/knowledge/vector-kernel.js'
import type { KnowledgeChunk } from '../src/knowledge/types.js'

// Exercise cache behavior on all CI platforms. After build:native:vector,
// DSH_TEST_NATIVE_VECTOR=1 requires the compiled code for these same tests.
const dot: native.Kernel = process.env.DSH_TEST_NATIVE_VECTOR === '1'
  ? createRequire(import.meta.url)('../lib/knowledge/vector-native.node')
  : (matrix: Float32Array, query: Float32Array, out: Float64Array) => {
    for (let row = 0; row < out.length; row++) {
      let sum = 0
      const offset = (row - row % 16) * query.length + row % 16
      for (let i = 0; i < query.length; i++) sum += matrix[offset + 16 * i] * query[i]
      out[row] = sum
    }
    return out
  }

function row(index: number, embedding = [1, 0]): KnowledgeChunk {
  return {
    id: 'id-' + index, docId: 'doc-' + index % 5, baseId: 'base', text: 'item ' + index,
    index, embedding, embeddingModel: 'test',
  }
}

async function fixture(rows = Array.from({ length: 401 }, (_, index) => row(index))) {
  const dir = await mkdtemp(join(tmpdir(), 'native-vectors-'))
  const file = join(dir, 'chunks.sqlite')
  const db = new ChunkDatabase(file)
  const writer = new DatabaseSync(file)
  const kernel = vi.spyOn(native, 'backend').mockReturnValue(dot)
  let closed = false
  function close() {
    if (!closed) db.close()
    closed = true
  }
  onTestFinished(async () => {
    vi.restoreAllMocks()
    vi.useRealTimers()
    writer.close()
    close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  })
  db.putChunkBatch(rows)
  return { db, writer, kernel, close }
}

function yieldEachPage() {
  let clock = 0
  vi.spyOn(performance, 'now').mockImplementation(() => (clock += 10))
}

describe('optional native exact vector scan', () => {
  it('keeps precise close winners across grouped pages with ties, subnormals and unbounded norms', async () => {
    const dimensions = 512
    const make = (x: number, y: number) => [x, y, ...Array<number>(dimensions - 2).fill(0)]
    const vectors = [
      make(1, 0), make(0, 0), make(2 ** -149, 0), make(2 ** 120, -(2 ** 120)),
    ]
    const items = Array.from({ length: 2189 }, (_, i) => {
      if (i < 1024) return row(i, make(0.9999, 1))
      if (i === 1081 || i === 2080) return row(i, make(0.99991, 1))
      if (i === 2051) return row(i, make(0.99992, 1))
      if (i === 2055) return row(i, make(2 ** -149, 0))
      if (i === 2056) return row(i, make(2 ** 126, 1))
      if (i === 2057) return row(i, make(0, 0))
      return row(i, make(0.1, 1))
    })
    const { db, writer, kernel } = await fixture(items)
    const update = writer.prepare('UPDATE chunk SET embedding=? WHERE chunk_id=?')
    update.run(new Uint8Array(Float32Array.from(make(NaN, 1)).buffer), 'id-1800')
    update.run(new Uint8Array(Float32Array.from(make(Infinity, 0)).buffer), 'id-1801')
    const search = () => db.vectorMany(vectors, ['base'], 40, { includeEmbeddings: false })
    kernel.mockReturnValue(undefined)
    const expected = await search()
    expect(expected[0].hits.slice(0, 5).map(h => h.id)).toEqual(['id-2055', 'id-2056', 'id-2051', 'id-1081', 'id-2080'])
    kernel.mockReturnValue(dot)
    expect(await search()).toEqual(expected)
    expect(await search()).toEqual(expected)
    expect(db.nativeVectorStatus()).toMatchObject({ ready: true, hits: 1, builds: 1 })
  })

  it('preserves every cosine, total, stable tie and filter across padded batches and scopes', async () => {
    const dimensions = 37
    const vector = (i: number) => Array.from({ length: dimensions }, (_, j) => Math.sin(i * j) / (j + 1))
    const { db, writer, kernel } = await fixture(Array.from({ length: 456 }, (_, i) => ({
      ...row(i, i % 11 ? vector(i % 62) : [1, 2]), baseId: i % 3 ? 'base' : 'other',
      embeddingModel: i % 13 ? 'test' : 'old',
    })))
    writer.exec("UPDATE chunk SET rowid = -5 WHERE chunk_id = 'id-5'; UPDATE chunk SET rowid = 4294967297 WHERE chunk_id = 'id-7'")
    writer.exec("UPDATE chunk SET embedding = x'ff' WHERE chunk_id = 'id-1'; UPDATE chunk SET embedding = NULL WHERE chunk_id = 'id-3'")
    const queries = [vector(35), vector(0), vector(-5), vector(33)]
    let passes = 0
    for (const ids of [['base', 'other'], ['other', 'base']]) {
      for (const filter of [{}, { embeddingModel: 'test' }, { excludeDocIds: ['doc-2'], includeEmbeddings: false }]) {
        kernel.mockReturnValue(undefined)
        const expected = await db.vectorMany(queries, ids, 33, filter)
        kernel.mockReturnValue(dot)
        expect(await db.vectorMany(queries, ids, 33, filter)).toEqual(expected)
        expect(await db.vectorMany(queries, ids, 33, filter)).toEqual(expected)
        passes++
        expect(db.nativeVectorStatus()).toMatchObject({ ready: true, hits: passes, builds: passes })
      }
    }
    const before = db.nativeVectorStatus()
    const direct = await db.vector(queries[0], ['base'], 20, { docIds: ['doc-2'] })
    expect(direct.hits.every(h => h.docId === 'doc-2')).toBe(true)
    const mixed = await db.vectorMany([queries[0], [2, 1]], ['base'], 10)
    expect(mixed[1].hits).toHaveLength(10)
    expect(db.nativeVectorStatus()).toEqual(before)
  })

  it('pins a WAL snapshot during native scoring, then invalidates on external and same-instance commits', async () => {
    const { db, writer } = await fixture()
    const search = () => db.vector([1, 0], ['base'], 1)
    await search()
    yieldEachPage()
    const old = search()
    const next = search()
    writer.exec("DELETE FROM chunk WHERE chunk_id = 'id-0'")
    expect((await old).hits[0]).toMatchObject({ id: 'id-0', text: 'item 0', score: 1 })
    expect((await next).hits[0].id).toBe('id-1')
    expect(db.nativeVectorStatus()).toMatchObject({ hits: 1, builds: 2 })
    db.putChunkBatch([row(1, [0, 1])])
    expect((await search()).hits[0].id).toBe('id-2')
    writer.exec('VACUUM')
    expect((await search()).hits[0].id).toBe('id-2')
    expect(db.nativeVectorStatus()).toMatchObject({ hits: 1, builds: 4 })
  })

  it('never publishes a cancelled build or partial native result and releases on shutdown', async () => {
    const { db, close } = await fixture()
    yieldEachPage()
    const search = (signal?: AbortSignal) => db.vector([1, 0], ['base'], 3, undefined, undefined, signal)
    const abort = async () => {
      const ctl = new AbortController()
      const pending = search(ctl.signal)
      ctl.abort()
      await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    }
    await abort()
    expect(db.nativeVectorStatus()).toMatchObject({ ready: false, bytes: 0 })
    await search()
    await abort()
    expect(db.nativeVectorStatus()).toMatchObject({ ready: true, hits: 0, builds: 1 })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(0)
    const expired = db.vector([1, 0], ['base'], 3, undefined, 10)
    clock.mockReturnValue(11)
    await expect(expired).rejects.toMatchObject({ name: 'TimeoutError' })
    clock.mockRestore()
    const pending = search()
    close()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(db.nativeVectorStatus()).toMatchObject({ ready: false, bytes: 0 })
  })

  it('falls back without duplicate winners if a later native page is rejected', async () => {
    const { db, kernel } = await fixture()
    let calls = 0
    kernel.mockReturnValue((...args) => ++calls === 2 ? undefined : dot(...args))
    const search = () => db.vector([1, 0], ['base'], 30)
    const expected = await search()
    expect(await search()).toEqual(expected)
    expect(calls).toBe(2)
    expect(db.nativeVectorStatus()).toMatchObject({ ready: false, bytes: 0, hits: 0 })
    kernel.mockReturnValue(undefined)
    expect(await search()).toEqual(expected)
    expect(db.nativeVectorStatus().ready).toBe(false)
  })

  it('drops an idle cache and honors explicit release even while a page is paused', async () => {
    const { db } = await fixture()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const search = () => db.vector([1, 0], ['base'], 401)
    const expected = await search()
    expect(db.nativeVectorStatus().bytes).toBeGreaterThan(0)
    vi.advanceTimersByTime(60_001)
    expect(db.nativeVectorStatus().bytes).toBe(0)
    await search()
    yieldEachPage()
    const pending = search()
    db.dropVectorIndex()
    expect(await pending).toEqual(expected)
    expect(db.nativeVectorStatus()).toMatchObject({ ready: false, bytes: 0 })
  })
})
