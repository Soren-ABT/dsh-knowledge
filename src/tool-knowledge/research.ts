import type { SessionUser } from '../knowledge/auth/session.js'
import type { KnowledgeService } from '../knowledge/index.js'
import { foldCitationWhitespace } from '../../shared/quantity-boundaries.mjs'
import { withExcerpt } from '../knowledge/citations.js'
import { citationCells, locateCitationText } from '../knowledge/citation-text.js'
import { untilAbort } from '../knowledge/shared-work.js'
import { ensureWellFormed, snapSliceEnd } from '../knowledge/text-safety.js'
import type { SearchHit } from '../knowledge/types.js'
import { citationOf, clipRange } from './render.js'
import type { ResearchCheckpoint } from './research-checkpoint.js'

export interface ResearchFinding {
  claim: string
  source: string
  baseId: string
  documentId: string
  chunkId: string
  quote: string
  citation: string
}

export type ResearchStep = {
  placement?: 'indexer' | 'harness'
  kind: 'plan' | 'search' | 'read' | 'verify' | 'review' | 'retry'
  request: string
  response: string
  passages: Array<{ title: string; text: string; href?: string }>
}

export interface ResearchReport {
  usageRecorded?: boolean
  timeline?: ResearchStep[]
  elapsedMs?: number
  status: 'complete' | 'partial' | 'unavailable'
  answer?: string
  plan: string[]
  steps: string[]
  findings: ResearchFinding[]
  gaps: string[]
}

interface Source {
  id: string
  hit: SearchHit
  current: () => boolean
  stamp?: string
  excerpt: string
  ranges: Array<{ start: number; end: number }>
}

export interface ResearchTurn {
  question: string
  plan: string[]
  history: string[]
  evidence: Array<{ source: string; title: string; index: number; text: string }>
  remaining: number
  searchesRemaining?: number
  feedback?: string
}

export class ResearchOutputLimit extends Error {}

export type Decide = (turn: ResearchTurn, signal: AbortSignal) => Promise<{ name: string; args: unknown } | undefined>

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) return undefined
  return ensureWellFormed(value.trim())
}

