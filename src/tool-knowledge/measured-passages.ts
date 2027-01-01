import { serializeExcerpt } from '../knowledge/context-protocol.js'
import { containsStrictIdentifier, identifierOffsets, type StrictIdentifier } from '../knowledge/identifier.js'
import { passageIdentifiers } from '../knowledge/passage-focus.js'
import { sourceSpanLabel } from '../knowledge/source-spans.js'
import type { ContextChunkExcerpt, SearchHit, SearchResult } from '../knowledge/types.js'
import { displayQuery, evidenceParts, renderRange, scorer, selectPassages } from './evidence-passages.js'
import { linkedEvidence, linkedIdentifier } from './linked-evidence.js'
import { pairPassages } from './pair-passages.js'
import { allocatePassages } from './passage-allocation.js'
import { companionScore, complementarySource, titleTargets } from './passage-links.js'
import { sentenceEnds } from './passage-features.js'
import { shortCitation } from './short-citation.js'
import type { VisibleSources } from './visible-sources.js'
import { displayTokens } from './token-budget.js'

type Hop = NonNullable<SearchHit['hop']>

function strict({ kind, focus }: Hop) {
  return kind === 'identifier' || /^[a-z0-9]|[a-z0-9]$/iu.test(focus)
}

export function visibleLink(text: string, hop: Hop) {
  return !!hop.focus.trim() && (strict(hop)
    ? containsStrictIdentifier(text, { value: hop.focus, kind: 'compound' }) : text.includes(hop.focus))
}

/** Check the exact cited interval. A window ending at AX-12 in AX-123
 * must not acquire a new identifier boundary just because it was cut. */
export function proves(hit: SearchHit, excerpts: ContextChunkExcerpt[], hop: Hop) {
  return excerpts.some(p => {
    if (p.chunkId !== hit.chunkId || !visibleLink(p.text, hop)) return false
    if (hit.text.slice(p.textStart, p.textEnd) !== p.text) return false
    if (!strict(hop)) return true
    return inRange(hit, p, { value: hop.focus, kind: 'compound' })
  })
}

function inRange(hit: SearchHit, p: ContextChunkExcerpt, id: StrictIdentifier) {
  const lo = Math.max(0, p.textStart - 2)
  const framed = hit.text.slice(lo, p.textEnd + 2)
  for (const start of identifierOffsets(framed, id)) {
    if (lo + start >= p.textStart && lo + start + id.value.length <= p.textEnd) return true
  }
  return false
}

export function bridgeLabel(hit: SearchHit, hop: Hop, safe: (value: string) => string) {
  for (const field of ['documentTitle', 'heading'] as const) {
    const value = hit[field]
    if (!value || !visibleLink(value, hop)) continue
    const at = strict(hop) ? identifierOffsets(value, { value: hop.focus, kind: 'compound' }).next().value
      : value.indexOf(hop.focus)
    if (at === undefined) continue
    const text = value.slice(at, at + hop.focus.length)
    if (text === safe(text)) return field + ' match=' + text
  }
}

interface Line {
  hit: SearchHit
  rank: number
  parent?: number
  title: string
  excerpts: ContextChunkExcerpt[]
  body: string
  full?: boolean
}

export function validReference(hit: SearchHit, safe: (value: string) => string) {
  const revision = hit.processingRevision ?? hit.sourceSpans?.[0]?.revision
  return !!hit.docId && safe(hit.docId) === hit.docId && (!revision || safe(revision) === revision)
    && Number.isSafeInteger(hit.index) && hit.index >= 0
}

type Format = 'full' | 'newline' | 'citation' | 'minimal'

function label({ hit, rank, parent, title, full }: Line, format: Format) {
  // Full labels keep document ID and revision verbatim. With a short
  // label the complete chunk UUID replaces the pair of lookup fields.
  const anchor = full ? 'chunkId=' + hit.chunkId + '; chunkIndex=' : 'anchorIndex='
  const revision = hit.processingRevision ?? hit.sourceSpans?.[0]?.revision
  const position = rank + (parent ? ' via ' + parent : '')
  if (format === 'citation' || format === 'minimal') {
    if (format === 'minimal' && title === 'documentTitle match=' + hit.documentTitle) title = 'title=' + hit.documentTitle
    return '[' + position + ' ' + shortCitation(hit.chunkId) + '] '
      + (revision ? '[revision=' + revision + '] ' : '') + (title ? '[' + title + '] ' : '')
  }
  const ref = position + ' docId=' + hit.docId + ' ' + anchor + hit.index
    + (revision ? ' revision=' + revision : '') + (title ? ' ' + title : '')
  return format === 'newline' ? ref + '\n' : '[' + ref + '] '
}

