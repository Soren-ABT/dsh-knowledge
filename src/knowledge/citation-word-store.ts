import type { DatabaseSync } from 'node:sqlite'
import type { OcrPage } from './citation-ocr.js'

// Increment when the renderer coordinates, recognition options or wire format change.
const format = 1
export type WordGeneration = { token: string; nextPage: number }

/**
 * Derived OCR word-box store persisted inside upstream's existing
 * `knowledge-chunks.sqlite` database. Additive tables only: preserves 100% of
 * existing chunk/FTS tables and works without a SQLite `document` table.
 * Each document row is bound to its current `publication` revision string so
 * any document replacement or reindex rotates the token and clears stale pages
 * atomically via SQLite triggers.
 */
export class CitationWordStore {
  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS citation_recognition (
        doc_id TEXT PRIMARY KEY,
        token TEXT NOT NULL,
        format INTEGER NOT NULL,
        publication TEXT NOT NULL DEFAULT '',
        next_page INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS citation_words (
        doc_id TEXT NOT NULL,
        page INTEGER NOT NULL,
        languages TEXT NOT NULL,
        data TEXT NOT NULL,
        PRIMARY KEY(doc_id, page, languages)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS citation_deferred (
        doc_id TEXT NOT NULL,
        token TEXT NOT NULL,
        page INTEGER NOT NULL,
        retry_at INTEGER NOT NULL,
        PRIMARY KEY(doc_id, token, page)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS citation_retry ON citation_deferred(doc_id, token, retry_at);
      CREATE TRIGGER IF NOT EXISTS citation_retry_delete AFTER DELETE ON citation_recognition BEGIN
        DELETE FROM citation_deferred WHERE doc_id=OLD.doc_id;
        DELETE FROM citation_words WHERE doc_id=OLD.doc_id;
      END;
      CREATE TRIGGER IF NOT EXISTS citation_retry_reset AFTER UPDATE OF token ON citation_recognition BEGIN
        DELETE FROM citation_deferred WHERE doc_id=OLD.doc_id;
        DELETE FROM citation_words WHERE doc_id=OLD.doc_id;
      END;
    `)
    const columns = db.prepare('PRAGMA table_info(citation_recognition)').all() as Array<{ name: string }>
    if (!columns.some(column => column.name === 'publication')) {
      db.exec("ALTER TABLE citation_recognition ADD COLUMN publication TEXT NOT NULL DEFAULT ''")
    }
  }

  generation(id: string, publication = ''): WordGeneration | undefined {
    const read = () => this.db.prepare(
      'SELECT token, next_page AS nextPage FROM citation_recognition WHERE doc_id=? AND format=? AND publication=?',
    ).get(id, format, publication) as WordGeneration | undefined
    const current = read()
    if (current) return current
    this.db.prepare(`INSERT INTO citation_recognition(doc_id, token, format, publication, next_page)
      VALUES (?, hex(randomblob(16)), ?, ?, 0)
      ON CONFLICT(doc_id) DO UPDATE SET
        token=excluded.token, format=excluded.format, publication=excluded.publication, next_page=0
      WHERE format<>excluded.format OR publication<>excluded.publication`).run(id, format, publication)
    return read()
  }

  invalidate(id: string): void {
    this.db.prepare('DELETE FROM citation_recognition WHERE doc_id=?').run(id)
  }

  read(id: string, token: string, page: number, languages: string): OcrPage | undefined {
    const row = this.db.prepare(`SELECT data FROM citation_words JOIN citation_recognition USING(doc_id)
      WHERE doc_id=? AND token=? AND page=? AND languages=?`).get(id, token, page, languages)
    if (typeof row?.data !== 'string') return
    try {
      const value: OcrPage = JSON.parse(row.data)
      if (value.width > 0 && value.height > 0 && Array.isArray(value.words) && value.words.length <= 6000 &&
          value.words.every(w => typeof w.text === 'string' && Number.isSafeInteger(w.line) &&
            [w.x, w.y, w.w, w.h].every(n => Number.isFinite(n) && n >= 0 && n <= 1) &&
            w.x + w.w <= 1 + 1e-6 && w.y + w.h <= 1 + 1e-6)) return value
    } catch { /* Recreate an unreadable derived page from the source. */ }
  }

  save(id: string, token: string, page: number, languages: string, words: OcrPage): boolean {
    // A worker from an older publication cannot populate a newly created
    // document, even when the document ID and bytes have been reused.
    return this.db.prepare(`INSERT OR REPLACE INTO citation_words(doc_id, page, languages, data)
      SELECT doc_id, ?, ?, ? FROM citation_recognition WHERE doc_id=? AND token=?`)
      .run(page, languages, JSON.stringify(words), id, token).changes === 1
  }

  due(id: string, token: string, now: number): number | undefined {
    const row = this.db.prepare(`SELECT page FROM citation_deferred WHERE doc_id=? AND token=? AND retry_at<=?
      ORDER BY retry_at, page LIMIT 1`).get(id, token, now)
    if (typeof row?.page === 'number') return row.page
  }

  finishRetry(id: string, token: string, page: number, retryAt?: number) {
    if (retryAt === undefined) {
      this.db.prepare('DELETE FROM citation_deferred WHERE doc_id=? AND token=? AND page=?').run(id, token, page)
    } else {
      this.db.prepare('UPDATE citation_deferred SET retry_at=? WHERE doc_id=? AND token=? AND page=?')
        .run(retryAt, id, token, page)
    }
  }

  // Never advance past a failed page without recording its retry in the same transaction.
  advance(id: string, generation: WordGeneration, count: number, retryAt?: number): boolean {
    if (retryAt !== undefined) {
      this.db.exec('SAVEPOINT citation_defer')
      try {
        const advanced = this.advance(id, generation, count)
        if (advanced) this.db.prepare('INSERT INTO citation_deferred(doc_id, token, page, retry_at) VALUES(?,?,?,?)')
          .run(id, generation.token, generation.nextPage, retryAt)
        this.db.exec('RELEASE citation_defer')
        return advanced
      } catch (error) {
        this.db.exec('ROLLBACK TO citation_defer; RELEASE citation_defer')
        throw error
      }
    }
    const next = generation.nextPage + 1
    return this.db.prepare(`UPDATE citation_recognition SET next_page=?
      WHERE doc_id=? AND token=? AND next_page=?`)
      .run(next >= count ? -1 : next, id, generation.token, generation.nextPage).changes === 1
  }
}
