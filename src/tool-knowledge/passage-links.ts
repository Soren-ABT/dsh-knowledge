import { containsStrictIdentifier } from '../knowledge/identifier.js'
import { queryWords } from '../knowledge/lexical-query.js'
import type { ContextChunkExcerpt, SearchHit } from '../knowledge/types.js'
import { scorer } from './evidence-passages.js'
import { sentenceEnds } from './passage-features.js'

/** A unique full title in another result makes that source worth a second
 * look. It is only a display preference, never a certified hop. */
export function titleTargets(hit: SearchHit, hits: SearchHit[], query: string) {
  const titles = new Map<string, SearchHit | undefined>()
  for (const other of hits) {
    if (other.docId === hit.docId || other.baseId !== hit.baseId) continue
    const name = other.documentTitle.trim()
    if (name.length < 4 || name.length > 96 || /[\n\r]/u.test(name) || query.includes(name)) continue
    const key = name.toLowerCase()
    titles.set(key, titles.has(key) ? undefined : other)
  }
  const candidates = [...titles.values()].filter((h): h is SearchHit => !!h)
  return (body: string) => candidates.find(other => {
    const value = other.documentTitle.trim()
    return /^[a-z0-9]|[a-z0-9]$/iu.test(value)
      ? containsStrictIdentifier(body, { value, kind: 'compound' }) : body.includes(value)
  })
}

const han = /\p{Script=Han}/u
const noise = /[一二三四五六七八九十的了么这那我你他是有和或个与将由在着过要就什上下后前不可以为会从到时又也都对能很再里去来给该用把吗才已]/u

function terms(text: string) {
  const tokens = text.toLowerCase().match(/\p{Script=Han}|[a-z0-9]{3,}/gu) ?? []
  const words = new Set<string>()
  const phrases = new Set<string>()
  let prev = ''
  for (const raw of queryWords(tokens)) {
    const w = raw.length >= 5 ? raw.replace(/s$/u, '') : raw
    if (!noise.test(w)) words.add(w)
    if (prev && (!noise.test(w) || !noise.test(prev))) phrases.add(prev + ' ' + w)
    prev = w
  }
  return { words, phrases }
}

/** Use only visible evidence from the preceding citation. In a title match
 * the useful passage often names the item mentioned alongside the title,
 * not the title itself. Overlap of unsegmented single characters is a weak
 * tie breaker. Whole words and shared phrases have greater weight. */
export function companionScore(query: string, parent: ContextChunkExcerpt[], omit: string) {
  const visible = parent.map(p => p.text.replaceAll(omit, ' ')).join(' ').slice(0, 2048)
  const context = terms(visible)
  // A repeated name inside a sentence is more distinctive than a shared
  // common noun. Ignore sentence-initial capitalization.
  const names = terms([...visible.matchAll(/(?<=\p{Ll} )\p{Lu}\p{Ll}{2,}/gu)].map(m => m[0]).join(' ')).words
  const asked = terms(query)
  return (body: string) => {
    const { words, phrases } = terms(body)
    let score = 0
    for (const word of words) {
      if (context.words.has(word)) score += han.test(word) ? 0.55 : names.has(word) ? 4 : 1.6
      if (asked.words.has(word)) score += han.test(word) ? 0.4 : 0.6
    }
    for (const pair of phrases) if (context.phrases.has(pair)) score += 2.5
    return Math.min(8, score)
  }
}

/** A second independently ranked result can complete the question when
 * the leader and the second source share a distinctive phrase. Look for
 * direct evidence of a new aspect in the same sentence as the phrase.
 * Do not invent a hop or treat the match as a statement of fact. */
export function complementarySource(query: string, hits: SearchHit[]) {
  const [first] = hits
  const score = scorer(query)
  const asked = terms(query)
  function units(hit: SearchHit) {
    const text = (hit.contextWindow?.anchor.text ?? hit.text).slice(0, 4096)
    let start = 0
    const rows = []
    for (const end of sentenceEnds(text)) {
      const body = text.slice(start, end).trim()
      start = end
      if (!body || body.length > 512) continue
      const match = score(body)
      if (match.score) rows.push({ body, ...match })
      if (rows.length >= 24) break
    }
    return rows
  }
  const leaders = units(first)
  if (!leaders.length) return
  const present = new Set(leaders.flatMap(s => s.terms))
  const best = Math.max(...leaders.map(s => s.terms.length))
  const phrases = new Map<string, string>()
  for (const row of leaders) {
    for (const phrase of terms(row.body).phrases) {
      if (asked.phrases.has(phrase) || phrases.has(phrase)) continue
      const key = han.test(phrase) ? phrase.replace(' ', '') : phrase
      if (row.body.toLowerCase().includes(key)) phrases.set(phrase, row.body)
    }
  }
  let choice: { hit: SearchHit; score: number; left?: string; right: string } | undefined
  for (const hit of hits.slice(1)) {
    if (hit.hop || hit.baseId !== first.baseId || hit.docId === first.docId) continue
    for (const row of units(hit)) {
      const added = row.terms.filter(w => !present.has(w)).length
      const complete = row.terms.length >= 3 && row.terms.length > best
      if (!added && !complete) continue
      const overlap = [...terms(row.body).phrases].filter(p => phrases.has(p)
        && row.body.toLowerCase().includes(han.test(p) ? p.replace(' ', '') : p))
      if (!complete && !overlap.length) continue
      const weight = added + overlap.length + Number(complete) * 2
      if (!choice || weight > choice.score) choice = { hit, score: weight, left: phrases.get(overlap[0]), right: row.body }
    }
  }
  return choice
}
