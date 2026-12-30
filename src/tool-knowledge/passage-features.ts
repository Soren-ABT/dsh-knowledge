import { queryWords } from '../knowledge/lexical-query.js'
import { linkTopology } from '../knowledge/link-topology.js'
import type { SearchHit } from '../knowledge/types.js'
import { languageFeatures } from './passage-language.js'

/** Keep abbreviations and personal initials with their subject. The returned
 * offsets are UTF-16 indices into the original chunk, not folded text. */
export function* sentenceEnds(text: string) {
  for (const m of text.matchAll(/[。！？]+[”’」』]*|[.?!]+["”’)]*(?=\s|$)|\r?\n+/gu)) {
    if (m[0] === '.' && /\b(?:[A-Z]|Mr|Mrs|Ms|Dr|Jr|Sr|Prof|St|e\.g|i\.e)$/u.test(text.slice(Math.max(0, m.index - 6), m.index))
      && /^ +\p{L}/u.test(text.slice(m.index + 1, m.index + 8))) continue
    yield m.index + m[0].length
  }
  yield text.length
}

type Bag = Set<string>

function words(text: string) {
  const tokens = text.normalize('NFKC').match(/[\p{L}\p{N}]+/gu) ?? []
  const seq = tokens.map(t => t.toLowerCase())
  const term = (t: string) => t.length < 5 ? t : t.replace(/(?:ies|ied)$/u, 'y').replace(/(?:ing|ed|s)$/u, '')
  const useful = new Set(queryWords(seq).filter(w => w.length >= 2))
  const names = seq.filter((w, i) => useful.has(w) && /\p{Lu}/u.test(tokens[i]))
  return {
    length: seq.length, normalized: ' ' + seq.join(' ') + ' ',
    keys: new Set([...useful].map(term)), names: new Set(names),
    pairs: new Set(seq.slice(1).map((w, i) => seq[i] + ' ' + w)),
    numbers: new Set(seq.filter(t => /\d/u.test(t))),
  }
}

function intersection(a: Bag, b: Bag) {
  const keys = new Set<string>()
  for (const word of a) if (b.has(word)) keys.add(word)
  return keys
}

function excluding(a: Bag, b: Bag) {
  const rest = new Set<string>()
  for (const word of a) if (!b.has(word)) rest.add(word)
  return rest
}

function overlap(a: Bag, b: Bag): number {
  let n = 0
  for (const word of a) if (b.has(word)) n++
  return n
}

type Terms = ReturnType<typeof words>
const contains = (body: Terms, title: Terms) => Number(title.length > 0 && body.normalized.includes(title.normalized))
function relations(ref: Terms, sentence: Terms): number[] {
  const n = overlap(ref.keys, sentence.keys)
  return [contains(sentence, ref), n, n / Math.max(1, ref.keys.size), n / Math.max(1, sentence.keys.size),
    overlap(ref.pairs, sentence.pairs), overlap(ref.names, sentence.names), overlap(ref.numbers, sentence.numbers)]
}

function sourcesOf(docs: { title: string; text: string }[]) {
  return docs.map(doc => {
    const title = words(doc.title.slice(0, 192).replace(/\s*\([^()]*\)\s*$/u, ''))
    const text = doc.text.slice(0, 8192)
    const all = words(text)
    let start = 0
    const rows = []
    for (const end of sentenceEnds(text)) {
      const body = text.slice(start, end).trim()
      if (body) rows.push({ body, start, end, terms: words(body) })
      if (rows.length >= 64) break
      start = end
    }
    return { title, rows, all }
  })
}

/** Sentence relevance given a proposed pair of prose sources. No document
 * IDs, question IDs, dataset identity, search rank or gold labels. A lead
 * sentence is a property of the original prose, not the result order. */
export function pairPassageFeatures(query: string, docs: { title: string; text: string }[]) {
  const q = words(query.slice(0, 512))
  const sources = sourcesOf(docs)
  return sources.map(({ title, rows, all }, index) => {
    const other = sources[1 - index]
    const missing = excluding(q.keys, title.keys)
    const own = excluding(missing, other.all.keys)
    const shared = excluding(intersection(all.keys, other.all.keys), q.keys)
    const freq = new Map<string, number>()
    for (const { terms } of rows) for (const k of terms.keys) freq.set(k, (freq.get(k) ?? 0) + 1)
    const direct = relations(q, title)
    const peer = relations(q, other.title)
    const match = rows.map(({ terms: s }) => ({
      q: relations(q, s), title: relations(title, s), peer: relations(other.title, s),
      missing: overlap(missing, s.keys), own: overlap(own, s.keys),
    }))
    const best = Math.max(0, ...match.map(x => x.missing))
    const cross = Number(match.some(x => x.peer[0]))
    return rows.map(({ body, start, end, terms: s }, i) => {
      const item = match[i]
      let rare = 0
      for (const w of s.keys) if (missing.has(w)) rare += 1 / freq.get(w)!
      const x = [
        q.keys.size, q.names.size, q.numbers.size, title.length, other.title.length,
        ...direct, ...peer, contains(other.all, title), cross, best,
        rows.length, Number(i === 0), Number(i + 1 === rows.length),
        s.length, s.names.size, s.numbers.size, ...item.q, ...item.title, ...item.peer,
        item.missing, missing.size - item.missing, best - item.missing, rare, own.size, item.own,
        overlap(s.keys, shared), overlap(s.pairs, other.all.pairs), overlap(s.names, other.all.names),
      ]
      for (const beside of [match[i - 1], match[i + 1]]) {
        x.push(beside?.missing ?? 0, beside?.q[1] ?? 0, beside?.peer[0] ?? 0)
      }
      return { body, start, end, x }
    })
  })
}

/** Numeric features for allocating display space within a ranked shortlist.
 * A title edge is a selection hint only. It cannot establish a citation.
 * The document and conditional sentence models have separate targets. */
export function coverageFeatures(query: string, hits: SearchHit[]) {
  const q = words(query.slice(0, 512))
  const language = languageFeatures(query.slice(0, 512))
  const { documents, anchors, outgoing } = linkTopology(query, hits)
  const sources = sourcesOf(hits.map((h, i) => ({ title: documents[i].title, text: h.text })))
  const keys = sources.map(s => new Set([...s.title.keys, ...s.all.keys]))
  const leading = new Set(keys.slice(0, 2).flatMap(terms => [...terms]))
  const missing = excluding(q.keys, leading)
  const linked = (i: number, j: number) => outgoing[i][j] || outgoing[j][i]
  const branches = outgoing.slice(0, 2).filter((_, i) => sources.some((_, j) => j >= 2 && linked(i, j))).length
  const context = [
    q.keys.size, q.names.size, q.numbers.size, q.length,
    Number(/\b(?:how many|how long|how much|year|date|when|before|after|first|last|older|younger)\b/iu.test(query)),
    Number(/\b(?:or|and|both|same|different|between|compare)\b/iu.test(query)),
    anchors.filter(Boolean).length, anchors.slice(0, 2).filter(Boolean).length, Number(linked(0, 1)),
    branches, missing.size, ...sources.slice(0, 2).map(s => overlap(q.keys, s.all.keys)).sort((a, b) => a - b),
  ]
  return sources.map(({ all, rows, title }, i) => {
    const peers = sources.map((s, j) => ({ ...s, j })).filter(p => p.j !== i)
    const own = excluding(q.keys, title.keys)
    const unique = excluding(own, new Set(peers.flatMap(p => [...keys[p.j]])))
    const incoming = peers.filter(p => outgoing[p.j][i])
    const contacts = peers.filter(p => linked(i, p.j))
    const shared = excluding(all.names, new Set([...q.names, ...title.names]))
    const features = [
      ...context, i, Number(anchors[i]), title.length, rows.length, all.length,
      ...relations(q, title), ...relations(q, all), overlap(own, all.keys),
      overlap(unique, all.keys), overlap(missing, keys[i]), overlap(q.keys, keys[i]),
      incoming.length, incoming.filter(p => p.j < 2).length, contacts.length,
      contacts.filter(p => p.j < 2).length, contacts.filter(p => anchors[p.j]).length,
      contacts.filter(p => !anchors[p.j]).length,
      Math.max(0, ...peers.map(p => overlap(shared, p.all.names))),
      Math.max(0, ...peers.map(p => overlap(all.pairs, p.all.pairs))),
      Math.max(0, ...peers.map(p => overlap(title.keys, p.all.keys) / Math.max(1, title.keys.size))),
      Math.max(0, ...contacts.map(p => overlap(keys[p.j], q.keys))),
    ]
    const freq = new Map<string, number>()
    for (const { terms } of rows) for (const k of terms.keys) freq.set(k, (freq.get(k) ?? 0) + 1)
    const items = rows.map(({ terms: s }) => {
      const refers = peers.filter(p => outgoing[i][p.j] && contains(s, p.title))
      const score = overlap(own, s.keys)
      let rare = 0
      for (const w of s.keys) if (own.has(w)) rare += 1 / freq.get(w)!
      return {
        score, references: refers.length, direct: relations(q, s),
        x: [
          s.length, s.names.size, s.numbers.size, ...relations(title, s), score, rare,
          overlap(unique, s.keys), overlap(missing, s.keys),
          refers.filter(p => p.j < 2).length, refers.filter(p => !anchors[p.j]).length,
          Math.max(0, ...peers.map(p => overlap(p.title.keys, s.keys) / Math.max(1, p.title.keys.size))),
          Math.max(0, ...peers.map(p => overlap(s.pairs, p.all.pairs))),
          Math.max(0, ...peers.map(p => overlap(intersection(shared, s.names), p.all.names))),
        ],
      }
    })
    const best = Math.max(0, ...items.map(s => s.score))
    const sentences = rows.map(({ body, start, end }, k) => {
      const item = items[k]
      const x = [
        ...features, k, Number(k === 0), Number(k + 1 === rows.length), ...item.direct,
        ...item.x, item.references, own.size - item.score, best - item.score, best,
      ]
      for (const beside of [items[k - 1], items[k + 1]]) {
        x.push(beside?.score ?? 0, beside?.direct[1] ?? 0, beside?.references ?? 0)
      }
      x.push(...language(body))
      return { body, start, end, x }
    })
    // Rank alone is weak evidence for a new source. A unique title on a
    // chain or on the other branch of a comparison is more informative.
    const continuation = incoming.some(p => p.j < 2 && (linked(0, 1) || branches === 2))
      || (i >= 2 && contacts.some(p => p.j === 0) && contacts.some(p => p.j === 1))
    return { features, sentences, continuation, anchor: anchors[i] }
  })
}
