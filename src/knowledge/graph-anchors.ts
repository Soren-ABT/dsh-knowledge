import type { Pieces } from './graph-inference.js'
import type { SourceEvidence } from './graph-features.js'

type Candidate = Pick<SourceEvidence, 'id' | 'raw' | 'reading'>

function includesSpan(body: Pieces, span: Pieces) {
  if (!span.length) return false
  for (let i = body.indexOf(span[0]); i >= 0; i = body.indexOf(span[0], i + 1)) {
    let n = 1
    while (n < span.length && body[i + n] === span[n]) n++
    if (n === span.length) return true
  }
  return false
}

// Prefer longer exact matches on the less frequent parts of the question.
// Keep the length paired with the same match as the maximum weight.
function longest(query: Pieces, body: Pieces, weight: (k: number) => number) {
  let length = 0,
    best = 0
  for (let i = 0; i < query.length; i++) {
    const first = weight(query[i])
    if (!first) continue
    for (let j = body.indexOf(query[i]); j >= 0; j = body.indexOf(query[i], j + 1)) {
      let n = 1,
        mass = first
      while (i + n < query.length && body[j + n] === query[i + n]) mass += weight(query[i + n++])
      if (mass > best) {
        length = n
        best = mass
      }
    }
  }
  return [length, best]
}

/** Compare each candidate to the strongest *other* sources. A useful source
 * may cover an otherwise missing question term, name a previously inferred
 * entity or link to an earlier source through a rare non-question term.
 * Feature order matches the second part of the contextual ranking model. */
export function anchors(pages: readonly Candidate[], query: Pieces, body: (id: string) => Pieces) {
  const counts = new Map<number, number>()
  const records = pages.map(({ id, raw, reading }) => {
    const tokens = body(id)
    // The pinned WordPiece vocabulary places "." at 1012. The text passed
    // to the reader has the form "title . body", truncated as a single unit.
    const title = tokens.slice(0, Math.max(0, tokens.indexOf(1012)))
    const words = new Set(tokens)
    for (const k of words) counts.set(k, (counts.get(k) ?? 0) + 1)
    const span = reading.span?.term ?? []
    return { raw, tokens, words, title, span, proper: new Set(title), matches: new Set(span) }
  })
  const weights = new Map<number, number>()
  for (const [k, n] of counts) if (k >= 1013) weights.set(k, Math.log((pages.length + 1) / n))
  const absent = Math.log((pages.length + 1) / 0.5)
  const weight = (k: number) => (k < 1013 ? 0 : (weights.get(k) ?? absent))
  const terms = [...new Set(query)].filter((k) => weight(k) > 0.25)
  const asked = new Set(terms)
  const total = (keys: Iterable<number>, predicate?: (k: number) => boolean) => {
    let sum = 0
    for (const k of keys) if (!predicate || predicate(k)) sum += weight(k)
    return sum
  }
  const q = total(terms)
  const leaders = records
    .slice()
    .sort((a, b) => b.raw - a.raw)
    .slice(0, 6)
  return records.map((x) => {
    const others = leaders.filter((y) => x !== y).slice(0, 5)
    const hits = total(terms, (k) => x.words.has(k))
    const title = total(terms, (k) => x.proper.has(k))
    const head = total(x.proper)
    const span = total(x.matches)
    const uncommon = terms.filter((k) => x.words.has(k)).sort((a, b) => weight(b) - weight(a))
    const firstTwo = others.slice(0, 2)
    const extra = uncommon.filter((k) => !firstTwo.some((o) => o.words.has(k)))
    const row = [
      terms.length,
      q,
      x.title.length,
      x.tokens.length,
      uncommon.length,
      hits,
      hits / (q + 0.01),
      title,
      title / (head + 0.01),
      head,
      total(x.matches, (k) => !asked.has(k)),
      span,
      Number(includesSpan(query, x.span)),
      Number(includesSpan(query, x.title)),
      ...longest(query, x.tokens, weight),
      ...longest(query, x.title, weight),
      extra.length,
      total(extra),
      total(uncommon, (k) => !others.some((o) => o.words.has(k))),
      total(uncommon, (k) => !others.some((o) => o.proper.has(k)) && x.proper.has(k)),
      uncommon.length ? weight(uncommon[0]) : 0,
      uncommon.length > 1 ? weight(uncommon[1]) : 0,
    ]
    const pairs = others.map((y) => {
      const fromOther = total(y.matches, (k) => x.words.has(k)),
        namedHere = total(y.matches, (k) => x.proper.has(k))
      const fromHere = total(x.matches, (k) => y.words.has(k)),
        namedThere = total(x.matches, (k) => y.proper.has(k))
      const align = total(x.proper, (k) => y.words.has(k) && !asked.has(k))
      const back = total(y.proper, (k) => x.words.has(k) && !asked.has(k))
      const covered = total(terms, (k) => y.words.has(k))
      const gain = total(terms, (k) => !y.words.has(k) && x.words.has(k))
      const link = total(x.words, (k) => y.words.has(k) && !asked.has(k) && weight(k) > 1.1)
      const otherSpan = total(y.matches)
      return [
        gain,
        gain + covered,
        (gain + covered) / (q + 0.01),
        hits - gain,
        link,
        align,
        align / (head + 0.01),
        back,
        Number(includesSpan(y.tokens, x.title)),
        Number(includesSpan(x.tokens, y.title)),
        fromOther,
        namedHere,
        fromOther / (otherSpan + 0.01),
        namedHere / (otherSpan + 0.01),
        Number(includesSpan(x.tokens, y.span)),
        Number(includesSpan(x.title, y.span)),
        fromHere,
        namedThere,
        fromHere / (span + 0.01),
        namedThere / (span + 0.01),
        Number(includesSpan(y.tokens, x.span)),
        Number(includesSpan(y.title, x.span)),
        Number(includesSpan(y.span, x.span)),
        fromOther * (gain + 1),
        align * (gain + 1),
        back * (gain + 1),
        Number(x.title.length > 0 && x.title.length === y.title.length && includesSpan(x.title, y.title)),
      ]
    })
    // Retain both the comparison against the top competitor and the
    // strongest relationship across the shortlist.
    for (let k = 0; k < 27; k++) row.push(pairs[0]?.[k] ?? 0, Math.max(0, ...pairs.map((r) => r[k])))
    return row.map(Math.fround)
  })
}
