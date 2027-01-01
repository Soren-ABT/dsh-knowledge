import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { FtsMaintenance } from '../src/knowledge/fts-maintenance.js'

function fixture(path = ':memory:') {
  const chunk = new ChunkDatabase(path, null)
  for (let i = 0; i < 11; i++) chunk.putChunkBatch([{
    id: 'id' + i, docId: 'd' + i, baseId: i === 10 ? 'other' : 'main', index: 0,
    text: 'Winter sales receipt ' + i + ' 采购清单 ' + i,
  }])
  const db: DatabaseSync = Reflect.get(chunk, 'db')
  const count = (table: string) => Number(db.prepare('SELECT count(DISTINCT segid) AS n FROM ' + table + '_idx').get()!.n)
  return { chunk, db, count }
}
const idle = () => false
const noAux = () => ({ words: false, han: false })

it('only merges on request and leaves the small index without optional tables', async () => {
  const { chunk, db, count } = fixture()
  try {
    const schema = () => db.prepare('SELECT name FROM sqlite_schema ORDER BY name').all()
    const before = schema()
    const query = () => chunk.lexical('receipt', ['main'], 8, { excludeDocIds: ['d7'] })
    const expected = await query()
    expect(count('chunk_fts')).toBeGreaterThan(1)
    expect(expected.hits.length).toBeGreaterThan(0)
    const result = await chunk.consolidateLexicalIndexes()
    expect(result.status).toBe('idle')
    expect(result.merged).toBeGreaterThan(0)
    expect(count('chunk_fts')).toBe(1)
    expect(schema()).toEqual(before)
    expect(await query()).toEqual(expected)
    expect((await chunk.consolidateLexicalIndexes()).merged).toBe(0)
    expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(5000)
  } finally { await chunk.close() }
})

it('consolidates finished optional indexes without changing scopes, scores, content or later writes', async () => {
  const { chunk, db, count } = fixture()
  try {
    for (let i = 0; i < 12; i++) chunk.putChunkBatch(Array.from({ length: 180 }, (_, j) => ({
      id: 'a'+i+'-'+j, docId: 'b'+i+'-'+j, baseId: 'main', index: 0,
      text: 'Unrelated southern garden '+i+' '+j+' 东方公园巡查登记',
    })))
    await chunk.prepareWordIndex()
    await chunk.prepareHanIndex()
    const query = async () => Promise.all(['采购清单', 'Winter sales receipt'].flatMap(q =>
      ['main', 'other'].map(b => chunk.lexical(q, [b], 6))))
    const before = await query()
    const records = () => db.prepare('SELECT chunk_id, text, fts_rowid FROM chunk ORDER BY chunk_id').all()
    const rows = records()
    const outcome = await chunk.consolidateLexicalIndexes()
    expect(outcome.status).toBe('idle')
    for (const name of ['chunk_words', 'chunk_han', 'chunk_fts']) expect(count(name)).toBe(1)
    expect(await query()).toEqual(before)
    expect(records()).toEqual(rows)
    db.exec("INSERT INTO chunk_fts(chunk_fts,rank) VALUES('integrity-check',1)")
    await chunk.deleteChunks('d0','main')
    chunk.putChunkBatch([{ id: 'id0', docId: 'd0', baseId: 'main', text: 'VIOLETZX new row', index: 0 }])
    expect((await chunk.lexical('VIOLETZX', ['main'], 8)).hits.map(x => x.id)).toEqual(['id0'])
    expect((await chunk.lexical('VIOLETZX', ['other'], 8)).hits).toEqual([])
  } finally { await chunk.close() }
})

