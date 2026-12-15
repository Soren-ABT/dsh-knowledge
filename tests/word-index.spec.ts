import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { HanIndex, hanQuery } from '../src/knowledge/han-index.js'
import { englishTerms, WordIndex } from '../src/knowledge/word-index.js'

let path: string, folder: string, db: ChunkDatabase, inspector: DatabaseSync
const make = (i: number, text = 'unrelated example', baseId = 'a') =>
  ({ id: 'c' + i, docId: 'd' + i, index: 0, baseId, text })
const ready = () => inspector.prepare("SELECT value FROM chunk_meta WHERE key='word_index_v1'").get()?.value
const count = () => Number(inspector.prepare('SELECT count(*) n FROM chunk_words').get()?.n)

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'knowledge-words-'))
  path = join(folder, 'chunks.sqlite')
  db = new ChunkDatabase(path)
  inspector = new DatabaseSync(path)
  db.putChunkBatch(Array.from({ length: 300 }, (_, i) => make(i)))
})

afterEach(() => {
  db.close()
  inspector.close()
  rmSync(folder, { recursive: true, force: true, maxRetries: 3 })
})

it('retains the original short, code, path and mixed CJK queries without scheduling a write', async () => {
  for (const q of ['API', 'foo/bar reference index', 'how can P2 recover data', 'what is HTTP', '怎么 enable local model support']) {
    expect(englishTerms(q)).toEqual([])
    await db.lexical(q, ['a'], 3)
  }
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(ready()).toBeUndefined()
  const q = 'learn about distributing applications'
  expect((await db.lexical(q, ['a'], 2)).hits).toEqual([])
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(Number(ready())).toBeGreaterThan(0)
})

it('never serves a partial backfill and resumes across reopen, inserts, deletes, updates and VACUUM', async () => {
  const builder = new WordIndex(inspector)
  expect(builder.step()).toBe(false)
  expect(count()).toBe(128)
  db.putChunkBatch([make(5,'汉字'), make(279, 'application distributed'), make(301, 'classifying cats')])
  await db.deleteChunks('d6', 'a')
  builder.close()
  db.close()
  inspector.exec('VACUUM')
  db = new ChunkDatabase(path)
  await db.prepareWordIndex()
  expect(ready()).toBe('-1')
  expect(count()).toBe(299)
  expect((await db.lexical('finds distributions of applications', ['a'], 1)).hits[0]?.docId).toBe('d279')
  db.putChunks([make(302, 'classifies cats')])
  expect(count()).toBe(300)
  db.putChunkBatch([make(302, 'observation of birds')])
  await db.deleteChunks('d301')
  expect(count()).toBe(299)
  expect((await db.lexical('classify cats quickly', ['a'], 2)).hits).toEqual([])
  expect((await db.lexical('observations of birds', ['a'], 1)).hits[0]?.docId).toBe('d302')
})

it('applies base and document constraints before the limit and projects vectors only on request', async () => {
  const text = 'classification of northern birds'
  db.putChunkBatch([make(301, text, 'b'), make(302, text), { ...make(303, 'sparse notes'), context: text, embedding: [3, 4] }])
  await db.prepareWordIndex()
  const q = 'classifications for northern birds'
  const result = await db.lexical(q, ['a'], 1, { excludeDocIds: ['d302'], includeEmbeddings: false })
  expect(result.total).toBe(301)
  expect(result.hits[0]?.docId).toBe('d303')
  expect(result.hits[0]?.embedding).toBeUndefined()
  expect((await db.lexical(q, ['a'], 1)).hits[0]?.embedding).toEqual([3, 4])
  expect((await db.lexical(q, ['b'], 1, { docIds: ['d303'] })).hits).toEqual([])
})

it('uses the count only for a matching unfiltered scope and notices local and external commits', async () => {
  const search = () => db.lexical('unrelated', ['a'], 1)
  expect((await search()).total).toBe(300)
  expect((await db.lexical('unrelated', ['a'], 1, { docIds: ['d1'] })).total).toBe(1)
  expect((await search()).total).toBe(300)
  db.putChunkBatch([make(301)])
  expect((await search()).total).toBe(301)
  inspector.exec("DELETE FROM chunk WHERE doc_id = 'd301'")
  expect((await search()).total).toBe(300)
  expect((await db.lexical('unrelated', ['b'], 1)).total).toBe(0)
})

