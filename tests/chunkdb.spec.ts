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
  it('matches CJK trigrams and latin words through FTS5', async () => {
    const db = openSeeded()
    const hits = await db.lexical('中文测试', ['b1'], 20)
    expect(hits.hits.map(hit => hit.id)).toContain('c1')
    const latin = await db.lexical('hello', ['b1'], 20)
    expect(latin.hits.map(hit => hit.id)).toContain('c1')
    db.close()
  })

  it('does not crash on symbol-only queries (FTS5 would reject MATCH "")', async () => {
    const db = openSeeded()
    for (const query of ['!!!', '###', '中文!!!测试', '（（（']) {
      const result = await db.lexical(query, ['b1'], 20)
      expect(Array.isArray(result.hits)).toBe(true)
    }
    db.close()
  })

  it('routes 1–2 char terms through the LIKE fallback instead of FTS', async () => {
    const db = openSeeded()
    const hits = await db.lexical('中', ['b1', 'b2'], 20)
    expect(hits.hits.length).toBeGreaterThan(0)
    expect(hits.hits.every(hit => hit.score > 0 && hit.score < 1)).toBe(true)
    db.close()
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

  it('treats an empty document allow-list as match-nothing', async () => {
    const db = openSeeded()
    await expect(db.lexical('hello', ['b1'], 20, { docIds: [] })).resolves.toEqual({ total: 0, hits: [] })
    db.close()
  })

  it('ranks keyword-style short CJK queries by term coverage instead of requiring every term', async () => {
    // Regression for #93, on the corpus the report used. Chunking splits on
    // paragraph breaks, so a chunk almost never holds every term of
    // '发票 审批'; the AND-ed LIKE fallback returned nothing. Coverage ranking
    // returns both chunks, shortest first among equal coverage.
    const db = open()
    try {
      db.putChunks([
        { id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: '差旅发票需在行程结束后三十天内提交。' },
        { id: 'c2', docId: 'd2', baseId: 'b1', index: 0, text: '大额费用需要财务审批。' },
        { id: 'c3', docId: 'd3', baseId: 'b1', index: 0, text: '报销单应在每周五下午统一汇总。' },
        { id: 'c4', docId: 'd4', baseId: 'b1', index: 0, text: '会议室预订请提前一天登记。' },
        { id: 'c5', docId: 'd5', baseId: 'b1', index: 0, text: '设备领用需填写资产编号并签字。' },
        { id: 'c6', docId: 'd6', baseId: 'b1', index: 0, text: '年假申请至少提前三个工作日提出。' },
      ])
      const both = await db.lexical('发票 审批', ['b1'], 10)
      expect(both.hits.map(hit => hit.id)).toEqual(['c2', 'c1'])
      const three = await db.lexical('报销 差旅 期限', ['b1'], 10)
      expect(three.hits.map(hit => hit.id)).toEqual(['c3', 'c1'])
      // A single term keeps the density score the lane always used.
      const single = await db.lexical('发票', ['b1'], 10)
      expect(single.hits.map(hit => hit.id)).toEqual(['c1'])
      expect(single.hits[0]?.score).toBeCloseTo(1024 / (1024 + [...'差旅发票需在行程结束后三十天内提交。'].length), 12)
    } finally {
      db.close()
    }
  })

  it('answers a query whose terms share no chunk without paying for coverage everywhere', async () => {
    // #93 also asks that the common case not be slowed down. A conjunctive scan
    // answers 'a chunk holds every term' first, and that set is exactly the head
    // of the coverage ranking, so partial-coverage ranking only runs when the
    // strict answer cannot fill the page.
    const db = open()
    try {
      db.putChunks([
        { id: 'both', docId: 'd1', baseId: 'b1', index: 0, text: '发票审批走线上流程。' },
        { id: 'invoice', docId: 'd2', baseId: 'b1', index: 0, text: '差旅发票需在三十天内提交。' },
        { id: 'approval', docId: 'd3', baseId: 'b1', index: 0, text: '大额费用需要财务审批。' },
      ])
      // A full-coverage row outranks the single-term rows, even when it is longer.
      const strict = await db.lexical('发票 审批', ['b1'], 1)
      expect(strict.hits.map(hit => hit.id)).toEqual(['both'])
      // Asking for more than the strict scan can supply falls through to coverage.
      const widened = await db.lexical('发票 审批', ['b1'], 3)
      expect(widened.hits.map(hit => hit.id)).toEqual(['both', 'approval', 'invoice'])
      expect(widened.hits[0].score).toBeGreaterThan(widened.hits[1].score)
    } finally {
      db.close()
    }
  })

  it('answers a full-coverage query without running the coverage statement', async () => {
    // The shortcut exists to avoid scoring every token for every row, so the
    // thing worth guarding is that it is actually reached: a full-coverage
    // page must come back from the conjunctive statement alone.
    const db = open()
    try {
      db.putChunks([
        { id: 'a', docId: 'd1', baseId: 'b1', index: 0, text: '发票审批线上化。' },
        { id: 'b', docId: 'd2', baseId: 'b1', index: 0, text: '发票与审批一起登记。' },
        { id: 'c', docId: 'd3', baseId: 'b1', index: 0, text: '发票' },
      ])
      const raw = (db as unknown as { db: { prepare: (sql: string) => unknown } }).db
      const original = raw.prepare.bind(raw)
      const statements: string[] = []
      raw.prepare = (sql: string) => { statements.push(sql); return original(sql) }
      try {
        const hits = (await db.lexical('发票 审批', ['b1'], 2)).hits
        expect(hits.map(hit => hit.id)).toEqual(['a', 'b'])
      } finally {
        raw.prepare = original
      }
      const scans = statements.filter(sql => sql.includes('CASE WHEN'))
      expect(scans).toEqual([])
    } finally {
      db.close()
    }
  })

  it('does not let the conjunctive shortcut drop a partial match that outranks a full one', async () => {
    // The shortcut may only answer when it fills the whole page; otherwise a
    // shorter partial match would be lost behind a longer full match.
    const db = open()
    try {
      db.putChunks([
        { id: 'full-long', docId: 'd1', baseId: 'b1', index: 0, text: '发票与审批都需要在系统里登记并且保留完整的原始凭证以便后续查阅。' },
        { id: 'partial-short', docId: 'd2', baseId: 'b1', index: 0, text: '发票' },
      ])
      const page = await db.lexical('发票 审批', ['b1'], 2)
      expect(page.hits.map(hit => hit.id)).toEqual(['full-long', 'partial-short'])
      expect(page.hits[0].score).toBeGreaterThan(page.hits[1].score)
    } finally {
      db.close()
    }
  })


  it('answers a glued CJK run through its bigrams when the trigram windows miss', async () => {
    // Regression for the other half of #93: '发票审批' is a single token, so the
    // trigram windows straddle the word boundary and match nothing. Bigrams do
    // cover the boundary, and the chunk holding the real phrase still wins.
    const db = open()
    try {
      db.putChunks([
        { id: 'c1', docId: 'd1', baseId: 'b1', index: 0, text: '差旅发票需在行程结束后三十天内提交。' },
        { id: 'c2', docId: 'd2', baseId: 'b1', index: 0, text: '大额费用需要财务审批。' },
        { id: 'c3', docId: 'd3', baseId: 'b1', index: 0, text: '会议室预订请提前一天登记。' },
      ])
      const glued = await db.lexical('发票审批', ['b1'], 10)
      expect(glued.hits.map(hit => hit.id)).toEqual(['c2', 'c1'])
      // A phrase the corpus really contains outranks its partial matches.
      const phrase = await db.lexical('财务审批', ['b1'], 10)
      expect(phrase.hits[0]?.id).toBe('c2')
      // Latin and mixed queries must not enter the bigram path.
      expect((await db.lexical('invoice approval', ['b1'], 10)).hits).toEqual([])
    } finally {
      db.close()
    }
  })

  it('stops scoring coverage past the term limit instead of scanning in seconds', async () => {
    // Coverage costs one predicate per token per row. A long keyword dump must
    // still return its partial matches, but not by ranking every term.
    const db = open()
    try {
      db.putChunks([
        { id: 'a', docId: 'd1', baseId: 'b1', index: 0, text: '发票' },
        { id: 'b', docId: 'd2', baseId: 'b1', index: 0, text: '审批' },
      ])
      const many = ['发票', '审批', '差旅', '报销', '期限', '会议', '设备', '年假', '资产']
      const focused = ['发票', '审批', '差旅', '报销', '期限', '会议', '设备', '年假']
      // At the limit the score carries the coverage ratio (2 of 8 terms hit).
      const scored = await db.lexical(focused.join(' '), ['b1'], 5)
      expect(scored.hits.map(hit => hit.id)).toEqual(['a', 'b'])
      expect(scored.hits[0].score).toBeCloseTo((1 / 8) * (1024 / (1024 + 2)), 12)
      // Past the limit the same rows come back ordered by density alone.
      const plain = await db.lexical(many.join(' '), ['b1'], 5)
      expect(plain.hits.map(hit => hit.id)).toEqual(['a', 'b'])
      expect(plain.hits[0].score).toBeCloseTo(1024 / (1024 + 2), 12)
    } finally {
      db.close()
    }
  })

  it('orders short-term candidates by coverage before chunk length', async () => {
    const db = open()
    try {
      db.putChunks([
        // Longer chunk that holds both terms.
        { id: 'long', docId: 'd1', baseId: 'b1', index: 0, text: '年假申请需要提前三天，年假余额可在系统里查询。' },
        // Shorter chunk holding one term.
        { id: 'short', docId: 'd2', baseId: 'b1', index: 0, text: '年假' },
      ])
      const result = await db.lexical('年假 余额', ['b1'], 10)
      expect(result.hits.map(hit => hit.id)).toEqual(['long', 'short'])
      expect(result.hits[0].score).toBeGreaterThan(result.hits[1].score)
    } finally {
      db.close()
    }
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