/** Give a remaining seat to a ranked source referring to one new, visible
 * code. This only changes the order of excerpts, never assigns a hop. */
function referenced(line: Line, remaining: SearchHit[], query: string) {
  for (const part of line.excerpts) {
    if (part.chunkId !== line.hit.chunkId) continue
    // Exclude the incoming key before looking for a distinct outgoing
    // code. A compound key would otherwise mask a short code in the row.
    const text = line.hit.hop ? part.text.replaceAll(line.hit.hop.focus, ' ') : part.text
    for (const id of passageIdentifiers(text)) {
      if (id.kind !== 'compound' || !/[a-z]/i.test(id.value) || !/\d/.test(id.value)
        || containsStrictIdentifier(query, id) || !inRange(line.hit, part, id)) continue
      const matches = remaining.filter(hit => !hit.hop && hit.baseId === line.hit.baseId && hit.docId !== line.hit.docId
        && containsStrictIdentifier(hit.contextWindow?.anchor.text ?? hit.text, id) && containsStrictIdentifier(hit.text, id))
      if (matches.length === 1) return { hit: matches[0], id }
    }
  }
}

/** A proper name or quotation may point to a source outside the first
 * pair. Keep the actual name in the visible excerpt or title. Do not
 * infer a citation relationship from the name. */
function namedSource(query: string, hits: SearchHit[]) {
  const names = /[“《「"]([^”》」"\n]{3,64})[”》」"]|(?<=\p{Ll} )(\p{Lu}[\p{L}’'-]{2,30}(?: +\p{Lu}[\p{L}’'-]{2,30}){0,3})(?!\p{L})/gu
  for (const match of query.matchAll(names)) {
    const name = match[1] ?? match[2]
    const test = (text: string) => match[1] ? text.includes(name)
      : containsStrictIdentifier(text, { value: name, kind: 'compound' })
    const sources = hits.filter(h => test(h.documentTitle) || test(h.contextWindow?.anchor.text ?? h.text))
    if (sources.length === 1 && !sources[0].hop && sources[0] !== hits[0]) return { hit: sources[0], test }
  }
}

/** Match a complete tab name or one language of a bilingual tab. A word
 * shared by several longer names is not enough to pick a sheet. */
function namesTab(query: string, heading: string) {
  const bilingual = /^(\p{Script=Han}{2,})\s+([a-z][a-z -]{1,48})$/iu.exec(heading)
  return (bilingual ? bilingual.slice(1) : [heading]).some(name =>
    name.length >= 2 && containsStrictIdentifier(query, { kind: 'compound', value: name }))
}

/** Keep an explicitly requested tab's row instead of another occurrence of
 * the same key. Return the original one-based rank, never reorder the hits.
 * Plain TSV and the parser's bounded long-table format are both supported. */
export function oneWorksheet(hits: readonly SearchHit[], query: string): number | undefined {
  const first = hits[0]
  if (!first?.processingRevision || !first.heading || !/\.xlsx$/i.test(first.documentTitle) || hits.length < 2) return
  const keys = passageIdentifiers(query)
  if (keys.length !== 1 || keys[0].kind !== 'compound') return
  const key = keys[0].value.toLowerCase()
  let requested: string | undefined, rank: number | undefined, other = false
  for (const [index, hit] of hits.entries()) {
    if (hit.baseId !== first.baseId || hit.docId !== first.docId || hit.processingRevision !== first.processingRevision
      || !hit.heading || hit.text.length > 8192 || hit.semanticFocus !== undefined) return
    const named = hit.heading.toLowerCase() !== key && namesTab(query, hit.heading)
    if (named) {
      if (requested && requested !== hit.heading) return
      requested = hit.heading
    }
    const rows = hit.text.split('\n')
    const markdown = /^---(?:\|---){2,15}$/.test(rows[1] ?? '')
    const delimiter = markdown ? '|' : '\t'
    const columns = rows[0].split(delimiter).length
    if (columns < 3 || (markdown && rows[1].split('|').length !== columns)) continue
    for (const row of rows.slice(markdown ? 2 : 1)) {
      const fields = row.split(delimiter)
      if (fields.length !== columns || fields[0].trim().toLowerCase() !== key) continue
      if (!named) other = true
      else if (rank !== undefined) return
      else rank = index + 1
    }
  }
  return other ? rank : undefined
}

