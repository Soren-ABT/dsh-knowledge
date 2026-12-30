import { displayTokens } from './token-budget.js'
import { serializeExcerpt } from '../knowledge/context-protocol.js'
import { containsStrictIdentifier } from '../knowledge/identifier.js'
import { passageIdentifiers } from '../knowledge/passage-focus.js'
import { compileLexicalQuery } from '../knowledge/lexical-query.js'
import { sliceSourceSpans } from '../knowledge/source-spans.js'
import type { ContextChunkExcerpt, SearchHit } from '../knowledge/types.js'

export function evidenceParts(hit: SearchHit): ContextChunkExcerpt[] {
  const window = hit.contextWindow
  return window ? [...window.before, window.anchor, ...window.after] : [{
    chunkId: hit.chunkId, index: hit.index, text: hit.text, sourceSpans: hit.sourceSpans,
    textStart: 0, textEnd: hit.text.length, truncatedStart: false, truncatedEnd: false,
  }]
}

interface Sentence {
  part: ContextChunkExcerpt
  body: string
  start: number
  end: number
  terms: string[]
  score: number
  links?: number[]
}

export interface Passage {
  excerpt: ContextChunkExcerpt
  rendered: string
}

/** Score body text only, never generated IDs, page numbers or titles. Keep
 * original offsets even when Unicode case folding changes string length. */
export function scorer(query: string) {
  const ids = passageIdentifiers(query)
  const { match, short, pairs } = compileLexicalQuery(query)
  const terms = [...new Set([...pairs, ...match, ...short]
    .filter(term => term.length >= 2 && !ids.some(id => id.value.toLowerCase() === term.toLowerCase()
      || (/^\d+$/.test(term) && id.value.includes(term))))
    .map(term => term.toLowerCase()))].slice(0, 48)
  return (body: string) => {
    const lower = body.toLowerCase()
    const words = new Set(lower.match(/[a-z0-9_]+/g))
    // Limit variants to whole alphabetic words. A product code, file name
    // or a substring such as "lease" in "release" is not an inflection.
    for (const word of [...words]) {
      const stem = word.match(/^([a-z]{3,})(?:able|ing|ed|s)$/)?.[1]
      if (stem) words.add(stem)
    }
    const matches = terms.filter(term => /^[a-z0-9_]+$/.test(term) ? words.has(term) : lower.includes(term))
    const keys = ids.filter(id => containsStrictIdentifier(body, id))
    return {
      terms: [...matches, ...keys.map(id => id.value)],
      score: matches.length + keys.length * (terms.length + 1),
    }
  }
}

/** The fused result exposes the original query even for a translation-only
 * match. Prefer the original when it has body evidence. Never match titles,
 * generated metadata or a different hit when choosing the fallback. */
export function displayQuery(hit: SearchHit, primary: string, extras?: readonly string[]): string {
  if (!extras?.length) return primary
  const text = hit.contextWindow?.anchor.text ?? hit.text
  if (scorer(primary)(text).score) return primary
  const seen = new Set([primary.trim().toLowerCase()])
  for (const raw of extras) {
    const variant = raw.trim()
    if (!variant || seen.has(variant.toLowerCase())) continue
    if (scorer(variant)(text).score) return variant
    seen.add(variant.toLowerCase())
    if (seen.size === 4) break
  }
  return primary
}

export function renderRange(
  part: ContextChunkExcerpt, start: number, end: number, anchor: ContextChunkExcerpt | undefined,
  continuation = false,
): Passage {
  const excerpt = {
    ...part, text: part.text.slice(start, end),
    textStart: part.textStart + start, textEnd: part.textStart + end,
    truncatedStart: part.truncatedStart || start > 0,
    truncatedEnd: part.truncatedEnd || end < part.text.length,
    sourceSpans: sliceSourceSpans(part.sourceSpans, start, end),
  }
  // Ellipses are output punctuation, never part of the quoted offsets.
  const rendered = serializeExcerpt({
    ...excerpt,
    text: (excerpt.truncatedStart ? '…' : '') + excerpt.text + (excerpt.truncatedEnd ? '…' : ''),
  }, part === anchor && !continuation)
  const prefix = anchor && part !== anchor && !continuation ? `[chunkIndex=${part.index}] ` : ''
  return { excerpt, rendered: prefix + rendered }
}

/** Keep table values attached to the original column headings. Consider
 * only complete rectangular Markdown tables with a genuine separator.
 * A column name alone cannot identify a row. */
