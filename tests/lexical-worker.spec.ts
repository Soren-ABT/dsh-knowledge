import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'

let root: string, file: string, worker: URL
const chunk = (id: string, text: string, baseId = 'public') => ({
  id, docId: 'doc-' + id, baseId, text, index: 0,
})

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'knowledge-lexical-worker-'))
  file = join(root, 'store.sqlite')
  const outfile = join(root, 'reader.mjs')
  worker = pathToFileURL(outfile)
  await build({ entryPoints: ['src/knowledge/lexical-worker.ts'], platform: 'node', format: 'esm', bundle: true, outfile })
  const db = new ChunkDatabase(file)
  try {
    db.putChunkBatch(Array.from({ length: 4200 }, (_, i) => chunk('fill-' + i, '归档审批说明 transfer records')))
    db.putChunkBatch([
      { ...chunk('eligible', '安装手册 报销及发票'), heading: '附件', embedding: [1, 2], processingRevision: 'r1' },
      chunk('blocked', '报销'), chunk('other', '报销', 'private'),
      { ...chunk('context', '申请时限'), context: '报销' },
      chunk('code', 'P2 单号'), chunk('wrong', 'P20'),
      chunk('latin', 'applied classification techniques'),
    ])
  } finally { await db.close() }
}, 20000)
afterAll(async () => { await rm(root, { recursive: true, force: true, maxRetries: 5 }) })

it('uses identical literal scores, tie order and filters before and after background Han preparation', async () => {
  const db = new ChunkDatabase(file, worker)
  const peer = new DatabaseSync(file)
  const filter = { excludeDocIds: ['doc-blocked'] }
  try {
    const cold = await db.lexical('报销', ['public'], 3, filter)
    expect(cold.hits.map(row => row.id)).toEqual(['context', 'eligible'])
    expect(cold.hits[1]).toMatchObject({ embedding: [1, 2], processingRevision: 'r1' })
    await expect.poll(() => peer.prepare("SELECT value FROM chunk_meta WHERE key='han_index_v1'").get()?.value,
      { timeout: 8000 }).toBe('-1')
    expect(await db.lexical('报销', ['public'], 3, filter)).toEqual(cold)
    expect((await db.lexical('报销', ['public'], 1, { ...filter, includeEmbeddings: false })).hits[0].id).toBe('context')
    expect((await db.lexical('报销', ['public'], 1, { docIds: ['doc-other'] })).total).toBe(0)
    expect((await db.lexical('报销', ['public'], 3, { docIds: ['doc-eligible', 'doc-context', 'doc-other'],
      excludeDocIds: ['doc-context'], includeEmbeddings: false })).hits).toEqual([
      expect.not.objectContaining({ embedding: expect.anything() }),
    ])
    expect((await db.lexical('P2', ['public'], 3)).hits.map(h => h.id)).toEqual(['code'])
    expect(await db.lexical('报销', ['public'], 3, { docIds: [] })).toEqual({ hits: [], total: 0 })
    const initial = await db.lexical('报销', ['public'], 5)
    peer.exec("UPDATE chunk SET text='归档', search_text='归档' WHERE chunk_id='blocked'")
    db.putChunkBatch([chunk('fresh', '报销')])
    const live = await db.lexical('报销', ['public'], 5)
    expect(live.total).toBe(initial.total + 1)
    expect(live.hits.map(h => h.id)).toContain('fresh')
    expect(live.hits.map(h => h.id)).not.toContain('blocked')
    await db.prepareHanIndex()
    expect(await db.lexical('报销', ['public'], 5)).toEqual(live)
    await db.prepareWordIndex()
    expect((await db.lexical('applying classification techniques', ['public'], 1)).hits[0].id).toBe('latin')
  } finally { await db.close(); peer.close() }
}, 15000)