function strings(value: unknown, max: number): string[] | undefined {
  if (!Array.isArray(value) || value.length > max) return undefined
  const entries = value.map(v => text(v, 320))
  return entries.every(v => v !== undefined) ? entries : undefined
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function shortTitle(title: string): string {
  return title.slice(0, snapSliceEnd(title, 120))
}

function quoteRange(service: KnowledgeService, hit: SearchHit, quote: string) {
  let fileName: string
  try {
    fileName = service.getDocumentHeader?.(hit.docId)?.fileName ?? hit.documentTitle
  } catch {
    // The evidence may have been removed since retrieval.
    return undefined
  }
  const text = citationCells(hit.text, fileName)
  const target = citationCells(quote, fileName)
  const range = locateCitationText(text, text, () => [], target)
  if (!range || foldCitationWhitespace(text.slice(range.start, range.end)) !== foldCitationWhitespace(target)) return undefined
  return range
}

function finding(value: unknown, sources: Map<string, Source>, service: KnowledgeService): ResearchFinding | undefined {
  if (!object(value)) return undefined
  const claim = text(value.claim, 600)
  const proposed = text(value.quote, 600)
  const source = sources.get(text(value.source, 12) ?? '')
  if (!claim || !proposed || !source) return undefined
  // PDF lines wrap mid-sentence. Match only whitespace differences, keeping
  // separate numeric rows distinct. Always return the actual stored text.
  const { hit } = source
  const range = quoteRange(service, hit, proposed)
  if (!range || range.end - range.start > 600) return undefined
  const quote = hit.text.slice(range.start, range.end)
  if (!source.ranges.some(r => r.start <= range.start && range.end <= r.end)) return undefined
  const citation = service.citationFor(hit)
  return { claim, source: source.id, baseId: hit.baseId, documentId: hit.docId, chunkId: hit.chunkId,
    quote, citation: citation
      ? '[' + citation.label + '](' + withExcerpt(citation.href, range) + ')\n' + quote.split('\n').map(line => '> ' + line).join('\n')
      : citationOf({ ...hit, text: quote }) }
}

/** Validate the model's request before asking for approval. Recheck at
 * execution as permissions and selected libraries can change while waiting. */
export function researchRequest(service: KnowledgeService, input: { question: string; baseIds?: string[]; maxSteps?: number; reader?: SessionUser }) {
  const question = text(input.question, 2000)
  if (!question) throw new Error('Research requires a question of 1 to 2,000 characters.')
  const limit = input.maxSteps ?? 16
  if (!Number.isInteger(limit) || limit < 3 || limit > 16) throw new Error('maxSteps must be an integer from 3 to 16.')
  const scope = () => !service.isEnabled() ? [] : service.resolveInvocationScope(input.baseIds).enabled.map(b => b.id)
    .filter(id => input.reader ? service.baseEligibleForReaderTools(id) : service.baseVisibleToService(id)).sort()
  const bases = scope()
  return { question, limit, scope, bases }
}

/** Native adaptation of the RAGFlow DeepResearcher retrieval cycle (see docs/architecture.md).
 * Model decisions combine the sufficiency check and the next set of subqueries.
 * One bounded investigation. No profile-global scratchpad or durable copy of retrieved text.
 * The model chooses queries and reads. Only the service supplies IDs and source links. */
export async function runResearch(service: KnowledgeService, input: {
  question: string; baseIds?: string[]; maxSteps?: number; agentId?: string; signal: AbortSignal
  placement?: 'indexer' | 'harness'
  reader?: SessionUser
  checkpoint?: { deadline: number; state?: ResearchCheckpoint; save(state: ResearchCheckpoint): void }
  retainDeliveryCheck?: (check: () => Promise<void>) => void
  progress?: (preview: string, step?: ResearchStep) => void
  presence?: { decide<T>(signal: AbortSignal, call: (active: AbortSignal) => Promise<T>): Promise<T> }
}, decide?: Decide): Promise<ResearchReport> {
  const { question, limit, scope, bases } = researchRequest(service, input)
  const lifetime = AbortSignal.any([input.signal, service.serviceSignal])
  lifetime.throwIfAborted()
  const resume = input.checkpoint?.state
  const budget = input.checkpoint ? Math.max(0, input.checkpoint.deadline - Date.now()) : 300_000
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(Math.min(300_000, budget))])
  if (budget <= 0 || (resume && resume.step > limit)) throw new Error('Research deadline expired.')
  const steps = [...(resume?.steps ?? [])]
  const plan = [...(resume?.plan ?? [])]
  const sources = new Map<string, Source>()
  const seen = new Set(resume?.seen ?? [])
  const passage = (source: Source, verifiedQuote?: string) => {
    const excerpt = verifiedQuote ?? source.excerpt
    const { hit } = source
    const path = service.citationPathFor(hit)
    const range = path && verifiedQuote ? quoteRange(service, hit, excerpt) : undefined
    const href = path && range ? withExcerpt(path, range) : path
    return { title: shortTitle(hit.documentTitle), text: excerpt, ...(href && { href }) }
  }
  const log = (kind: ResearchStep['kind'], request: string, response: string, passages: ResearchStep['passages'] = []) => {
    input.progress?.(response || request, { kind, request, response, passages, ...(input.placement && { placement: input.placement }) })
  }
  const stopped = (reason: string): ResearchReport => ({
    status: sources.size ? 'partial' : 'unavailable', plan, steps, findings: [], gaps: [reason],
  })
  if (!bases.length) return stopped('No selected knowledge base is available to this chat.')
  if (!decide) return stopped('No chat model is available. Continue with the standard knowledge tools.')
  const search = input.reader ? service.searchAuthorized.bind(service, input.reader) : service.search.bind(service)
  const visible = (id: string) => input.reader !== undefined || service.documentVisibleToService(id)
  const check = () => {
    lifetime.throwIfAborted()
    const omitted = service.omittedFor(input.agentId)
    if (!service.isEnabled() || JSON.stringify(scope()) !== JSON.stringify(bases) ||
      [...sources.values()].some(s => !s.current() || omitted.has(s.hit.chunkId) || !visible(s.hit.docId))) {
      throw new Error('Research stopped because the selected sources or their access changed. Start a new search.')
    }
  }
  const recheck = async () => {
    check()
    if (input.reader && sources.size) {
      const ids = [...new Set([...sources.values()].map(source => source.hit.docId))]
      const allowed = await service.filterDocumentIds(input.reader, ids, signal, true)
      if (!ids.every(id => allowed.has(id))) throw new Error('Research source access changed.')
      check()
    }
  }
  input.retainDeliveryCheck?.(recheck)
  if (resume?.sources.length) {
    if (!input.reader) throw new Error('Reader authorization is required to resume research.')
    const ids = [...new Set(resume.sources.map(source => source.documentId))]
    const allowed = await service.filterDocumentIds(input.reader, ids, signal, true)
    for (const source of resume.sources) {
      if (!allowed.has(source.documentId) || service.researchEvidenceStamp(source.documentId) !== source.stamp) {
        throw new Error('Research source access changed.')
      }
      const doc = service.getDocumentHeader(source.documentId)
      const chunk = service.chunkAtIndex(doc.id, source.index)
      if (!chunk || chunk.id !== source.chunkId || !bases.includes(chunk.baseId) || sources.has(source.id)
        || source.ranges.some(range => range.start >= range.end || range.end > chunk.text.length)) {
        throw new Error('Research evidence changed.')
      }
      sources.set(source.id, {
        id: source.id, hit: { ...chunk, chunkId: chunk.id, documentTitle: doc.title, score: 0 },
        current: service.documentReadGuard(doc.id), stamp: source.stamp, excerpt: source.excerpt, ranges: source.ranges,
      })
    }
  }
  const add = (hit: SearchHit, current: () => boolean, focus: string, expand: boolean) => {
    if (!bases.includes(hit.baseId) || !current() || !visible(hit.docId) ||
      service.omittedFor(input.agentId).has(hit.chunkId)) return
    const existing = [...sources.values()].find(s => s.hit.chunkId === hit.chunkId)
    const id = existing?.id ?? 'S' + (sources.size + 1)
    // Early results on a scanned page often mention the query in a header
    // and give the actual condition much further down. Keep more of these
    // pages, with a smaller budget for the long tail of follow-up hits.
    const crop = clipRange(hit.text, focus, expand ? 1200 : sources.size < 12 ? 650 : 320)
    const ranges = existing?.ranges ?? []
    if (existing && !expand && ranges.some(r => r.start <= crop.start && crop.end <= r.end)) {
      // The timeline describes this query even if it added no evidence.
      existing.excerpt = crop.text
      return
    }
    // Retain earlier evidence under its original handle. Join adjacent
    // ranges only, so a gap never becomes a quotable sentence.
    const merged: Source['ranges'] = []
    for (const part of [...ranges, { start: crop.start, end: crop.end }].sort((a, b) => a.start - b.start)) {
      const last = merged.at(-1)
      if (last && last.end >= part.start) last.end = Math.max(last.end, part.end)
      else merged.push({ ...part })
    }
    const stamp = existing?.stamp ?? (input.checkpoint ? service.researchEvidenceStamp(hit.docId) : undefined)
    if (input.checkpoint && !stamp) return
    sources.set(id, { id, hit, current, stamp, excerpt: crop.text, ranges: merged })
    return id
  }

  let feedback = resume?.feedback
  let rejectedQuery = resume?.rejectedQuery
  let retrievalGap = resume?.retrievalGap ?? false
  let invalidDecisions = resume?.invalidDecisions ?? 0
  let retriedLimit = resume?.retriedLimit ?? false
  for (let step = resume?.step ?? 0; step < limit; step++) {
    await recheck()
    // Reserve the next planner call before it starts. A crash can waste one
    // step, but replay can never buy additional calls or reset the deadline.
    input.checkpoint?.save({
      step: step + 1, plan, steps, seen: [...seen], feedback, rejectedQuery, retrievalGap, invalidDecisions, retriedLimit,
      sources: [...sources.values()].map(source => ({
        id: source.id, documentId: source.hit.docId, stamp: source.stamp!, chunkId: source.hit.chunkId,
        index: source.hit.index, excerpt: source.excerpt, ranges: source.ranges,
      })),
    })
    const turn: ResearchTurn = {
      question, plan, history: steps, remaining: limit - step, searchesRemaining: 12 - seen.size, feedback,
      evidence: [...sources.values()].flatMap(({ id, hit, ranges }) => ranges.map(({ start, end }) => ({
        source: id, title: shortTitle(hit.documentTitle), index: hit.index,
        text: (start ? '…' : '') + hit.text.slice(start, end) + (end < hit.text.length ? '…' : ''),
      }))),
    }
    if (feedback) log('retry', rejectedQuery ?? 'Check the previous request', feedback)
    rejectedQuery = undefined
    input.progress?.(!plan.length ? 'Planning the search…'
      : turn.evidence.length ? `Checking ${turn.evidence.length} passages for missing facts…` : 'Looking for another source…')
    let action
    try {
      signal.throwIfAborted()
      // Presence may invoke the callback again after a disconnect. Check
      // the captured publications immediately before every model request.
      const request = (active: AbortSignal) => {
        check()
        if (!input.reader) return decide(turn, active)
        return recheck().then(() => {
          active.throwIfAborted()
          check()
          return decide(turn, active)
        })
      }
      action = await untilAbort(input.presence ? input.presence.decide(signal, request) : request(signal), signal)
    } catch (error) {
      await recheck()
      if (error instanceof ResearchOutputLimit && !retriedLimit && !signal.aborted && turn.remaining > 1) {
        retriedLimit = true
        feedback = 'The previous step reached its output limit. Retry with one concise tool call.'
        continue
      }
      return stopped(signal.aborted ? 'Research time limit reached.' : 'The selected model could not complete the research step.')
    }
    await recheck()
    feedback = !plan.length
      ? 'Call search_library with two top-level keys, query (a string) and plan (an array of strings).'
      : 'Choose one valid action. Finish with exact, unique quotes from the supplied excerpts.'
    if (++invalidDecisions > 2 && (!action || !object(action.args))) {
      return stopped('The chat model did not return a valid tool call. Try a model with tool support or run separate ordinary searches.')
    }
    if (!action || !object(action.args)) continue
    const { name, args } = action
    if (name === 'finish_research' && plan.length) {
      const gaps = strings(args.gaps, 6)
      if (!gaps || !Array.isArray(args.findings) || args.findings.length > 8 || (!args.findings.length && !gaps.length)) continue
      const findings: ResearchFinding[] = []
      for (const value of args.findings) {
        const row = finding(value, sources, service)
        if (!row) continue
        // A stored passage may omit dividers or split an amount. Verify
        // every proposed quotation against the source used by the viewer.
        const window = await untilAbort(service.getCitationText(row.documentId, {
          chunkId: row.chunkId, quoteOnly: true, quote: row.quote,
        }), signal).catch(() => undefined)
        await recheck()
        if (signal.aborted) return stopped('Research time limit reached.')
        if (!window?.focus || window.approximate) continue
        findings.push(row)
      }
      if (findings.length !== args.findings.length) {
        feedback = 'A quote was absent, ambiguous or cut a quantity. Copy a longer unique excerpt exactly or report a gap.'
        if (step < limit - 1 || !findings.length) continue
        gaps.push('Some proposed findings were excluded because their quotations could not be verified.')
      }
      if (retrievalGap) gaps.push('A search or ranking method was unavailable. Results may be incomplete.')
      // Canonicalize complete groups first. Reject unparsed source handles
      // even if the same answer also contains a well-formed citation.
      const refs: string[] = []
      const answer = text(args.answer, 1200)?.replace(/\[\s*(S\d+(?:\s*[,;]\s*S\d+)*)\s*\]|\(\s*(S\d+(?:\s*[,;]\s*S\d+)*)\s*\)/g,
        (_, square: string | undefined, round: string) => {
          const handles = (square ?? round).split(/\s*[,;]\s*/)
          refs.push(...handles)
          return handles.map(handle => '[' + handle + ']').join(' ')
        })
      const remainder = answer?.replace(/\[S\d+\]/g, '') ?? ''
      // Only bracketed handles are citations. Product names like Amazon S3
      // may occur in ordinary prose alongside a valid source.
      const supported = refs.length > 0 && !/[\[(]\s*S\s*\d/i.test(remainder)
        && refs.every(ref => findings.some(row => row.source === ref))
      if (answer && !gaps.length && !supported) {
        feedback = 'Cite your answer using [S1] style references to sources in your verified findings.'
        if (step < limit - 1) continue
        gaps.push('The summary did not reference the verified findings.')
      }
      for (const row of findings) {
        const source = sources.get(row.source)!
        log('verify', row.claim, 'Matched the quotation in ' + shortTitle(source.hit.documentTitle), [passage(source, row.quote)])
      }
      log('review', question, gaps.length ? gaps.join('\n') : answer || 'Evidence checked.')
      steps.push('Finished evidence review')
      return { status: gaps.length ? 'partial' : 'complete', plan, steps, findings, gaps,
        ...(answer && supported && !gaps.length ? { answer } : {}) }
    }
    if (step === limit - 1) break
    if (name === 'search_library') {
      const query = text(args.query, 500)
      const extra = args.followUps === undefined ? [] : strings(args.followUps, 2)
      if (!query || !extra || (!plan.length && extra.length)) {
        if (!plan.length && invalidDecisions >= 3) return stopped('The chat model could not create a search plan. Try separate ordinary searches.')
        continue
      }
      const queries = [...new Set([query, ...extra])].filter(q => !seen.has(q)).slice(0, 12 - seen.size)
      if (!queries.length) {
        rejectedQuery = query
        feedback = seen.size >= 12
          ? 'All 12 searches have been used. Read a source or finish with the evidence and any gaps.'
          : 'This search already ran. Use a different query for a missing fact, read a passage or finish with the evidence.'
        continue
      }
      if (!plan.length) {
        const questions = strings(args.plan, 5)
        if (!questions?.length) continue
        plan.push(...questions)
        log('plan', question, questions.map((item, i) => `${i + 1}. ${item}`).join('\n'))
      }
      invalidDecisions = 0
      input.progress?.(queries.map(q => `Searching “${q}”`).join(' · '))
      const searches = await Promise.allSettled(queries.map(async query => {
        seen.add(query)
        const guards = new Map<string, () => boolean>()
        const result = await untilAbort(search({ query, baseIds: bases, topK: 4 }, {
          ...(input.reader && { freshPermissions: true, rerank: 'skip' as const }),
          signal, omitted: service.omittedFor(input.agentId),
          accepts: id => {
            if (!guards.has(id)) guards.set(id, service.documentReadGuard(id))
            return guards.get(id)!()
          },
        }), signal)
        const allowed = input.reader ? await service.filterDocumentIds(input.reader, result.hits.map(hit => hit.docId), signal, true) : undefined
        return { result, guards, allowed }
      }))
      await recheck()
      if (signal.aborted) return stopped('Research time limit reached.')
      // Collect in request order so completion timing never changes a source handle.
      for (const [index, search] of searches.entries()) {
        const query = queries[index]!
        if (search.status === 'rejected') {
          retrievalGap = true
          log('search', query, 'Search unavailable.')
          steps.push(`Search “${query}” — unavailable`)
          continue
        }
        const { result, guards, allowed } = search.value
        const passages: ResearchStep['passages'] = []
        const ids = result.hits.flatMap(hit => {
          if (allowed && !allowed.has(hit.docId)) return []
          const guard = guards.get(hit.docId)
          const id = guard && add(hit, guard, query, false)
          const match = id ? sources.get(id) : [...sources.values()].find(s => s.hit.chunkId === hit.chunkId)
          if (match && guard?.() && match.current()) passages.push(passage(match))
          return id ? [id] : []
        })
        const diagnostics = result.retrieval
        const failed = diagnostics && !diagnostics.emptyScope && !diagnostics.lexical.succeeded && !diagnostics.vector.succeeded
        const warnings: string[] = []
        for (const lane of ['lexical', 'vector'] as const) {
          const status = diagnostics?.[lane]
          if (status?.errorCode || (status?.attempted && !status.succeeded)) warnings.push(lane + ' failed')
        }
        const rerank = result.rerank?.status
        if (rerank === 'skipped' || rerank === 'degraded') warnings.push('rerank ' + rerank)
        if (failed || warnings.length) retrievalGap = true
        const count = passages.length
        const response = failed ? 'Search unavailable.' : !count ? 'No matching passages.'
          : `${count} matching passage${count === 1 ? '' : 's'}${ids.length === count ? '' : ` · ${ids.length} new`}`
        log('search', query, [response, ...warnings].join(' · '), passages)
        const summary = failed ? 'unavailable' : ids.join(', ') || 'no new evidence'
        steps.push(`Search “${query}” — ${[summary, ...warnings].join(', ')}`)
      }
      feedback = undefined
    } else if (name === 'read_source') {
      const source = sources.get(text(args.source, 12) ?? '')
      const offset = args.offset ?? 0
      if (!source || typeof offset !== 'number' || !Number.isInteger(offset) || Math.abs(offset) > 2) continue
      const index = source.hit.index + offset
      const focus = text(args.focus, 200) ?? question
      input.progress?.('Reading ' + shortTitle(source.hit.documentTitle))
      const chunk = index >= 0 ? service.chunkAtIndex(source.hit.docId, index) : undefined
      const id = chunk && chunk.index === index && add({ ...chunk, chunkId: chunk.id,
        documentTitle: source.hit.documentTitle, score: 0 }, source.current, focus, true)
      const read = id && sources.get(id)
      log('read', focus, read ? `${shortTitle(read.hit.documentTitle)} · passage ${index + 1}` : 'Passage unavailable.',
        read ? [passage(read)] : [])
      invalidDecisions = 0
      steps.push(`Read ${source.id} at offset ${offset} — ${id || 'unavailable'}`)
      feedback = undefined
    }
  }
  await recheck()
  return stopped('The step limit was reached before a verified answer was returned.')
}
