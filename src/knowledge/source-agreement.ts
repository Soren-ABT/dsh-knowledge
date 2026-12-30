import { linkFeatures } from './link-features.js'
import { pairMargin } from './link-ranking.js'
import { keySet, overlap, ratio, terms, type Term } from './title-index.js'

export type SourceChoice = { title: string; text: string; raw: number }
export const PASSAGE_LIMIT = 32
const PAIR_LIMIT = 12
const mass = (x: number) => 1 / (1 + Math.exp(-x))
function peak(values: number[], row: number[]) {
  for (let k = 0; k < row.length; k++) values[k] = Math.max(values[k] ?? -Infinity, row[k])
}
function named(xs: Term[]) {
  return new Set(xs.filter((t) => t.proper && t.key).map((t) => t.key))
}

/** Learn to reconcile a promising pair with independent sources for a
 * longer chain. Decisions use only the shortlist and numeric features. */
export function agreement(query: string, candidates: readonly SourceChoice[]) {
  const q = terms(query, 96),
    keys = keySet(q)
  const words = candidates.map((r) => {
    const t = terms(r.title, 32)
    const b = terms(r.text.slice(0, 3072), 320)
    const body = keySet(b)
    const title = keySet(t)
    const content = new Set([...title, ...body])
    const covered = new Set([...keys].filter((k) => content.has(k)))
    const unseen = new Set([...named([...t, ...b])].filter((k) => !keys.has(k)))
    return { body, title, covered, unseen, content, confidence: mass(r.raw) }
  })
  const pairwise: number[][] = candidates.map(() => [])
  const pairs = linkFeatures(query, candidates.slice(0, PAIR_LIMIT))
  let high = -100
  for (const pair of pairs) {
    const margin = pairMargin(pair.x)
    pairwise[pair.i][pair.j] = margin
    pairwise[pair.j][pair.i] = margin
    high = Math.max(high, margin)
  }
  const mean = words.reduce((s, o) => s + o.confidence, 0)
  const strong = words.filter((o) => o.confidence >= 0.5).length
  const tally = (i: number) => candidates[i]?.raw ?? -30
  const surface = [tally(0), tally(1), tally(2), tally(3), tally(4), tally(5), tally(8), mean, strong, high]
  return words.map((a, i) => {
    const maxima: number[] = []
    const p = pairwise[i].filter(Number.isFinite).sort((l, r) => r - l)
    const joint = p[0] ?? -100
    const gap = joint - (p[1] ?? -100)
    let independent = 0,
      support = 0,
      near = 0,
      repeated = 0,
      gain = 0
    const covered = new Set(a.covered)
    const demand = new Map<string, number>()
    for (const k of a.covered) demand.set(k, 1)
    for (let j = 0; j < Math.min(words.length, PAIR_LIMIT); j++) {
      if (i === j) continue
      const b = words[j]
      const edge = pairwise[i][j] ?? -100
      const w = b.confidence
      const share = overlap(a.covered, b.covered)
      const add = a.covered.size - share
      const names = overlap(a.unseen, b.unseen)
      const incoming = overlap(a.title, b.body)
      const outgoing = overlap(a.body, b.title)
      const all = overlap(a.content, b.content)
      const specificity = ratio(all, Math.sqrt(a.content.size * b.content.size))
      const cohesion = names + incoming + outgoing
      const fresh = add + b.covered.size
      if (w > 0.35) for (const k of b.covered) covered.add(k)
      for (const k of b.covered) if (a.covered.has(k)) demand.set(k, demand.get(k)! * (1 - w))
      independent += add * w
      support += mass(edge) * w
      near += cohesion * w
      repeated += w * share
      gain += w * fresh
      peak(maxima, [
        edge + w * 4,
        edge + candidates[j].raw,
        mass(edge) * w,
        mass(edge) * add,
        mass(edge) * cohesion,
        mass(edge) * fresh,
        w * incoming,
        w * outgoing,
        w * names,
        w * cohesion,
        w * specificity,
        w * all,
        w * add,
        w * fresh,
        w * share,
        w * add * cohesion,
        w * fresh * cohesion,
        w * add * names,
        w * add * specificity,
        w * add * incoming,
        w * add * outgoing,
        w * fresh * names,
        w * fresh * incoming,
        w * fresh * outgoing,
        w * share * cohesion,
        w * (b.covered.size - share),
        w * (b.covered.size - share) * names,
        w * fresh * specificity,
        w * (b.covered.size - share) * cohesion,
        edge + Math.max(-4, candidates[j].raw) * 0.5,
        Math.min(edge, candidates[j].raw),
      ])
    }
    return [
      ...surface,
      i,
      candidates[i].raw,
      tally(0) - tally(i),
      tally(i) - tally(1),
      tally(i) - tally(2),
      i ? tally(i - 1) - tally(i) : 0,
      tally(i) - tally(i + 1),
      a.confidence,
      joint,
      gap,
      high - joint,
      joint + candidates[i].raw,
      support,
      independent,
      near,
      repeated,
      gain,
      covered.size,
      a.covered.size,
      [...demand.values()].reduce((s, v) => s + v, 0),
      ...maxima,
    ]
  })
}
