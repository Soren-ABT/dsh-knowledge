import type { DatabaseSync } from 'node:sqlite'
import { LazyIndex } from './lazy-index.js'
import { rankHanPassages, type IndexedPassage } from './han-relevance.js'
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

/** One Latin name beside a short Han phrase. Keep codes, paths and
 * multi-word English queries on their existing literal and prose routes. */
export function mixedHanQuery(query: string) {
  if (query.length > 64 || !/^[a-zA-Z\p{Script=Han}\s]+$/u.test(query)) return
  const words = query.match(/[a-z]+/gi)
  if (words?.length !== 1 || words[0].length < 3) return
  const chars = [...new Set(query.match(/\p{Script=Han}/gu))]
  if (chars.length < 2 || chars.length > 16) return
  const word = words[0].toLowerCase()
  const terms = [...new Set(rankedQueryWords(tokens(query)))]
  if (!terms.includes(word) || !terms.some(term => han.test(term))) return
  return { query, terms, chars, word }
}

type MixedQuery = NonNullable<ReturnType<typeof mixedHanQuery>>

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

  /** Complement trigram matches with Han pairs. Keep names from fully
   * Latin documents, which have no row in chunk_han. Stop immediately on
   * long passages or headings so ordinary manuals retain title scoring. */
  mixed(match: string, mixed: MixedQuery, scope: string, params: Array<string | number>, limit: number, timed: boolean,
    hits: ReadonlyArray<{ id: string; text: string; score: number }>) {
    const result = this.db.prepare(`
      SELECT c.chunk_id AS id, c.search_text AS body, c.context AS heading, rank AS bm
      FROM chunk_han CROSS JOIN chunk c ON c.fts_rowid = chunk_han.rowid
      WHERE chunk_han MATCH ? AND ${scope}
      ORDER BY ${timed ? 'rank + 0, c.fts_rowid' : 'rank'} LIMIT 192
    `).iterate(match, ...params) as unknown as Iterable<Omit<IndexedPassage, 'seq'> & { id: string }>
    // Undo the trigram lane's x/(x+1) normalization for its prior.
    // The Han prior replaces it on overlaps, never counting a hit twice.
    const merged = new Map(hits.map(h => [h.id, { body: h.text, bm: -h.score / (1 - h.score) }]))
    let matched = false
    for (const row of result) {
      if (row.heading || row.body.length > 256) return
      merged.set(row.id, row)
      matched = true
    }
    if (!matched) return
    const ids = [...merged.keys()]
    const rows = [...merged.values()].map(({ body, bm }, seq) => ({ seq, body, bm, heading: null }))
    return rankHanPassages(rows, mixed.chars, limit, mixed.query, true, mixed.word)
      .map(({ seq, score }) => ({ id: ids[seq], score }))
  }

  /** Score only a bounded candidate set for character coverage. This avoids
   * reading the posting lists for extremely frequent individual characters. */
  rank(match: string, chars: string[], scope: string, params: Array<string | number>, limit: number, timed: boolean, query: string) {
    const minimum = Math.max(limit, 80)
    let compact = chars.length <= 16
    const pool = compact ? Math.max(minimum, 320) : minimum
    const result = this.db.prepare(`
      SELECT c.fts_rowid AS seq, c.search_text AS body, c.context AS heading, rank AS bm
      FROM chunk_han CROSS JOIN chunk c ON c.fts_rowid = chunk_han.rowid
      WHERE chunk_han MATCH ? AND ${scope} ORDER BY ${timed ? 'rank + 0, c.fts_rowid' : 'rank'} LIMIT ?
    `).iterate(match, ...params, pool) as unknown as Iterable<IndexedPassage>
    // Dense groups of short passages often share just one bigram. Look
    // farther down that same scoped cursor for corroborating characters.
    // Keep the usual depth for long texts, headings or a steep BM25 drop.
    const rows: IndexedPassage[] = []
    for (const row of result) {
      if (row.heading || row.body.length > 256) {
        if (rows.length >= minimum) break
        compact = false
      }
      rows.push(row)
      // FTS5 ranks are negative. Stop below one third of the best match.
      if (rows.length === minimum && (!compact || 3 * row.bm > rows[0].bm)) break
    }
    return rankHanPassages(rows, chars, limit, query, compact)
  }
}