/** Pack complete source sentences first, then put spare space back into
 * context and citations. All decisions charge the whole joined reply. */
export function measuredPassages(
  result: SearchResult, limit: number, warning: string, multiple: boolean,
  safe: (value: string) => string, extras?: readonly string[],
  sources?: VisibleSources, selectedRank?: number,
): string | undefined {
  const hits = selectedRank === undefined ? result.hits.slice(0, 8) : result.hits.slice(selectedRank - 1, selectedRank)
  const lines: Line[] = []
  const emit = (text: string) => {
    if (sources) for (const line of lines) sources.add(line.hit, line.rank, line.excerpts, line.body)
    return text
  }
  const unique = new Set(result.hits.map(h => h.chunkId)).size === result.hits.length
  let format: Format = 'full'
  const shortened = () => format === 'citation' || format === 'minimal'
  const compactable = () => !shortened() && unique && lines.every(l => shortCitation(l.hit.chunkId))
  const render = () => warning + lines.map(line => label(line, format) + line.body).join('\n')
    + (format === 'citation' ? '\nknowledge_get_document(documentId=@…)'
      : format === 'full' ? '\n[More: knowledge_get_document]' : '\nknowledge_get_document')
  function fit() {
    const original = format
    let remaining = limit - displayTokens(render())
    if (remaining < 0 && remaining >= -16 && format === 'full' && lines.length > 1) {
      format = 'newline'
      remaining = limit - displayTokens(render())
    }
    // Use shorter reversible anchors only to make room for actual evidence.
    // Keep every line in the same format, even if a legacy hit has no UUID.
    if (remaining < 0 && compactable()) {
      format = 'citation'
      remaining = limit - displayTokens(render())
    }
    if (remaining < 0 && remaining >= -8 && format === 'citation') {
      format = 'minimal'
      remaining = limit - displayTokens(render())
    }
    if (remaining < 0) format = original
    return remaining
  }
  let spare = limit
  const hasLinks = hits.some(h => h.hop)
  const ranked = result.graphRanked || result.pairRanked
  if (ranked && !hasLinks && unique && hits.every(h => validReference(h, safe))) {
    const minimum = hits.every(h => shortCitation(h.chunkId)) ? 'minimal' : 'full'
    const tail = minimum === 'minimal' ? 'knowledge_get_document' : '[More: knowledge_get_document]'
    const packed = allocatePassages(result.query, hits, !!result.graphRanked, limit, items => {
      if (shortened() && !items.every(l => shortCitation(l.hit.chunkId))) return -1
      const old = lines.splice(0, lines.length, ...items)
      const remaining = fit()
      if (remaining < 0) lines.splice(0, lines.length, ...old)
      else spare = remaining
      return remaining
    }, line => displayTokens(label(line, minimum) + line.body + '\n'), displayTokens(warning + tail))
    if (packed) {
      // Batch optional metadata. Charging labels separately is only a
      // proposal. Verify the whole result before keeping any changes.
      const original = render()
      let changed = false
      const suggest = (i: number, next: Line) => {
        const cost = displayTokens(label(next, format)) - displayTokens(label(lines[i], format))
        if (cost > spare) return
        lines[i] = next
        changed = true
        spare -= cost
      }
      for (const [i, line] of lines.entries()) {
        if (!spare) break
        const title = safe(line.hit.documentTitle)
        if (title && !line.body.includes(title)) suggest(i, { ...line, title })
      }
      if (!shortened()) for (const [i, line] of lines.entries()) {
        if (!spare) break
        const id = line.hit.chunkId
        if (id && safe(id) === id) suggest(i, { ...line, full: true })
      }
      if (!changed) return emit(original)
      const upgraded = render()
      return emit(displayTokens(upgraded) <= limit ? upgraded : original)
    }
  }
  // Larger windows previously used the ordinary renderer for ranked prose.
  // Preserve that fallback for identifiers, tables and partial anchors.
  if (ranked && !hasLinks && limit >= 384) return
  const parents = new Set(hits.flatMap(h => h.hop ? [h.hop.viaChunkId] : []))
  const first = hits[0]
  const sourceOf = new Map<SearchHit, Line>()
  const titles = new Map(hits.map(h => [h, titleTargets(h, hits, result.query)]))
  const visible = first.contextWindow?.anchor.text ?? first.text
  const link = linkedIdentifier(result.query, first, visible, hits)
  const linked = link?.hit ?? linkedEvidence(result.query, first, visible, hits)
  const named = !ranked && !multiple ? namedSource(result.query, hits) : undefined
  const child = hits.some(h => h.hop?.viaChunkId === first.chunkId)
  const complement = !linked && !child && !named && !ranked && !multiple && hits.length > 1
    && !passageIdentifiers(result.query).length ? complementarySource(result.query, hits) : undefined
  const target = linked ?? complement?.hit
  const related = multiple || child
    || !!target || ranked
  const same = hits[1]?.docId === first.docId && evidenceParts(first).some(p => p.chunkId === hits[1].chunkId)
  let seats = limit >= 480 ? 4 : multiple || (hasLinks && !child && limit >= 192) ? 3
    : related || named || (!same && limit >= 160) ? 2 : 1
  const literal = scorer(result.query)
  const refs = new Map<SearchHit, StrictIdentifier>()

  function select(hit: SearchHit, budget: number, brief: boolean): Line | undefined {
    if (!validReference(hit, safe)) return
    const { hop } = hit
    const parent = hop && lines.find(l => l.hit.chunkId === hop.viaChunkId && l.hit.baseId === hit.baseId)
    if (hop && (!parent || !proves(parent.hit, parent.excerpts, hop))) return
    const parts = evidenceParts(hit)
    const anchor = hit.contextWindow?.anchor ?? parts[0]
    const children = hits.flatMap(h => h.baseId === hit.baseId && h.hop?.viaChunkId === hit.chunkId ? [h.hop] : [])
    const bridges = hop && (!bridgeLabel(hit, hop, safe) || visibleLink(anchor.text, hop)) ? [hop, ...children] : children
    const id = refs.get(hit)
    const focus = bridges.map(b => b.focus).join(' ') || id?.value || (hit === target ? link?.key : undefined)
    const query = focus ? focus + ' ' + result.query : displayQuery(hit, result.query, extras)
    const links = bridges.map(b => (text: string) => visibleLink(text, b))
    if (id) links.push(text => containsStrictIdentifier(text, id))
    if (named?.hit === hit && !links.length && named.test(anchor.text)) links.push(named.test)
    // Neighbours cannot establish a hop. Delay scanning them until there
    // is space for context around the cited sentence.
    const search = brief && links.some(test => test(anchor.text)) ? [anchor] : parts
    const previous = parent || sourceOf.get(hit)
    const companion = previous && companionScore(result.query, previous.excerpts, hop?.focus ?? hit.documentTitle)
    const title = titles.get(hit)!
    const joins = hit === first ? complement?.left : hit === complement?.hit ? complement.right : undefined
    const bonus = (body: string) => {
      const next = title(body)
      const matches = next && !children.length ? literal(body).score : 0
      // Do not let an incidental shared word take the first slot away
      // from a direct answer, even if the cited work has a second link.
      const continuation = next && (previous || matches) ? (matches >= 2 && parents.has(next.chunkId) ? 10 : 7) : 0
      return continuation + (companion ? companion(body) + 0.01 : 0) + (body === joins ? 7 : 0)
    }
    const full = brief ? '' : parts.map(p => serializeExcerpt(p, p === anchor)).join('\n\n')
    const fits = !!full && displayTokens(full) <= budget
    // When there is room for context, preserve the literal excerpt and
    // use semantic focus only if there is no lexical anchor to extract.
    const literalFirst = result.semanticRoute === 'focus' && hit.semanticFocus !== undefined
      && (limit >= 192 || (!links.length && !!hit.semanticChunkId && hit.semanticChunkId !== hit.chunkId))
    const passages = fits ? undefined
      : (literalFirst ? selectPassages(search, anchor, query, budget, undefined, undefined, { brief, links, bonus }) : undefined)
        ?? selectPassages(search, anchor, query, budget, hit.semanticFocus, hit.semanticChunkId, { brief, links, bonus })
    let body: string
    let excerpts: ContextChunkExcerpt[]
    if (fits) {
      body = full
      excerpts = parts
    } else if (passages) {
      excerpts = passages.map(p => p.excerpt)
      body = passages.map(({ excerpt: p, rendered }) =>
        brief && passages.length === 1
          ? (p.chunkId === hit.chunkId ? '' : '[chunkIndex=' + p.index + '] ') + sourceSpanLabel(p.sourceSpans) + p.text.trim()
          : rendered).join('\n\n')
    } else {
      body = sourceSpanLabel(anchor.sourceSpans) + anchor.text
      excerpts = [anchor]
    }
    let metadata = ''
    if (hop && !proves(hit, excerpts, hop)) {
      const source = bridgeLabel(hit, hop, safe)
      if (!source) return
      metadata = source
    }
    if (named?.hit === hit && !excerpts.some(p => named.test(p.text)) && named.test(hit.documentTitle)) {
      metadata = safe(hit.documentTitle)
    }
    if (!excerpts.some(p => p.text.trim())) return
    return { hit, rank: selectedRank ?? hits.indexOf(hit) + 1, parent: parent?.rank, title: metadata, excerpts, body }
  }

  // A jointly ranked pair has no designated parent. Reserve one complete
  // sentence per source before adding any context, including a third hit.
  const pair = ranked && !hasLinks && hits.slice(0, 2).every(h => validReference(h, safe))
    ? pairPassages(result.query, hits) : undefined
  if (pair) {
    const chosen = [[0], [0]]
    lines.push(...pair.map((p, i) => ({ hit: hits[i], rank: i + 1, title: '', ...p.quote(chosen[i]) })))
    spare = fit()
    if (spare < 0) {
      lines.length = 0
      spare = limit
    } else {
      const more = pair.flatMap(({ ranked }, i) => ranked.slice(1, 7).map(({ margin }, k) => ({ margin, i, index: k + 1 })))
        .sort((a, b) => b.margin - a.margin)
      for (const { i, index } of more) {
        if (spare < 4 && shortened()) break
        const old = lines[i]
        const next = [...chosen[i], index]
        lines[i] = { ...old, ...pair[i].quote(next) }
        const remaining = fit()
        if (remaining >= 0) {
          chosen[i] = next
          spare = remaining
        } else lines[i] = old
      }
      for (const [i, line] of lines.entries()) {
        const title = safe(line.hit.documentTitle)
        if (title && !line.body.includes(title)) replace(i, { ...line, title })
      }
      upgrade()
      return emit(render())
    }
  }

  // A lower-ranked detour should not crowd out the direct result when
  // neither endpoint covers any actual question term.
  const match = hasLinks && scorer(result.query)
  const preferred = hits.filter((h, i) => {
    if (h === target) return true
    if (i >= seats || !parents.has(h.chunkId)) return false
    return i < 2 || (match && hits.some(other => (h === other || h.chunkId === other.hop?.viaChunkId)
      && match(other.contextWindow?.anchor.text ?? other.text).score))
  })
  if (named) preferred.unshift(named.hit)
  const order = [...new Set([first, ...preferred.flatMap(p => [p, ...hits.filter(h => h.hop?.viaChunkId === p.chunkId)]), ...hits])]
  // Full labels can fill the budget even when their shorter lossless
  // equivalents would leave room for another complete quotation.
  while (order.length && lines.length < seats && (spare >= 12 || compactable())) {
    const hit = order.shift()!
    const line = select(hit, limit, true)
    if (line && !lines.some(l => l.hit.docId === hit.docId && l.hit.baseId === hit.baseId
      && l.hit.processingRevision === hit.processingRevision && !hit.hop && l.body === line.body)) {
      lines.push(line)
      const remaining = shortened() && !shortCitation(hit.chunkId) ? -1 : fit()
      if (remaining < 0) lines.pop()
      else {
        spare = remaining
        const match = titles.get(hit)!
        const mentioned = line.excerpts.map(p => match(p.text)).find(h => h && order.includes(h))
        if (mentioned) {
          sourceOf.set(mentioned, line)
          order.unshift(...order.splice(order.indexOf(mentioned), 1))
          seats = Math.max(seats, Math.min(3, lines.length + 1))
        }
        // A child can also be the parent of a second explicit link. Only
        // its own visible anchor may open another slot.
        for (const next of order.slice().reverse()) {
          if (next.hop?.viaChunkId !== hit.chunkId || next.baseId !== hit.baseId
            || !proves(hit, line.excerpts, next.hop)) continue
          if (named && order.includes(named.hit) && !literal(hit.text).score) continue
          order.unshift(...order.splice(order.indexOf(next), 1))
          seats = Math.max(seats, Math.min(3, lines.length + order.filter(h => h.hop?.viaChunkId === hit.chunkId).length))
        }
        const ref = order.length && !parents.has(hit.chunkId) && (spare >= 12 || compactable()) && referenced(line, order, result.query)
        if (ref) {
          refs.set(ref.hit, ref.id)
          order.unshift(...order.splice(order.indexOf(ref.hit), 1))
          seats = 3
        }
      }
    }
    // Keep the winning result. If it requires cropping one long sentence
    // or a code block, leave that to the normal window renderer.
    if (!lines.length) return
  }
  function replace(i: number, next: Line, allowShorter = false) {
    const current = lines[i]
    lines[i] = next
    const remaining = allowShorter ? fit() : limit - displayTokens(render())
    if (remaining < 0) lines[i] = current
    else spare = remaining
    return remaining >= 0
  }
  // Once a chain is visible, favour the original chunk IDs over unrelated
  // neighbouring sentences. For prose the surrounding explanation can be
  // essential to understanding the first match, so allocate that first.
  function upgrade() {
    if (shortened()) return
    for (const [i, line] of lines.entries()) {
      const chunkId = line.hit.chunkId
      if (!chunkId || !spare || safe(chunkId) !== chunkId) continue
      if (spare < 40 && displayTokens(chunkId) > spare + 2) continue
      replace(i, { ...line, full: true })
    }
  }
  const chain = lines.length > 1 && lines.slice(1).every(l => l.parent || refs.has(l.hit))
  if (chain && !lines.every(l => shortCitation(l.hit.chunkId))) upgrade()
  // Definitions, exceptions and the conclusion of a sentence pair are
  // often immediately adjacent to the best locator and share no keywords.
  // Try the surrounding paragraph before scattered secondary word matches.
  for (const [i, line] of lines.entries()) {
    if (line.excerpts.length !== 1 || (spare < 4 && shortened())) continue
    if (!lines.some(l => l.parent === 1 || sourceOf.get(l.hit)?.rank === 1)) continue
    if (!line.parent && !lines.some(l => l.parent === line.rank) && !sourceOf.has(line.hit)) continue
    const selected = line.excerpts[0]
    const part = evidenceParts(line.hit).find(p => p.chunkId === selected.chunkId)
    if (!part || part.text.length > 8192 || /[|｜]|\x60{3}|~~~/u.test(part.text)
      || part.sourceSpans?.some(s => ['code', 'equation', 'table'].includes(s.blockType))) continue
    const lo = selected.textStart - part.textStart, hi = selected.textEnd - part.textStart
    if (lo === 0 && hi === part.text.length) continue
    const prefix = part.chunkId === line.hit.chunkId ? '' : '[chunkIndex=' + part.index + '] '
    const grow = (start: number, end: number) => {
      const p = renderRange(part, start, end, part).excerpt
      const body = prefix + sourceSpanLabel(p.sourceSpans) + p.text.trim()
      return replace(i, { ...line, body, excerpts: [p] }, true)
    }
    const room = spare + (shortened() ? 0 : 24 * lines.length)
    // Skip a costly complete-tokenization attempt for obviously oversized
    // windows. The decision to admit a candidate is always exact.
    if (part.text.length - selected.text.length <= room * 5 && grow(0, part.text.length)) continue
    const ends = [0, ...sentenceEnds(part.text)]
    const after = ends.find(n => n > hi)
    const before = ends[ends.findIndex(n => n >= lo) - 1]
    if (after && before !== undefined && after - before - hi + lo <= room * 5 && grow(before, after)) continue
    if (after && after - hi <= room * 5 && grow(lo, after)) continue
    if (before !== undefined && lo - before <= room * 5) grow(before, hi)
  }
  const expansions = [...lines.entries()].sort(([, a], [, b]) => Number(b.hit === named?.hit) - Number(a.hit === named?.hit))
  for (const [i, line] of expansions) {
    if (spare < 5) break
    if (!line.hit.contextWindow && !line.hit.heading && line.excerpts.length === 1
      && line.excerpts[0].text === line.hit.text) continue
    const budget = displayTokens(line.body) + spare
    const expanded = select(line.hit, budget, false)
    if (!expanded || !line.excerpts.every(p => expanded.excerpts.some(e =>
      p.chunkId === e.chunkId && p.textStart >= e.textStart && p.textEnd <= e.textEnd))) continue
    replace(i, { ...expanded, full: line.full })
  }
  upgrade()
  for (const [i, line] of lines.entries()) {
    if (!spare || line.title) continue
    const title = safe(line.hit.documentTitle)
    if (!title || (spare < 24 && displayTokens(title) > spare + 2)) continue
    replace(i, { ...line, title })
  }
  return emit(render())
}