it('indexes Han pairs on demand and never shows a stale generation, including writes in an older connection', async () => {
  for (const text of ['报销', 'P2怎么处理', '使用模型/查询', '検索エンジン', 'XR77配置指南', 'USB设备驱动程序']) {
    expect(hanQuery(text)).toBeUndefined()
  }
  const query = '笔记本专用充电线'
  db.putChunkBatch(Array.from({ length: 1800 }, (_, i) => make(i + 300, '其他条目')))
  db.putChunkBatch([make(2100, '兼容笔记本的充电线'), make(2101, query, 'private')])
  db.putChunkBatch([make(2103, 'XR77 Installation Manual'), make(2104, '设备配置')])
  const builder = new HanIndex(inspector)
  expect(builder.step()).toBe(false)
  db.putChunkBatch([make(8, '临时内容'), make(8, '手提电脑'), make(1000, '新款电脑')])
  await db.deleteChunks('d1000')
  builder.close()
  await db.prepareHanIndex()
  expect(inspector.prepare('SELECT count(*) AS n FROM chunk_han_dirty').get()?.n).toBe(0)
  const search = () => db.lexical(query, ['a'], 1)
  expect((await db.lexical('XR77配置指南', ['a'], 1)).hits[0]?.docId).toBe('d2103')
  expect((await search()).hits[0]?.docId).toBe('d2100')
  expect((await db.lexical(query, ['a'], 1, { excludeDocIds: ['d2100'] })).hits).toEqual([])
  inspector.exec("UPDATE chunk SET text='已被替换', search_text='已被替换' WHERE doc_id='d2100'")
  expect((await search()).hits).toEqual([])
  db.putChunkBatch([{ ...make(2102, query), embedding: [1, 2] }])
  db.close()
  inspector.exec('VACUUM')
  db = new ChunkDatabase(path)
  await db.prepareHanIndex()
  expect((await search()).hits[0]?.embedding).toEqual([1, 2])
  db.putChunkBatch([{ ...make(2102, query), embedding: [3, 4] }])
  expect(inspector.prepare('SELECT count(*) AS n FROM chunk_han_dirty').get()?.n).toBe(0)
  expect((await search()).hits[0]?.embedding).toEqual([3, 4])
  expect((await db.lexical(query, ['a'], 1, { includeEmbeddings: false })).hits[0]?.embedding).toBeUndefined()
  await db.deleteChunks('d2102')
  expect((await search()).hits).toEqual([])
  expect(inspector.prepare('SELECT count(*) AS n FROM chunk_han_dirty').get()?.n).toBe(0)
})

it('retries optional indexing after a competing writer releases its lock, without waiting out the write timeout', async () => {
  const q = 'find distributed application support'
  const writer = new DatabaseSync(path)
  writer.exec('BEGIN IMMEDIATE')
  try {
    await db.lexical(q, ['a'], 1)
    await new Promise<void>(resolve => setImmediate(resolve))
    expect(ready()).toBeUndefined()
  } finally {
    writer.exec('ROLLBACK')
    writer.close()
  }
  await db.lexical(q, ['a'], 1)
  await new Promise<void>(resolve => setImmediate(resolve))
  expect(Number(ready())).toBeGreaterThan(0)
  const index = new WordIndex(inspector)
  inspector.exec('PRAGMA busy_timeout=321')
  index.step()
  expect(inspector.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(321)
  index.close()
})

it('keeps one read snapshot if a different process reuses a winning rowid before hydration', async () => {
  db.putChunkBatch(Array.from({ length: 1750 }, (_, i) => make(i + 300, '我想知道怎么取消电话订阅，需要什么手续')))
  db.putChunkBatch([make(2050, '蓝牙耳机充电')])
  await db.prepareHanIndex()
  const writer = new ChunkDatabase(path)
  const original = HanIndex.prototype.rank
  const hook = vi.spyOn(HanIndex.prototype, 'rank').mockImplementationOnce(function(this: HanIndex, ...args) {
    const result = original.apply(this, args)
    writer.putChunks([{ ...make(2050, '公司财报'), id: 'new-row' }])
    return result
  })
  try {
    const q = '蓝牙耳机怎么充电'
    const first = await db.lexical(q, ['a'], 1)
    expect(first.hits.map(row => row.id)).toEqual(['c2050'])
    await db.prepareHanIndex()
    expect((await db.lexical(q, ['a'], 3)).hits).toEqual([])
    expect((await db.lexical('什么是电子社保卡', ['a'], 3)).hits).toEqual([])
  } finally {
    hook.mockRestore()
    writer.close()
  }
})
