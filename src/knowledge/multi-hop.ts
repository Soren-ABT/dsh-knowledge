import { containsStrictIdentifier, extractStrictIdentifiers } from './identifier.js'
import { compileLexicalQuery, queryWords } from './lexical-query.js'
import { throwIfAborted } from './net.js'
import { passageFocus } from './passage-focus.js'
import type { RetrievalDocumentFilter } from './chunkdb.js'
import type { DocumentCatalog } from './document-catalog.js'
import type { DocumentCheck } from './search-context.js'
import type { SearchHit, SearchRequest, SearchResult } from './types.js'

export interface MultiHopOptions {
  readonly topK: number
  /** Use the second local probe for a verified continuation when present. */
  readonly adaptive?: boolean
  /** Resolved live metadata may prioritize, never authorize, a local probe. */
  readonly metadata?: {
    readonly catalog: DocumentCatalog
    readonly filter?: RetrievalDocumentFilter
    readonly check?: DocumentCheck
  }
  readonly scope: readonly string[]
  readonly groupByDocument?: boolean
  readonly filter?: SearchRequest['filter']
  readonly signal?: AbortSignal
  readonly deadlineAt?: number
  /** A single lexical pass using the original resolved filter and live scope. */
  readonly lexical: (request: SearchRequest, execution: {
    rerank: 'skip'; signal?: AbortSignal; deadlineAt?: number
  }) => Promise<SearchResult>
  /** Recheck the original anchors too, since a lexical scan can yield. */
  readonly refresh: (hits: readonly SearchHit[]) => SearchHit[]
}

type Hop = NonNullable<SearchHit['hop']>
interface TitleHint {
  docId: string
  title: string
  label: string
  revision?: string
}
interface Bridge {
  via: SearchHit
  kind: Hop['kind']
  focus: string
  priority: number
  missing: string[]
  target?: TitleHint
}

const MAX_PROBES = 2
const PROBE_SIZE = 10
const TITLE_LIMIT = 256
const priority = { identifier: 14, quote: 13, name: 11, terms: 4 }

function check({ signal, deadlineAt }: MultiHopOptions) {
  throwIfAborted(signal)
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new DOMException('knowledge search deadline exceeded', 'TimeoutError')
  }
}

// The anchor owns the citation. Never attribute a neighbour's words to it.
function body(hit: SearchHit): string {
  return (hit.contextWindow?.anchor.text ?? hit.text).slice(0, 4096)
}

// A crop through the middle of a longer code does not create a new code.
function withBoundaries(hit: SearchHit): string {
  const start = hit.contextWindow?.anchor.textStart ?? 0
  return hit.text.slice(Math.max(0, start - 2), start + body(hit).length + 2)
}

function matches(text: string, { kind, focus }: Pick<Bridge, 'kind' | 'focus'>): boolean {
  if (kind === 'identifier' || /^[a-z0-9]|[a-z0-9]$/iu.test(focus)) {
    return containsStrictIdentifier(text, { value: focus, kind: 'compound' })
  }
  return text.includes(focus)
}

// An English substring cannot establish that the second hop answers a
// missing question term. Keep substring matching for unsegmented Han text.
function topicMatcher(lower: string) {
  const words = new Set(lower.match(/[a-z0-9_]+/gu))
  return (term: string) => /^[a-z0-9_]+$/u.test(term) ? words.has(term) : lower.includes(term)
}

/** A bounded, per-library tie breaker for ambiguous names. Never use this
 * as a source of probe text. Only literal text in an anchor can be sent to
 * the lexical lane, which reapplies the original resolved filters. */
function titleHints(baseId: string, options: MultiHopOptions) {
  const titles = new Map<string, TitleHint>()
  const metadata = options.adaptive && options.metadata
  if (!metadata || !options.scope.includes(baseId)) return titles
  const { catalog, filter, check } = metadata
  if ((filter?.docIds?.length ?? 0) > TITLE_LIMIT || (filter?.excludeDocIds?.length ?? 0) > TITLE_LIMIT) return titles
  if (!filter?.docIds && catalog.summary(baseId).documentCount > TITLE_LIMIT) return titles
  const docs = filter?.docIds ? catalog.select(baseId, new Set(filter.docIds)) : catalog.list(baseId)
  const excluded = new Set(filter?.excludeDocIds)
  const duplicate = new Set<string>()
  for (const doc of docs) {
    if (doc.baseId !== baseId || !doc.chunkCount || doc.incomplete || doc.embeddingProgress || excluded.has(doc.id)
      || (check && !check(doc)) || (options.filter?.docIds && !options.filter.docIds.includes(doc.id))
      || options.filter?.excludeDocIds?.includes(doc.id)) continue
    const title = doc.title.trim()
    if (title.length > 128 || /[\r\n]/u.test(title)) continue
    // Catalogs often prefix a title with a project or organization name.
    const label = title.split(/\s+[·|–—-]\s+|[:：｜]/u,1)[0].trim()
    for (const value of new Set([title,label])) {
      if (value.length < 3 || !/\p{L}/u.test(value)) continue
      const key = value.toLowerCase()
      if (titles.has(key)) duplicate.add(key)
      titles.set(key,{docId:doc.id,title:doc.title,label:value,revision:doc.processing?.revision})
    }
  }
  for (const key of duplicate) titles.delete(key)
  return titles
}

