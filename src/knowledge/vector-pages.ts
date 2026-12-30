import type { DatabaseSync } from 'node:sqlite'
import { releaseVectorBuffer, VectorScores } from './vector-score.js'
import { LazyIndex } from './lazy-index.js'
import { BLOCK_ROWS, MAX_DIMENSIONS, packPage, type PageRow, QuantizedCandidates } from './vector-quantization.js'

const KEY = 'vector_int8_v2'
const EPOCH = 'vector_int8_drop_epoch'
const dirty = (db: DatabaseSync) => db.prepare('SELECT 1 FROM vector_dirty_v2 LIMIT 1').get() !== undefined
const marker = (db: DatabaseSync) => db.prepare('SELECT value FROM chunk_meta WHERE key = ?').get(KEY)?.value
const epoch = (db: DatabaseSync) => db.prepare('SELECT value FROM chunk_meta WHERE key = ?').get(EPOCH)?.value

/** Ready is checked on the reader *inside* the same WAL snapshot as all
 * pages and original vectors. A concurrent edit cannot race this check. */
export function vectorPageState(db: DatabaseSync): 'cold' | 'dirty' | 'ready' {
  if (marker(db) !== '-1') return 'cold'
  return dirty(db) ? 'dirty' : 'ready'
}

/** v1 lacks residual bounds and cannot certify a search. Retire only its
 * derived tables, in the same transaction that initializes v2. A crash
 * before commit leaves the old layout intact and the next read stays exact. */
function retireV1(db: DatabaseSync): void {
  db.exec(`
    DROP TRIGGER IF EXISTS vector_update_v1;
    DROP TRIGGER IF EXISTS vector_delete_v1;
    DROP TRIGGER IF EXISTS vector_replace_v1;
    DROP TABLE IF EXISTS vector_dirty_v1;
    DROP TABLE IF EXISTS vector_page_v1;
    DELETE FROM chunk_meta WHERE key = 'vector_int8_v1';
  `)
}

