import type { DatabaseSync } from 'node:sqlite'
import { LazyIndex } from './lazy-index.js'
import { MAX_MATCH_TERMS, isShortCode, queryWords, sampleTerms } from './lexical-query.js'

/** Only natural-language sentences benefit from stemming. The trigram lane
 * remains authoritative for abbreviations, paths, short substrings, mixed
 * scripts and identifiers. Never interpret user punctuation as FTS syntax. */
export function englishTerms(query: string): string[] {
  if (/[_@\\/]|[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Hangul}]/u.test(query)) return []
  const words = query.match(/[\p{L}\p{N}]+/gu) ?? []
  if (words.length < 3 || words.some(isShortCode)) return []
  const tokens = queryWords(words)
  if (tokens.filter(word => /^[a-z]{3,}$/i.test(word)).length < 2) return []
  return sampleTerms([...new Set(tokens.map(term => term.toLowerCase()))], MAX_MATCH_TERMS)
}

const ADMIT = "GLOB '*[A-Za-z][A-Za-z][A-Za-z]*'"

export class WordIndex extends LazyIndex {
  constructor(db: DatabaseSync) { super(db, 'word_index_v1') }

  protected create(): void {
    this.db.exec(`
      CREATE VIRTUAL TABLE chunk_words USING fts5(
        context, text, content='', contentless_delete=1, tokenize='porter unicode61'
      );
      CREATE TRIGGER chunk_words_update AFTER UPDATE OF fts_rowid, context, text ON chunk
      WHEN NEW.fts_rowid IS NOT NULL AND (NEW.fts_rowid IS NOT OLD.fts_rowid
        OR NEW.context IS NOT OLD.context OR NEW.text IS NOT OLD.text) BEGIN
        DELETE FROM chunk_words WHERE rowid = OLD.fts_rowid;
        INSERT INTO chunk_words(rowid, context, text)
        SELECT NEW.fts_rowid, NEW.context, NEW.text WHERE NEW.search_text ${ADMIT};
      END;
      CREATE TRIGGER chunk_words_delete AFTER DELETE ON chunk BEGIN
        DELETE FROM chunk_words WHERE rowid = OLD.fts_rowid;
      END;
    `)
  }

  protected copy(cursor: number, end: number): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO chunk_words(rowid, context, text)
      SELECT fts_rowid, context, text FROM chunk
      WHERE fts_rowid > ? AND fts_rowid <= ? AND search_text ${ADMIT}
    `).run(cursor, end)
  }
}
