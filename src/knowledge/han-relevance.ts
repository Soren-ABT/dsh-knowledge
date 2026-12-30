import { containsStrictIdentifier, rankingIdentifiers } from './identifier.js'
import { compileLexicalQuery, MAX_MATCH_TERMS, sampleTerms } from './lexical-query.js'

// Common conversational characters can still contribute to complete indexed
// phrases. A single one in a long passage carries little information.
const grammatical = /[有的了是吗么我怎为什在能和及或问就不很对多要啊到用会说没好呢呀可去想如何个一你这他请找哪]/u

/** Local inverse frequency over an already scoped, bounded candidate set.
 * No posting list for a single character, no corpus cache, no extra queries. */
function coverage(bodies: string[], chars: string[], compact = false) {
  const terms = chars.filter(point => !grammatical.test(point))
  const use = terms.length ? terms : chars
  const frequency = new Uint32Array(use.length)
  const counts = bodies.map(body => {
    const matches: number[] = []
    for (let i = 0; i < use.length; i++) {
      if (!body.includes(use[i])) continue
      matches.push(i)
      frequency[i]++
    }
    return matches
  })
  const idf = use.map((_, i) => Math.log((bodies.length + 1) / (frequency[i] + 1)))
  const changes = compact ? new Int16Array(bodies.reduce((n, s) => Math.max(n, s.length), 0)) : undefined
  const width = Math.max(6, 2 * use.length)
  return counts.map((matches, index) => {
    const body = bodies[index]
    let rare = 0
    for (const i of matches) rare += idf[i]
    let nearby = matches.length
    if (body.length > 112 && matches.length > 1) {
      nearby = 0
      // At most 32 overlapping windows even for an oversized imported chunk.
      const step = Math.max(64, Math.ceil(body.length / 32))
      for (let start = 0; start < body.length && nearby < matches.length; start += step) {
        const window = body.slice(start, start + step + 48)
        let found = 0
        for (const i of matches) if (window.includes(use[i])) found++
        if (found > nearby) nearby = found
      }
    }
    let local = 0, repeated = 0
    if (changes && matches.length > 1) {
      // Count complete character occurrences in windows of this width.
      // Union overlapping intervals of the same character before summing.
      // One reusable difference array avoids slicing a window per position.
      changes.fill(0, 0, body.length)
      for (const i of matches) {
        const term = use[i]
        let end = 0, hits = 0
        for (let at = body.indexOf(term); at >= 0; at = body.indexOf(term, at + term.length)) {
          if (++hits === 2) repeated += idf[i]
          if (end >= body.length) break
          changes[Math.max(at + term.length - 1, end)]++
          end = at + width
          if (end < body.length) changes[end]--
        }
      }
      for (let p = 0, count = 0; p < body.length; p++) {
        count += changes[p]
        if (count > local) local = count
        if (local === matches.length) break
      }
    }
    return { count: matches.length, nearby, rare, local, repeated }
  })
}

export interface IndexedPassage {
  seq: number
  bm: number
  body: string
  heading: string | null
}

/** Short passages about the same topic can use different words. Estimate
 * each missing query term from the other scoped matches for that term.
 * Ignore query characters themselves, so a literal never votes twice. */
function topicSupport(rows: IndexedPassage[], chars: string[], query: string, scores: number[]) {
  // At most 32 query terms, 16 Ki UTF-16 units, no corpus scan or cache.
  if (rows.length < 16 || rows.length > 320 || !chars.length || chars.length > 16 || query.length > 64
      || rows.reduce((sum, row) => sum + row.body.length, 0) > 16_384) return
  const terms = [...chars, ...compileLexicalQuery(query).pairs]
  const totals = new Float64Array(terms.length)
  const background = new Map<string, { last: number; df: number; idf: number; counts: Float64Array }>()
  const best = Math.max(...scores)
  if (best <= 0) return
  const docs = rows.map(({ body }, index) => {
    const present: number[] = [], absent: number[] = []
    const weight = Math.sqrt(scores[index] / best)
    for (let i = 0; i < terms.length; i++) {
      if (!body.includes(terms[i])) { absent.push(i); continue }
      present.push(i)
      totals[i] += weight
    }
    const context = []
    for (const point of body) {
      if (query.includes(point) || !/\p{Script=Han}/u.test(point)) continue
      let entry = background.get(point)
      if (!entry) {
        entry = { last: -1, df: 0, idf: 0, counts: new Float64Array(terms.length) }
        background.set(point, entry)
      }
      if (entry.last === index) continue
      entry.last = index
      entry.df++
      for (const i of present) entry.counts[i] += weight
      context.push(entry)
    }
    return { absent, context }
  })
  for (const entry of background.values()) entry.idf = Math.log((rows.length + 1) / entry.df)
  for (const [index, { absent, context }] of docs.entries()) {
    let support = 0
    for (const j of absent) {
      // Require the equivalent of one strong match. Because j is absent
      // from this row, its context counts come entirely from other rows.
      if (totals[j] < 1) continue
      let overlap = 0
      for (const entry of context) overlap += entry.counts[j] * entry.idf
      support += overlap / totals[j]
    }
    scores[index] += 48 * support / (terms.length * Math.sqrt(6 + context.length))
  }
}