export function dropVectorPages(db: DatabaseSync): void {
  db.exec('BEGIN IMMEDIATE')
  try {
    retireV1(db)
    db.exec(`
      DROP TRIGGER IF EXISTS vector_update_v2;
      DROP TRIGGER IF EXISTS vector_delete_v2;
      DROP TRIGGER IF EXISTS vector_replace_v2;
      DROP TABLE IF EXISTS vector_dirty_v2;
      DROP TABLE IF EXISTS vector_page_v2;
    `)
    db.prepare('DELETE FROM chunk_meta WHERE key = ?').run(KEY)
    // Cancel scheduled background builds in other plugin instances too.
    db.prepare('INSERT OR REPLACE INTO chunk_meta(key,value) VALUES(?,hex(randomblob(16)))').run(EPOCH)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

/** Persist only derived data. All modifications by other or older clients
 * invalidate affected pages in the original transaction, with no host SQL
 * functions required. Stable offsets within pages survive VACUUM. */
export class VectorPages extends LazyIndex {
  private readonly generation

  constructor(db: DatabaseSync) {
    super(db, KEY)
    this.generation = epoch(db)
  }

  current(): boolean { return this.generation === epoch(this.db) }

  override step(): boolean {
    if (!this.current()) {
      this.close()
      return true
    }
    return super.step()
  }

  protected create(): void {
    // Check again inside the write transaction in case a remote instance
    // dropped the index after the background task checked its generation.
    if (!this.current()) throw new Error('vector build cancelled')
    retireV1(this.db)
    const invalidate = (seq: string) => {
      const block = `((${seq}) - 1) / ${BLOCK_ROWS}`
      return `
        DELETE FROM vector_page_v2 WHERE block = ${block};
        INSERT INTO vector_dirty_v2(block) SELECT ${block}
          WHERE (${seq}) IS NOT NULL AND NOT EXISTS(SELECT 1 FROM vector_dirty_v2 WHERE block = ${block});
      `
    }
    this.db.exec(`
      CREATE TABLE vector_page_v2(
        block INTEGER NOT NULL, base_id TEXT NOT NULL, embedding_model TEXT,
        dimensions INTEGER NOT NULL, size INTEGER NOT NULL, data BLOB
      );
      CREATE INDEX vector_page_scope_v2 ON vector_page_v2(base_id, embedding_model);
      CREATE INDEX vector_page_block_v2 ON vector_page_v2(block);
      CREATE TABLE vector_dirty_v2(block INTEGER PRIMARY KEY);
      -- The existing chunk_ai trigger assigns a stable id by UPDATE.
      CREATE TRIGGER vector_update_v2 AFTER UPDATE OF fts_rowid, embedding, base_id, embedding_model ON chunk
      WHEN OLD.embedding IS NOT NULL OR NEW.embedding IS NOT NULL BEGIN
        ${invalidate('OLD.fts_rowid')}
        ${invalidate('NEW.fts_rowid')}
      END;
      CREATE TRIGGER vector_delete_v2 AFTER DELETE ON chunk WHEN OLD.embedding IS NOT NULL BEGIN
        ${invalidate('OLD.fts_rowid')}
      END;
      -- SQLite REPLACE may delete an old row without firing DELETE triggers.
      CREATE TRIGGER vector_replace_v2 BEFORE INSERT ON chunk
      WHEN EXISTS(SELECT 1 FROM chunk WHERE chunk_id = NEW.chunk_id AND embedding IS NOT NULL) BEGIN
        ${invalidate('SELECT fts_rowid FROM chunk WHERE chunk_id = NEW.chunk_id')}
      END;
    `)
  }

  protected dirty(): boolean {
    // Another instance may have dropped the optional tables.
    return marker(this.db) !== '-1' || dirty(this.db)
  }

  protected copy(start: number, end: number): void {
    // The lazy cursor advances by live rows. Round out both boundaries
    // to complete blocks to handle holes left behind by deleted chunks.
    this.repack(Math.floor(start / BLOCK_ROWS), Math.floor((end - 1) / BLOCK_ROWS))
  }

  protected flush(): void {
    const block = this.db.prepare('SELECT block FROM vector_dirty_v2 ORDER BY block LIMIT 1').get()?.block
    if (typeof block === 'number') this.repack(block, block)
  }

  private repack(first: number, last: number): void {
    this.db.prepare('DELETE FROM vector_page_v2 WHERE block BETWEEN ? AND ?').run(first, last)
    const rows = this.db.prepare(`
      SELECT fts_rowid AS seq, base_id AS base, embedding_model AS model, length(embedding) / 4 AS dimensions,
        CASE WHEN length(embedding) <= ${MAX_DIMENSIONS * 4} THEN embedding END AS blob
      FROM chunk WHERE fts_rowid > ? AND fts_rowid <= ?
        AND typeof(embedding) = 'blob' AND length(embedding) > 0 AND length(embedding) % 4 = 0
      ORDER BY fts_rowid
    `).all(first * BLOCK_ROWS, (last + 1) * BLOCK_ROWS) as unknown as Array<PageRow & { dimensions: number }>
    const insert = this.db.prepare('INSERT INTO vector_page_v2(block,base_id,embedding_model,dimensions,size,data) VALUES (?,?,?,?,?,?)')
    const groups = new Map<string, typeof rows>()
    for (const row of rows) {
      const key = JSON.stringify([Math.floor((row.seq - 1) / BLOCK_ROWS), row.base, row.model, row.dimensions])
      const group = groups.get(key)
      if (group) group.push(row)
      else groups.set(key, [row])
    }
    for (const group of groups.values()) {
      const { seq, base, model, dimensions } = group[0]
      const data = dimensions <= MAX_DIMENSIONS ? packPage(group, dimensions) : null
      insert.run(Math.floor((seq - 1) / BLOCK_ROWS), base, model, dimensions, group.length, data)
    }
    this.db.prepare('DELETE FROM vector_dirty_v2 WHERE block BETWEEN ? AND ?').run(first, last)
  }
}

// Resolve exclusions on the snapshot, never from a cached doc -> block
// map. A document can move without the vector or stable FTS key changing.
// Replaying more than 8,192 extra source rows can outweigh a direct scan.
const MAX_EXCLUDED_BLOCKS = 64
function* excludedBlocks(db: DatabaseSync, docs: string, scope: string): Generator<void, Set<number> | undefined> {
  const blocks = new Set<number>()
  // Project NULL outside the scope so a foreign document sharing a block
  // cannot suppress that page. Keep checkpoints even on rejected rows.
  const rows = db.prepare(`
    SELECT CASE WHEN base_id IN (SELECT value FROM json_each(?)) THEN fts_rowid END AS seq
    FROM chunk INDEXED BY chunk_doc_position
    WHERE doc_id IN (SELECT value FROM json_each(?))
  `)
  let visited = 0
  for (const { seq } of rows.iterate(scope, docs)) {
    if (++visited > MAX_EXCLUDED_BLOCKS * BLOCK_ROWS) return
    if (seq !== null) {
      if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq <= 0) return
      blocks.add(Math.floor((seq - 1) / BLOCK_ROWS))
      if (blocks.size > MAX_EXCLUDED_BLOCKS) return
    }
    if (visited % BLOCK_ROWS === 0) yield
  }
  return blocks
}

/** Yield once per bounded page. Restrict the scan in SQLite to the selected
 * bases and compatible model labels, including legacy unlabeled vectors. */
function* readVectorPages(
  db: DatabaseSync, baseIds: string[], model: string | undefined, candidates: QuantizedCandidates,
  omitted?: ReadonlySet<number>,
): Generator<void> {
  const from = 'SELECT block,dimensions,size,data FROM vector_page_v2 WHERE base_id = ?'
  const pages = db.prepare(model === undefined ? from
    : `${from} AND embedding_model = ? UNION ALL ${from} AND embedding_model IS NULL`)
  for (const [base, id] of baseIds.entries()) {
    const args = model === undefined ? [id] : [id, model, id]
    for (const row of pages.iterate(...args)) {
      const dim = row.dimensions as number
      const size = row.size as number
      // Oversized vectors are counted but never loaded by the optional
      // path. Queries in those dimensions always take the exact path.
      if (omitted?.has(row.block as number)) {
        if (row.data) releaseVectorBuffer(row.data as Uint8Array)
      } else if (dim > MAX_DIMENSIONS) candidates.total += size
      else {
        const data = row.data as Uint8Array
        candidates.accept(row.block as number, base, dim, size, data)
        releaseVectorBuffer(data)
      }
      yield
    }
  }
}

/** Shared by exact scans and page replay. SQL fragments come from the
 * chunk store and use bound parameters for every user-provided value. */
export interface VectorScope {
  readonly baseIds: string[]
  readonly model?: string
  readonly restriction: string
  readonly params: string[]
  /** The same bound JSON array used by the exclusion SQL fragment. */
  readonly excludedDocuments?: string
}

/** Reads use only the snapshot connection. Commit to these scores after
 * the entire pass succeeds so an unavailable index can fall back cleanly. */
export class VectorPageSearch {
  readonly scores: VectorScores
  reranked?: number

  constructor(scores: VectorScores) {
    this.scores = new VectorScores(scores.queries.map(q => q.values), scores.limit)
  }

  *run(db: DatabaseSync, request: VectorScope, changed: boolean): Generator<void> {
    const { baseIds, model, restriction, params, excludedDocuments } = request
    const scope = JSON.stringify(baseIds)
    let omitted: Set<number> | undefined
    if (excludedDocuments) {
      omitted = yield* excludedBlocks(db, excludedDocuments, scope)
      if (!omitted) return
    }
    const shortlist = new QuantizedCandidates(this.scores.queries)
    yield* readVectorPages(db, baseIds, model, shortlist, omitted)
    // A fully invalidated scope can use the faster ordinary source scan.
    if ((changed || omitted?.size) && shortlist.total === 0) return
    const picked = shortlist.collect(this.scores.limit)
    const bases = new Map(baseIds.map((id, i) => [id, i]))
    // Reapply scope restrictions to the source. CROSS JOIN fixes the
    // loop order to bounded lookups by the stable unique key.
    const select = 'SELECT c.rowid AS rid, c.base_id, c.embedding FROM'
    const source = 'chunk c INDEXED BY chunk_fts_rowid_uniq'
    const guard = `AND c.base_id IN (SELECT value FROM json_each(?))${restriction}`
    const exact = db.prepare(`${select} json_each(?) ids CROSS JOIN ${source} WHERE c.fts_rowid = ids.value ${guard}`)
    const accept = (row: Record<string, unknown>) => {
      if (row.embedding) this.scores.accept(row.rid as number, row.embedding as Uint8Array, bases.get(row.base_id as string)!)
    }
    for (const row of exact.iterate(JSON.stringify(picked), scope, ...params)) {
      accept(row)
      if (this.scores.total % 16 === 0) yield
    }
    if (picked.length !== this.scores.total) throw new Error('vector index and source disagree')
    // Each dirty block is absent from the page table. Seek and stream
    // just those ranges, without an in-memory dirty list or a cliff at a
    // fixed edit count. LEFT JOIN gives a checkpoint even for empty blocks.
    // Excluded documents must not affect the heap cutoff or totals. Skip
    // their complete blocks above and replay the allowed rows here, once
    // per block even when a recent write also invalidated that block.
    if (changed || omitted?.size) {
      const ranges = omitted?.size ? `(
        SELECT block FROM vector_dirty_v2
        UNION ALL SELECT value FROM json_each(?) AS blocks
          WHERE NOT EXISTS (SELECT 1 FROM vector_dirty_v2 WHERE block = blocks.value)
      )` : 'vector_dirty_v2'
      const patch = db.prepare(`
        ${select} ${ranges} d LEFT JOIN ${source}
        ON c.fts_rowid > d.block * ${BLOCK_ROWS} AND c.fts_rowid <= (d.block + 1) * ${BLOCK_ROWS}
          AND c.embedding IS NOT NULL ${guard}
      `)
      let scanned = 0
      const args = omitted?.size ? [JSON.stringify([...omitted]), scope, ...params] : [scope, ...params]
      for (const row of patch.iterate(...args)) {
        accept(row)
        if (++scanned % 16 === 0) yield
      }
    }
    // Validate the initial cutoff using original float32 scores. The
    // shortlist either covers every possible winner, supplies additional
    // ids to rescore, or requests a fresh exact scan of this same snapshot.
    const extra = shortlist.collect(this.scores.limit, picked)
    if (extra.length) {
      const before = this.scores.total
      for (const row of exact.iterate(JSON.stringify(extra), scope, ...params)) {
        accept(row)
        if (this.scores.total % 16 === 0) yield
      }
      if (this.scores.total - before !== extra.length) throw new Error('vector index and source disagree')
    }
    this.reranked = this.scores.total
    this.scores.total += shortlist.total - picked.length - extra.length
  }
}
