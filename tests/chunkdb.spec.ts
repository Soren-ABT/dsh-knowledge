import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'

const open = (): ChunkDatabase => new ChunkDatabase(':memory:')

const openSeeded = (): ChunkDatabase => {
  const db = open()
  db.putChunks([
    { id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: 'hello world 中文测试', context: 'doc' },
    { id: 'c2', docId: 'd2', baseId: 'b1', index: 0, text: 'another chunk of text', context: 'doc2' },
    { id: 'c3', docId: 'd3', baseId: 'b2', index: 0, text: '中文内容 深度学习', context: '深度学习笔记' },
  ])
  return db
}

afterEach(() => {})

describe('ChunkDatabase lexical lane', () => {
  it('keeps a specific record in a question about many almost identical records', async () => {
    const db = open()
    try {
      db.putChunks([
        ...Array.from({ length: 50 }, (_, i) => ({
          id: 'other' + i, baseId: 'b', docId: 'd' + i, index: 0,
          text: 'XR-' + (5400 + i) + ' handover date and cost of handover.',
        })),
        { id: 'receipt', baseId: 'b', docId: 'target', index: 0, text: 'XR-540 was handed over on June 5.' },
        { id: 'related', baseId: 'b', docId: 'policy', index: 0, text: 'XR-540 opens six days after handover.' },
      ])
      const query = 'XR-540 handover date'
      const found = await db.lexical(query, ['b'], 2, { focus: true })
      expect(found.hits.map(row => row.id).sort()).toEqual(['receipt', 'related'])
      const scoped = await db.lexical(query, ['b'], 3, { excludeDocIds: ['target'] })
      expect(scoped.hits.map(row => row.id)).not.toContain('receipt')
      expect(scoped.hits[0]?.id).toBe('related')
      expect(scoped.hits).toHaveLength(3)
    } finally { db.close() }
  })

  it('preserves underscores in identifiers and rebuilds the early tokenizer on upgrade', async () => {
    const db = open()
    try {
      db.putChunks(['AB 123', 'AB-123', 'AB_123', 'AB_1234'].map((text, index) =>
        ({ text, baseId: 'b', docId: 'doc', id: String(index), index })))
      const raw = (db as unknown as { db: DatabaseSync }).db
      raw.exec("UPDATE chunk_meta SET value='1' WHERE key='word_index'")
      db['migrateWordIndex']()
      const hits = (await db.lexical('AB_123', ['b'], 10)).hits
      expect(hits.map(h => h.text)).toEqual(['AB_123', 'AB_1234'])
      expect(hits[0]?.wordScore).toBeGreaterThan(0)
      expect(hits[1]?.wordScore).toBeUndefined()
      db.putChunkBatch([{ text: 'X_999', baseId: 'b', docId: 'doc', id: '2', index: 2 }])
      expect((await db.lexical('X_999', ['b'], 10)).hits[0]?.wordScore).toBeGreaterThan(0)
    } finally { db.close() }
  })

  it('ranks timing and multi-word dependencies among many competing exact names', async () => {
    const db = open()
    try {
      db.putChunks([
        ...Array.from({ length: 45 }, (_, i) => ({
          id: 'name' + i, docId: 'doc' + i, baseId: 'b', index: 0,
          text: 'Orchid, orchid, orchid ' + i,
        })),
        ...Array.from({ length: 19 }, (_, i) => ({
          id: 'other' + i, docId: 'private', baseId: 'other', index: i,
          text: 'Orchid opens May 30, 2026 with the cobalt permit.',
        })),
        { id: 'plan', docId: 'file', baseId: 'b', index: 0,
          text: 'Orchid may start three days after receipt of the cobalt permit. ' + 'Archive notes. '.repeat(42) },
        { id: 'approval', docId: 'permit', baseId: 'b', index: 0,
          text: 'The cobalt\npermit takes effect June 5, 2026.' },
        { id: 'substring', docId: 'reference', baseId: 'b', index: 0, text: 'Orchidaceae' },
      ])
      // Model the other, nonmatching rows through the same aggregate used by
      // the large-corpus planner. No FTS hits are mocked.
      const raw = (db as unknown as { db: DatabaseSync }).db
      raw.exec("UPDATE passage_count_base SET n=500000 WHERE base_id='b'")
      expect((await db.lexical('When’s the soonest Orchid can start?', ['b'], 1)).hits[0]?.id).toBe('plan')
      expect((await db.lexical('I’m asking when Orchid can start', ['b'], 1)).hits[0]?.id).toBe('plan')
      expect((await db.lexical('Orchid', ['b'], 1, { timing: true })).hits[0]?.id).toBe('plan')
      const linked = await db.lexical('cobalt permit Orchid', ['b'], 4)
      expect(linked.hits.slice(0, 2).map(hit => hit.id).sort()).toEqual(['approval', 'plan'])
      expect(linked.hits.every(hit => hit.baseId === 'b')).toBe(true)
      expect((await db.lexical('Orchid', ['b'], 1, { docIds: ['reference'] })).hits[0]?.id).toBe('substring')
      expect((await db.lexical('Orchid', ['b'], 3, { timing: true, excludeChunkIds: ['plan'] }))
        .hits.some(hit => hit.id === 'plan')).toBe(false)
    } finally { db.close() }
  })

  it('keeps a year-only answer alongside a dated event while removing incidental name matches', async () => {
    const db = open()
    try {
      const rows = ['Magnolia was approved in 2018.', 'Magnolia was scheduled for May 4, 2021.',
        ...Array.from({ length: 350 }, (_, n) => 'Magnolia · botanical collection ' + n)]
      db.putChunks(rows.map((text, i) => ({ id: String(i), baseId: 'a', docId: 'item' + i, index: 0, text })))
      const raw = (db as unknown as { db: DatabaseSync }).db
      raw.exec("UPDATE passage_count_base SET n=500000 WHERE base_id='a'")
      const result = await db.lexical('When was Magnolia approved?', ['a'], 5, { focus: true })
      expect(result.focused).toBe(true)
      expect(result.hits.map(hit => hit.id).sort()).toEqual(['0', '1'])
    } finally { db.close() }
  })

  it('keeps a rare term competitive with frequent terms in a single mixed library', async () => {
    const db = open()
    try {
      db.putChunks([
        { id: 'note', baseId: 'mixed', docId: 'memo', index: 0,
          text: 'Delphinium will enter service next week. ' + 'Additional review notes. '.repeat(50) },
        ...Array.from({ length: 400 }, (_, i) => ({
          id: 'ref' + i, baseId: 'mixed', docId: 'ref' + i, index: 0,
          text: (i < 25 ? 'Project status. Project update. Project manager. ' : 'Background. ') + 'Delphiniums ' + i,
        })),
      ])
      const best = await db.lexical('project DELPHINIUM spelingmistake', ['mixed'], 1)
      expect(best.hits[0]?.id).toBe('note')
      expect(best.total).toBe(401)
      expect((await db.lexical('project delphinium', ['mixed'], 1, { excludeDocIds: ['memo'] })).hits[0]?.id).not.toBe('note')
    } finally { db.close() }
  })

  it('backfills whole words and maintains them through changes, exclusions, vacuum and restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-word-migration-'))
    const file = join(dir, 'chunks.db')
    let db = new ChunkDatabase(file)
    try {
      const passage = { id: 'p', docId: 'source', baseId: 'mixed', index: 0, text: 'Mercury permit issued. ' + 'field notes '.repeat(80) }
      db.putChunks([passage, ...Array.from({ length: 65 }, (_, i) => ({
        id: 'd' + i, docId: 'encyclopedia', index: i, baseId: 'mixed', text: 'dimethylmercury dimethylmercury',
      }))])
      db.close()
      const raw = new DatabaseSync(file)
      raw.exec(`DROP TRIGGER chunk_words_ai; DROP TRIGGER chunk_words_au; DROP TRIGGER chunk_words_ad;
        DROP TABLE chunk_words; DELETE FROM chunk_meta WHERE key='word_index'; VACUUM`)
      raw.close()
      db = new ChunkDatabase(file)
      expect((await db.lexical('Mercury', ['mixed'], 1)).hits[0]?.id).toBe('p')
      expect((await db.lexical('Mercury', ['mixed'], 1, { excludeChunkIds: ['p'] })).hits[0]?.wordScore).toBeUndefined()
      db.putChunkBatch([{ ...passage, text: 'Neptune permit issued.' }])
      expect((await db.lexical('Mercury', ['mixed'], 1)).hits[0]?.wordScore).toBeUndefined()
      expect((await db.lexical('Neptune', ['mixed'], 1)).hits[0]?.wordScore).toBeGreaterThan(0)
      db.close()
      const check = new DatabaseSync(file)
      check.exec(`DELETE FROM chunk WHERE chunk_id='p'; VACUUM;
        INSERT INTO chunk_words(chunk_words,rank) VALUES('integrity-check',1)`)
      check.close()
      db = new ChunkDatabase(file)
      expect((await db.lexical('Neptune', ['mixed'], 1)).hits).toEqual([])
    } finally {
      db.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('persists the heading delimiter across both insertion and upsert', () => {
    const db = open()
    const chunk = { id: 'cc', docId: 'd', baseId: 'b', index: 0, text: 'Body', heading: 'Title', headingSeparator: '||\n' }
    try {
      db.putChunks([chunk])
      expect(db.getChunk('cc', false)).toMatchObject(chunk)
      db.putChunkBatch([{ ...chunk, headingSeparator: '\t' }])
      expect(db.getChunk('cc')?.headingSeparator).toBe('\t')
    } finally { db.close() }
  })

  it('reopens and reindexes damaged published and staged vectors without guessing their width', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-vector-recovery-'))
    try {
      const file = join(dir, 'chunks.db')
      const chunk = { id: 'c', docId: 'd', baseId: 'b', index: 0, text: 'retrievable', embedding: [0, 1], embeddingModel: 'm' }
      const seed = new ChunkDatabase(file)
      seed.putChunks([chunk])
      seed.stageDocumentGeneration({ id: 'd', baseId: 'b', title: 'test', sourceType: 'text', charCount: 11,
        chunkCount: 1, createdAt: 1, updatedAt: 1 }, [chunk])
      seed.close()
      const raw = new DatabaseSync(file)
      raw.exec("UPDATE chunk SET embedding = X''; UPDATE document_generation_chunk SET embedding = X'0000000000'")
      raw.close()
      const db = new ChunkDatabase(file)
      try {
        expect(db.vectorProgress('b')).toEqual({ chunks: 1, vectors: 0 })
        expect(db.docChunkStatus('b').missingEmbedding.has('d')).toBe(true)
        expect(db.getStagedDocumentGeneration('d')?.chunks[0]?.embeddingModel).toBeUndefined()
        expect(db.embeddingWidthFor('m')).toBeUndefined()
        expect(db.chunkStats(['b']).embedded).toBe(false)
        db.putChunks([chunk])
        expect(db.vectorProgress('b').vectors).toBe(1)
        expect(db.embeddingWidthFor('m')).toBe(2)
        db.putChunks([{ ...chunk, embedding: [] }])
        expect(db.vectorProgress('b').vectors).toBe(0)
      } finally { db.close() }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('refuses migrations when SQLite reports an unhealthy database', async () => {
    const { DatabaseSync } = await import('node:sqlite')
    const { mkdtemp, rm } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const { tmpdir } = await import('node:os')
    const dir = await mkdtemp(join(tmpdir(), 'kb-store-health-'))
    try {
      const path = join(dir, 'chunks.sqlite'), seed = new DatabaseSync(path)
      seed.exec('CREATE TABLE legacy_guard (value INTEGER CHECK(value > 0)); PRAGMA ignore_check_constraints = ON; INSERT INTO legacy_guard VALUES (0)')
      seed.close()
      expect(() => new ChunkDatabase(path)).toThrow(/quick_check/)
      const inspect = new DatabaseSync(path, { readOnly: true })
      try { expect(inspect.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name)).toEqual(['legacy_guard']) }
      finally { inspect.close() }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('bounds the payload LRU by bytes without omitting uncached documents from snapshots', () => {
    const db = open()
    const rawText = 't'.repeat(1024 * 1024)
    const put = (id: number, text: string) => db.putDocumentRow({ id: String(id), baseId: 'b1', sourceType: 'text', title: 't',
      rawText: text, charCount: text.length, chunkCount: 1, createdAt: id })
    try {
      for (let i = 1; i <= 33; i++) put(i, rawText)
      const cache = db as unknown as { documentCache: Map<string, unknown>; documentBytes: number }
      expect(cache.documentBytes).toBeLessThanOrEqual(64 * 1024 * 1024)
      expect(cache.documentCache.has('1')).toBe(false)
      put(34, rawText.repeat(9))
      expect(db.listDocumentRows('b1').map(doc => doc.id)).toEqual(Array.from({ length: 34 }, (_, i) => String(i + 1)))
      expect(db.getDocumentRow('34')?.charCount).toBe(rawText.length * 9)
      expect(cache.documentCache.has('34')).toBe(false)
      expect(cache.documentBytes).toBeLessThanOrEqual(64 * 1024 * 1024)
    } finally { db.close() }
  })

  it('matches CJK trigrams and latin words through FTS5', async () => {
    const db = openSeeded()
    const hits = await db.lexical('中文测试', ['b1'], 20)
    expect(hits.hits.map(hit => hit.id)).toContain('c1')
    const latin = await db.lexical('hello', ['b1'], 20)
    expect(latin.hits.map(hit => hit.id)).toContain('c1')
    db.close()
  })

  it('retrieves both named subjects while respecting explicit codes and standalone short names', async () => {
    const db = open()
    try {
      db.putChunks(['Harbor permit', 'Oz permit', 'Harbor US permit'].map((text, index) =>
        ({ id: String(index), docId: String(index), baseId: 'b', index: 0, text })))
      for (const query of ["Harbor's permit", 'Harbor’s permit', 'Compare Harbor and Oz permit']) {
        expect((await db.lexical(query, ['b'], 5)).hits.map(row => row.id)).toContain('0')
      }
      expect((await db.lexical('Compare Harbor and Oz permit', ['b'], 5)).hits.map(row => row.id)).toContain('1')
      expect((await db.lexical('Oz permit', ['b'], 5)).hits.map(row => row.id)).toEqual(['1'])
      expect((await db.lexical('Compare Harbor and Oz US permit', ['b'], 5)).hits.map(row => row.id)).toEqual(['2'])
    } finally { db.close() }
  })

  it('keeps short codes and numbers beside unspaced CJK terms', async () => {
    const db = open()
    try {
      const codes = ['IN', 'US', '21', '42']
      db.putChunks(codes.map(id => ({ id, docId: id, baseId: 'b', index: 0, text: id + '报销条款' })))
      for (const code of codes) {
        for (const space of ['', ' ']) {
          const result = await db.lexical(code + space + '报销条款', ['b'], 10)
          expect(result.hits.map(hit => hit.id)).toEqual([code])
        }
      }
    } finally { db.close() }
  })

  it('does not crash on symbol-only queries (FTS5 would reject MATCH "")', async () => {
    const db = openSeeded()
    for (const query of ['!!!', '###', '中文!!!测试', '（（（']) {
      const result = await db.lexical(query, ['b1'], 20)
      expect(Array.isArray(result.hits)).toBe(true)
    }
    db.close()
  })

  it('keeps every short term in a maximum-length lexical search', async () => {
    const db = open()
    try {
      const terms = Array.from({ length: 1000 }, (_, i) => String.fromCodePoint(0x4e00 + i))
      const text = terms.slice(0, -1).join('')
      db.putChunks([
        { id: 'yes', docId: 'd', baseId: 'b', index: 0, text, context: terms.at(-1) },
        { id: 'no', docId: 'd', baseId: 'b', index: 1, text },
      ])
      const matches = await db.lexical(terms.join(' '), ['b'], 5)
      expect(matches.hits.map(hit => hit.id)).toEqual(['yes'])
      expect((await db.lexical((terms[0] + ' ').repeat(1000), ['b'], 5)).hits).toHaveLength(2)
    } finally { db.close() }
  })

  it('routes 1–2 char terms through the LIKE fallback instead of FTS', async () => {
    const db = openSeeded()
    const hits = await db.lexical('中', ['b1', 'b2'], 20)
    expect(hits.hits.length).toBeGreaterThan(0)
    expect(hits.hits.every(hit => hit.score > 0 && hit.score < 1)).toBe(true)
    db.close()
  })

  it('uses the same Unicode length for the short-query cutoff and the reported score', async () => {
    const db = open()
    try {
      const rows = Array.from({ length: 21 }, (_, i) => ({
        id: 'c' + i, docId: 'd', baseId: 'b', index: i, text: i === 20 ? 'USabc' : 'US😀😀',
      }))
      db.putChunks(rows)
      const limited = await db.lexical('US', ['b'], 20)
      const all = await db.lexical('US', ['b'], 21)
      expect(limited.hits).toEqual(all.hits.slice(0, 20))
      expect(limited.hits).toHaveLength(20)
      expect(limited.hits.every(hit => hit.score > all.hits[20].score)).toBe(true)
    } finally { db.close() }
  })

  it('does not require short grammatical words in ranked questions, retaining meaningful short filters', async () => {
    const db = open()
    try {
      db.putChunks([
        { id: 'policy', docId: 'p', baseId: 'b', index: 0, text: 'File receipts no later than 21 days after travel.' },
        { id: 'other', docId: 'o', baseId: 'b', index: 0, text: 'Training may be completed after induction. IT team.' },
      ])
      db.putChunks(['Request leave through HR.', 'How to file taxes.', 'Appendix I', 'Appendix A'].map((text, index) =>
        ({ id: 'l' + index, docId: 'd', baseId: 'l', index, text })))
      expect((await db.lexical('How do I request leave?', ['l'], 10)).hits[0]?.id).toBe('l0')
      expect((await db.lexical('I', ['l'], 10)).hits.map(h => h.id)).not.toContain('l0')
      db.putChunks(['Part I', 'Part A'].map((text, index) =>
        ({ id: 'p' + index, docId: 'd', baseId: 'parts', index, text })))
      expect((await db.lexical('Part I', ['parts'], 10)).hits.map(h => h.id)).toEqual(['p0'])
      db.putChunks(['Travel covered', 'Travel history'].map((text, index) =>
        ({ id: 't' + index, docId: 'd', baseId: 't', index, text })))
      expect((await db.lexical('Is travel covered?', ['t'], 10)).hits[0]?.id).toBe('t0')
      expect((await db.lexical('IS travel covered?', ['t'], 10)).hits.map(h => h.id)).toEqual(['t1'])
      expect((await db.lexical('When after travel can receipts be submitted', ['b'], 10)).hits[0]?.id).toBe('policy')
      expect((await db.lexical('after IT', ['b'], 10)).hits.map(h => h.id)).toEqual(['other'])
      expect((await db.lexical('after 21', ['b'], 10)).hits.map(h => h.id)).toEqual(['policy'])
      expect((await db.lexical('be', ['b'], 10)).hits.map(h => h.id)).toEqual(['other'])
    } finally {
      db.close()
    }
  })

  it('normalizes two-character CJK LIKE scores and breaks equal-length ties by chunk id', async () => {
    const db = open()
    db.putChunks([
      { id: 'c-b', docId: 'd-b', baseId: 'b1', index: 0, text: '年假乙' },
      { id: 'c-a', docId: 'd-a', baseId: 'b1', index: 0, text: '年假甲' },
    ])

    const result = await db.lexical('年假', ['b1'], 20)
    expect(result.hits.map(hit => hit.id)).toEqual(['c-a', 'c-b'])
    expect(result.hits[0]?.score).toBeCloseTo(1024 / (1024 + 3), 12)
    db.close()
  })

  it('maintains exact scoped totals when a chunk moves or is deleted', async () => {
    const db = open()
    try {
      const first = { id: 'moving', docId: 'old', baseId: 'one', index: 0, text: 'lilac blossom' }
      db.putChunks([first, { ...first, id: 'stationary', docId: 'other' }])
      expect((await db.lexical('absent', ['one'], 5)).total).toBe(2)
      const writer = (db as unknown as { db: DatabaseSync }).db
      writer.exec("BEGIN; UPDATE chunk SET doc_id = 'new', base_id = 'two' WHERE chunk_id = 'moving'; ROLLBACK")
      expect((await db.lexical('absent', ['one'], 5)).total).toBe(2)
      writer.exec("UPDATE chunk SET doc_id = 'new', base_id = 'two' WHERE chunk_id = 'moving'")
      expect((await db.lexical('lilac', ['one'], 5)).total).toBe(1)
      expect((await db.lexical('lilac', ['one', 'two'], 5, { excludeDocIds: ['other'] })).total).toBe(1)
      expect(db.vectorProgress('two', ['new'])).toEqual({ chunks: 1, vectors: 0 })
      await db.deleteChunks('new')
      expect((await db.lexical('lilac', ['two'], 5)).total).toBe(0)
    } finally { db.close() }
  })

  it('backfills legacy passage counts once and observes a second connection', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-legacy-count-'))
    const path = join(dir, 'chunks.sqlite')
    try {
      const legacy = new ChunkDatabase(path)
      legacy.putChunks([{ id: 'a', baseId: 'base', docId: 'doc', index: 0, text: 'proof of migration' }])
      legacy.close()
      const writer = new DatabaseSync(path)
      try {
        writer.exec("DROP TRIGGER passage_count_move; DROP TRIGGER passage_count_insert; DROP TRIGGER passage_count_delete; DROP TABLE passage_count_base; DROP TABLE passage_count_doc; DELETE FROM chunk_meta WHERE key='passage_counts'")
        const reader = new ChunkDatabase(path)
        try {
          expect((await reader.lexical('anything', ['base'], 1)).total).toBe(1)
          writer.exec("DELETE FROM chunk WHERE chunk_id='a'")
          expect((await reader.lexical('anything', ['base'], 1)).total).toBe(0)
        } finally { reader.close() }
      } finally { writer.close() }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('treats an empty document allow-list as match-nothing', async () => {
    const db = openSeeded()
    await expect(db.lexical('hello', ['b1'], 20, { docIds: [] })).resolves.toEqual({ total: 0, hits: [] })
    db.close()
  })

  it('excludes documents before FTS, LIKE, and relaxed-query limits', async () => {
    const db = open()
    try {
      db.putChunks([
        { id: 'blocked', docId: 'catalog', baseId: 'b1', index: 0, text: 'alpha zz 年假' },
        { id: 'kept', docId: 'body', baseId: 'b1', index: 0, text: 'alpha 年假 body evidence with extra context' },
        { id: 'foreign', docId: 'foreign', baseId: 'b2', index: 0, text: 'alpha zz 年假' },
      ])
      for (const query of ['alpha', '年假', 'alpha zz']) {
        const result = await db.lexical(query, ['b1'], 1, {
          docIds: ['catalog', 'body', 'foreign'],
          excludeDocIds: ['catalog'],
        })
        expect(result.total, query).toBe(1)
        expect(result.hits.map(hit => hit.docId), query).toEqual(['body'])
      }
      await expect(db.lexical('alpha', ['b1'], 1, { excludeDocIds: ['catalog', 'body'] }))
        .resolves.toEqual({ total: 0, hits: [] })
      const unrestricted = await db.lexical('alpha', ['b1'], 1)
      expect(await db.lexical('alpha', ['b1'], 1, { excludeDocIds: [] })).toEqual(unrestricted)
    } finally {
      db.close()
    }
  })

  it('uses large literal ID sets without exhausting SQL bind parameters', async () => {
    const db = open()
    try {
      const blockedIds = Array.from({ length: 600 }, (_, index) => `catalog-${index}`)
      const keptId = `body'\"%_[literal]`
      db.putChunks([
        ...blockedIds.map((docId, index) => ({
          id: `c${index}`, docId, baseId: 'b1', index: 0, text: 'needle',
        })),
        { id: 'kept', docId: keptId, baseId: 'b1', index: 0, text: 'needle body evidence' },
      ])
      const result = await db.lexical('needle', ['b1'], 1, {
        docIds: [...blockedIds, keptId],
        excludeDocIds: blockedIds,
      })
      expect(result.total).toBe(1)
      expect(result.hits.map(hit => hit.docId)).toEqual([keptId])
    } finally {
      db.close()
    }
  })

  it('searches a durable snapshot off-thread and recovers from cancellation', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-search-'))
    const db = new ChunkDatabase(join(dir, 'db.sqlite'))
    try {
      db.putChunks(Array.from({ length: 800 }, (_, i) => ({
        id: 'hit' + i, docId: 'doc', baseId: 'base', index: i, text: 'hello 世界 ' + i, embedding: [1, 0],
      })))
      const stop = new AbortController()
      const deadline = Date.now() + 5000
      const cancelled = db.lexical('世界', ['base'], 4, undefined, deadline, stop.signal)
      stop.abort()
      await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' })
      for (const term of ['世界', 'hello', 'hello 无']) {
        const hit = await db.lexical(term, ['base'], 2, undefined, deadline)
        expect(hit.total).toBe(800)
        expect(hit.hits).toHaveLength(2)
        expect(hit.hits[0]!.embedding).toEqual([1, 0])
      }
    } finally { db.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8 }) }
  })

  it('interrupts a synchronous SQLite lexical scan at its absolute deadline', async () => {
    const db = open()
    db.putChunks([{ id: 'deadline', docId: 'deadline-doc', baseId: 'b1', index: 0, text: 'alpha deadline evidence' }])
    const now = vi.spyOn(Date, 'now')
      .mockReturnValueOnce(0)
      .mockReturnValue(1_000)
    try {
      await expect(db.lexical('alpha', ['b1'], 20, undefined, 500)).rejects.toMatchObject({ name: 'TimeoutError' })
    } finally {
      now.mockRestore()
      db.close()
    }
  })

  it('respects the base scope', async () => {
    const db = openSeeded()
    const b1 = await db.lexical('中文', ['b1'], 20)
    const b2 = await db.lexical('中文', ['b2'], 20)
    expect(b1.hits.some(hit => hit.baseId === 'b2')).toBe(false)
    expect(b2.hits.some(hit => hit.baseId === 'b1')).toBe(false)
    db.close()
  })
})

describe('ChunkDatabase vector lane', () => {
  it.each(['memory', 'disk'])('keeps totals and top hits on one publication during a warm %s scan', async kind => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-vector-snapshot-'))
    const db = new ChunkDatabase(kind === 'memory' ? ':memory:' : join(dir, 'index.sqlite'))
    const chunk = (id: string, index: number, score: number) => ({ id, baseId: 'b', docId: 'd', index, text: id,
      embeddingModel: 'model', embedding: [score, 1 - score] })
    try {
      db.putChunks(Array.from({ length: 2500 }, (_, i) => chunk('old-' + i, i, 1)))
      await db.vector([1, 0], ['b'], 2)
      const reading = db.vector([1, 0], ['b'], 2, { encoder: 'model' })
      await new Promise(resolve => setImmediate(resolve))
      db.putChunks([chunk('current', 0, 1)])
      const result = await reading
      expect(result.total).toBe(1)
      expect(result.hits.map(hit => hit.id)).toEqual(['current'])
    } finally { db.close(); await rm(dir, { recursive: true, force: true, maxRetries: 8 }) }
  })

  it('returns cosine-ranked hits only for chunks with vectors', async () => {
    const db = openSeeded()
    const result = await db.vector([1, 0, 0], ['b1'], 20)
    expect(result.total).toBe(0) // no embeddings stored
    db.putChunkBatch([
      { id: 'v1', docId: 'd1', baseId: 'b1', index: 0, text: 'a', embedding: [1, 0, 0], embeddingModel: 'm' },
      { id: 'v2', docId: 'd1', baseId: 'b1', index: 1, text: 'b', embedding: [0, 1, 0], embeddingModel: 'm' },
    ])
    const ranked = await db.vector([1, 0, 0], ['b1'], 20)
    expect(ranked.hits[0].id).toBe('v1')
    expect(ranked.hits[0].score).toBeGreaterThan(ranked.hits[1].score)
    db.close()
  })

  it('treats an empty document allow-list as match-nothing', async () => {
    const db = open()
    db.putChunkBatch([
      { id: 'v1', docId: 'd1', baseId: 'b1', index: 0, text: 'a', embedding: [1, 0], embeddingModel: 'm' },
    ])
    await expect(db.vector([1, 0], ['b1'], 20, { docIds: [] })).resolves.toEqual({ total: 0, hits: [] })
    db.close()
  })

  it('excludes omitted passages before lexical and cached vector limits', async () => {
    const db = open()
    try {
      const rows = Array.from({ length: 21 }, (_, index) => ({
        id: 'c' + index, docId: 'd', baseId: 'b', index, text: 'term ' + 'a'.repeat(index), embedding: [1, index],
      }))
      db.putChunks(rows)
      const filter = { docIds: ['d'], excludeChunkIds: rows.slice(0, 20).map(row => row.id) }
      for (const result of [await db.lexical('term', ['b'], 1, filter), await db.lexical('te', ['b'], 1, filter),
        await db.vector([1, 0], ['b'], 1, filter)]) {
        expect(result.total).toBe(1)
        expect(result.hits.map(hit => hit.id)).toEqual(['c20'])
      }
    } finally { db.close() }
  })

  it('excludes higher-scoring documents before counting and limiting vectors', async () => {
    const db = open()
    try {
      db.putChunks([
        { id: 'blocked', docId: 'catalog', baseId: 'b1', index: 0, text: 'catalog', embedding: [1, 0] },
        { id: 'kept', docId: 'body', baseId: 'b1', index: 0, text: 'body', embedding: [0.9, 0.1] },
        { id: 'foreign', docId: 'foreign', baseId: 'b2', index: 0, text: 'foreign', embedding: [1, 0] },
      ])
      const result = await db.vector([1, 0], ['b1'], 1, {
        docIds: ['catalog', 'body', 'foreign'], excludeDocIds: ['catalog'],
      })
      expect(result.total).toBe(1)
      expect(result.hits.map(hit => hit.docId)).toEqual(['body'])
      await expect(db.vector([1, 0], ['b1'], 1, { excludeDocIds: ['catalog', 'body'] }))
        .resolves.toEqual({ total: 0, hits: [] })
    } finally {
      db.close()
    }
  })

  it('checks deadlines while skipping excluded vectors', async () => {
    const db = open()
    db.putChunks(Array.from({ length: 300 }, (_, index) => ({
      id: `c${index}`, docId: index === 0 ? 'body' : 'catalog', baseId: 'b1', index,
      text: 'needle', embedding: [1, 0],
    })))
    const now = vi.spyOn(Date, 'now').mockReturnValueOnce(0).mockReturnValueOnce(0).mockReturnValue(1_000)
    try {
      await expect(db.vector([1, 0], ['b1'], 1, { excludeDocIds: ['catalog'] }, 500))
        .rejects.toMatchObject({ name: 'TimeoutError' })
    } finally {
      now.mockRestore()
      db.close()
    }
  })
})

describe('ChunkDatabase document scope', () => {
  it('upgrades a previous index without losing passages and covers ACL-filtered counts', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-scope-'))
    try {
      const path = join(dir, 'chunks.sqlite')
      const initial = new ChunkDatabase(path)
      initial.putChunks([{ id: 'a', docId: 'article', baseId: 'base', text: 'passage', index: 0, embedding: [1, 0] }])
      initial.close()
      const raw = new DatabaseSync(path)
      raw.exec('DROP INDEX chunk_doc_scope_idx; CREATE INDEX chunk_doc_idx ON chunk(doc_id)')
      raw.close()
      const migrated = new ChunkDatabase(path)
      try {
        expect(migrated.vectorProgress('base', ['article'])).toEqual({ chunks: 1, vectors: 1 })
        expect(migrated.vectorProgress('base', ['private'])).toEqual({ chunks: 0, vectors: 0 })
        expect(migrated.vectorProgress('foreign', ['article'])).toEqual({ chunks: 0, vectors: 0 })
        const sql = (migrated as unknown as { db: DatabaseSync }).db
        const plan = sql.prepare('EXPLAIN QUERY PLAN SELECT count(*) FROM chunk WHERE base_id=? AND doc_id=?').get('base', 'article')
        expect(plan?.detail).toContain('COVERING INDEX chunk_doc_scope_idx')
        await migrated.deleteChunks('article', 'foreign')
        expect(migrated.getChunk('a')?.text).toBe('passage')
        await migrated.deleteChunks('article', 'base')
        expect(migrated.getChunk('a')).toBeUndefined()
      } finally { migrated.close() }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})

describe('bounded legacy upgrades', () => {
  it('resumes completed hash batches and bundle transactions after an interrupted upgrade', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-legacy-upgrade-'))
    try {
      const path = join(root, 'chunks.sqlite')
      const seed = new ChunkDatabase(path)
      seed.putChunks(Array.from({ length: 700 }, (_, n) => ({ id: 'c' + String(n).padStart(4, '0'), docId: 'seed', baseId: 'base',
        index: n, text: 'retained passage ' + n, embedding: [1, 0], embeddingModel: 'fixture' })))
      seed.close()
      const edit = (work: (db: DatabaseSync) => void) => { const db = new DatabaseSync(path); try { work(db) } finally { db.close() } }
      edit(db => {
        db.exec("UPDATE chunk SET embedding_text_hash = NULL; CREATE TRIGGER pause_hash BEFORE UPDATE OF embedding_text_hash ON chunk WHEN OLD.chunk_id = 'c0300' BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END")
        db.exec('CREATE TABLE chunk_bundles(doc_id TEXT PRIMARY KEY, base_id TEXT NOT NULL, chunks_json TEXT NOT NULL)')
        const add = db.prepare('INSERT INTO chunk_bundles VALUES (?, ?, ?)')
        for (let n = 0; n < 80; n++) {
          const docId = 'legacy' + String(n).padStart(2, '0')
          const chunks = Array.from({ length: 8 }, (_, k) => ({ id: docId + '-' + k, docId, baseId: 'base', index: k,
            processingRevision: 'r1', sourceSpans: [{ blockId: 'b', revision: 'r1', blockType: 'text',
              chunkStart: 0, chunkEnd: 6, blockStart: 0, blockEnd: 6, pageIndex: 4 }],
            text: 'legacy reference ' + n + ' ' + k, embedding: [0, 1], embeddingModel: 'fixture' }))
          add.run(docId, 'base', JSON.stringify(chunks))
        }
        db.exec("CREATE TRIGGER pause_bundles BEFORE DELETE ON chunk_bundles WHEN OLD.doc_id = 'legacy20' BEGIN SELECT RAISE(ABORT, 'fixture interrupted'); END")
      })
      expect(() => new ChunkDatabase(path)).toThrow('fixture interrupted')
      edit(db => {
        expect(db.prepare('SELECT count(*) AS n FROM chunk WHERE embedding_text_hash IS NOT NULL').get()?.n).toBe(256)
        db.exec('DROP TRIGGER pause_hash')
      })
      expect(() => new ChunkDatabase(path)).toThrow('fixture interrupted')
      edit(db => {
        expect(db.prepare('SELECT count(*) AS n FROM chunk_bundles').get()?.n).toBe(64)
        db.exec('DROP TRIGGER pause_bundles')
      })
      const upgraded = new ChunkDatabase(path)
      try {
        expect(upgraded.size).toBe(1340)
        expect(upgraded.getChunk('legacy79-7')).toMatchObject({
          embedding: [0, 1], processingRevision: 'r1', sourceSpans: [{ revision: 'r1', pageIndex: 4 }],
        })
        expect(upgraded.vectorProgress('base', ['seed'])).toEqual({ chunks: 700, vectors: 700 })
      } finally { upgraded.close() }
      edit(db => {
        expect(db.prepare('SELECT count(*) AS n FROM chunk WHERE embedding_text_hash IS NULL').get()?.n).toBe(0)
        expect(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'chunk_bundles'").get()).toBeUndefined()
      })
    } finally { await rm(root, { recursive: true, force: true }) }
  })
})

describe('ChunkDatabase FTS migration recovery', () => {
  it('rebuilds the trigram index when a previous migration was interrupted', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-fts-'))
    const path = join(dir, 'chunks.sqlite')
    let db: ChunkDatabase | undefined
    let reopened: ChunkDatabase | undefined
    try {
      db = new ChunkDatabase(path)
      db.putChunks([{ id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: 'half applied rebuild' }])
      expect((await db.lexical('half applied', ['b1'], 20)).hits.map(hit => hit.id)).toContain('c1')
      db.close()
      db = undefined

      // Reproduce an interrupted upgrade exactly: the FTS table exists with the
      // shape the old textual guard accepted and holds no rows, and no migration
      // marker was written. That is the state whose rebuild the old code skipped
      // forever, leaving the whole lexical lane silently empty.
      const raw = new DatabaseSync(path)
      raw.exec('DROP TRIGGER IF EXISTS chunk_ai')
      raw.exec('DROP TRIGGER IF EXISTS chunk_ad')
      raw.exec('DROP TRIGGER IF EXISTS chunk_au')
      raw.exec('DROP TABLE IF EXISTS chunk_fts')
      raw.exec(`CREATE VIRTUAL TABLE chunk_fts USING fts5(
        search_text, content='chunk', content_rowid='fts_rowid', tokenize='trigram'
      )`)
      raw.exec(`DELETE FROM chunk_meta WHERE key = 'fts_rowid_migrated'`)
      raw.close()

      // Reopening must notice the migration never completed and rebuild.
      reopened = new ChunkDatabase(path)
      const hits = await reopened.lexical('half applied', ['b1'], 20)
      expect(hits.hits.map(hit => hit.id)).toContain('c1')
    } finally {
      try { db?.close() } catch { /* already closed */ }
      try { reopened?.close() } catch { /* already closed */ }
      await rm(dir, { recursive: true, force: true })
    }
  })
})
