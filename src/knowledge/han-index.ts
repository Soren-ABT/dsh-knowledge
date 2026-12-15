import type { DatabaseSync } from 'node:sqlite'
import { LazyIndex } from './lazy-index.js'
import { rankHanPassages } from './han-relevance.js'
import { extractStrictIdentifiers } from './identifier.js'
import { isShortCode, MAX_MATCH_TERMS, rankedQueryWords, sampleTerms } from './lexical-query.js'

const runs = /[\p{Script=Han}]+|[a-z0-9]+/giu
const han = /\p{Script=Han}/u

/** Space-separated overlapping bigrams. Latin product names remain intact.
 * FTS stores term frequencies and positions, never a copy of this string. */
function tokens(text: string): string[] {
  const out: string[] = []
  for (const token of text.match(runs) ?? []) {
    if (!han.test(token)) { out.push(token.toLowerCase()); continue }
    let last = ''
    for (const point of token) {
      if (last) out.push(last + point)
      last = point
    }
  }
  return out
}

export function hanQuery(query: string) {
  if (/[_@\\/]|[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(query)) return
  const chars = query.match(/\p{Script=Han}/gu)
  if (chars && extractStrictIdentifiers(query).length) return
  // Purely Latin manuals don't participate in this table. Preserve trigram
  // matches for product names, identifiers and mixed-language questions.
  const latin = query.match(/[a-z0-9]+/gi) ?? []
  if (!chars || chars.length < 3 || latin.some(t => isShortCode(t) || (t.length >= 3 && /[a-z]/i.test(t)))) return
  const terms = sampleTerms([...new Set(rankedQueryWords(tokens(query)))], MAX_MATCH_TERMS)
  if (!terms.some(term => han.test(term))) return
  return { terms, chars: sampleTerms([...new Set(chars)], MAX_MATCH_TERMS) }
}

/** Dirty rowids are durable so the trigger works with other plugin versions
 * and other SQLite connections without requiring a JS tokenizer there.
 * Reads fall back to the trigram index while writes catch up. */
export class HanIndex extends LazyIndex {
  constructor(db: DatabaseSync) { super(db, 'han_index_v1') }

  protected create(): void {
    this.db.exec(`
      CREATE VIRTUAL TABLE chunk_han USING fts5(terms, content='', contentless_delete=1);
      CREATE TABLE chunk_han_dirty(seq INTEGER PRIMARY KEY);
      CREATE TRIGGER chunk_han_update AFTER UPDATE OF fts_rowid, search_text ON chunk
      WHEN NEW.fts_rowid IS NOT NULL AND (NEW.fts_rowid IS NOT OLD.fts_rowid
        OR NEW.search_text IS NOT OLD.search_text) BEGIN
        DELETE FROM chunk_han WHERE rowid = OLD.fts_rowid;
        INSERT INTO chunk_han_dirty(seq) SELECT NEW.fts_rowid
          WHERE NOT EXISTS(SELECT 1 FROM chunk_han_dirty WHERE seq = NEW.fts_rowid);
      END;
      CREATE TRIGGER chunk_han_delete AFTER DELETE ON chunk BEGIN
        DELETE FROM chunk_han WHERE rowid = OLD.fts_rowid;
        DELETE FROM chunk_han_dirty WHERE seq = OLD.fts_rowid;
      END;
    `)
  }

  protected dirty(): boolean {
    return this.db.prepare('SELECT 1 FROM chunk_han_dirty LIMIT 1').get() !== undefined
  }

  protected flush(limit: number): void {
    const rows = this.db.prepare(`
      SELECT d.seq, c.search_text FROM chunk_han_dirty d
      CROSS JOIN chunk c WHERE c.fts_rowid = d.seq ORDER BY d.seq LIMIT ?
    `).all(limit)
    this.indexRows(rows)
    this.db.prepare('DELETE FROM chunk_han_dirty WHERE seq IN (SELECT seq FROM chunk_han_dirty ORDER BY seq LIMIT ?)').run(limit)
  }

  protected copy(start: number, end: number): void {
    this.indexRows(this.db.prepare(`
      SELECT fts_rowid AS seq, search_text FROM chunk WHERE fts_rowid > ? AND fts_rowid <= ?
    `).all(start, end))
    this.db.prepare('DELETE FROM chunk_han_dirty WHERE seq > ? AND seq <= ?').run(start, end)
  }

  private indexRows(rows: Array<Record<string, unknown>>): void {
    const insert = this.db.prepare('INSERT OR REPLACE INTO chunk_han(rowid, terms) VALUES (?, ?)')
    for (const row of rows) {
      const text = String(row.search_text)
      if (han.test(text)) insert.run(Number(row.seq), tokens(text).join(' '))
    }
  }

  /** Score only a bounded candidate set for character coverage. This avoids
   * reading the posting lists for extremely frequent individual characters. */
  rank(match: string, chars: string[], scope: string, params: Array<string | number>, limit: number, timed: boolean, query: string) {
    const rows = this.db.prepare(`
      SELECT c.fts_rowid AS seq, c.search_text AS body, c.context AS heading, rank AS bm
      FROM chunk_han JOIN chunk c ON c.fts_rowid = chunk_han.rowid
      WHERE chunk_han MATCH ? AND ${scope} ORDER BY ${timed ? 'rank + 0' : 'rank'} LIMIT ?
    `).all(match, ...params, Math.max(limit, 80)) as unknown as Parameters<typeof rankHanPassages>[0]
    return rankHanPassages(rows, chars, limit, query)
  }
}
