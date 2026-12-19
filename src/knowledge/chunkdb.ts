/**
 * Chunk storage for dsh-knowledge: a plugin-owned SQLite file (Cherry Studio's
 * "derived index" idea — the durable domain keeps business state, chunks live
 * in a dedicated engine where each write is O(1)).
 *
 * Layout (one row per chunk, not per document):
 * - `chunk` holds every retrieval field; `embedding` is a plain little-endian
 *   float32 BLOB (Cherry's A1), so the DB stays engine-portable.
 * - `chunk_fts` is an external-content FTS5 table (trigram tokenizer) over the
 *   search text (context + body), kept in sync by AFTER INSERT/DELETE/UPDATE
 *   triggers — the lexical lane.
 * - Vector search defaults to exact float32 cosine. An optional, incremental
 *   int8 index shortlists candidates for float32 rescoring.
 *
 * Nothing is loaded into memory at open: every read is a bounded SQL query, so
 * resident memory no longer scales with the corpus.
 * @module dsh-knowledge/knowledge/chunkdb
 */

import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { EmbeddingProgress, KnowledgeChunk, KnowledgeDocument } from './types.js'
import type { ChunkStats } from './store.js'
import { validSourceSpan } from './source-spans.js'
import { VectorScores } from './vector-score.js'
import { VectorScan } from './vector-scan.js'
import { HanIndex, hanQuery } from './han-index.js'
import { refinePassages } from './han-relevance.js'
import { coverComparison } from './comparison.js'
import { containsStrictIdentifier, rankingIdentifiers } from './identifier.js'
import { WordIndex, englishTerms } from './word-index.js'
import { searchTextOf } from './retrieval.js'
import { compileLexicalQuery, isShortCode, MAX_MATCH_TERMS } from './lexical-query.js'

export { searchTextOf } from './retrieval.js'

/** Resolve the chunk database path: explicit config, else `<DSH_HOME>/storages/`. */
export function resolveChunkStorePath(explicit: string | undefined): string {
  if (explicit !== undefined && explicit.trim() !== '') return explicit
  return join(dshHome(), 'storages', 'knowledge-chunks.sqlite')
}

/** Legacy location of the old unit file whose chunks table feeds the one-time migration. */
export function legacyChunkFilePath(): string {
  return join(dshHome(), 'storages', 'knowledge.json')
}

function dshHome(): string {
  const fromEnv = process.env.DSH_HOME
  return fromEnv !== undefined && fromEnv.trim() !== '' ? fromEnv : join(homedir(), '.dsh')
}

/** Bound the JSON argument and temporary set for one embedding reuse lookup. */
const EMBEDDING_HASH_QUERY_BATCH = 500

/** Chunk rows deleted per statement (each row fires the FTS tombstone trigger). */
const DELETE_BATCH_SIZE = 2000
// On a fresh database SQLite may select chunk_base_idx over the document
// predicate and scan every chunk on each insertion or replacement. The
// constructor creates this index before any writes, including legacy imports.
const DELETE_DOCUMENT = 'DELETE FROM chunk INDEXED BY chunk_doc_position WHERE doc_id = ? AND base_id = ?'
/** Yield the host event loop after this much cumulative delete time (Cherry's budget). */
const DELETE_YIELD_BUDGET_MS = 50

/**
 * VACUUM only when the freelist is BOTH a large share of the file AND a
 * meaningful byte count (Cherry's thresholds): a tiny delete must not pay for
 * a whole-file rewrite whose freed pages a later index would reuse anyway.
 * Below either bound, reclaim just truncates the WAL (cheap, returns nothing).
 */
const VACUUM_MIN_FREELIST_RATIO = 0.2
const VACUUM_MIN_FREED_BYTES = 8 * 1024 * 1024

function throwIfDeadlineExpired(deadlineAt: number | undefined): void {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new DOMException('knowledge search deadline exceeded', 'TimeoutError')
  }
}

function quotedMatch(terms: string[]): string {
  return terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ')
}

/**
 * SQL fragment + params narrowing a chunk query to a document subset, or
 * `null` when unrestricted. Each id set uses one JSON parameter, so large
 * metadata filters do not exceed SQLite's bound-parameter limit.
 */
function docFilterSql(filter: RetrievalDocumentFilter | undefined, column: string): { sql: string; params: string[] } | null {
  if (filter === undefined) return null
  if (filter.docIds !== undefined && filter.docIds.length === 0) return { sql: ' AND 0 = 1', params: [] }
  const conditions: string[] = []
  const params: string[] = []
  if (filter.docIds !== undefined) {
    conditions.push(` AND ${column} IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(filter.docIds))
  }
  if (filter.excludeDocIds !== undefined && filter.excludeDocIds.length > 0) {
    conditions.push(` AND ${column} NOT IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(filter.excludeDocIds))
  }
  return conditions.length > 0 ? { sql: conditions.join(''), params } : null
}

/** `%`-wrapped LIKE pattern matching `token` as a literal substring. */
function toLikePattern(token: string): string {
  return `%${token.replace(/[\\%_]/g, ch => `\\${ch}`)}%`
}

// Delimit ASCII codes even inside Chinese sentences. A substring would
// confuse P2 with P20, XP2 and P2_backup, especially on the LIKE fallback.
function literalPredicate(column: string, term: string): string {
  return isShortCode(term)
    ? `(' ' || lower(${column}) || ' ') GLOB ?`
    : `${column} LIKE ? ESCAPE '\\'`
}

function literalPattern(term: string): string {
  return isShortCode(term) ? `*[^a-z0-9_]${term.toLowerCase()}[^a-z0-9_]*` : toLikePattern(term)
}

// ── embedding BLOB codec (little-endian float32) ─────────────────────────────

function encodeEmbedding(values: readonly number[]): Buffer {
  return Buffer.from(new Float32Array(values).buffer)
}

function decodeEmbedding(blob: Buffer | null | undefined): number[] | undefined {
  if (!blob?.byteLength || blob.byteLength % Float32Array.BYTES_PER_ELEMENT) return undefined
  const values = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / Float32Array.BYTES_PER_ELEMENT)
  // Array.from(Float32Array) grows a boxed array through an iterator. A
  // fixed-length copy avoids that churn when hundreds of winners need MMR.
  const vector = new Array<number>(values.length)
  for (let i = 0; i < values.length; i++) vector[i] = values[i]
  return vector
}

/**
 * Stable hash of the exact text fed to the embedding model — the dedup key for
 * vector reuse (Cherry's `embedding_text_hash` / decision A4). Two chunks with
 * the same hash + embedding model share one embedding, so a re-embed (reindex,
 * chunk-size change) reuses stored vectors instead of re-spending the API.
 * The hash covers the SAME text `embedTexts` receives (context + body), so an
 * identical hash guarantees an identical vector.
 */
