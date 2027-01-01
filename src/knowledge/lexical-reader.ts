import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { ReadStatements } from './read-statements.js'
import type { LaneHit, LaneResult, RetrievalDocumentFilter } from './chunkdb.js'
import { chunkColumns, docFilterSql, rowToChunk, throwIfDeadlineExpired, type ChunkRow } from './chunk-row.js'
import { HanIndex, hanQuery, mixedHanQuery } from './han-index.js'
import { refinePassages } from './han-relevance.js'
import { coverComparison } from './comparison.js'
import { containsStrictIdentifier, rankingIdentifiers } from './identifier.js'
import { WordIndex, englishTerms, requiredWordCodes } from './word-index.js'
import { searchTextOf } from './retrieval.js'
import { compileLexicalQuery, isShortCode, MAX_MATCH_TERMS } from './lexical-query.js'

function quotedMatch(terms: string[]): string {
  return terms.map(term => `"${term.replaceAll('"', '""')}"`).join(' OR ')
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

/** Map an unbounded BM25 score into [0, 1). */
function normalizeBm25(raw: number): number {
  return raw / (raw + 1)
}

export type LexicalIndex = 'words' | 'han'

/** One database connection, one synchronous snapshot per request. The host
 * owns the builders. A read-only worker can request a build but never write.
 * Keep FTS on the left of CROSS JOIN. SQLite 3.51 can otherwise start with
 * the base index and restart MATCH (including ranking) for every chunk. */
export class LexicalReader {
  readonly han: HanIndex
  readonly words: WordIndex
  private readonly plans: ReadStatements
  private revision?: StatementSync
  private lastCount?: { scope: string; edits: number; version: number; total: number }
  private cancellation?: Int32Array
  private scoringPairs?: readonly string[]

  constructor(private readonly db: DatabaseSync, private readonly requestBuild?: (index: LexicalIndex) => void) {
    this.plans = new ReadStatements(db)
    this.words = new WordIndex(db)
    this.han = new HanIndex(db)
    // A read-only view over the live trigram dictionary, not a second index.
    this.db.exec("CREATE VIRTUAL TABLE temp.knowledge_vocab USING fts5vocab(main, chunk_fts, 'row')")
    this.db.exec("CREATE VIRTUAL TABLE temp.knowledge_terms USING fts5vocab(main, chunk_fts, 'instance')")
    // Used only on the posting list of the complete identifier. No stored
    // trigger or generated column depends on this connection-local helper.
    this.db.function('knowledge_identifier', { deterministic: true, directOnly: true }, (text, token) => {
      if (typeof text !== 'string' || typeof token !== 'string') return 0
      return Number(containsStrictIdentifier(text, { value: token, kind: /^\d+$/.test(token) ? 'numeric' : 'compound' }))
    })
    // For a short scoped scan, decode the text once instead of walking the
    // same UTF-8 row up to 16 times with instr(). No inputs survive the
    // synchronous statement. Keep selection and tie breaks in the SQL plan.
    this.db.function('knowledge_pair_count', { directOnly: true }, text => {
      if (!this.scoringPairs || typeof text !== 'string') return 0
      let n = 0
      for (const term of this.scoringPairs) if (text.includes(term)) n++
      return n
    })
    // Abort long synchronous scans from inside SQLite itself. AbortSignal
    // timers cannot fire while DatabaseSync blocks the JS event loop, so the
    // non-deterministic row guard checks the absolute deadline during VM
    // execution and raises before a short-CJK LIKE scan can run unbounded.
    this.db.function('knowledge_before_deadline', (deadline, _rowKey) => {
      if (this.cancellation && Atomics.load(this.cancellation, 0)) throw new Error('search cancelled')
      if (typeof deadline === 'number' && Date.now() >= deadline) {
        throw new Error('knowledge search deadline exceeded')
      }
      return 1
    })
  }

  private available(index: LexicalIndex): boolean {
    if (!this.requestBuild) return this[index].available()
    if (this[index].readable()) return true
    this.requestBuild(index)
    return false
  }

  private checkpoint(deadlineAt?: number): void {
    throwIfDeadlineExpired(deadlineAt)
    if (this.cancellation && Atomics.load(this.cancellation, 0)) {
      throw new DOMException('search cancelled', 'AbortError')
    }
  }

  close(): void {
    this.han.close()
    this.words.close()
    this.plans.clear()
    this.revision = undefined
    this.lastCount = undefined
  }

  search(query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number, cancellation?: Int32Array): LaneResult {
    this.cancellation = cancellation
    try {
      // Anchor ranking and hydration to the same WAL snapshot. Another
      // writer can delete and reuse the highest fts_rowid between statements.
      // Never keep the connection in a transaction across an event loop turn.
      this.db.exec('SAVEPOINT knowledge_lexical')
      try {
        const result = this.lexicalUnchecked(query, baseIds, limit, filter, deadlineAt)
        this.checkpoint(deadlineAt)
        if (result.total && deadlineAt === undefined) {
          result.hits = coverComparison(query, result.hits, limit, subject =>
            this.lexicalUnchecked(subject, baseIds, 8, filter).hits)
          this.checkpoint()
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
    } finally {
      this.cancellation = undefined
    }
  }

  /** COUNT on a base index is still linear. Reuse just the last unfiltered
   * count. total_changes covers this connection, data_version other writers.
   * No query strings, per-user filter sets or chunk content are retained. */
  private lexicalCount(bases: string[], where: string, params: (string | number)[], filtered: boolean): number {
    const count = () => Number(this.db.prepare(`SELECT COUNT(*) AS c FROM chunk c WHERE ${where}`).get(...params)!.c)
    if (filtered || bases.length > 256) return count()
    const scope = JSON.stringify(bases)
    this.revision ??= this.db.prepare('SELECT total_changes() AS edits, data_version AS version FROM pragma_data_version')
    const revision = this.revision.get()!
    const edits = Number(revision.edits), version = Number(revision.version)
    const last = this.lastCount
    if (last && last.scope === scope && last.edits === edits && last.version === version) return last.total
    const total = count()
    this.lastCount = { scope, edits, version, total }
    return total
  }

  private lexicalUnchecked(query: string, baseIds: readonly string[], limit: number, filter?: RetrievalDocumentFilter, deadlineAt?: number): LaneResult {
    this.checkpoint(deadlineAt)
    const scope = [...baseIds]
    if (scope.length === 0) return { total: 0, hits: [] }
    if (filter?.docIds !== undefined && filter.docIds.length === 0) return { total: 0, hits: [] }
    // An empty query must never scan the whole corpus (LIKE '%%' matches
    // everything) — the service layer guards too, but the lane stands alone.
    if (query.trim().length === 0) return { total: 0, hits: [] }
    const docFilter = docFilterSql(filter, 'c.doc_id')
    const columns = chunkColumns(filter?.includeEmbeddings !== false)
    const placeholders = scope.map(() => '?').join(',')
    // Keep the absolute deadline guard on every row. For ordinary host
    // cancellation the caller is already released by the dispatch queue.
    // Sample physical rowids to avoid a JS callback per row during full
    // scans. Sparse index lookups can finish before the next checkpoint.
    const deadlineSql = deadlineAt !== undefined ? ' AND knowledge_before_deadline(?, c.rowid)'
      : this.cancellation ? ' AND ((c.rowid & 63) != 0 OR knowledge_before_deadline(NULL, c.rowid))' : ''
    const scopeSql = `c.base_id IN (${placeholders})${docFilter?.sql ?? ''}${deadlineSql}`
    const params: Array<string | number> = [...scope, ...(docFilter?.params ?? []), ...(deadlineAt !== undefined ? [deadlineAt] : [])]
    // SQLite often picks the base index over a tiny JSON allow-list before
    // ANALYZE. Seek a small explicit set by document even in a huge base.
    const narrow = filter?.docIds && filter.docIds.length <= 64
    const source = narrow ? 'chunk c INDEXED BY chunk_doc_position' : 'chunk c'
    // A document's chunks are usually published together. Bound FTS5's
    // posting cursor using their enclosing interval in this same snapshot.
    // Other documents can be interleaved. Always retain the complete filter.
    const bounds = narrow ? this.db.prepare(`
      SELECT count(*) AS n, min(c.fts_rowid) AS lo, max(c.fts_rowid) AS hi
      FROM ${source} WHERE ${scopeSql}
    `).get(...params) : undefined
    const total = bounds ? Number(bounds.n) : this.lexicalCount(scope, scopeSql, params, docFilter !== null)
    this.checkpoint(deadlineAt)
    if (total === 0) return { total: 0, hits: [] }

    const range = bounds && typeof bounds.lo === 'number' && typeof bounds.hi === 'number'
      ? [bounds.lo, bounds.hi] : []
    const restrict = (table: 'chunk_han' | 'chunk_words' | 'chunk_fts') =>
      range.length ? ` AND ${table}.rowid BETWEEN ? AND ?` : ''
    const rankedParams = range.length ? [...params, ...range] : params
    const han = total >= 2048 ? hanQuery(query) : undefined
    if (han && this.available('han')) {
      const ranked = this.han.rank(quotedMatch(han.terms), han.chars, scopeSql + restrict('chunk_han'),
        rankedParams, limit, deadlineAt !== undefined, query)
      this.checkpoint(deadlineAt)
      if (ranked.length) {
        const winners = this.plans.all(`
          SELECT ${columns}, c.fts_rowid AS seq FROM json_each(?) r
          CROSS JOIN chunk c WHERE c.fts_rowid = r.value AND ${scopeSql} ORDER BY r.key
        `, JSON.stringify(ranked.map(hit => hit.seq)), ...params) as unknown as Array<ChunkRow & { seq: number }>
        this.checkpoint(deadlineAt)
        const scoreById = new Map(ranked.map(hit => [hit.seq, hit.score]))
        return { total, hits: winners.map(row => ({ ...rowToChunk(row), score: scoreById.get(row.seq)! })) }
      }
    }

    const keys = rankingIdentifiers(query).slice(0, 8)
    const finish = (hits: LaneHit[]): LaneResult => {
      const mixed = !keys.length && total >= 2048 && mixedHanQuery(query)
      if (mixed && hits.length <= 128 && hits.every(h => !h.context && h.text.length <= 256) && this.available('han')) {
        this.checkpoint(deadlineAt)
        const ranked = this.han.mixed(quotedMatch(mixed.terms), mixed, scopeSql + restrict('chunk_han'),
          rankedParams, limit, deadlineAt !== undefined, hits)
        this.checkpoint(deadlineAt)
        if (ranked) {
          const winners = this.plans.all(`
            SELECT ${columns} FROM json_each(?) r
            CROSS JOIN chunk c WHERE c.chunk_id = r.value AND ${scopeSql} ORDER BY r.key
          `, JSON.stringify(ranked.map(hit => hit.id)), ...params) as unknown as ChunkRow[]
          return { total, hits: winners.map((row, i) => ({ ...rowToChunk(row), score: ranked[i].score })) }
        }
      }
      // A large family of short near-matches can crowd the exact model or
      // API path out of BM25's shortlist. Supplement only missing keys from
      // their own trigram postings, with the same snapshot and SQL scope.
      if (keys.length) {
        const required = compileLexicalQuery(query).short.filter(isShortCode)
        const predicates = required.map(term => ' AND ' + literalPredicate('c.search_text', term)).join('')
        for (const key of keys) {
          if (hits.some(hit => containsStrictIdentifier(searchTextOf(hit), key))) continue
          this.checkpoint(deadlineAt)
          const matches = this.plans.all(`
            SELECT ${columns} FROM chunk_fts CROSS JOIN chunk c ON c.fts_rowid = chunk_fts.rowid
            WHERE chunk_fts MATCH ? AND ${scopeSql}${restrict('chunk_fts')}${predicates} AND knowledge_identifier(c.search_text, ?)
            ORDER BY chunk_fts.rowid LIMIT 8
          `, quotedMatch([key.value]), ...rankedParams, ...required.map(literalPattern), key.value) as unknown as ChunkRow[]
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
    if (terms.length && this.available('words')) {
      // Seek the standalone code postings first. The boundary guard also
      // rejects underscore continuations that unicode61 splits into words.
      const required = requiredWordCodes(query, terms)
      const predicates = required.map(code => ' AND ' + literalPredicate('c.search_text', code)).join('')
      const expression = required.length
        ? [...required.map(code => `"${code}"`), `(${quotedMatch(terms.filter(t => !required.includes(t)))})`].join(' AND ')
        : quotedMatch(terms)
      // With a deadline, defer sorting to the outer query. An FTS-internal
      // rank sort can process the entire result before the first row guard.
      const ranked = this.plans.all(`
        WITH winners AS MATERIALIZED (
          SELECT c.chunk_id AS winner, rank AS term_score
          FROM chunk_words CROSS JOIN chunk c ON c.fts_rowid = chunk_words.rowid
          WHERE chunk_words MATCH ? AND rank MATCH 'bm25(4.0,1.0)' AND ${scopeSql}${restrict('chunk_words')}${predicates}
          ORDER BY ${deadlineAt === undefined ? 'rank' : 'rank + 0, c.fts_rowid'} LIMIT ?
        )
        SELECT ${columns}, term_score FROM winners JOIN chunk c ON c.chunk_id = winner
        ORDER BY term_score, c.fts_rowid
      `, expression, ...rankedParams, ...required.map(literalPattern), limit) as unknown as Array<ChunkRow & { term_score: number }>
      this.checkpoint(deadlineAt)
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
      // With one literal every surviving row has coverage 1. Evaluate the
      // predicate once in WHERE, without projecting the same expensive
      // LIKE/GLOB expression again for each hit in the ordering heap.
      const single = tokens.length === 1
      // Every adjacent pair in the basic Han range has a posting. Use it
      // only as a necessary condition. Literal tests, length, tie order and
      // the scoped count are identical to the cold path. A singleton, code
      // or mixed script can match outside the index and must keep scanning.
      const usePairs = total >= 2048 && tokens.every(token => /^[\u4e00-\u9fff]{2}$/u.test(token))
        && this.available('han')
      const from = usePairs ? 'chunk_han CROSS JOIN chunk c ON c.fts_rowid = chunk_han.rowid' : source
      const postings = usePairs ? ' AND chunk_han MATCH ?' + restrict('chunk_han') : ''
      const args = [...params, ...codes, ...(usePairs ? [quotedMatch(tokens), ...range] : [])]
      if (single) args.push(...patterns)
      else args.unshift(...patterns)
      const rows = this.plans.all(`
        WITH winners AS MATERIALIZED (
          SELECT c.chunk_id AS id, length(c.search_text) AS size, ${single ? '1' : '(' + coverage + ')'} AS matched
          FROM ${from} WHERE ${scopeSql}${codeSql}${postings} AND ${single ? coverage : 'matched > 0'}
          ORDER BY matched DESC, size ASC, id ASC LIMIT ?
        )
        SELECT ${columns}, w.size, w.matched
        FROM winners w JOIN chunk c ON c.chunk_id = w.id
        ORDER BY w.matched DESC, w.size ASC, w.id ASC
      `, ...args, limit) as unknown as Array<ChunkRow & { size: number; matched: number }>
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
      FROM chunk_fts CROSS JOIN chunk c ON c.fts_rowid = chunk_fts.rowid
      WHERE ${scopeSql}${restrict('chunk_fts')} AND chunk_fts MATCH ?
    `
    const order = ' ORDER BY fts_score, c.fts_rowid LIMIT ?'
    const relaxedSql = baseSql + order
    const matchSql = likeFilters ? `${baseSql} AND ${likeFilters}${order}` : relaxedSql
    const filteredParams = [...rankedParams, matchQuery]
    for (const term of shortTerms) filteredParams.push(literalPattern(term))
    filteredParams.push(pool)
    let rows = this.plans.all(matchSql, ...filteredParams) as unknown as Array<ChunkRow & { fts_score: number }>
    // Short mixed identifiers (e.g. a priority code) can be the only literal
    // term in a paraphrase. Keep their scope and exclusions on fallback.
    if (!rows.length && identifiers.length) {
      return shortSearch(identifiers)
    }
    if (rows.length === 0 && shortTerms.length > 0) {
      // Cherry's relaxation: a filler short term ('to', 「的」) can eliminate
      // every candidate; retry without the filters rather than returning
      // nothing — the ranked MATCH terms alone decide the result.
      this.checkpoint(deadlineAt)
      rows = this.plans.all(relaxedSql, ...rankedParams, matchQuery, pool) as unknown as Array<ChunkRow & { fts_score: number }>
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
      this.checkpoint(deadlineAt)
      const expanded = total > 512 ? this.expandPrefixes(pairs, total, scopeSql, params, deadlineAt,
        !docFilter && scope.length === 1 ? scope[0] : undefined) : undefined
      if (expanded === undefined || expanded.length) {
        const scan = total <= 512 && pairs.length >= 4
        const coverage = scan ? 'knowledge_pair_count(c.search_text)'
          : pairs.map(() => '(instr(c.search_text, ?) > 0)').join(' + ')
        const from = expanded ? 'chunk_fts CROSS JOIN chunk c ON c.fts_rowid = chunk_fts.rowid' : source
        const where = expanded ? ' AND chunk_fts MATCH ?' + restrict('chunk_fts') : ''
        const lookup = `
          WITH winners AS MATERIALIZED (
            SELECT c.chunk_id AS id, c.fts_rowid AS seq, (${coverage}) AS matched FROM ${from}
            WHERE ${scopeSql}${where} AND matched > 0
            ORDER BY matched DESC, seq ASC LIMIT ?
          )
          SELECT ${columns}, matched FROM winners w JOIN chunk c ON c.chunk_id = w.id
          ORDER BY matched DESC, seq ASC
        `
        const terms = expanded ? [quotedMatch(expanded), ...range] : []
        let extra: Array<ChunkRow & { matched: number }>
        if (scan) this.scoringPairs = pairs
        try {
          extra = this.plans.all(lookup, ...(scan ? [] : pairs), ...params, ...terms, pool) as unknown as typeof extra
        } finally { this.scoringPairs = undefined }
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
    this.checkpoint(deadlineAt)
    return finish([...winners.values()].sort((a, b) => b.score - a.score))
  }

  /** Select prefixes inside the scope before applying the expansion cap.
   * Otherwise an excluded document can crowd out every eligible trigram.
   * CROSS JOIN keeps the vocabulary range seek outside the rowid lookup. */
  private expandPrefixes(pairs: string[], total: number, scopeSql: string, params: Array<string | number>,
    deadlineAt?: number, base?: string): string[] {
    // The ordered base index needs only two endpoint seeks to prove that
    // every live chunk belongs to this unfiltered base. Check within the
    // lexical snapshot. Never remember that proof across writes or turns.
    // Final hit lookup and frequency checks always apply the original scope.
    const entire = base !== undefined && this.plans.all(`
      SELECT 1 WHERE (SELECT min(base_id) FROM chunk) = ? AND (SELECT max(base_id) FROM chunk) = ?
    `, base, base).length > 0
    const scopeBindings = entire ? [] : params
    const seek = this.db.prepare(entire ? `
      SELECT term, doc FROM temp.knowledge_vocab WHERE term >= ? AND term < ? LIMIT 16
    ` : `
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
        SELECT 1 FROM chunk_fts CROSS JOIN chunk c ON c.fts_rowid = chunk_fts.rowid
        WHERE ${scopeSql} AND chunk_fts MATCH ? LIMIT ?
      )
    `)
    const groups = pairs.map(pair => {
      this.checkpoint(deadlineAt)
      const terms = (seek.all(pair, pair + '\u{10ffff}', ...scopeBindings) as Array<{ term: string; doc: number }>)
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
}
