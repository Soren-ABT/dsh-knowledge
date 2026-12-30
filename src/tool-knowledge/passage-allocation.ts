import { queryWords } from '../knowledge/lexical-query.js'
import { passageIdentifiers } from '../knowledge/passage-focus.js'
import { sourceSpanLabel } from '../knowledge/source-spans.js'
import { treeMargin } from '../knowledge/tree-model.js'
import type { ContextChunkExcerpt, SearchHit } from '../knowledge/types.js'
import { evidenceParts, renderRange } from './evidence-passages.js'
import { pairPassages } from './pair-passages.js'
import { coverageFeatures } from './passage-features.js'
import models from './passage-coverage.json' with { type: 'json' }
import pairModel from './passage-pair-confidence.json' with { type: 'json' }
import { displayTokens } from './token-budget.js'

type Range = { start: number; end: number }
type Quote = { hit: SearchHit; rank: number; title: string; body: string; excerpts: ContextChunkExcerpt[] }
type Source = {
  hit: SearchHit
  anchor: ContextChunkExcerpt
  rank: number
  weight: number
  focused: boolean
  continuation: boolean
  sentences: (Range & { weight: number })[]
}

function sourceFocus(hit: SearchHit, anchor: ContextChunkExcerpt) {
  const { semanticChunkId, semanticFocus: start, semanticFocusEnd: end } = hit
  if (semanticChunkId !== anchor.chunkId || start === undefined || end === undefined
    || !Number.isInteger(start) || !Number.isInteger(end) || start < anchor.textStart
    || end > anchor.textEnd || end <= start) return
  return { start: start - anchor.textStart, end: end - anchor.textStart }
}

const priority = (model: number[][], x: number[]) => 1 / (1 + Math.exp(-treeMargin(model, x)))

/** Use only complete, distinct prose anchors already in the authorized result.
 * Never consult a neighbouring chunk, expand a search, or synthesize a hop. */
function candidates(query: string, hits: SearchHit[], graph: boolean, limit: number): Source[] | undefined {
  if (hits.length < 2 || query.length > 512 || /\p{Script=Han}/u.test(query) || passageIdentifiers(query).length) return
  if (new Set(hits.map(h => h.docId)).size !== hits.length || hits.some(h => h.hop || h.baseId !== hits[0].baseId)) return
  const anchors = hits.map(h => h.contextWindow?.anchor ?? evidenceParts(h)[0])
  if (anchors.some((p, i) => !p.text.trim() || p.text.length > 8192 || p.truncatedStart || p.truncatedEnd
    || p.chunkId !== hits[i].chunkId || p.index !== hits[i].index || p.text !== hits[i].text
    || p.textStart !== 0 || p.textEnd !== p.text.length || /[|｜]|\x60{3}|~~~/u.test(p.text)
    || p.sourceSpans?.some(s => ['code', 'equation', 'table'].includes(s.blockType)))) return
  const features = coverageFeatures(query, hits)
  if (features.some(d => !d.sentences.length || d.sentences.length >= 64)) return
  const strength = features.map(doc => priority(models.source, doc.features))
  const [a, b, ...tail] = features.map(d => d.features)
  const confidence = priority(pairModel, [...a, ...b, ...a.map((_, i) => Math.max(0, ...tail.map(d => d[i])))])
  // A graph score is an ordering signal, not a calibrated probability.
  // Compare peers only within the same ordered page.
  const ordered = graph && hits[0].score > hits.at(-1)!.score && hits.every((h, i) =>
    Number.isFinite(h.score) && h.score >= 0 && h.score <= 1 && (!i || hits[i - 1].score >= h.score))
  const relative = hits.map(h => ordered ? h.score / Math.max(0.1, hits[1].score) : 0)
  const dominant = ordered && hits[1].score >= 0.5 && (relative[2] ?? 0) < 0.08
  const paired = dominant || confidence >= 0.6 || (confidence >= 0.3
    && strength[0] + strength[1] >= 1.4 && strength.slice(2).every(p => p < 0.5))
  const focused = paired && (relative[2] ?? 0) < (limit < 192 ? 0.85 : 0.35) && (relative[3] ?? 0) < 0.2
  const prior = paired && limit < 384 ? pairPassages(query, hits) : undefined
  const named = features[0].anchor && features[1].anchor
  return features.map((doc, i) => {
    // Preserve the leaders. Graph ordering also gives the next vertices a
    // chance to contribute when a lead sentence never names its successor.
    const floor = i < 2 ? (focused ? 1 : 0.8) : 0.85 * relative[i]
    const old = new Map(prior?.[i]?.ranked.map(r => [r.start, 1 / (1 + Math.exp(-r.margin))]))
    const hint = graph ? sourceFocus(hits[i], anchors[i]) : undefined
    const sentences = doc.sentences.map(({ start, end, x }) => {
      const score = priority(models.sentence, x)
      const baseline = old.get(start)
      const mix = named ? 0.7 : 0.4
      const weight = baseline === undefined ? score : limit < 192 ? score * mix + baseline * (1 - mix)
        : baseline + (1 - baseline) * score * 0.75
      const located = hint && hint.start >= start && hint.end <= end
      return { start, end, weight: located ? weight + 0.85 * (1 - weight) : weight }
    })
      .sort((a, b) => b.weight - a.weight)
    return { hit: hits[i], rank: i + 1, anchor: anchors[i], weight: Math.max(floor, strength[i]), sentences, focused, continuation: doc.continuation }
  })
}

