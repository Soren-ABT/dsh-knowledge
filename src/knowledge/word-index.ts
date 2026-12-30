import type { DatabaseSync } from 'node:sqlite'
import { LazyIndex } from './lazy-index.js'
import { MAX_MATCH_TERMS, isShortCode, queryWords, sampleTerms } from './lexical-query.js'

export function englishTerms(query: string): string[] {
  if (/[_@\\/]|[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script=Hangul}]/u.test(query)) return []
  const words = query.match(/[\p{L}\p{N}]+/gu) ?? []
  if (words.length < 3) {
    // Only stem plain word pairs or an apparent inflection. Guard the
    // original spelling so quotes, camelCase, acronyms and codes stay literal.
    const text = query.trim()
    // Avoid interpreting endings such as -ss, -us and -is as plural cues.
    if (/^[A-Za-z][a-z]{3,}$/.test(text) && /(?:[^sui]s|ed|ing)$/.test(text)) return [text.toLowerCase()]
    if (!/^[A-Za-z][a-z]{2,}\s+[A-Za-z][a-z]{2,}$/.test(text)) return []
  }
  const tokens = queryWords(words)
  const count = tokens.filter(word => /^[a-z]{3,}$/i.test(word)).length
  if (count < 2) return []
  // Route codes to the word index only with ample natural-language context.
  // Never sample a mandatory code out of a long expression.
  if (words.some(isShortCode)) {
    if (count < 3 || words.length > MAX_MATCH_TERMS || /[`"]/.test(query)) return []
    if ((query.match(/\S+/g)?.length ?? 0) < 6) return []
  }
  return sampleTerms([...new Set(tokens.map(term => term.toLowerCase()))], MAX_MATCH_TERMS)
}

/** An isolated code is a constraint even in prose. Inside a hyphenated
 * word a two-character segment is one of several possible spelling cues. */
export function requiredWordCodes(query: string, terms: string[]): string[] {
  if (!terms.some(isShortCode)) return []
  const compounds = query.match(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu) ?? []
  return [...new Set(compounds.filter(isShortCode).map(token => token.toLowerCase()))]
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