it('returns immediately on contention and never changes an enclosing transaction', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'fts-check-'))
  const path = join(folder, 'chunks.sqlite')
  const { chunk, db, count } = fixture(path)
  const peer = new DatabaseSync(path)
  try {
    const before = count('chunk_fts')
    peer.exec('BEGIN IMMEDIATE')
    expect(await chunk.consolidateLexicalIndexes()).toEqual({ status: 'busy', steps: 0, merged: 0 })
    expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(5000)
    peer.exec('ROLLBACK')
    db.exec('BEGIN')
    expect((await chunk.consolidateLexicalIndexes()).status).toBe('busy')
    expect(db.isTransaction).toBe(true)
    db.exec('ROLLBACK')
    expect(count('chunk_fts')).toBe(before)
    expect((await chunk.consolidateLexicalIndexes()).status).toBe('idle')
  } finally {
    peer.close()
    await chunk.close()
    await rm(folder, { recursive: true, force: true, maxRetries: 3 })
  }
})

it('yields between steps, declines re-entry and resumes after cancellation', async () => {
  const { chunk, db } = fixture()
  try {
    const control = new AbortController()
    const task = chunk.consolidateLexicalIndexes(control.signal)
    expect(db.isTransaction).toBe(false)
    expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(5000)
    expect(await chunk.consolidateLexicalIndexes()).toEqual({ status: 'busy', steps: 0, merged: 0 })
    control.abort()
    await expect(task).rejects.toMatchObject({ name: 'AbortError' })
    await expect(chunk.consolidateLexicalIndexes(control.signal)).rejects.toMatchObject({ name: 'AbortError' })
    expect((await chunk.consolidateLexicalIndexes()).status).toBe('idle')
  } finally { await chunk.close() }
})

it('stops as soon as foreground work begins and does not reuse a closed database', async () => {
  const { chunk, db } = fixture()
  const busy = vi.fn().mockReturnValueOnce(false).mockReturnValue(true)
  try {
    expect(await chunk.consolidateLexicalIndexes(undefined, busy)).toMatchObject({ status: 'busy', steps: 1 })
    expect(db.isTransaction).toBe(false)
    const pending = chunk.consolidateLexicalIndexes()
    void chunk.close()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  } finally { if (db.isOpen) await chunk.close() }
})

it('restores the caller timeout and propagates genuine SQL failures', async () => {
  const db = new DatabaseSync(':memory:')
  try {
    db.exec('PRAGMA busy_timeout=777')
    const m = new FtsMaintenance(db)
    await expect(m.run(noAux, idle)).rejects.toThrow(/no such table/i)
    expect(db.prepare('PRAGMA busy_timeout').get()?.timeout).toBe(777)
    db.exec('CREATE VIRTUAL TABLE chunk_fts USING fts5(text)')
    expect((await m.run(noAux, idle)).status).toBe('idle')
  } finally { db.close() }
})

it('bounds one pass and resumes with positive work units instead of restarting after a pause', async () => {
  // A log table with a trigger supplies a predictable two-change command.
  // The real FTS5 tests above do not rely on SQLite segment/page thresholds.
  const db = new DatabaseSync(':memory:')
  try {
    db.exec(`
      CREATE TABLE chunk_fts(chunk_fts, rank);
      CREATE TABLE observed(p);
      CREATE TRIGGER record_step AFTER INSERT ON chunk_fts BEGIN
        INSERT INTO observed VALUES(new.rank);
      END;
    `)
    const work = new FtsMaintenance(db)
    expect(await work.run(noAux, idle)).toEqual({ status: 'partial', steps: 96, merged: 96 })
    let calls = 0
    expect(await work.run(noAux, () => calls++ > 0)).toEqual({ status: 'busy', steps: 1, merged: 1 })
    const units = db.prepare('SELECT p FROM observed ORDER BY rowid').all().map(x => x.p)
    expect(units).toEqual([-16, ...Array(96).fill(16)])
  } finally { db.close() }
})

it('keeps caller cancellation distinct from SQLite contention', async () => {
  const { chunk } = fixture()
  try {
    const controller = new AbortController()
    const reason = Object.assign(new Error('host stopped'), { errcode: 5 })
    const task = chunk.consolidateLexicalIndexes(controller.signal)
    controller.abort(reason)
    await expect(task).rejects.toBe(reason)
  } finally { await chunk.close() }
})