/** A list of titles can become stale while a lexical query yields. Confirm
 * identity and revision again for each source that participates in a link. */
function activeSource(hit: SearchHit, options: MultiHopOptions): boolean {
  const meta = options.adaptive && options.metadata
  if (!meta) return true
  if ((meta.filter?.docIds && !meta.filter.docIds.includes(hit.docId))
    || meta.filter?.excludeDocIds?.includes(hit.docId)) return false
  const [doc] = meta.catalog.select(hit.baseId,new Set([hit.docId]))
  return !!doc && doc.baseId === hit.baseId && doc.title === hit.documentTitle && doc.chunkCount > 0
    && !doc.incomplete && !doc.embeddingProgress && (!meta.check || meta.check(doc))
    && (!doc.processing || doc.processing.revision === hit.processingRevision)
}

// Low-confidence fallback. Only consider adjacent novel content words.
// Rarity is local to this bounded page, never estimated from another library.
let segmenter: Intl.Segmenter | undefined
function* pairs(text: string, query: string, others: string[]) {
  segmenter ??= new Intl.Segmenter('zh', { granularity: 'word' })
  let previous: Intl.SegmentData | undefined
  for (const part of segmenter.segment(text)) {
    if (!part.isWordLike) continue
    const word = part.segment.toLowerCase()
    if (!/^(?:\p{Script=Han}{2,12}|[a-z]{4,28})$/u.test(word)
      || query.includes(word) || others.some(source => source.includes(word))) {
      previous = undefined
      continue
    }
    if (previous && previous.segment.toLowerCase() !== word
      && /^\s*$/u.test(text.slice(previous.index + previous.segment.length, part.index))
      && queryWords([previous.segment, part.segment]).length === 2) {
      yield text.slice(previous.index, part.index + part.segment.length)
    }
    previous = part
  }
}