it('isolates active and queued cancellation and never returns a late reply to the next request', async () => {
  const db = new ChunkDatabase(file, worker)
  try {
    const first = new AbortController(), second = new AbortController()
    const active = db.lexical('审批', ['public'], 2, undefined, undefined, first.signal)
    const queued = db.lexical('other', ['public'], 2, undefined, undefined, second.signal)
    const last = db.lexical('P2', ['public'], 2)
    second.abort()
    first.abort()
    await expect(queued).rejects.toMatchObject({ name: 'AbortError' })
    await expect(active).rejects.toMatchObject({ name: 'AbortError' })
    await expect(db.lexical('no', ['public'], 2, undefined, undefined, first.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect((await last).hits.map(h => h.id)).toEqual(['code'])
    await expect(db.lexical('发票', ['public'], 2, undefined, Date.now() - 1)).rejects.toMatchObject({ name: 'TimeoutError' })
  } finally { await db.close() }
})

it('bounds the queue, expires waiters independently and drains all work on shutdown', async () => {
  const slow = join(root, 'slow.mjs')
  await writeFile(slow, `import { parentPort } from 'node:worker_threads'
    parentPort.on('message', msg => { if (msg.type === 'shutdown') parentPort.close() })`)
  const db = new ChunkDatabase(file, pathToFileURL(slow))
  try {
    const pending = Array.from({ length: 32 }, () => db.lexical('发票', ['public'], 1))
    const all = Promise.allSettled(pending)
    const timed = db.lexical('发票', ['public'], 1, undefined, Date.now() + 100)
    await expect(db.lexical('发票', ['public'], 1)).rejects.toMatchObject({ code: 'lexical_busy' })
    await expect(timed).rejects.toMatchObject({ name: 'TimeoutError' })
    const done = db.close()
    const results = await all
    expect(results.every(entry => entry.status === 'rejected' && entry.reason.name === 'AbortError')).toBe(true)
    await done
  } catch (error) { await db.close(); throw error }
  await expect(db.lexical('发票', ['public'], 1)).rejects.toMatchObject({ name: 'AbortError' })
})

it('recovers from an unexpected worker exit and handles in-memory connections locally', async () => {
  const bad = join(root, 'exit.mjs')
  await writeFile(bad, 'process.exit(2)')
  const db = new ChunkDatabase(file, pathToFileURL(bad))
  const memory = new ChunkDatabase(':memory:', pathToFileURL(bad))
  try {
    const calls = await Promise.allSettled([db.lexical('发票', ['public'], 2), db.lexical('P2', ['public'], 1)])
    expect(calls.every(entry => entry.status === 'rejected' && /exited/.test(entry.reason.message))).toBe(true)
    await writeFile(bad, "import './reader.mjs'")
    expect((await db.lexical('P2', ['public'], 1)).hits[0].id).toBe('code')
    memory.putChunkBatch([chunk('a', '审批')])
    expect((await memory.lexical('审批', ['public'], 2)).hits[0].id).toBe('a')
  } finally { await db.close(); await memory.close() }
})

it('waits for a detached idle worker on close, including a shutdown overlapping a new read', async () => {
  const slow = join(root, 'idle.mjs')
  await writeFile(slow, `import { parentPort, threadId } from 'node:worker_threads'
    import { appendFileSync } from 'node:fs'
    parentPort.on('message', msg => {
      if (msg.type === 'shutdown') {
        setTimeout(() => {
          appendFileSync(new URL('closed.txt', import.meta.url), threadId + ',')
          parentPort.close()
        }, 75)
      } else parentPort.postMessage({ type: 'result', result: { total: threadId, hits: [] } })
    })`)
  const db = new ChunkDatabase(file, pathToFileURL(slow))
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  try {
    const first = await db.lexical('归档', ['public'], 1)
    vi.advanceTimersByTime(120_000)
    // Do not advance the first worker's 5 s termination watchdog by two
    // virtual minutes while its own real-time shutdown is still running.
    vi.clearAllTimers()
    const second = await db.lexical('归档', ['public'], 1)
    expect(second.total).not.toBe(first.total)
    vi.advanceTimersByTime(120_000)
  } finally {
    vi.useRealTimers()
    await db.close()
  }
  expect((await readFile(join(root, 'closed.txt'), 'utf8')).split(',').filter(Boolean)).toHaveLength(2)
})

it('limits pending document IDs without truncating a single large filter and releases capacity on abort', async () => {
  const slow = join(root, 'hold.mjs')
  await writeFile(slow, `import { parentPort } from 'node:worker_threads'
    parentPort.on('message', msg => { if (msg.type === 'shutdown') parentPort.close() })`)
  const db = new ChunkDatabase(file, pathToFileURL(slow))
  const first = db.lexical('归档', ['public'], 1).catch(error => error.name)
  try {
    const pending = new AbortController()
    const large = db.lexical('归档', ['public'], 1, { docIds: Array(1_000_000).fill('doc') }, undefined, pending.signal)
    await expect(db.lexical('归档', ['public'], 1)).rejects.toMatchObject({ code: 'lexical_busy' })
    pending.abort()
    await expect(large).rejects.toMatchObject({ name: 'AbortError' })
    const next = new AbortController()
    const small = db.lexical('归档', ['public'], 1, { excludeDocIds: ['x'] }, undefined, next.signal)
    next.abort()
    await expect(small).rejects.toMatchObject({ name: 'AbortError' })
  } finally { await db.close() }
  expect(await first).toBe('AbortError')
})