/** FTS5 bm25 is negative. Preserve it as a signal alongside character
 * coverage, co-occurrence and agreement with the source heading. */
export function rankHanPassages(rows: IndexedPassage[], chars: string[], limit: number, query: string, compact = false, word?: string) {
  // Titles repeat across many passages of one document. In that setting
  // local character rarity is biased against the longest sources. Use the
  // same title-aware evidence as cold search, with BM25 as the prior.
  if (rows.some(row => row.heading) && chars.length >= 4) {
    const hits = rows.map(({ seq, body, heading, bm }) => ({
      seq, context: heading ?? undefined, text: heading ? body.slice(heading.length + 1) : body,
      score: -bm / (1 - bm),
    }))
    return refinePassages(query, hits, limit).map(({ seq, score }) => ({ seq, score }))
  }
  const weights = coverage(rows.map(row => row.body), chars, compact)
  const scores = rows.map(({ body, bm }, i) => {
    const { count, nearby, rare, local, repeated } = weights[i]
    // A second occurrence adds just one sixth of its original rarity.
    // Further repetitions never buy additional term-frequency credit.
    const evidence = 2 * (count + nearby) + 9 * rare + 3 * local + 1.5 * repeated
    // A Latin name is a single unit, including when attached to a longer
    // token. Give it the weight of two informative Han characters.
    const latin = word && body.toLowerCase().includes(word) ? 36 : 0
    return -bm + latin + evidence / (0.8 + 0.2 * Math.sqrt(body.length / 30))
  })
  if (compact && !word) topicSupport(rows, chars, query, scores)
  return rows.map(({ seq }, i) => {
    const score = scores[i]
    return { seq, score: score / (score + 6 * (chars.length + (word ? 2 : 0))) }
  }).sort((a, b) => b.score - a.score || a.seq - b.seq).slice(0, limit)
}

interface Match {
  text: string
  context?: string
  score: number
}

/** Merge the fallback trigram and pair lanes on comparable evidence.
 * Cold BM25, LIKE and in-memory scores have different scales. Distinct
 * terms prevent repeated boilerplate from outweighing a missing constraint. */
export function refinePassages<T extends Match>(query: string, hits: T[], limit: number): T[] {
  if (hits.length < 2) return hits.slice(0, limit)
  const chars = sampleTerms([...new Set(query.match(/\p{Script=Han}/gu) ?? [])], MAX_MATCH_TERMS)
  const identifiers = rankingIdentifiers(query).slice(0, 8)
  if (!identifiers.length && chars.length < 4) return hits.slice(0, limit)
  const { pairs } = compileLexicalQuery(query)
  const bodies = hits.map(({ context, text }) => context ? context + '\n' + text : text)
  const weights = coverage(bodies, chars)
  const terms = sampleTerms(query.match(/[a-z][a-z0-9_]{2,}/gi) ?? [], 8).map(term => term.toLowerCase())
  const ranked = hits.map((hit, i) => {
    const body = bodies[i]
    const { count, nearby, rare } = weights[i]
    let support = 0
    for (const term of pairs) {
      const first = body.indexOf(term)
      if (first < 0) continue
      // Saturate after one repetition. Generic ordinals and counts can
      // describe many unrelated products in the same knowledge base.
      const repeated = body.indexOf(term, first + term.length) >= 0
      const generic = /^(?:第[一二三四五六七八九十]|一[次个种份项])$/u.test(term)
      support += generic ? 0.25 : hit.context?.includes(term) || repeated ? 1.65 : 1
    }
    if (terms.length) {
      const lower = body.toLowerCase()
      for (const term of terms) if (lower.includes(term)) support++
    }
    const codes = identifiers.filter(id => containsStrictIdentifier(body, id)).length
    // Scattered single characters can overwhelm a lone matching noun in a
    // sparse pool. Require multiple corroborating pairs for their full weight.
    const signal = support + (0.25 * (count + nearby) + 0.55 * rare) * (support >= 2 ? 1 : 0.25)
    const value = 1.5 * hit.score + signal + 8 * codes
    return { hit, value, codes }
  })
  const scale = Math.sqrt(Math.max(1, pairs.length + terms.length)) * 2
  return ranked.map(({ hit, value, codes }) => ({
    ...hit, score: value / (value + scale) * (identifiers.length && !codes ? 0.2 : 1),
  })).sort((a, b) => b.score - a.score).slice(0, limit)
}