function tablePassages(
  parts: ContextChunkExcerpt[], anchor: ContextChunkExcerpt | undefined,
  score: ReturnType<typeof scorer>, budget: number,
): { weight: number; passages: Passage[] } | undefined {
  let best: { weight: number; passages: Passage[] } | undefined
  for (const part of parts) {
    // Keep blank lines: two otherwise identical tables may differ only in
    // column units. Consume each recognized table once, stopping before the
    // next header, separator or paragraph.
    const lines = [...part.text.matchAll(/^([^\r\n]+)/gm)]
    const cells = (line: string) => line.trim().replace(/^[|｜]|[|｜]$/gu, '').split(/[|｜]/u)
    const divider = (row: string[]) => row.length >= 2 && row.every(c => /^:?-{3,}:?$/.test(c.trim()))
    const adjacent = (i: number) => {
      const prev = lines[i - 1]
      return /^\r?\n$/.test(part.text.slice(prev.index + prev[0].length, lines[i].index))
    }
    for (let i = 1; i + 1 < lines.length; i++) {
      const rule = cells(lines[i][0])
      if (!divider(rule) || !adjacent(i)) continue
      const head = lines[i - 1]
      const columns = cells(head[0])
      if (columns.length !== rule.length || divider(columns) || head[0].includes('\\|')) continue
      const rows: Omit<Sentence, 'part' | 'body'>[] = []
      for (let j = i + 1; j < lines.length && adjacent(j); j++) {
        const row = lines[j]
        const fields = cells(row[0])
        if (fields.length !== rule.length || divider(fields) || row[0].includes('\\|')) break
        if (j + 1 < lines.length && adjacent(j + 1) && divider(cells(lines[j + 1][0]))) break
        if (j === lines.length - 1 && part.truncatedEnd && !/[|｜]\s*$/u.test(row[0])) break
        rows.push({ ...score(row[0]), start: row.index, end: row.index + row[0].length })
      }
      const ruleLine = lines[i]
      i += rows.length
      if (!rows.length) continue
      const common = new Set(rows[0].terms.filter(term => rows.length > 1 && rows.every(r => r.terms.includes(term))))
      const ranked = rows.filter(r => r.terms.some(t => !common.has(t))).sort((a, b) => b.score - a.score)
      if (!ranked.length) continue
      const weight = ranked[0].score + score(head[0]).score
      if (best && weight <= best.weight) continue
      const header = renderRange(part, head.index, ruleLine.index + ruleLine[0].length, anchor)
      const selected = []
      let remaining = budget - displayTokens(header.rendered)
      for (const row of ranked.slice(0, 5)) {
        const passage = renderRange(part, row.start, row.end, anchor, true)
        const cost = displayTokens('\n\n' + passage.rendered)
        if (cost > remaining) break
        remaining -= cost
        selected.push(passage)
      }
      if (selected.length) best = { weight, passages: [header, ...selected.sort((a, b) => a.excerpt.textStart - b.excerpt.textStart)] }
    }
  }
  return best
}

/** Select a small set of verbatim sentences, giving new query terms priority
 * over repeated mentions. Adjacent selections coalesce in source order.
 * Fallback is the caller's normal query-centred crop, including for code,
 * unrecognized tables and semantic-only matches where lexical pruning would be unsafe. */
