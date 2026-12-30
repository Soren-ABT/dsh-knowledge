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
import { mkdirSync, statSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import type { EmbeddingProgress, KnowledgeChunk, KnowledgeDocument, KnowledgeNotification } from './types.js'
import type { ChunkStats, DocumentCoverage } from './store.js'
import { validSourceSpan } from './source-spans.js'
import { VectorScores } from './vector-score.js'
import { VectorScan } from './vector-scan.js'
import { searchTextOf } from './retrieval.js'
import { chunkColumns, decodeEmbedding, docFilterSql, rowToChunk, throwIfDeadlineExpired, type ChunkRow } from './chunk-row.js'
import { LexicalReader } from './lexical-reader.js'
import { LexicalDispatch } from './lexical-dispatch.js'
import { WalCheckpoint } from './wal-checkpoint.js'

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

// ── embedding BLOB codec (little-endian float32) ─────────────────────────────

function encodeEmbedding(values: readonly number[]): Buffer {
  return Buffer.from(new Float32Array(values).buffer)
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
  /** Compact uses an in-memory loss-bounded prefilter for exact scores. */
  readonly vectorMode?: 'exact' | 'int8' | 'compact'
  /** Absent means unrestricted; an empty array matches no documents. */
  readonly docIds?: readonly string[]
  /** Exact ids removed before counting, scoring, or limiting candidates. */
  readonly excludeDocIds?: readonly string[]
}

export interface RetrievalLane {
  /** Opaque change token for a derived index. Never stable across live transactions. */
  sourceRevision?(baseId: string): string | undefined
  /** Optional maintenance hooks for the derived, local int8 pages. */
  prepareVectorIndex?(signal?: AbortSignal): Promise<void>
  dropVectorIndex?(): void
  /** FTS5 BM25 hits over the scope (score normalized into [0, 1)). */
  lexical(query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number, signal?: AbortSignal): Promise<LaneResult>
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
  private readonly path: string
  private readonly db: DatabaseSync
  private readonly vectorScan: VectorScan
  private readonly reader: LexicalReader
  private readonly dispatch: LexicalDispatch
  private readonly backgroundCheckpoint?: WalCheckpoint
  private ended = false
  private lastCoverage?: { key: string; ids: string[]; missing: string[] }
  private lastStats?: { key: string; value: ChunkStats }

  constructor(path: string, workerUrl?: URL | null) {
    this.path = path
    if (path && path !== ':memory:') mkdirSync(dirname(path), { recursive: true })
    this.db = new DatabaseSync(path)
    this.vectorScan = new VectorScan(this.db)
    this.db.exec('PRAGMA journal_mode = WAL')
    this.db.exec('PRAGMA synchronous = NORMAL')
    this.db.exec('PRAGMA foreign_keys = OFF')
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
      CREATE TABLE IF NOT EXISTS notification (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        body TEXT NOT NULL,
        at INTEGER NOT NULL,
        read INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS notification_user ON notification(user_id, at);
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
    this.reader = new LexicalReader(this.db)
    this.dispatch = new LexicalDispatch(this.db, this.reader, workerUrl)
    if (path && path !== ':memory:') this.backgroundCheckpoint = new WalCheckpoint(path)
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

  /** Stable random identity for storage-directory ownership records. */
  storageIdentity(): string {
    if (this.readMeta('storage-identity') === undefined) {
      this.db.exec("INSERT OR IGNORE INTO chunk_meta(key,value) VALUES('storage-identity',lower(hex(randomblob(16))))")
    }
    const value = this.readMeta('storage-identity')
    if (!value || !/^[0-9a-f]{32}$/.test(value)) throw new Error('Invalid knowledge database identity')
    return value
  }

  /** O(1) check whether this SQLite store holds any chunk or staged generation rows. */
  hasStoredContent(): boolean {
    return this.db.prepare(
      'SELECT 1 WHERE EXISTS(SELECT 1 FROM chunk) OR EXISTS(SELECT 1 FROM document_generation_stage) OR EXISTS(SELECT 1 FROM document_generation_commit)',
    ).get() !== undefined
  }

  addNotification(notification: Omit<KnowledgeNotification, 'read'>): void {
    this.db.prepare('INSERT OR REPLACE INTO notification(id, user_id, kind, title, body, at, read) VALUES (?, ?, ?, ?, ?, ?, 0)')
      .run(notification.id, notification.userId, notification.kind, notification.title, notification.body, notification.at)
  }

  listNotifications(userId: string, limit = 50): KnowledgeNotification[] {
    return (this.db.prepare('SELECT id, user_id AS userId, kind, title, body, at, read FROM notification WHERE user_id = ? ORDER BY at DESC LIMIT ?')
      .all(userId, Math.max(1, Math.min(200, limit))) as Array<{ id: string; userId: string; kind: string; title: string; body: string; at: number; read: number }>)
      .map(row => ({ ...row, read: row.read === 1 }))
  }

  markNotificationRead(id: string, userId: string): void {
    this.db.prepare('UPDATE notification SET read = 1 WHERE id = ? AND user_id = ?').run(id, userId)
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
    const rows = this.db.prepare(`SELECT ${chunkColumns(true)} FROM chunk WHERE base_id = ? ORDER BY doc_id, idx`).all(baseId) as unknown as ChunkRow[]
    return rows.map(rowToChunk)
  }

  getChunk(id: string, includeEmbeddings = true): KnowledgeChunk | undefined {
    const row = this.db.prepare(
      `SELECT ${chunkColumns(includeEmbeddings)} FROM chunk WHERE chunk_id = ?`,
    ).get(id) as unknown as ChunkRow | undefined
    return row === undefined ? undefined : rowToChunk(row)
  }

  listChunksByDoc(docId: string, limit?: number, offset?: number, includeEmbeddings = true): KnowledgeChunk[] {
    const sql = `SELECT ${chunkColumns(includeEmbeddings)} FROM chunk WHERE doc_id = ? ORDER BY idx`
    const rows = limit !== undefined || offset !== undefined
      ? this.db.prepare(`${sql} LIMIT ? OFFSET ?`).all(docId, limit ?? -1, offset ?? 0)
      : this.db.prepare(sql).all(docId)
    return (rows as unknown as ChunkRow[]).map(rowToChunk)
  }

  /** Chunks of one document whose index falls in `[fromIdx, toIdx]` — the
   *  sibling context around a search hit, fetched with one bounded SQL query. */
  listChunksByIndexRange(docId: string, fromIdx: number, toIdx: number, includeEmbeddings = true): KnowledgeChunk[] {
    const rows = this.db.prepare(
      `SELECT ${chunkColumns(includeEmbeddings)} FROM chunk WHERE doc_id = ? AND idx >= ? AND idx <= ? ORDER BY idx`,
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
      SELECT ${chunkColumns(includeEmbeddings)} FROM chunk WHERE rowid IN (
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
    if (this.vectorScan.active || this.dispatch.active) {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE)')
      return { vacuumed: false, reclaimedBytes: 0 }
    }
    this.backgroundCheckpoint?.retire()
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
  docChunkStatus(baseId: string, documentIds?: readonly string[]): DocumentCoverage {
    if (documentIds) {
      const withChunks = new Set<string>()
      const missingEmbedding = new Set<string>()
      if (documentIds.length) {
        // A directory page touches only its own documents. Force the doc_id
        // index even on databases without up-to-date planner statistics.
        const rows = this.db.prepare(`
          SELECT doc_id, MAX(embedding IS NULL) AS missing
          FROM chunk INDEXED BY chunk_doc_position
          WHERE doc_id IN (SELECT value FROM json_each(?)) AND base_id = ?
          GROUP BY doc_id
        `).iterate(JSON.stringify(documentIds), baseId)
        for (const row of rows) {
          withChunks.add(row.doc_id as string)
          if (row.missing) missingEmbedding.add(row.doc_id as string)
        }
      }
      return { withChunks, missingEmbedding }
    }
    return this.docChunkStatusUnless(baseId, () => false)!
  }

  /** Check a validator in the same read snapshot as any coverage it tags.
   * On a hit skip both SQL grouping and cloning cached sets. */
  docChunkStatusUnless(baseId: string, unchanged: (key: string) => boolean): DocumentCoverage | undefined {
    return this.catalogRead(baseId, key => {
      if (key && unchanged(key)) return undefined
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

  sourceRevision(baseId: string): string | undefined {
    return this.catalogRead(baseId, key => key)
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

  async lexical(
    query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter,
    deadlineAt?: number, signal?: AbortSignal,
  ): Promise<LaneResult> {
    return this.dispatch.run({ query, baseIds, limit, filter, deadlineAt }, signal)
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
      compact: filter?.vectorMode === 'compact',
      excludedDocuments: docFilter?.params[0],
      model,
      selectedDocuments: filter?.docIds && JSON.stringify(filter.docIds),
      restriction: modelSql + (docFilter?.sql ?? ''),
      params: [...(model === undefined ? [] : [model]), ...(docFilter?.params ?? [])],
      deadlineAt, signal, columns: chunkColumns(filter?.includeEmbeddings !== false),
      decode: row => rowToChunk(row as unknown as ChunkRow),
    })
  }

  /** Explicit warm-up for bulk tools. Interactive searches use the
   * background builder instead of waiting for all existing rows. */
  prepareWordIndex(): Promise<void> { return this.reader.words.prepare() }
  prepareHanIndex(): Promise<void> { return this.reader.han.prepare() }
  prepareVectorIndex(signal?: AbortSignal): Promise<void> { return this.vectorScan.prepareIndex(signal) }
  /** Process-local exact-vector cache counters. No vectors, keys or document identifiers. */
  nativeVectorStatus() { return this.vectorScan.nativeStatus() }
  /** Stop building and free the optional tables. Disable int8 first to
   * prevent a new eligible query from requesting another build. */
  dropVectorIndex(): void { this.vectorScan.dropIndex() }

  async waitForCheckpoint(): Promise<void> {
    await this.backgroundCheckpoint?.drain()
  }

  /** Periodic maintenance runs off the HTTP and retrieval event loop.
   * A forced checkpoint drains the WAL synchronously for close/reclaim. */
  checkpoint(force = false): void {
    try {
      if (force) {
        this.backgroundCheckpoint?.retire()
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return
      }
      if (this.ended || this.backgroundCheckpoint?.busy || !this.path || this.path === ':memory:') return
      if ((statSync(this.path + '-wal', { throwIfNoEntry: false })?.size ?? 0) < 64 * 1024 * 1024) return
      if (!this.backgroundCheckpoint) {
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        return
      }
      const fallback = () => {
        if (this.ended) return
        console.warn('dsh-knowledge: background WAL checkpoint unavailable. Using the SQLite connection.')
        this.checkpoint(true)
      }
      try { void this.backgroundCheckpoint.run().catch(fallback) } catch { fallback() }
    } catch (error) {
      console.warn('dsh-knowledge: WAL checkpoint failed: ' + (error instanceof Error ? error.message : String(error)))
    }
  }

  close(): Promise<void> | void {
    this.ended = true
    this.lastCoverage = this.lastStats = undefined
    this.backgroundCheckpoint?.retire()
    const stopped = this.dispatch.close()
    this.reader.close()
    this.vectorScan.close()
    this.db.close()
    return stopped
  }

  /** Non-blocking async shutdown: retires any background WAL worker cleanly
   * without stalling the JS thread, flushes the WAL, and closes SQLite. */
  async closeAsync(): Promise<void> {
    this.ended = true
    this.lastCoverage = this.lastStats = undefined
    await this.backgroundCheckpoint?.retireAsync()
    await this.dispatch.close()
    this.reader.close()
    this.vectorScan.close()
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
    } catch {
      // best effort on close
    }
    this.db.close()
  }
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