function bridges(query: string, seeds: SearchHit[], options: MultiHopOptions): Bridge[] {
  const original = query.toLowerCase()
  const { match, pairs: han } = compileLexicalQuery(original)
  const topics = [...new Set([...match, ...han].filter(word => /\p{L}/u.test(word)))]
  const sources = seeds.map(hit => body(hit).toLowerCase())
  const candidates: Bridge[] = []
  const byBase = new Map<string, Map<string,TitleHint>>()
  const firstCoverage = seeds.length ? topics.filter(topicMatcher(sources[0])).length : 0
  for (const [rank, via] of seeds.entries()) {
    const present = topicMatcher(sources[rank])
    const missing = topics.filter(word => !present(word))
    // Do not let a label buried in a weak tail hit displace better
    // first-pass results, especially when a library contains many names.
    if (options.adaptive && rank > 0 && topics.length-missing.length < Math.max(2,firstCoverage/2)) continue
    const hints = byBase.get(via.baseId) ?? titleHints(via.baseId,options)
    byBase.set(via.baseId,hints)
    const text = body(via)
    const location = passageFocus(text, query)
    const framed = withBoundaries(via)
    const others = sources.filter((_, i) => i !== rank && seeds[i].baseId === via.baseId)
    const offer = (focus: string, kind: Hop['kind']) => {
      const key = focus.toLowerCase()
      if (focus.length < 2 || focus.length > 128 || original.includes(key) || !/[\p{L}\p{N}]/u.test(focus)) return
      if (kind === 'identifier' && !containsStrictIdentifier(framed, { value: focus, kind: 'compound' })) return
      const offset = text.indexOf(focus)
      const distance = location ? Math.max(0, offset - location.end, location.start - offset - focus.length) : 0
      const common = others.filter(other => other.includes(key)).length
      const boundary = kind === 'terms' && /^(?:$|[。.!?，,；;：:])/u.test(text.slice(offset + focus.length).trimStart())
      const target = hints.get(key)
      if (target?.docId === via.docId) return
      const weight = priority[kind] + Number(boundary) + Number(!!target)*6
        - rank * 2 - Math.min(5, distance / 64) - common
      candidates.push({ via, kind, focus, priority: weight, missing, target })
    }
    const before = candidates.length
    for (const id of extractStrictIdentifiers(text)) {
      // Exclude dates, decimal quantities, and numeric fragments of larger keys.
      if (/^\d+[.:/-]/u.test(id.value) || /^\d+[a-z]{1,3}$/iu.test(id.value)) continue
      offer(id.value, 'identifier')
    }
    for (const [code] of text.matchAll(/(?<![\w-])[A-Z]{2,12}(?:-[A-Z]{2,12}){1,3}(?![\w-])/gu)) offer(code, 'identifier')
    const quoted = /["'“‘「『《«`]([\p{L}\p{M}\p{N} ._:/-]{2,128})["'”’」』》»`]/gu
    for (const [, value] of text.matchAll(quoted)) offer(value.trim(), 'quote')
    // An English proper name can be embedded in Han prose without spaces.
    const names = /(?<![\p{Script=Latin}\p{N}_])\p{Lu}[\p{Script=Latin}'’-]{1,30}(?: +(?:of +|de +|and +)?\p{Lu}[\p{Script=Latin}'’-]{1,30}){1,4}(?![\p{Script=Latin}\p{N}_])/gu
    for (const [name] of text.matchAll(names)) {
      const first = queryWords(name.split(/ +/u))[0]
      const value = name.slice(name.indexOf(first))
      if (value.includes(' ')) offer(value, 'name')
    }
    for (const [name] of text.matchAll(/(?<!\w)(?:[A-Z][a-z]{2,24}){2,5}(?!\w)/gu)) offer(name, 'name')
    for (const {label:title} of hints.values()) {
      const offset = text.indexOf(title)
      if (via.documentTitle.includes(title) || offset < 0) continue
      if (title.length < 5 && !/\p{Script=Han}/u.test(title)) continue
      if (containsStrictIdentifier(framed,{value:title,kind:'compound'})) offer(text.slice(offset,offset+title.length),'name')
    }
    if (before === candidates.length && missing.length && missing.length < topics.length) {
      for (const phrase of pairs(text, original, others)) offer(phrase, 'terms')
    }
  }
  const chosen: Bridge[] = []
  for (const candidate of candidates.sort((a, b) => b.priority - a.priority)) {
    if (chosen.some(other => candidate.via.baseId === other.via.baseId
      && (matches(other.focus, candidate) || matches(candidate.focus, other)))) continue
    chosen.push(candidate)
    if (chosen.length === MAX_PROBES) break
  }
  return chosen
}

/** Require the literal bridge on both sides. Ordinary word pairs also
 * need independent evidence of a previously unanswered query aspect. */
function strength(hit: SearchHit, bridge: Bridge): number {
  const text = body(hit)
  const title = hit.documentTitle + '\n' + (hit.heading ?? '')
  const named = matches(title, bridge)
  // A known destination outranks incidental mentions, even when another
  // source repeats more of the question. Never follow a replaced title.
  const target = bridge.target
  if (target && (!named || hit.docId !== target.docId || hit.documentTitle !== target.title
    || (target.revision !== undefined && hit.processingRevision !== target.revision))) return -1
  if (!text.trim() || body(bridge.via).includes(text)) return -1
  if (!named && !(matches(text, bridge) && matches(withBoundaries(hit), bridge))) return -1
  // A further named reference must land on the referenced title, not a
  // different document that merely happens to mention the same name.
  if (bridge.via.hop && bridge.kind !== 'identifier' && !named) return -1
  const extra = bridge.missing.filter(topicMatcher(text.toLowerCase())).length
  if (bridge.kind === 'terms' && !extra) return -1
  return extra * 2 + Number(named)
}

function validParent(anchor: SearchHit, bridge: Bridge) {
  const via = bridge.via
  return via.baseId === anchor.baseId && via.docId === anchor.docId && via.chunkId === anchor.chunkId
    && via.hop?.viaChunkId === anchor.hop?.viaChunkId && via.hop?.focus === anchor.hop?.focus
    && (!anchor.hop || matches(anchor.documentTitle + '\n' + (anchor.heading ?? ''),anchor.hop))
    && body(anchor).includes(bridge.focus) && matches(withBoundaries(anchor), bridge)
}

/** Use the last probe slot only when both the parent and intermediate
 * document are still visible and the first link resolved to a named
 * destination. A second explicit child of the root retains precedence. */