export function selectPassages(
  parts: ContextChunkExcerpt[], anchor: ContextChunkExcerpt | undefined, query: string, budget: number,
  semanticFocus?: number,
  semanticChunkId = anchor?.chunkId,
  priority?: { brief: boolean; links: Array<(text: string) => boolean>; bonus?: (body: string) => number },
): Passage[] | undefined {
  if (budget < 8 || !query.trim()) return
  const score = scorer(query)
  // Bound work even for legacy inputs outside the normal 768-token window.
  if (parts.some(p => p.text.length > 16_384 || /^[ \t]*(?:\x60{3}|~~~)/mu.test(p.text)
    || p.sourceSpans?.some(s => s.blockType === 'code' || s.blockType === 'equation'))) return
  const hasTable = parts.some(p => /[|｜]/u.test(p.text) || p.sourceSpans?.some(s => s.blockType === 'table'))
  const table = hasTable ? tablePassages(parts, anchor, score, budget) : undefined
  const sentences: Sentence[] = []
  for (const part of parts) {
    if (part.sourceSpans?.some(s => s.blockType === 'table') && !/[|｜]/u.test(part.text)) continue
    let start = 0
    function append(end: number) {
      const body = part.text.slice(start, end).trim()
      if (body) {
        const match = score(body)
        if (priority?.bonus) match.score += priority.bonus(body)
        if (part.chunkId === semanticChunkId && semanticFocus !== undefined && semanticFocus >= part.textStart + start
          && semanticFocus < part.textStart + end) match.score += 6
        // Keep the sentence proving a link ahead of incidental topic overlap.
        // Only a visible anchor can supply the link, never a neighbour.
        const links = part === anchor ? priority?.links.flatMap((test, i) => test(body) ? [i] : []) : undefined
        sentences.push({ part, start, end, body, links, ...match })
      }
      start = end
    }
    // Do not split a row into orphan values. A paragraph outside the table
    // can still carry a more specific exception than its generic price.
    const boundaries = hasTable ? /^[^\n\r]*[|｜][^\n\r]*|[。！？]+[”’」』]*|[.?!](?=\s|$)|\r?\n+/gmu
      : /[。！？]+[”’」』]*|[.?!](?=\s|$)|\r?\n+/gu
    for (const boundary of part.text.matchAll(boundaries)) {
      if (hasTable && /[|｜]/u.test(boundary[0])) {
        start = boundary.index + boundary[0].length
        continue
      }
      append(boundary.index + boundary[0].length)
      if (sentences.length > 384) return table?.passages
    }
    append(part.text.length)
  }
  if (sentences.length < 2 && !hasTable && !priority) return
  const selected = new Set<number>()
  const covered = new Set<string>()
  const linked = new Set<number>()
  const repeats = new Set<string>()
  let passages: Passage[] = []
  function include(index: number) {
    const chosen = sentences[index]
    if (!chosen || selected.has(index)) return false
    const body = chosen.body
    if (repeats.has(body)) return false
    const ranges: Array<Pick<Sentence, 'part' | 'start' | 'end'>> = []
    for (const i of [...selected, index].sort((a, b) => a - b)) {
      const { part, start, end } = sentences[i]
      const prev = ranges.at(-1)
      if (prev?.part === part && !part.text.slice(prev.end, start).trim()) prev.end = end
      else ranges.push({ part, start, end })
    }
    const next = ranges.map(({ part, start, end }) => renderRange(part, start, end, anchor))
    // A brief allocation for one plain sentence is charged by the caller
    // after joining it to the actual label. Its compact rendering can omit
    // the window marker and heading, so counting the long form here both
    // repeats work and may reject a perfectly valid short quotation.
    if ((!priority?.brief || hasTable || priority.links.length > 1)
      && displayTokens(next.map(p => p.rendered).join('\n\n')) > budget) return false
    passages = next
    selected.add(index)
    repeats.add(body)
    for (const term of chosen.terms) covered.add(term)
    for (const id of chosen.links ?? []) linked.add(id)
    return true
  }
  // A small fixed number of passes bounds the cost even for punctuation-heavy
  // input. Keep repeated subjects with different facts, e.g. old/new values.
  for (let pass = 0; pass < 5; pass++) {
    let best = -1
    let high = 0
    let needed = 0
    for (let i = 0; i < sentences.length; i++) {
      const s = sentences[i]
      if (selected.has(i) || repeats.has(s.body)) continue
      const links = s.links?.filter(id => !linked.has(id)).length ?? 0
      if (!links && (!s.score || (priority?.brief && pass))) continue
      const gain = s.score + 2 * s.terms.filter(t => !covered.has(t)).length + (s.part === anchor ? 0.25 : 0)
      if (links > needed || (links === needed && gain > high)) { best = i; high = gain; needed = links }
    }
    // Once two sentences are selected, prefer their immediate context to
    // more isolated occurrences of one already-covered word. New terms,
    // full identifiers and multi-term matches remain eligible.
    if (best < 0 || (!needed && pass >= 2 && high < 2)) break
    if (!include(best)) {
      if (!selected.size) return table?.passages
      sentences[best].score = 0
      sentences[best].links = undefined
    }
    if (priority?.brief && linked.size >= priority.links.length) break
  }
  if (!selected.size) return table?.passages
  if (table) {
    const both = [...table.passages, ...passages]
    if (displayTokens(both.map(p => p.rendered).join('\n\n')) <= budget) {
      const order = new Map(parts.map((p, i) => [p.chunkId, i]))
      return both.sort(({ excerpt: a }, { excerpt: b }) =>
        order.get(a.chunkId)! - order.get(b.chunkId)! || a.textStart - b.textStart)
    }
    const strongest = Math.max(...[...selected].map(i => sentences[i].score))
    return strongest >= table.weight ? passages : table.passages
  }
  if (priority?.brief) return passages
  // A definition, restriction or actual answer may be just beside a locator.
  for (const i of [...selected]) {
    include(i + 1)
    include(i - 1)
  }
  return passages
}