function quote(source: Source, ranges: Range[], clipped = false): Quote {
  const { hit, rank, anchor } = source
  const groups: Range[] = []
  for (const { start, end } of [...ranges].sort((a, b) => a.start - b.start)) {
    const prev = groups.at(-1)
    if (prev && !anchor.text.slice(prev.end, start).trim()) prev.end = end
    else groups.push({ start, end })
  }
  const excerpts = groups.map(({ start, end }) => renderRange(anchor, start, end, anchor).excerpt)
  const body = excerpts.map(p => sourceSpanLabel(p.sourceSpans)
    + (clipped && p.textStart > source.sentences[0].start ? '…' : '')
    + p.text.trim() + (clipped && p.textEnd < source.sentences[0].end ? '…' : '')).join(' … ')
  return { hit, rank, title: '', body, excerpts }
}

function terms(text: string) {
  return new Set(queryWords(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? []))
}

/** Only used when even one sentence per high-priority source does not fit.
 * Keep the original word boundaries and contiguous offsets. Never omit a
 * negation or exception from the selected sentence to save a few tokens. */
function shorten(source: Source, query: string, selected: Source[], target: number) {
  const lead = source.sentences[0]
  const text = source.anchor.text.slice(lead.start, lead.end)
  const words = [...text.matchAll(/\S+/gu)]
  if (words.length < 6 || words.length > 256) return
  const keys = terms(query)
  const own = terms(source.hit.documentTitle)
  const bridges = terms(selected.filter(d => d !== source).map(d => d.hit.documentTitle).join(' '))
  const weights = [0]
  const hint = sourceFocus(source.hit, source.anchor)
  let lo = words.length, hi = -1
  for (const [i, m] of words.entries()) {
    const token = m[0]
    const position = lead.start + m.index
    if ((hint && position < hint.end && position + token.length > hint.start)
      || /\b(?:no|not|never|without|except|unless|only|neither|nor)\b|n['’]t\b/iu.test(token)) {
      lo = Math.min(lo, i)
      hi = i
    }
    let score = /\d/u.test(token) ? 1 : /\p{Lu}/u.test(token) ? 0.4 : 0
    for (const word of terms(token)) {
      if (bridges.has(word)) score += 3
      else if (own.has(word)) score += 1.35
      else if (keys.has(word)) score += 2
    }
    weights.push(weights[i] + score)
  }
  let left = 5, right = Math.min(64, words.length - 1)
  let best: Quote | undefined
  while (left <= right) {
    const width = (left + right) >>> 1
    let high = -1, first = -1
    for (let i = 0; i + width <= words.length; i++) {
      if (i > lo || i + width <= hi) continue
      // Starting in the middle of a range can turn its end into an
      // apparent start date. Prefer keeping the original subject in view.
      if (i && /^(?:[-–—]|to)$/u.test(words[i - 1][0])) continue
      const score = weights[i + width] - weights[i] + (i === 0 ? 2 : 0) + (i + width === words.length ? 0.5 : 0)
      if (score > high) { high = score; first = i }
    }
    if (first < 0) { left = width + 1; continue }
    const start = first === 0 ? lead.start : lead.start + words[first].index
    const end = first + width === words.length ? lead.end : lead.start + words[first + width].index
    const item = quote(source, [{ start, end }], true)
    const raw = item.excerpts[0].text.trim()
    if (raw.length < 16 || raw === source.hit.documentTitle || !/[\p{L}]{2}/u.test(raw)) {
      left = width + 1
    } else if (displayTokens(item.body) <= target) {
      best = item
      left = width + 1
    } else right = width - 1
  }
  return best
}

/** tryDisplay measures the complete reply, including all provenance, the
 * warning and continuation. Local token counts only guide proposals. */
export function allocatePassages(
  query: string, hits: SearchHit[], graph: boolean, limit: number,
  tryDisplay: (items: Quote[]) => number, charge: (item: Quote) => number, overhead: number,
) {
  const docs = candidates(query, hits, graph, limit)
  if (!docs) return false
  const certain = limit >= 384 ? 0 : docs[0].focused ? 0.6 : limit < 192 ? 0.4 : 0.08
  const selected = docs.filter((d, i) => i < 2 || (d.weight >= certain
    && (limit >= 384 || i < 3 || d.weight >= docs[i - 1].weight * 0.22)))
  const original = new Map(docs.map(d => [d, quote(d, [d.sentences[0]])]))
  let shown = new Map<Source, Quote>()
  let spare = -1
  const costs = new Map<Quote, number>()
  const cost = (item: Quote) => {
    if (!costs.has(item)) costs.set(item, charge(item))
    return costs.get(item)!
  }
  // Do not sacrifice a highly ranked sentence for a speculative next source.
  while (selected.length >= 2) {
    const proposed = new Map(selected.map(d => [d, original.get(d)!]))
    let room = limit - overhead
    for (const item of proposed.values()) room -= cost(item)
    if (room >= 0) { shown = proposed; spare = room; break }
    // In tight windows, break near-ties by the cost of an intact lead.
    const rest = selected.slice(2)
    const floor = Math.min(...rest.map(d => d.weight))
    const weakest = limit < 192
      ? rest.filter(d => d.weight <= floor + 0.08)
        .sort((a, b) => cost(original.get(b)!) - cost(original.get(a)!) || a.weight - b.weight || b.rank - a.rank)[0]
      : rest.sort((a, b) => a.weight - b.weight || b.rank - a.rank)[0]
    const protect = weakest && weakest.weight < 0.4
    if (!protect || limit >= 192) {
      const eligible = protect ? selected.slice(2) : selected
      const sizes = eligible.map(d => ({ d, n: displayTokens(original.get(d)!.body) })).sort((a, b) => b.n - a.n)
      for (const { d, n } of sizes) {
        if (n <= 8) break
        const target = Math.max(protect ? 12 : 9, n + room)
        const alternative = d.sentences.slice(1, 3).find(s => s.weight >= d.sentences[0].weight * 0.6
          && displayTokens(quote(d, [s]).body) <= target)
        const replacement = alternative ? quote(d, [alternative]) : shorten(d, query, selected, target)
        if (!replacement || cost(replacement) >= cost(original.get(d)!)) continue
        proposed.set(d, replacement)
        room += cost(original.get(d)!) - cost(replacement)
        if (room >= 0) break
      }
      // With more than two sources, require at least one intact lead.
      // Also require the retained fractions to add up to two leads.
      let intact = false, retained = 0
      for (const [d, q] of proposed) {
        const lead = original.get(d)!
        if (q === lead) intact = true
        retained += Math.min(1, q.excerpts[0].text.trim().length / lead.excerpts[0].text.trim().length)
      }
      if (room >= 0 && (selected.length <= 2 || (intact && retained >= 2))) {
        shown = proposed
        spare = room
        break
      }
    }
    if (!weakest) return false
    selected.splice(selected.indexOf(weakest), 1)
  }
  // Restore omitted context and compare the next whole sentence against a
  // distinct source. Never replace the visible words with a different quote.
  const extra = docs.flatMap(d => d.sentences.slice(0, 7).map((s, k) => ({
    d, k, value: d.weight * (k === 0 ? (d.focused && limit < 384 ? 0 : 1) * (1 + s.weight) : s.weight),
  }))).sort((a, b) => b.value - a.value)
  const ranges = new Map<Source, Range[]>()
  for (const d of selected) if (shown.get(d) === original.get(d)) ranges.set(d, [d.sentences[0]])
  const changes: { d: Source; current?: Quote }[] = []
  const entire = new Set<Source>()
  if (limit >= 384) {
    const strong = selected.filter(d => d.weight >= 0.2 && d.sentences.length > 1)
    const proposals = strong.map(d => ({ d, item: quote(d, [{ start: 0, end: d.anchor.text.length }]) }))
    const extra = proposals.reduce((n, { d, item }) => n + cost(item) - cost(shown.get(d)!), 0)
    if (extra <= spare) {
      for (const { d, item } of proposals) {
        changes.push({ d, current: shown.get(d) })
        shown.set(d, item)
        entire.add(d)
      }
      spare -= extra
    }
  }
  let trials = 0
  for (const { d, k } of extra) {
    if (trials >= 18 || spare < 4) break
    if (entire.has(d)) continue
    if (k === 0 ? ranges.has(d) : !ranges.has(d)) continue
    if (!shown.has(d) && ((limit < 384 && d.weight < 0.02 && !d.continuation) || spare < 20)) continue
    const more = [...(ranges.get(d) ?? []), d.sentences[k]]
    const item = k ? quote(d, more) : original.get(d)!
    const current = shown.get(d)
    if (current && !current.excerpts.every(p => item.excerpts.some(e => e.textStart <= p.textStart && e.textEnd >= p.textEnd))) continue
    trials++
    const delta = cost(item) - (current ? cost(current) : 0)
    if (delta > spare) continue
    changes.push({ d, current })
    ranges.set(d, more)
    shown.set(d, item)
    spare -= delta
  }
  // Tokenization across line boundaries can change the sum. Commit only
  // if the joined display fits, undoing optional expansions as necessary.
  while (tryDisplay([...shown.values()].sort((a, b) => a.rank - b.rank)) < 0) {
    const last = changes.pop()
    if (!last) return false
    if (last.current) shown.set(last.d, last.current)
    else shown.delete(last.d)
  }
  return true
}