function continuation(query: string, first: Bridge, child: SearchHit, second: Bridge | undefined,
  options: MultiHopOptions, allowed: (hit: SearchHit) => boolean) {
  if (first.kind === 'terms' || (second?.via === first.via
    && (second.target || second.kind === 'identifier' || (!first.target && second.kind === 'quote')))) return
  const live = options.refresh([first.via, child]).filter(allowed)
  check(options)
  const parent = live.find(h => validParent(h, first))
  const middle = live.find(h => h.chunkId === child.chunkId && h.docId === child.docId
    && h.baseId === child.baseId && h.hop?.viaChunkId === first.via.chunkId && h.hop?.focus === first.focus)
  if (!parent || !middle || strength(middle, first) < 0
    || !matches(middle.documentTitle + '\n' + (middle.heading ?? ''), first)) return
  const ancestor = parent.documentTitle + '\n' + (parent.heading ?? '') + '\n' + body(parent)
  return bridges(query, [middle],options).find(next => next.kind !== 'terms' && validParent(middle, next)
    && !matches(ancestor, next) && !matches(first.focus, next) && !matches(next.focus, first))
}

/** Up to two scoped local probes. Scores from different
 * retrieval passes are never compared or substituted for each other. */
export async function expandMultiHop(first: SearchResult, options: MultiHopOptions): Promise<SearchResult> {
  check(options)
  const { topK, scope, filter, groupByDocument, signal, deadlineAt } = options
  const allowed = (hit: SearchHit) => scope.includes(hit.baseId)
    && (!filter?.docIds || filter.docIds.includes(hit.docId)) && !filter?.excludeDocIds?.includes(hit.docId)
  const initial = first.hits.filter(allowed).slice(0, topK)
  const available = (hit: SearchHit) => allowed(hit) && activeSource(hit,options)
  const seeds = initial.slice(0, Math.min(4, Math.max(0, topK - 1))).filter(hit=>activeSource(hit,options))
  const probes = bridges(first.query,seeds,options)
  check(options)
  if (!probes.length) return initial.length === first.hits.length ? first : { ...first, hits: initial }

  const proposed: SearchHit[] = []
  for (const [index,bridge] of probes.entries()) {
    check(options)
    const { baseId, chunkId } = bridge.via
    const result = await options.lexical({
      query: bridge.focus, baseId, baseIds: [baseId], mode: 'lexical', mmr: false, filter, topK: PROBE_SIZE,
    }, { rerank: 'skip', signal, deadlineAt })
    check(options)
    const hop: Hop = { viaChunkId: chunkId, kind: bridge.kind, focus: bridge.focus, scoreKind: 'lexical_relevance' }
    // A probe can also promote an existing tail hit, with its own verified
    // lexical score and context. Never move a previous winner behind it.
    const root = bridge.via.hop?.viaChunkId ?? chunkId
    const earlier = initial.slice(0, initial.findIndex(h => h.chunkId === root && h.baseId === baseId) + 1)
    const best = result.hits.slice(0, PROBE_SIZE)
      .filter(hit => hit.baseId === baseId && hit.chunkId !== chunkId && available(hit)
        && !earlier.some(h => h.chunkId === hit.chunkId || (groupByDocument && h.docId === hit.docId))
        && (!groupByDocument || hit.docId !== bridge.via.docId))
      .map(hit => ({ hit, strength: strength(hit, bridge) }))
      .filter(item => item.strength >= 0)
      .sort((a, b) => b.strength - a.strength)[0]?.hit
    if (best) {
      const child = { ...best, hop }
      proposed.push(child)
      if (options.adaptive && index === 0 && topK >= earlier.length + 2) {
        const next = continuation(first.query,bridge,child,probes[1],options,available)
        if (next) probes[1] = next
      }
    }
    if (proposed.length >= topK - 1) break
    check(options)
  }

  const live = options.refresh([...initial, ...proposed]).filter(hit=>hit.hop ? available(hit) : allowed(hit))
  check(options)
  const hits: SearchHit[] = []
  // A link can only follow its verified parent. Keep the original first
  // result, even after a second query returns much larger lexical scores.
  const add = (anchor: SearchHit, depth: number) => {
    if (hits.length >= topK || hits.some(old => old.chunkId === anchor.chunkId
      || (groupByDocument && old.docId === anchor.docId))) return
    hits.push(anchor)
    if (depth === MAX_PROBES || hits.length >= topK || !activeSource(anchor,options)) return
    for (const hit of live) {
      if (hit.hop?.viaChunkId !== anchor.chunkId || hit.baseId !== anchor.baseId) continue
      const bridge = probes.find(p => p.focus === hit.hop?.focus && validParent(anchor,p))
      if (bridge && strength(hit, bridge) >= 0) add(hit,depth+1)
    }
  }
  for (const anchor of live) if (!anchor.hop) add(anchor,0)
  return { ...first, hits }
}