export function hashEmbeddingText(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

// ── the store ────────────────────────────────────────────────────────────────

/** One candidate returned by a retrieval lane: a chunk plus its lane score. */
export interface LaneHit extends KnowledgeChunk {
  score: number
}

export interface LaneResult {
  /** Size of the scanned candidate pool (the pre-limit corpus). */
  total: number
  hits: LaneHit[]
  /** Actual path and number of float32 candidates rescored for an int8 request. */
  vectorMode?: 'exact' | 'int8'
  reranked?: number
}

/** Document selection shared by lexical and vector candidate retrieval. */
export interface RetrievalDocumentFilter {
  /** Skip BLOB decoding for candidates that will never participate in MMR. */
  readonly includeEmbeddings?: boolean
  /** A vector-only restriction. Legacy untagged rows keep dimension checks. */
  readonly embeddingModel?: string
  /** Select the optional int8 shortlist. Exact is always the default. */
  readonly vectorMode?: 'exact' | 'int8'
  /** Absent means unrestricted; an empty array matches no documents. */
  readonly docIds?: readonly string[]
  /** Exact ids removed before counting, scoring, or limiting candidates. */
  readonly excludeDocIds?: readonly string[]
}

export interface RetrievalLane {
  /** Optional maintenance hooks for the derived, local int8 pages. */
  prepareVectorIndex?(signal?: AbortSignal): Promise<void>
  dropVectorIndex?(): void
  /** FTS5 BM25 hits over the scope (score normalized into [0, 1)). */
  lexical(query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number): Promise<LaneResult>
  /** Cosine hits over the scope's stored vectors. */
  vector(embedding: readonly number[], baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number, signal?: AbortSignal): Promise<LaneResult>
  vectorMany?(embeddings: readonly (readonly number[])[], baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number, signal?: AbortSignal): Promise<LaneResult[]>
}

export interface StagedDocumentGeneration {
  readonly document: KnowledgeDocument
  readonly chunks: KnowledgeChunk[]
}

export interface PendingDocumentGeneration {
  readonly document: KnowledgeDocument
  readonly previousCreatedAt: number
}

export function validateDocumentGeneration(doc: KnowledgeDocument, chunks: readonly KnowledgeChunk[]): void {
  const ids = new Set<string>()
  const indices = new Set<number>()
  for (const chunk of chunks) {
    if (chunk.docId !== doc.id || chunk.baseId !== doc.baseId || ids.has(chunk.id) || indices.has(chunk.index)
      || !Number.isSafeInteger(chunk.index) || chunk.index < 0
      || chunk.processingRevision !== doc.processing?.revision
      || !(chunk.sourceSpans ?? []).every(span => validSourceSpan(span) && span.chunkEnd <= chunk.text.length
        && span.revision === chunk.processingRevision)) throw new Error('invalid document generation')
    ids.add(chunk.id)
    indices.add(chunk.index)
  }
}

/** The chunk store: bounded SQL reads, single-transaction writes. */
export class ChunkDatabase implements RetrievalLane {
  private readonly db: DatabaseSync
  private readonly vectorScan: VectorScan
  private readonly han: HanIndex
  private readonly words: WordIndex
  private lastCount?: { scope: string; edits: number; version: number; total: number }
  private lastCoverage?: { key: string; ids: string[]; missing: string[] }
  private lastStats?: { key: string; value: ChunkStats }

  private static columns(includeEmbeddings: boolean): string {
    return `chunk_id, doc_id, base_id, idx, text, heading, context, ${includeEmbeddings ? 'embedding' : 'NULL AS embedding'}, embedding_model, source_spans, processing_revision`
  }

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.vectorScan = new VectorScan(this.db)
    this.words = new WordIndex(this.db)
    this.han = new HanIndex(this.db)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = OFF')
    // Used only on the posting list of the complete identifier. No stored
    // trigger or generated column depends on this connection-local helper.
    this.db.function('knowledge_identifier', { deterministic: true, directOnly: true }, (text, token) => {
      if (typeof text !== 'string' || typeof token !== 'string') return 0
      return Number(containsStrictIdentifier(text, { value: token, kind: /^\d+$/.test(token) ? 'numeric' : 'compound' }))
    })
    // Abort long synchronous scans from inside SQLite itself. AbortSignal
    // timers cannot fire while DatabaseSync blocks the JS event loop, so the
    // non-deterministic row guard checks the absolute deadline during VM
    // execution and raises before a short-CJK LIKE scan can run unbounded.
    this.db.function('knowledge_before_deadline', (deadline, _rowKey) => {
      if (typeof deadline === 'number' && Date.now() >= deadline) {
        throw new Error('knowledge search deadline exceeded')
      }
      return 1
    })
    // Multiple connections can touch the store (a second plugin instance, a
    // crashed-and-restarted host still holding the old file, the one-time
    // migration path, or a concurrent checkpoint/VACUUM). SQLite's default
    // busy_timeout is 0 — a write that meets another connection's lock fails
    // instantly with SQLITE_BUSY ("database is locked") instead of waiting.
    // 5s covers short read/write overlaps without hiding a real deadlock.
    this.db.exec('PRAGMA busy_timeout = 5000')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chunk (
        chunk_id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL,
        base_id TEXT NOT NULL,
        idx INTEGER NOT NULL,
        text TEXT NOT NULL,
        search_text TEXT NOT NULL,
        heading TEXT,
        context TEXT,
        embedding BLOB,
        embedding_model TEXT,
        embedding_text_hash TEXT,
        fts_rowid INTEGER
      );
      -- Seek context windows and page a long document without sorting its
      -- entire contents. Install the replacement before retiring its prefix.
      CREATE INDEX IF NOT EXISTS chunk_doc_position ON chunk(doc_id, idx);
      DROP INDEX IF EXISTS chunk_doc_idx;
      CREATE INDEX IF NOT EXISTS chunk_base_idx ON chunk(base_id);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunk_fts USING fts5(
        search_text, content='chunk', content_rowid='fts_rowid', tokenize='trigram'
      );
      -- fts_rowid is a STABLE surrogate key assigned by the insert trigger (never
      -- app code): the implicit rowid is renumbered by VACUUM, which would silently
      -- desync this external-content FTS from its rows (Cherry's #16132-class fix).
      CREATE TRIGGER IF NOT EXISTS chunk_ai AFTER INSERT ON chunk BEGIN
        UPDATE chunk SET fts_rowid = (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM chunk)
          WHERE chunk_id = NEW.chunk_id;
        INSERT INTO chunk_fts(rowid, search_text)
        SELECT fts_rowid, search_text FROM chunk WHERE chunk_id = NEW.chunk_id;
      END;
      CREATE TRIGGER IF NOT EXISTS chunk_ad AFTER DELETE ON chunk BEGIN
        INSERT INTO chunk_fts(chunk_fts, rowid, search_text) VALUES ('delete', OLD.fts_rowid, OLD.search_text);
      END;
      -- fts_rowid is stable across a text edit, so it is not reassigned — only the
      -- FTS row is re-keyed.
      CREATE TRIGGER IF NOT EXISTS chunk_au AFTER UPDATE OF search_text ON chunk BEGIN
        INSERT INTO chunk_fts(chunk_fts, rowid, search_text) VALUES ('delete', OLD.fts_rowid, OLD.search_text);
        INSERT INTO chunk_fts(rowid, search_text) VALUES (NEW.fts_rowid, NEW.search_text);
      END;
    `)
    this.migrateEmbeddingHashColumn()
    this.migrateFtsRowidColumn()
    this.migrateEvidenceColumns()
    this.migrateFromBundleLayout()
    // A read-only view over the live trigram dictionary, not a second index.
    this.db.exec("CREATE VIRTUAL TABLE temp.knowledge_vocab USING fts5vocab(main, chunk_fts, 'row')")
    this.db.exec("CREATE VIRTUAL TABLE temp.knowledge_terms USING fts5vocab(main, chunk_fts, 'instance')")
  }

  private migrateEvidenceColumns(): void {
    const columns = this.db.prepare('PRAGMA table_info(chunk)').all() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'source_spans')) this.db.exec('ALTER TABLE chunk ADD COLUMN source_spans TEXT')
    if (!columns.some(column => column.name === 'processing_revision')) this.db.exec('ALTER TABLE chunk ADD COLUMN processing_revision TEXT')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS document_generation_stage (
        doc_id TEXT PRIMARY KEY, base_id TEXT NOT NULL, revision TEXT NOT NULL, next_document TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS document_generation_chunk (
        doc_id TEXT NOT NULL, chunk_id TEXT NOT NULL, chunk_json TEXT NOT NULL,
        embedding_text_hash TEXT, embedding_model TEXT, embedding BLOB,
        PRIMARY KEY (doc_id, chunk_id)
      );
      CREATE INDEX IF NOT EXISTS generation_embedding_hash ON document_generation_chunk(embedding_text_hash, embedding_model);
      CREATE TABLE IF NOT EXISTS document_generation_commit (
        doc_id TEXT PRIMARY KEY, base_id TEXT NOT NULL, previous_created_at INTEGER NOT NULL, next_document TEXT NOT NULL
      );
    `)
  }

  /**
   * Schema evolution for the stable FTS surrogate key: older stores keyed the
   * external-content FTS on the implicit `rowid`, which VACUUM renumbers — the
   * FTS then silently points at the wrong rows (Cherry's #16132 class). Adds
   * the `fts_rowid` column, backfills it from the current rowid, and rebuilds
   * `chunk_fts` (virtual tables cannot change their content_rowid in place).
   * Idempotent: a fresh store already has both, so only the unique index is
   * ensured. `fts_rowid` must be unique so the MAX+1 assignment in the insert
   * trigger stays a correct key — the UNIQUE index makes a violation loud.
   */
  private migrateFtsRowidColumn(): void {
    // Guard on a PERSISTED MARKER, not on the schema text. A migration
    // interrupted between CREATE VIRTUAL TABLE and 'rebuild' leaves a table
    // whose SQL is exactly what the old textual check accepted
    // (`fts.sql.includes('fts_rowid')`), so the rebuild was skipped forever and
    // every lexical query silently returned nothing for pre-existing content.
    // The marker is written inside the same transaction as the rebuild, so it
    // can never exist for a half-applied migration; a store upgraded from an
    // older build simply rebuilds once. (FTS5's own 'integrity-check' cannot be
    // used here: on an external-content table it accepts an empty index.)
    this.db.exec('CREATE TABLE IF NOT EXISTS chunk_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
    if (this.readMeta('fts_rowid_migrated') === '1') return

    const columns = this.db.prepare('PRAGMA table_info(chunk)').all() as Array<{ name: string }>
    const hasFtsRowid = columns.some(column => column.name === 'fts_rowid')
    const fts = this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'chunk_fts'").get() as { sql: string } | undefined
    const keyedOnFtsRowid = fts !== undefined && fts.sql.includes('fts_rowid')

    // The migration replaces the FTS table and its triggers in ~8 statements, so
    // make it atomic: a partial application is what produced the state above.
    this.db.exec('BEGIN IMMEDIATE')
    try {
      if (!hasFtsRowid) this.db.exec('ALTER TABLE chunk ADD COLUMN fts_rowid INTEGER')
      this.db.exec('UPDATE chunk SET fts_rowid = rowid WHERE fts_rowid IS NULL')
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS chunk_fts_rowid_uniq ON chunk(fts_rowid)')
      if (!keyedOnFtsRowid) {
        this.db.exec('DROP TRIGGER IF EXISTS chunk_ai')
        this.db.exec('DROP TRIGGER IF EXISTS chunk_ad')
        this.db.exec('DROP TRIGGER IF EXISTS chunk_au')
        this.db.exec('DROP TABLE IF EXISTS chunk_fts')
        this.db.exec(`CREATE VIRTUAL TABLE chunk_fts USING fts5(
          search_text, content='chunk', content_rowid='fts_rowid', tokenize='trigram'
        )`)
        this.db.exec(`CREATE TRIGGER chunk_ai AFTER INSERT ON chunk BEGIN
          UPDATE chunk SET fts_rowid = (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM chunk)
            WHERE chunk_id = NEW.chunk_id;
          INSERT INTO chunk_fts(rowid, search_text)
          SELECT fts_rowid, search_text FROM chunk WHERE chunk_id = NEW.chunk_id;
        END`)
        this.db.exec(`CREATE TRIGGER chunk_ad AFTER DELETE ON chunk BEGIN
          INSERT INTO chunk_fts(chunk_fts, rowid, search_text) VALUES ('delete', OLD.fts_rowid, OLD.search_text);
        END`)
        this.db.exec(`CREATE TRIGGER chunk_au AFTER UPDATE OF search_text ON chunk BEGIN
          INSERT INTO chunk_fts(chunk_fts, rowid, search_text) VALUES ('delete', OLD.fts_rowid, OLD.search_text);
          INSERT INTO chunk_fts(rowid, search_text) VALUES (NEW.fts_rowid, NEW.search_text);
        END`)
      }
      this.db.exec(`INSERT INTO chunk_fts(chunk_fts) VALUES('rebuild')`)
      this.writeMeta('fts_rowid_migrated', '1')
      this.db.exec('COMMIT')
    } catch (error) {
      try {
        this.db.exec('ROLLBACK')
      } catch {
        // the original failure is the one worth reporting
      }
      throw error
    }
  }

  private readMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM chunk_meta WHERE key = ?').get(key) as { value?: string } | undefined
    return row?.value
  }

  private writeMeta(key: string, value: string): void {
    this.db.prepare('INSERT INTO chunk_meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value)
  }

  /**
   * Schema evolution for the `embedding_text_hash` dedup column: add it to a
   * store created by an older version, then backfill the hash of every stored
   * vector from its `search_text` (the exact text the embedding model saw, so
   * the hash is authoritative for reuse). Idempotent — a fresh store already
   * has the column and nothing to backfill. The index is created here, AFTER
   * the column exists: on an old store the column does not exist when the
   * constructor's CREATE TABLE runs, and a CREATE INDEX on a missing column
   * would fail the whole open.
   */
  private migrateEmbeddingHashColumn(): void {
    const columns = this.db.prepare('PRAGMA table_info(chunk)').all() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'embedding_text_hash')) {
      this.db.exec('ALTER TABLE chunk ADD COLUMN embedding_text_hash TEXT')
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS chunk_emb_hash_idx ON chunk(embedding_text_hash, embedding_model)')
    const missing = this.db.prepare(
      'SELECT chunk_id, search_text FROM chunk WHERE embedding IS NOT NULL AND embedding_text_hash IS NULL',
    ).all() as Array<{ chunk_id: string; search_text: string }>
    if (missing.length === 0) return
    const update = this.db.prepare('UPDATE chunk SET embedding_text_hash = ? WHERE chunk_id = ?')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const row of missing) update.run(hashEmbeddingText(row.search_text), row.chunk_id)
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** One-time migration from the previous per-document bundle layout. */
  private migrateFromBundleLayout(): void {
    const table = this.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'chunk_bundles'").get() as { name: string } | undefined
    if (table === undefined) return
    const count = (this.db.prepare('SELECT COUNT(*) AS c FROM chunk').get() as { c: number }).c
    if (count === 0) {
      const bundles = this.db.prepare('SELECT doc_id, chunks_json FROM chunk_bundles').all() as Array<{ doc_id: string; chunks_json: string }>
      const insert = this.db.prepare(
        'INSERT INTO chunk (chunk_id, doc_id, base_id, idx, text, search_text, heading, context, embedding, embedding_model, embedding_text_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      this.db.exec('BEGIN IMMEDIATE')
      try {
        for (const row of bundles) {
          const chunks = JSON.parse(row.chunks_json) as KnowledgeChunk[]
          for (const chunk of chunks) {
            const searchText = searchTextOf(chunk)
            insert.run(
              chunk.id,
              chunk.docId,
              chunk.baseId,
              chunk.index,
              chunk.text,
              searchText,
              chunk.heading ?? null,
              chunk.context ?? null,
              chunk.embedding !== undefined ? encodeEmbedding(chunk.embedding) : null,
              chunk.embeddingModel ?? null,
              chunk.embedding !== undefined ? hashEmbeddingText(searchText) : null,
            )
          }
        }
        this.db.exec('COMMIT')
      } catch (error) {
        this.db.exec('ROLLBACK')
        throw error
      }
    }
    this.db.exec('DROP TABLE IF EXISTS chunk_bundles')
  }

  get size(): number {
    return (this.db.prepare('SELECT COUNT(*) AS c FROM chunk').get() as { c: number }).c
  }

  listChunks(baseId: string): KnowledgeChunk[] {
    const rows = this.db.prepare(`SELECT ${ChunkDatabase.columns(true)} FROM chunk WHERE base_id = ? ORDER BY doc_id, idx`).all(baseId) as unknown as ChunkRow[]
    return rows.map(rowToChunk)
  }

  getChunk(id: string, includeEmbeddings = true): KnowledgeChunk | undefined {
    const row = this.db.prepare(
      `SELECT ${ChunkDatabase.columns(includeEmbeddings)} FROM chunk WHERE chunk_id = ?`,
    ).get(id) as unknown as ChunkRow | undefined
    return row === undefined ? undefined : rowToChunk(row)
  }

  listChunksByDoc(docId: string, limit?: number, offset?: number, includeEmbeddings = true): KnowledgeChunk[] {
    const sql = `SELECT ${ChunkDatabase.columns(includeEmbeddings)} FROM chunk WHERE doc_id = ? ORDER BY idx`
    const rows = limit !== undefined || offset !== undefined
      ? this.db.prepare(`${sql} LIMIT ? OFFSET ?`).all(docId, limit ?? -1, offset ?? 0)
      : this.db.prepare(sql).all(docId)
    return (rows as unknown as ChunkRow[]).map(rowToChunk)
  }

  /** Chunks of one document whose index falls in `[fromIdx, toIdx]` — the
   *  sibling context around a search hit, fetched with one bounded SQL query. */
  listChunksByIndexRange(docId: string, fromIdx: number, toIdx: number, includeEmbeddings = true): KnowledgeChunk[] {
    const rows = this.db.prepare(
      `SELECT ${ChunkDatabase.columns(includeEmbeddings)} FROM chunk WHERE doc_id = ? AND idx >= ? AND idx <= ? ORDER BY idx`,
    ).all(docId, fromIdx, toIdx) as unknown as ChunkRow[]
    return rows.map(rowToChunk)
  }

  /** Fetch several already-merged document ranges in one SQL statement. */
  listChunksByIndexRanges(ranges: readonly { docId: string; fromIdx: number; toIdx: number }[], includeEmbeddings = true): KnowledgeChunk[] {
    if (ranges.length === 0) return []
    // Feed the range set through a single bound parameter. The inner lookup
    // is covered by chunk_doc_position and unions rowids before loading text
    // or vectors, including when callers supply overlapping ranges.
    const params = ranges.map(r => [r.docId, Math.trunc(r.fromIdx), Math.trunc(r.toIdx)])
    const rows = this.db.prepare(`
      SELECT ${ChunkDatabase.columns(includeEmbeddings)} FROM chunk WHERE rowid IN (
        SELECT c.rowid FROM json_each(?) r CROSS JOIN chunk c
        WHERE c.doc_id = json_extract(r.value, '$[0]')
          AND c.idx BETWEEN json_extract(r.value, '$[1]') AND json_extract(r.value, '$[2]')
      ) ORDER BY doc_id, idx
    `).all(JSON.stringify(params)) as unknown as ChunkRow[]
    return rows.map(rowToChunk)
  }

  /** Actual chunk count per document, for reconciling stale document metadata. */
  chunkCountsByDoc(baseIds: readonly string[], partial?: Map<string, EmbeddingProgress>): Map<string, number> {
    const scope = [...baseIds]
    if (scope.length === 0) return new Map()
    const placeholders = scope.map(() => '?').join(',')
    const coverage = partial ? ', SUM(embedding IS NOT NULL) AS completed' : ''
    const rows = this.db.prepare(`SELECT doc_id, COUNT(*) AS c${coverage} FROM chunk WHERE base_id IN (${placeholders}) GROUP BY doc_id`)
      .all(...scope) as Array<{ doc_id: string; c: number; completed?: number }>
    const counts = new Map<string, number>()
    for (const row of rows) {
      counts.set(row.doc_id, row.c)
      if (row.completed && row.completed < row.c) partial?.set(row.doc_id, { completed: row.completed, total: row.c })
    }
    return counts
  }

  putChunks(chunks: KnowledgeChunk[]): void {
    if (chunks.length === 0) return
    const docId = chunks[0].docId
    const baseId = chunks[0].baseId
    // Scoped to the doc's own base: doc ids are UUIDs (globally unique in
    // practice), but an un-scoped delete would silently wipe another base's
    // rows if that invariant ever broke.
    const deleteOld = this.db.prepare(DELETE_DOCUMENT)
    const insert = this.db.prepare(
      'INSERT INTO chunk (chunk_id, doc_id, base_id, idx, text, search_text, heading, context, embedding, embedding_model, embedding_text_hash, source_spans, processing_revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    this.db.exec('BEGIN IMMEDIATE')
    try {
      deleteOld.run(docId, baseId)
      for (const chunk of chunks) {
        const searchText = searchTextOf(chunk)
        insert.run(
          chunk.id,
          chunk.docId,
          chunk.baseId,
          chunk.index,
          chunk.text,
          searchText,
          chunk.heading ?? null,
          chunk.context ?? null,
          chunk.embedding !== undefined ? encodeEmbedding(chunk.embedding) : null,
          chunk.embeddingModel ?? null,
          chunk.embedding !== undefined ? hashEmbeddingText(searchText) : null,
          chunk.sourceSpans !== undefined ? JSON.stringify(chunk.sourceSpans) : null,
          chunk.processingRevision ?? null,
        )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }

  }

  /**
   * Incrementally persist a batch of chunks WITHOUT clearing the document's
   * other rows (unlike {@link putChunks}, which replaces the whole bundle).
   * This is the crash-recovery write path: `ingestDocument` embeds in batches
   * and lands each batch here, so a crash mid-embedding leaves every completed
   * batch in the store. On restart the recovery pass re-runs the embed with
   * hash reuse (decision A4) and only the missing batches hit the API.
   *
   * `ON CONFLICT(chunk_id) DO UPDATE` (not REPLACE) keeps the rowid stable, so
   * the external-content FTS trigger chain stays consistent.
   */
  putChunkBatch(chunks: KnowledgeChunk[]): void {
    if (chunks.length === 0) return
    const upsert = this.db.prepare(
      `INSERT INTO chunk (chunk_id, doc_id, base_id, idx, text, search_text, heading, context, embedding, embedding_model, embedding_text_hash, source_spans, processing_revision) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(chunk_id) DO UPDATE SET
         doc_id = excluded.doc_id, base_id = excluded.base_id, idx = excluded.idx,
         text = excluded.text, search_text = excluded.search_text, heading = excluded.heading,
         context = excluded.context, embedding = excluded.embedding,
         embedding_model = excluded.embedding_model, embedding_text_hash = excluded.embedding_text_hash,
         source_spans = excluded.source_spans, processing_revision = excluded.processing_revision`,
    )
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const chunk of chunks) {
        const searchText = searchTextOf(chunk)
        upsert.run(
          chunk.id,
          chunk.docId,
          chunk.baseId,
          chunk.index,
          chunk.text,
          searchText,
          chunk.heading ?? null,
          chunk.context ?? null,
          chunk.embedding !== undefined ? encodeEmbedding(chunk.embedding) : null,
          chunk.embeddingModel ?? null,
          chunk.embedding !== undefined ? hashEmbeddingText(searchText) : null,
          chunk.sourceSpans !== undefined ? JSON.stringify(chunk.sourceSpans) : null,
          chunk.processingRevision ?? null,
        )
      }
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /** Durable candidate batches remain invisible to both retrieval lanes. */
  stageDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[], replace = false): void {
    validateDocumentGeneration(doc, chunks)
    const revision = doc.processing?.revision ?? `legacy:${doc.updatedAt}`
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const previous = this.db.prepare('SELECT revision FROM document_generation_stage WHERE doc_id = ?').get(doc.id) as { revision: string } | undefined
      if (replace || (previous !== undefined && previous.revision !== revision)) {
        this.db.prepare('DELETE FROM document_generation_chunk WHERE doc_id = ?').run(doc.id)
      }
      this.db.prepare(`INSERT INTO document_generation_stage(doc_id, base_id, revision, next_document) VALUES (?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET base_id = excluded.base_id, revision = excluded.revision, next_document = excluded.next_document`)
        .run(doc.id, doc.baseId, revision, JSON.stringify(doc))
      const insert = this.db.prepare(`INSERT INTO document_generation_chunk(doc_id, chunk_id, chunk_json, embedding_text_hash, embedding_model, embedding)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(doc_id, chunk_id) DO UPDATE SET chunk_json = excluded.chunk_json,
        embedding_text_hash = excluded.embedding_text_hash, embedding_model = excluded.embedding_model, embedding = excluded.embedding`)
      for (const chunk of chunks) insert.run(doc.id, chunk.id, JSON.stringify(chunk),
        chunk.embedding !== undefined ? hashEmbeddingText(searchTextOf(chunk)) : null,
        chunk.embeddingModel ?? null, chunk.embedding !== undefined ? encodeEmbedding(chunk.embedding) : null)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  getStagedDocumentGeneration(docId: string): StagedDocumentGeneration | undefined {
    const row = this.db.prepare('SELECT next_document FROM document_generation_stage WHERE doc_id = ?').get(docId) as { next_document: string } | undefined
    if (row === undefined) return undefined
    const rows = this.db.prepare('SELECT chunk_json FROM document_generation_chunk WHERE doc_id = ?').all(docId) as Array<{ chunk_json: string }>
    return { document: JSON.parse(row.next_document) as KnowledgeDocument,
      chunks: rows.map(row => JSON.parse(row.chunk_json) as KnowledgeChunk).sort((a, b) => a.index - b.index) }
  }

  /** Replace the live generation and its recovery record in ONE transaction. */
  publishDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[], previousCreatedAt: number): void {
    validateDocumentGeneration(doc, chunks)
    if (doc.chunkCount !== chunks.length) throw new Error('document generation chunk count mismatch')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare(DELETE_DOCUMENT).run(doc.id, doc.baseId)
      const insert = this.db.prepare(`INSERT INTO chunk
        (chunk_id, doc_id, base_id, idx, text, search_text, heading, context, embedding, embedding_model, embedding_text_hash, source_spans, processing_revision)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      for (const chunk of chunks) insert.run(chunk.id, chunk.docId, chunk.baseId, chunk.index, chunk.text, searchTextOf(chunk),
        chunk.heading ?? null, chunk.context ?? null, chunk.embedding !== undefined ? encodeEmbedding(chunk.embedding) : null,
        chunk.embeddingModel ?? null, chunk.embedding !== undefined ? hashEmbeddingText(searchTextOf(chunk)) : null,
        chunk.sourceSpans !== undefined ? JSON.stringify(chunk.sourceSpans) : null, chunk.processingRevision ?? null)
      this.db.prepare(`INSERT INTO document_generation_commit(doc_id, base_id, previous_created_at, next_document) VALUES (?, ?, ?, ?)
        ON CONFLICT(doc_id) DO UPDATE SET base_id = excluded.base_id, previous_created_at = excluded.previous_created_at, next_document = excluded.next_document`)
        .run(doc.id, doc.baseId, previousCreatedAt, JSON.stringify(doc))
      if (!doc.embeddingProgress) {
        this.db.prepare('DELETE FROM document_generation_stage WHERE doc_id = ?').run(doc.id)
        this.db.prepare('DELETE FROM document_generation_chunk WHERE doc_id = ?').run(doc.id)
      }
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }

  }

  pendingDocumentGenerations(): PendingDocumentGeneration[] {
    const rows = this.db.prepare('SELECT next_document, previous_created_at FROM document_generation_commit').all() as Array<{ next_document: string; previous_created_at: number }>
    return rows.map(row => ({ document: JSON.parse(row.next_document) as KnowledgeDocument, previousCreatedAt: row.previous_created_at }))
  }

  stagedDocumentHeaders(): KnowledgeDocument[] {
    const rows = this.db.prepare('SELECT next_document FROM document_generation_stage').all() as Array<{ next_document: string }>
    return rows.map(row => JSON.parse(row.next_document) as KnowledgeDocument)
  }

  discardPublishedGeneration(doc: KnowledgeDocument): void {
    // Reused IDs must not let an old journal delete a newer incarnation's rows.
    if (doc.processing?.revision !== undefined) {
      this.db.prepare(DELETE_DOCUMENT + ' AND processing_revision = ?')
        .run(doc.id, doc.baseId, doc.processing.revision)

    }
    this.discardDocumentGenerations(doc.id)
  }

  pendingDocumentGeneration(docId: string): PendingDocumentGeneration | undefined {
    const row = this.db.prepare('SELECT next_document, previous_created_at FROM document_generation_commit WHERE doc_id = ?').get(docId) as { next_document: string; previous_created_at: number } | undefined
    return row === undefined ? undefined : { document: JSON.parse(row.next_document) as KnowledgeDocument, previousCreatedAt: row.previous_created_at }
  }

  acknowledgeDocumentGeneration(docId: string): void {
    this.db.prepare('DELETE FROM document_generation_commit WHERE doc_id = ?').run(docId)
  }

  discardDocumentGenerations(docId: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM document_generation_commit WHERE doc_id = ?').run(docId)
      this.db.prepare('DELETE FROM document_generation_stage WHERE doc_id = ?').run(docId)
      this.db.prepare('DELETE FROM document_generation_chunk WHERE doc_id = ?').run(docId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  discardStagedDocumentGeneration(docId: string): void {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('DELETE FROM document_generation_stage WHERE doc_id = ?').run(docId)
      this.db.prepare('DELETE FROM document_generation_chunk WHERE doc_id = ?').run(docId)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  async deleteChunks(docId: string, baseId?: string): Promise<void> {
    const where = baseId !== undefined ? 'doc_id = ? AND base_id = ?' : 'doc_id = ?'
    const keyParams: Array<string> = baseId !== undefined ? [docId, baseId] : [docId]
    // Batch the deletes so a huge document never blocks the host event loop in
    // one statement (every row fires the FTS tombstone trigger); yield to the
    // message pump after ~50ms of cumulative work (Cherry's
    // DELETE_YIELD_BUDGET_MS in deleteMaterials). The document index gives
    // stable (idx, rowid) order without sorting the remaining rows every time.
    const stmt = this.db.prepare(
      `DELETE FROM chunk WHERE rowid IN (
         SELECT rowid FROM chunk INDEXED BY chunk_doc_position WHERE ${where} ORDER BY idx, rowid LIMIT ?
       )`,
    )
    let started = Date.now()
    for (;;) {
      const changed = stmt.run(...keyParams, DELETE_BATCH_SIZE).changes
      if (changed === 0) break
      if (Date.now() - started >= DELETE_YIELD_BUDGET_MS) {
        await new Promise<void>(resolve => setImmediate(resolve))
        started = Date.now()
      }
    }

  }

  async deleteChunksByBase(baseId: string): Promise<void> {
    const stmt = this.db.prepare(
      'DELETE FROM chunk WHERE rowid IN (SELECT rowid FROM chunk WHERE base_id = ? ORDER BY rowid LIMIT ?)',
    )
    let started = Date.now()
    for (;;) {
      const changed = stmt.run(baseId, DELETE_BATCH_SIZE).changes
      if (changed === 0) break
      if (Date.now() - started >= DELETE_YIELD_BUDGET_MS) {
        await new Promise<void>(resolve => setImmediate(resolve))
        started = Date.now()
      }
    }

  }

  /**
   * Return space a large delete freed back to the OS (Cherry's
   * `KnowledgeIndexStore.reclaimSpace` + driver thresholds). Best-effort:
   * - Checkpoint first — cheap, and folds the delete's committed frees into
   *   the main file so `freelist_count` reflects them.
   * - VACUUM only when the freelist is a large share of the file AND a
   *   meaningful byte count; below either bound it just truncates the WAL.
   * - The external-content FTS only TOMBSTONES its trigram rows on delete (via
   *   the chunk delete trigger); the dead segment blobs linger in the shadow
   *   table, which VACUUM cannot reclaim on its own. 'optimize' merges and
   *   drops them, gated behind the same threshold so a small delete never pays
   *   the whole-index segment merge.
   * - VACUUM rewrites into the WAL, so checkpoint again to release it.
   */
  reclaimSpace(): { vacuumed: boolean; reclaimedBytes: number } {
    // Best-effort by contract, and it runs AFTER the delete has already been
    // committed: a failing checkpoint, FTS optimize, or VACUUM (SQLITE_BUSY is
    // the realistic case — the constructor explicitly supports a second
    // connection on this file) must never surface as "the delete failed".
    try {
      return this.reclaimSpaceUnchecked()
    } catch (error) {
      console.warn(`dsh-knowledge: space reclamation failed after a delete: ${error instanceof Error ? error.message : String(error)}`)
      return { vacuumed: false, reclaimedBytes: 0 }
    }
  }

  private reclaimSpaceUnchecked(): { vacuumed: boolean; reclaimedBytes: number } {
    // A truncating checkpoint would block the only JavaScript thread for
    // busy_timeout while the reader needs that thread to finish its snapshot.
    if (this.vectorScan.active) {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
      return { vacuumed: false, reclaimedBytes: 0 }
    }
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const pageSize = this.readPragmaInt('page_size')
    const pageCount = this.readPragmaInt('page_count')
    const freelist = this.readPragmaInt('freelist_count')
    const ratio = pageCount > 0 ? freelist / pageCount : 0
    if (ratio < VACUUM_MIN_FREELIST_RATIO || freelist * pageSize < VACUUM_MIN_FREED_BYTES) {
      return { vacuumed: false, reclaimedBytes: 0 }
    }
    this.db.exec(`INSERT INTO chunk_fts(chunk_fts) VALUES('optimize')`)
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    this.db.exec('VACUUM')
    this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    const pageCountAfter = this.readPragmaInt('page_count')
    return { vacuumed: true, reclaimedBytes: Math.max(0, pageCount - pageCountAfter) * pageSize }
  }

  private readPragmaInt(pragma: string): number {
    const row = this.db.prepare(`PRAGMA ${pragma}`).get() as Record<string, unknown> | undefined
    if (row === undefined) return 0
    const value = Object.values(row)[0]
    return typeof value === 'number' ? value : Number(value ?? 0)
  }

  /**
   * Library-wide vector reuse (Cherry's `listExistingEmbeddingHashes`, decision
   * A4): for each embedding-text hash already stored under `embeddingModel`,
   * return its vector. The caller embeds only the hashes missing from this
   * map, so a re-embed of unchanged chunk text reuses the stored vector instead
   * of re-spending the embedding API. Matching is (hash, embedding_model) —
   * two bases in one store may use different models, so a hash alone is not a
   * valid reuse key (vectors from another model are not comparable). Rows
   * without a vector (a failed/lexical-only import) never match.
   *
   * Batch size limits the temporary JSON argument and deduplication set.
   */
  listEmbeddingVectorsByHashes(hashes: readonly string[], embeddingModel: string): Map<string, number[]> {
    const vectors = new Map<string, number[]>()
    if (!hashes.length) return vectors
    // Repeated headers can share one hash across thousands of rows. Seek a
    // single indexed winner before crossing the SQLite/JS boundary, retaining
    // the previous preference for committed data over staged checkpoints.
    const lookup = this.db.prepare(`
      SELECT requested.value AS hash, coalesce(
        (SELECT embedding FROM chunk
          WHERE embedding_text_hash = requested.value AND embedding_model = ? AND length(embedding) > 0
          ORDER BY rowid DESC LIMIT 1),
        (SELECT embedding FROM document_generation_chunk
          WHERE embedding_text_hash = requested.value AND embedding_model = ? AND length(embedding) > 0
          ORDER BY rowid ASC LIMIT 1)
      ) AS embedding FROM json_each(?) requested
    `)
    for (let i = 0; i < hashes.length; i += EMBEDDING_HASH_QUERY_BATCH) {
      const batch = new Set(hashes.slice(i, i + EMBEDDING_HASH_QUERY_BATCH).filter(hash => !vectors.has(hash)))
      if (!batch.size) continue
      for (const row of lookup.iterate(embeddingModel, embeddingModel, JSON.stringify([...batch]))) {
        const vector = decodeEmbedding(row.embedding as Buffer | null)
        if (vector !== undefined) vectors.set(row.hash as string, vector)
      }
    }
    return vectors
  }

  /** Per-doc chunk presence + embedding coverage in one grouped pass (listDocuments). */
  docChunkStatus(baseId: string): { withChunks: Set<string>; missingEmbedding: Set<string> } {
    return this.catalogRead(baseId, key => {
      const cached = this.lastCoverage
      if (key && cached?.key === key) {
        return { withChunks: new Set(cached.ids), missingEmbedding: new Set(cached.missing) }
      }
      const rows = this.db.prepare(
        'SELECT doc_id, MAX(embedding IS NULL) AS missing FROM chunk WHERE base_id = ? GROUP BY doc_id',
      ).iterate(baseId)
      const withChunks = new Set<string>()
      const missingEmbedding = new Set<string>()
      let characters = 0
      for (const row of rows) {
        const id = row.doc_id as string
        characters += id.length
        withChunks.add(id)
        if (row.missing) missingEmbedding.add(id)
      }
      // Retain one bounded array pair, never the caller's mutable sets.
      this.lastCoverage = key && withChunks.size <= 32_768 && characters <= 1_048_576
        ? { key, ids: [...withChunks], missing: [...missingEmbedding] }
        : undefined
      return { withChunks, missingEmbedding }
    })
  }

  /** Per-document chunk totals and vectors matching one embedding source key
   *  (`provider:model`). A document counts as embedded only when every one of
   *  its chunks carries a vector from that source. */
  docEmbeddingCoverage(baseId: string, embeddingModel: string): Map<string, { chunks: number; matching: number }> {
    return this.catalogRead(baseId, () => {
      const rows = this.db.prepare(
        `SELECT doc_id, COUNT(*) AS chunks,
                SUM(CASE WHEN embedding IS NOT NULL AND embedding_model = ? THEN 1 ELSE 0 END) AS matching
         FROM chunk WHERE base_id = ? GROUP BY doc_id`,
      ).all(embeddingModel, baseId) as Array<{ doc_id: string; chunks: number; matching: number }>
      const coverage = new Map<string, { chunks: number; matching: number }>()
      for (const row of rows) coverage.set(row.doc_id, { chunks: row.chunks, matching: row.matching })
      return coverage
    })
  }

  /** Pin the revision and all aggregate statements to a single read snapshot.
   * total_changes sees our connection's writes, data_version sees other writers.
   * Never cache a caller's open transaction, which could still roll back. */
  private catalogRead<T>(scope: string | undefined, read: (key?: string) => T): T {
    if (this.db.isTransaction) return read()
    this.db.exec('SAVEPOINT knowledge_catalog')
    try {
      if (scope === undefined || scope.length > 32_768) return read()
      const revision = this.db.prepare('SELECT total_changes() AS edits, data_version AS version FROM pragma_data_version').get()!
      return read(`${revision.edits}:${revision.version}:${scope}`)
    } finally {
      this.db.exec('RELEASE knowledge_catalog')
    }
  }

  /** Every document id that still has chunk rows, for orphan reconciliation:
   *  a delete that landed mid-embedding can leave batches behind whose document
   *  row is already gone, and those rows would keep matching the retrieval
   *  lanes (they scope by base, not by document existence) forever. */
  docIdsWithChunks(): Set<string> {
    const rows = this.db.prepare('SELECT DISTINCT doc_id FROM chunk').all() as Array<{ doc_id: string }>
    return new Set(rows.map(row => row.doc_id))
  }

  /** Aggregate chunk stats for `stats()`: counts, embedding presence/dimensions, model tags. */
  chunkStats(baseIds: readonly string[]): ChunkStats {
    if (!baseIds.length) return { count: 0, embedded: false, embeddingModelCounts: [] }
    return this.catalogRead(baseIds.length <= 256 ? JSON.stringify(baseIds) : undefined, key => {
      const cached = this.lastStats
      if (key && cached?.key === key) {
        return { ...cached.value, embeddingModelCounts: cached.value.embeddingModelCounts.map(row => ({ ...row })) }
      }
      const value = this.readChunkStats(baseIds)
      const counts = value.embeddingModelCounts
      this.lastStats = key && counts.length <= 256 && counts.every(row => row.baseId.length + row.model.length <= 1024)
        ? { key, value: { ...value, embeddingModelCounts: counts.map(row => ({ ...row })) } }
        : undefined
      return value
    })
  }

  private readChunkStats(baseIds: readonly string[]): ChunkStats {
    const scope = [...baseIds]
    const placeholders = scope.map(() => '?').join(',')
    const count = scope.length > 0
      ? (this.db.prepare(`SELECT COUNT(*) AS c FROM chunk WHERE base_id IN (${placeholders})`).get(...scope) as { c: number }).c
      : 0
    if (count === 0) return { count, embedded: false, embeddingModelCounts: [] }
    const sample = this.db.prepare(`
      SELECT length(embedding) AS bytes FROM chunk
      WHERE base_id IN (${placeholders}) AND embedding IS NOT NULL LIMIT 1
    `).get(...scope)
    if (!sample) return { count, embedded: false, embeddingModelCounts: [] }
    const bytes = Number(sample.bytes)
    const modelRows = this.db.prepare(
      `SELECT base_id, embedding_model, COUNT(*) AS c FROM chunk WHERE embedding IS NOT NULL AND embedding_model IS NOT NULL AND base_id IN (${placeholders}) GROUP BY base_id, embedding_model`,
    ).all(...scope) as Array<{ base_id: string; embedding_model: string; c: number }>
    return {
      count,
      embedded: true,
      ...(bytes > 0 && bytes % Float32Array.BYTES_PER_ELEMENT === 0
        ? { dimensions: bytes / Float32Array.BYTES_PER_ELEMENT } : {}),
      embeddingModelCounts: modelRows.map(row => ({ baseId: row.base_id, model: row.embedding_model, count: row.c })),
    }
  }

  // ── retrieval lanes ────────────────────────────────────────────────────────

  async lexical(query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number): Promise<LaneResult> {
    try {
      // Anchor ranking and hydration to the same WAL snapshot. Another
      // writer can delete and reuse the highest fts_rowid between statements.
      // Never keep the connection in a transaction across an event loop turn.
      this.db.exec('SAVEPOINT knowledge_lexical')
      try {
        const result = this.lexicalUnchecked(query, baseIds, limit, filter, deadlineAt)
        throwIfDeadlineExpired(deadlineAt)
        if (result.total && deadlineAt === undefined) {
          result.hits = coverComparison(query, result.hits, limit, subject =>
            this.lexicalUnchecked(subject, baseIds, 8, filter).hits)
        }
        return result
      }
      finally { this.db.exec('RELEASE knowledge_lexical') }
    } catch (error) {
      // node:sqlite wraps exceptions raised by a user-defined function. Restore
      // the public timeout identity once the absolute clock confirms that the
      // row guard was responsible.
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        throw new DOMException('knowledge search deadline exceeded', 'TimeoutError')
      }
      throw error
    }
  }

  /** COUNT on a base index is still linear. Reuse just the last unfiltered
   * count. total_changes covers this connection, data_version other writers.
   * No query strings, per-user filter sets or chunk content are retained. */
  private lexicalCount(bases: string[], where: string, params: (string | number)[], filtered: boolean): number {
    const count = () => Number(this.db.prepare(`SELECT COUNT(*) AS c FROM chunk c WHERE ${where}`).get(...params)!.c)
    if (filtered || bases.length > 256) return count()
    const scope = JSON.stringify(bases)
    const revision = this.db.prepare('SELECT total_changes() AS edits, data_version AS version FROM pragma_data_version').get()!
    const edits = Number(revision.edits), version = Number(revision.version)
    const last = this.lastCount
    if (last && last.scope === scope && last.edits === edits && last.version === version) return last.total
    const total = count()
    this.lastCount = { scope, edits, version, total }
    return total
  }

  private lexicalUnchecked(query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number): LaneResult {
    throwIfDeadlineExpired(deadlineAt)
    const scope = [...baseIds]
    if (scope.length === 0) return { total: 0, hits: [] }
    if (filter?.docIds !== undefined && filter.docIds.length === 0) return { total: 0, hits: [] }
    // An empty query must never scan the whole corpus (LIKE '%%' matches
    // everything) — the service layer guards too, but the lane stands alone.
    if (query.trim().length === 0) return { total: 0, hits: [] }
    const docFilter = docFilterSql(filter, 'c.doc_id')
    const columns = ChunkDatabase.columns(filter?.includeEmbeddings !== false)
    const placeholders = scope.map(() => '?').join(',')
    const deadlineSql = deadlineAt !== undefined ? ' AND knowledge_before_deadline(?, c.rowid)' : ''
    const scopeSql = `c.base_id IN (${placeholders})${docFilter?.sql ?? ''}${deadlineSql}`
    const params: Array<string | number> = [...scope, ...(docFilter?.params ?? []), ...(deadlineAt !== undefined ? [deadlineAt] : [])]
    const total = this.lexicalCount(scope, scopeSql, params, docFilter !== null)
    throwIfDeadlineExpired(deadlineAt)
    if (total === 0) return { total: 0, hits: [] }

    const han = total >= 2048 ? hanQuery(query) : undefined
    if (han && this.han.available()) {
      const ranked = this.han.rank(quotedMatch(han.terms), han.chars, scopeSql, params, limit, deadlineAt !== undefined, query)
      throwIfDeadlineExpired(deadlineAt)
      if (ranked.length) {
        const winners = this.db.prepare(`
          SELECT ${columns}, c.fts_rowid AS seq FROM json_each(?) r
          CROSS JOIN chunk c WHERE c.fts_rowid = r.value AND ${scopeSql} ORDER BY r.key
        `).all(JSON.stringify(ranked.map(hit => hit.seq)), ...params) as unknown as Array<ChunkRow & { seq: number }>
        throwIfDeadlineExpired(deadlineAt)
        const scoreById = new Map(ranked.map(hit => [hit.seq, hit.score]))
        return { total, hits: winners.map(row => ({ ...rowToChunk(row), score: scoreById.get(row.seq)! })) }
      }
    }

    const keys = rankingIdentifiers(query).slice(0, 8)
    const finish = (hits: LaneHit[]): LaneResult => {
      // A large family of short near-matches can crowd the exact model or
      // API path out of BM25's shortlist. Supplement only missing keys from
      // their own trigram postings, with the same snapshot and SQL scope.
      if (keys.length) {
        const required = compileLexicalQuery(query).short.filter(isShortCode)
        const predicates = required.map(term => ' AND ' + literalPredicate('c.search_text', term)).join('')
        for (const key of keys) {
          if (hits.some(hit => containsStrictIdentifier(searchTextOf(hit), key))) continue
          throwIfDeadlineExpired(deadlineAt)
          const matches = this.db.prepare(`
            SELECT ${columns} FROM chunk_fts JOIN chunk c ON c.fts_rowid = chunk_fts.rowid
            WHERE chunk_fts MATCH ? AND ${scopeSql}${predicates} AND knowledge_identifier(c.search_text, ?)
            LIMIT 8
          `).all(quotedMatch([key.value]), ...params, ...required.map(literalPattern), key.value) as unknown as ChunkRow[]
          for (const row of matches) {
            if (!hits.some(hit => hit.id === row.chunk_id)) hits.push({ ...rowToChunk(row), score: 0.25 })
          }
        }
      }
      return { total, hits: refinePassages(query, hits, limit) }
    }

    // Prefer word-level ranking for English prose in larger collections.
    // Filter inside the ordered query, before its limit. Hydrate only winners.
    const terms = total >= 256 ? englishTerms(query) : []
    if (terms.length && this.words.available()) {
      // With a deadline, defer sorting to the outer query. An FTS-internal
      // rank sort can process the entire result before the first row guard.
      const ranked = this.db.prepare(`
        WITH winners AS MATERIALIZED (
          SELECT c.chunk_id AS winner, rank AS term_score
          FROM chunk_words JOIN chunk c ON c.fts_rowid = chunk_words.rowid
          WHERE chunk_words MATCH ? AND rank MATCH 'bm25(4.0,1.0)' AND ${scopeSql}
          ORDER BY ${deadlineAt === undefined ? 'rank' : 'rank + 0'} LIMIT ?
        )
        SELECT ${columns}, term_score FROM winners JOIN chunk c ON c.chunk_id = winner
        ORDER BY term_score, c.fts_rowid
      `).all(quotedMatch(terms), ...params, limit) as unknown as Array<ChunkRow & { term_score: number }>
      throwIfDeadlineExpired(deadlineAt)
      if (ranked.length) {
        const hits = ranked.map(row => ({ ...rowToChunk(row), score: normalizeBm25(-row.term_score) }))
        return keys.length ? finish(hits) : { total, hits }
      }
    }
    const { short: shortTerms, match: matchTerms, pairs } = compileLexicalQuery(query)
    const pool = pairs.length >= 2 || /[a-z0-9][_.-][a-z0-9]/i.test(query) ? Math.max(32, limit) : limit
    const identifiers = shortTerms.filter(isShortCode)
    const likeFilters = shortTerms.map(term => `(${literalPredicate('c.search_text', term)})`).join(' AND ')
    const shortSearch = (tokens: string[]): LaneResult => {
      if (tokens.length === 0) return { total, hits: [] }
      const predicate = (term: string) =>
        `(${literalPredicate('c.search_text', term)} OR ${literalPredicate("coalesce(c.context, '')", term)})`
      const coverage = tokens.map(predicate).join(' + ')
      const required = identifiers.length && identifiers.length < tokens.length ? identifiers : []
      const codeSql = required.length ? ' AND (' + required.map(predicate).join(' OR ') + ')' : ''
      const patterns = tokens.flatMap(token => [literalPattern(token), literalPattern(token)])
      const codes = required.flatMap(token => [literalPattern(token), literalPattern(token)])
      const rows = this.db.prepare(`
        WITH winners AS MATERIALIZED (
          SELECT c.chunk_id AS id, length(c.search_text) AS size, (${coverage}) AS matched
          FROM chunk c WHERE ${scopeSql}${codeSql} AND matched > 0
          ORDER BY matched DESC, size ASC, id ASC LIMIT ?
        )
        SELECT ${columns}, w.size, w.matched
        FROM winners w JOIN chunk c ON c.chunk_id = w.id
        ORDER BY w.matched DESC, w.size ASC, w.id ASC
      `).all(...patterns, ...params, ...codes, limit) as unknown as Array<ChunkRow & { size: number; matched: number }>
      return {
        total,
        hits: rows.map(row => ({
          ...rowToChunk(row),
          score: (row.matched - 1 + 1024 / (1024 + Math.max(1, row.size))) / tokens.length,
        })),
      }
    }
    if (!matchTerms.length) return shortSearch(shortTerms)
    const matchQuery = quotedMatch(matchTerms)
    const baseSql = `
      SELECT ${columns}, bm25(chunk_fts) AS fts_score
      FROM chunk_fts JOIN chunk c ON c.fts_rowid = chunk_fts.rowid
      WHERE ${scopeSql} AND chunk_fts MATCH ?
    `
    const matchSql = likeFilters !== ''
      ? `${baseSql} AND ${likeFilters} ORDER BY fts_score ASC LIMIT ?`
      : `${baseSql} ORDER BY fts_score ASC LIMIT ?`
    const relaxedSql = `${baseSql} ORDER BY fts_score ASC LIMIT ?`
    const filteredParams = [...params, matchQuery]
    for (const term of shortTerms) filteredParams.push(literalPattern(term))
    filteredParams.push(pool)
    let rows = this.db.prepare(matchSql).all(...filteredParams) as unknown as Array<ChunkRow & { fts_score: number }>
    // Short mixed identifiers (e.g. a priority code) can be the only literal
    // term in a paraphrase. Keep their scope and exclusions on fallback.
    if (!rows.length && identifiers.length) {
      return shortSearch(identifiers)
    }
    if (rows.length === 0 && shortTerms.length > 0) {
      // Cherry's relaxation: a filler short term ('to', 「的」) can eliminate
      // every candidate; retry without the filters rather than returning
      // nothing — the ranked MATCH terms alone decide the result.
      rows = this.db.prepare(relaxedSql).all(...params, matchQuery, pool) as unknown as Array<ChunkRow & { fts_score: number }>
    }
    const hits: LaneHit[] = rows.map(row => {
      // FTS5 clamps IDF to 1e-6 for common terms. A literal phrase in a
      // single-document library should still clear the automatic evidence gate.
      const raw = normalizeBm25(-row.fts_score)
      const chunk = rowToChunk(row)
      const full = searchTextOf(chunk).toLowerCase().includes(query.trim().toLowerCase())
      return { ...chunk, score: full ? 0.25 + 0.75 * raw : raw }
    })
    hits.sort((a, b) => b.score - a.score)
    if (pairs.length < 2 || identifiers.length) return finish(hits)

    // A connective can break every trigram while leaving multiple significant
    // pairs intact. Supplement sparse results, never enlarge the returned pool.
    const winners = new Map(hits.map(hit => [hit.id, hit]))
    if (hits.length < pool || total <= 512) {
      throwIfDeadlineExpired(deadlineAt)
      const expanded = total > 512 ? this.expandPrefixes(pairs, total, scopeSql, params, deadlineAt) : undefined
      if (expanded === undefined || expanded.length) {
        const coverage = pairs.map(() => '(instr(c.search_text, ?) > 0)').join(' + ')
        const from = expanded ? 'chunk_fts JOIN chunk c ON c.fts_rowid = chunk_fts.rowid' : 'chunk c'
        const where = expanded ? ' AND chunk_fts MATCH ?' : ''
        const extra = this.db.prepare(`
          WITH winners AS MATERIALIZED (
            SELECT c.chunk_id AS id, c.fts_rowid AS seq, (${coverage}) AS matched FROM ${from}
            WHERE ${scopeSql}${where} AND matched > 0
            ORDER BY matched DESC, seq ASC LIMIT ?
          )
          SELECT ${columns}, matched FROM winners w JOIN chunk c ON c.chunk_id = w.id
          ORDER BY matched DESC, seq ASC
        `).all(...pairs, ...params, ...(expanded ? [quotedMatch(expanded)] : []), pool) as unknown as Array<ChunkRow & { matched: number }>
        for (const row of extra) {
          // Break coverage ties by term frequency, with saturation so that
          // repetition cannot crowd out another distinct matching term.
          const text = row.context ? row.context + '\n' + row.text : row.text
          const repeated = pairs.some(term => text.indexOf(term) !== text.lastIndexOf(term))
          const strength = row.matched + (repeated ? 0.5 : 0)
          const score = strength / (strength + Math.sqrt(pairs.length))
          const prior = winners.get(row.chunk_id)
          // A common trailing particle alone should not turn a single pair
          // into a stronger match than a multi-term result.
          const lower = text.toLowerCase()
          const grammatical = prior && row.matched === 1 && matchTerms.every(term =>
            !lower.includes(term.toLowerCase()) || /[的了吗呢吧着过]$/u.test(term))
          if (prior === undefined || prior.score < score || grammatical) {
            winners.set(row.chunk_id, { ...(prior ?? rowToChunk(row)), score })
          }
        }
      }
    }
    throwIfDeadlineExpired(deadlineAt)
    return finish([...winners.values()].sort((a, b) => b.score - a.score))
  }

  /** Select prefixes inside the scope before applying the expansion cap.
   * Otherwise an excluded document can crowd out every eligible trigram.
   * CROSS JOIN keeps the vocabulary range seek outside the rowid lookup. */
  private expandPrefixes(pairs: string[], total: number, scopeSql: string, params: Array<string | number>, deadlineAt?: number): string[] {
    const seek = this.db.prepare(`
      SELECT t.term, t.doc FROM temp.knowledge_vocab t
      WHERE t.term >= ? AND t.term < ? AND EXISTS (
        SELECT 1 FROM temp.knowledge_terms v CROSS JOIN chunk c
        WHERE v.term = t.term AND c.fts_rowid = v.doc AND ${scopeSql}
      ) LIMIT 16
    `)
    // Frequent pairs from repeated templates add little evidence, yet can
    // make a supplementary lookup rescore the entire library. The dictionary
    // count is an upper bound only. Confirm frequency inside the actual scope.
    const cutoff = Math.min(2048, Math.ceil(total / 5))
    const frequency = this.db.prepare(`
      SELECT count(*) AS n FROM (
        SELECT 1 FROM chunk_fts JOIN chunk c ON c.fts_rowid = chunk_fts.rowid
        WHERE ${scopeSql} AND chunk_fts MATCH ? LIMIT ?
      )
    `)
    const groups = pairs.map(pair => {
      throwIfDeadlineExpired(deadlineAt)
      const terms = (seek.all(pair, pair + '\u{10ffff}', ...params) as Array<{ term: string; doc: number }>)
        .filter(entry => !entry.term.includes('\0'))
      if (terms.reduce((sum, entry) => sum + entry.doc, 0) >= cutoff) {
        const query = quotedMatch(terms.map(entry => entry.term))
        if (Number(frequency.get(...params, query, cutoff)?.n) >= cutoff) return []
      }
      return terms
    })
    const terms: string[] = []
    for (let i = 0; i < 16; i++) {
      for (const group of groups) {
        const term = group[i]?.term
        if (term) terms.push(term)
        if (terms.length >= MAX_MATCH_TERMS) return terms
      }
    }
    return terms
  }

  async vector(
    embedding: readonly number[], baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter,
    deadlineAt?: number, signal?: AbortSignal,
  ): Promise<LaneResult> {
    const [result] = await this.vectorMany([embedding], baseIds, limit, filter, deadlineAt, signal)
    return result
  }

  /** All passes use a single SQLite snapshot. Only winning rows are hydrated. */
  async vectorMany(
    embeddings: readonly (readonly number[])[], baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter,
    deadlineAt?: number, signal?: AbortSignal,
  ): Promise<LaneResult[]> {
    signal?.throwIfAborted()
    throwIfDeadlineExpired(deadlineAt)
    if (!embeddings.length || !baseIds.length || filter?.docIds?.length === 0) {
      return embeddings.map(() => ({ total: 0, hits: [] }))
    }
    const docFilter = docFilterSql({ excludeDocIds: filter?.excludeDocIds }, 'c.doc_id')
    const model = filter?.embeddingModel
    const modelSql = model === undefined ? '' : ' AND (c.embedding_model IS NULL OR c.embedding_model = ?)'
    return this.vectorScan.run({
      scores: new VectorScores(embeddings, limit),
      baseIds: [...new Set(baseIds)],
      int8: filter?.vectorMode === 'int8',
      excludedDocuments: docFilter !== null,
      model,
      selectedDocuments: filter?.docIds && JSON.stringify(filter.docIds),
      restriction: modelSql + (docFilter?.sql ?? ''),
      params: [...(model === undefined ? [] : [model]), ...(docFilter?.params ?? [])],
      deadlineAt, signal, columns: ChunkDatabase.columns(filter?.includeEmbeddings !== false),
      decode: row => rowToChunk(row as unknown as ChunkRow),
    })
  }

  /** Explicit warm-up for bulk tools. Interactive searches use the
   * background builder instead of waiting for all existing rows. */
  prepareWordIndex(): Promise<void> { return this.words.prepare() }
  prepareHanIndex(): Promise<void> { return this.han.prepare() }
  prepareVectorIndex(signal?: AbortSignal): Promise<void> { return this.vectorScan.prepareIndex(signal) }
  /** Stop building and free the optional tables. Disable int8 first to
   * prevent a new eligible query from requesting another build. */
  dropVectorIndex(): void { this.vectorScan.dropIndex() }

  close(): void {
    this.lastCoverage = this.lastStats = this.lastCount = undefined
    this.han.close()
    this.words.close()
    this.vectorScan.close()
    this.db.close()
  }
}

interface ChunkRow {
  chunk_id: string
  doc_id: string
  base_id: string
  idx: number
  text: string
  heading: string | null
  context: string | null
  embedding: Buffer | null
  embedding_model: string | null
  source_spans: string | null
  processing_revision: string | null
}

function rowToChunk(row: ChunkRow): KnowledgeChunk {
  const sourceSpans = decodeSourceSpans(row.source_spans, row.text.length, row.processing_revision)
  const chunk: KnowledgeChunk = {
    id: row.chunk_id,
    docId: row.doc_id,
    baseId: row.base_id,
    index: row.idx,
    text: row.text,
    ...(row.heading !== null ? { heading: row.heading } : {}),
    ...(row.context !== null ? { context: row.context } : {}),
    ...(sourceSpans !== undefined ? { sourceSpans } : {}),
    ...(row.processing_revision != null ? { processingRevision: row.processing_revision } : {}),
  }
  const embedding = decodeEmbedding(row.embedding)
  return {
    ...chunk,
    ...(embedding !== undefined ? { embedding } : {}),
    ...(row.embedding_model !== null ? { embeddingModel: row.embedding_model } : {}),
  }
}

function decodeSourceSpans(json: string | null, length: number, revision: string | null): KnowledgeChunk['sourceSpans'] {
  if (json == null) return undefined
  const value: unknown = JSON.parse(json)
  if (!Array.isArray(value) || !value.every(span => validSourceSpan(span) && span.chunkEnd <= length
    && (revision == null || span.revision === revision))) throw new Error('invalid persisted source spans')
  return value
}

/** Map an unbounded BM25 score into [0, 1). */
function normalizeBm25(raw: number): number {
  return raw / (raw + 1)
}

/**
 * One-time migration: move chunks out of the legacy JSON unit file into the
 * SQLite store. No-op when the file is absent.
 *
 * Resumable on purpose: the previous guard skipped the whole migration as soon
 * as the store held *any* row (`db.size > 0`), so a crash — or one bad record —
 * after the first document left the remaining documents stranded in the legacy
 * file forever, with a success-shaped return. Each document is now migrated
 * only when the store holds none of its chunks yet.
 *
 * @returns the number of documents migrated by this call.
 */
export async function migrateLegacyChunkFile(jsonPath: string, db: ChunkDatabase, log: (message: string) => void): Promise<number> {
  let raw: string
  try {
    raw = await readFile(jsonPath, 'utf8')
  } catch {
    return 0
  }
  let document: unknown
  try {
    document = JSON.parse(raw)
  } catch (error) {
    log(`dsh-knowledge: legacy chunk file is not valid JSON, skipping migration: ${error instanceof Error ? error.message : String(error)}`)
    return 0
  }
  const chunks = (document as { tables?: Record<string, unknown> }).tables?.chunks
  if (typeof chunks !== 'object' || chunks === null || Array.isArray(chunks)) return 0
  const byDoc = new Map<string, KnowledgeChunk[]>()
  for (const [key, value] of Object.entries(chunks as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      if (value.length === 0) continue
      byDoc.set(key, [...(byDoc.get(key) ?? []), ...(value as KnowledgeChunk[])])
    } else if (typeof value === 'object' && value !== null) {
      const chunk = value as KnowledgeChunk
      const list = byDoc.get(chunk.docId) ?? []
      list.push(chunk)
      byDoc.set(chunk.docId, list)
    }
  }
  const alreadyStored = db.docIdsWithChunks()
  let migrated = 0
  for (const [docId, list] of byDoc) {
    // Per-document guard: a previous run that stopped midway must resume the
    // documents it never reached, and must never re-add one it already did.
    if (alreadyStored.has(docId)) continue
    const byId = new Map<string, KnowledgeChunk>()
    for (const chunk of list) byId.set(chunk.id, chunk)
    db.putChunks([...byId.values()].sort((a, b) => a.index - b.index))
    migrated += 1
  }
  if (migrated > 0) log(`dsh-knowledge: migrated ${migrated} documents' chunks to the SQLite store`)
  return migrated
}
