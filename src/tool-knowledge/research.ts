import type { KnowledgeService } from '../knowledge/index.js'
import { untilAbort } from '../knowledge/shared-work.js'
import { ensureWellFormed, snapSliceEnd } from '../knowledge/text-safety.js'
import type { SearchHit } from '../knowledge/types.js'
import { citationOf, clipRange, searchDiagnostics } from './render.js'
import type { ResearchCheckpoint } from './research-checkpoint.js'
import { passageOnPage, researchRead, ResearchReadTimeout } from './research-read.js'
import { ResearchContextLimit } from './research-context.js'
import { incompleteTableSource, tableHeading } from './research-table.js'
import { connectedQuote, dialogueContext, namedContext, precedingExchange } from './research-prose.js'

export interface ResearchFinding {
  claim: string
  source: string
  baseId: string
  documentId: string
  chunkId: string
  quote: string
  tableHeading?: string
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
  /** Initial entries supplied by the planner. Later entries are service diagnostics. */
  plannerGapCount?: number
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
  matchedQuotes?: ResearchCheckpoint['matchedQuotes']
}

export class ResearchOutputLimit extends Error {}

type Meter = (sample: import('../knowledge/research-journal.js').InferenceUsage) => void
export type Decide = (turn: ResearchTurn, signal: AbortSignal, onOutput?: (characters: number) => void, usage?: Meter) => Promise<{ name: string; args: unknown } | undefined>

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

/** Fold line-wrap whitespace while preserving numeric row breaks. */
function foldQuoteWhitespace(value: string): string {
  if (!/[\t\r\n\u2028\u2029]/u.test(value)) return value.replace(/\s+/gu, ' ')
  const collapsed = value.replace(/\s+/gu, gap => /[\r\n\u2028\u2029]/u.test(gap) ? '\n' : gap.includes('\t') ? '\t' : ' ')
  return collapsed.replace(/(?<![\p{N}%‰‱٪])\n|\n(?!\p{N}|(?:[+−\p{Pd}] *\p{Sc}?|\p{Sc} *[+−\p{Pd}]?) *[.,]?\p{N})/gu, ' ')
}

function normalizeCellBreaks(value: string, fileName?: string): string {
  if (/\.xlsx(?:, p\. \d+)?$/iu.test(fileName ?? '')) return value.replace(/[\r\n\u2028\u2029]/gu, '\t')
  return value.includes('\t') ? value.replace(/\t/g, '\n') : value
}

function splitsNumber(source: string, index: number): boolean {
  if (index <= 0 || index >= source.length) return false
  const prev = source[index - 1]!
  const next = source[index]!
  if (/\p{N}/u.test(prev) && /\p{N}/u.test(next)) return true
  if (/[.,]/.test(prev) && /\p{N}/u.test(next) && /\p{N}/u.test(source[index - 2] ?? '')) return true
  if (/\p{N}/u.test(prev) && /[.,]/.test(next) && /\p{N}/u.test(source[index + 1] ?? '')) return true
  if (/\p{N}/u.test(prev) && /[%‰‱٪]/.test(next)) return true
  if (/[+−\p{Pd}\p{Sc}]/u.test(prev) && /\p{N}/u.test(next)) return true
  return false
}

/** Locate a verbatim or whitespace-wrapped quotation inside `source` without splitting quantities. */
function locateQuoteRange(source: string, target: string): { start: number; end: number } | undefined {
  if (!target) return undefined
  for (let at = source.indexOf(target); at >= 0; at = source.indexOf(target, at + 1)) {
    const end = at + target.length
    if (!splitsNumber(source, at) && !splitsNumber(source, end)) return { start: at, end }
  }
  const needle = foldQuoteWhitespace(target).trim()
  if (!needle) return undefined
  // Build folded text with an exact offset map back into `source`.
  const chars: string[] = []
  const starts: number[] = []
  const ends: number[] = []
  for (let i = 0; i < source.length;) {
    const ws = /^\s+/u.exec(source.slice(i))
    if (ws) {
      const gap = ws[0]
      const next = i + gap.length
      const hasNewline = /[\r\n\u2028\u2029]/u.test(gap)
      const prevChar = i > 0 ? source[i - 1]! : ''
      const afterSlice = source.slice(next, next + 16)
      const numericRowBreak = hasNewline && /[\p{N}%‰‱٪]/u.test(prevChar)
        && /^(?:\p{N}|(?:[+−\p{Pd}] *\p{Sc}?|\p{Sc} *[+−\p{Pd}]?) *[.,]?\p{N})/u.test(afterSlice)
      chars.push(numericRowBreak ? '\n' : gap.includes('\t') && !hasNewline ? '\t' : ' ')
      starts.push(i)
      ends.push(next)
      i = next
    } else {
      chars.push(source[i]!)
      starts.push(i)
      ends.push(i + 1)
      i += 1
    }
  }
  const folded = chars.join('')
  for (let at = folded.indexOf(needle); at >= 0; at = folded.indexOf(needle, at + 1)) {
    const start = starts[at]!
    const end = ends[at + needle.length - 1]!
    if (!splitsNumber(source, start) && !splitsNumber(source, end)
      && foldQuoteWhitespace(source.slice(start, end)) === foldQuoteWhitespace(target)) {
      return { start, end }
    }
  }
  return undefined
}

function quoteRange(service: KnowledgeService, hit: SearchHit, quote: string) {
  let fileName: string
  try {
    fileName = service.getDocumentHeader?.(hit.docId)?.fileName ?? hit.documentTitle
  } catch {
    // The evidence may have been removed since retrieval.
    return undefined
  }
  const normalizedSource = normalizeCellBreaks(hit.text, fileName)
  const normalizedTarget = normalizeCellBreaks(quote, fileName)
  const range = locateQuoteRange(normalizedSource, normalizedTarget)
  if (!range || foldQuoteWhitespace(normalizedSource.slice(range.start, range.end)) !== foldQuoteWhitespace(normalizedTarget)) return undefined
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
  const heading = tableHeading(source, quote, range.start)
  return {
    claim, source: source.id, baseId: hit.baseId, documentId: hit.docId, chunkId: hit.chunkId,
    ...(heading && { tableHeading: heading }),
    quote, citation: citationOf({ ...hit, text: quote }),
  }
}

async function verifiedWindow(service: KnowledgeService, row: ResearchFinding, source: Source, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted()
  const chunk = service.chunkAtIndex(row.documentId, source.hit.index)
  if (!chunk || chunk.id !== row.chunkId) return false
  const needle = foldQuoteWhitespace(row.quote)
  const haystack = foldQuoteWhitespace(chunk.text)
  const first = haystack.indexOf(needle)
  return first >= 0 && haystack.indexOf(needle, first + 1) < 0
}

// Give a corrective hint using only text already sent to this planner.
// Never silently move a quotation to another source, or return the proposed
// text in the public log. A corrected finding still goes through both checks.
function quoteHint(value: unknown, sources: Map<string, Source>): string {
  if (!object(value) || !text(value.claim, 600) || !text(value.quote, 600)) return 'claim and quote each need 1–600 characters'
  const proposed = foldQuoteWhitespace(text(value.quote, 600)!)
  const selected = sources.get(text(value.source, 12) ?? '')
  if (!selected) return 'unknown source handle'
  const matches = (source: Source) => source.ranges.some(({ start, end }) =>
    foldQuoteWhitespace(source.hit.text.slice(start, end)).includes(proposed))
  if (matches(selected)) return 'use more adjacent words and keep full quantities together'
  if (proposed.length >= 16) {
    const alternatives = [...sources.values()].filter(matches)
    if (alternatives.length === 1) return 'check ' + alternatives[0]!.id + ' for that exact text'
  }
  return 'text absent from ' + selected.id + ', copy a shorter continuous phrase or read more'
}

/** Validate the model's request before asking for approval. Recheck at
 * execution as permissions and selected libraries can change while waiting. */
export function researchRequest(service: KnowledgeService, input: { question: string; baseIds?: string[]; maxSteps?: number }) {
  const question = text(input.question, 2000)
  if (!question) throw new Error('Research requires a question of 1 to 2,000 characters.')
  const limit = input.maxSteps ?? 16
  if (!Number.isInteger(limit) || limit < 3 || limit > 16) throw new Error('maxSteps must be an integer from 3 to 16.')
  const scope = () => !service.isEnabled() ? [] : service.resolveInvocationScope(input.baseIds).enabled.map(b => b.id).sort()
  const bases = scope()
  return { question, limit, scope, bases }
}

/** Native adaptation of the RAGFlow DeepResearcher retrieval cycle.
 * Model decisions combine the sufficiency check and the next set of subqueries.
 * One bounded investigation. No profile-global scratchpad or durable copy of retrieved text.
 * The model chooses queries and reads. Only the service supplies IDs and source links. */
export async function runResearch(service: KnowledgeService, input: {
  question: string; baseIds?: string[]; maxSteps?: number; agentId?: string; signal: AbortSignal
  placement?: 'indexer' | 'harness'
  checkpoint?: { deadline: number; state?: ResearchCheckpoint; save(state: ResearchCheckpoint): void }
  retainDeliveryCheck?: (check: () => Promise<void>) => void
  progress?: (preview: string, step?: ResearchStep) => void
  activity?: (preview: string) => void
  schedule?: <T>(signal: AbortSignal, call: (active: AbortSignal, usage: Meter) => Promise<T>,
    authorize: (active: AbortSignal) => Promise<void>) => Promise<T>
  presence?: { decide<T>(signal: AbortSignal, call: (active: AbortSignal) => Promise<T>): Promise<T> }
}, decide?: Decide): Promise<ResearchReport> {
  const { question, limit, scope, bases } = researchRequest(service, input)
  const lifetime = AbortSignal.any([input.signal, service.serviceSignal])
  lifetime.throwIfAborted()
  const resume = input.checkpoint?.state
  // Older journal entries keep the deadline under which they were approved.
  // New durable jobs bound each scheduled call instead of charging queue time.
  const scheduled = input.checkpoint?.deadline === 0 && input.schedule
  const budget = input.checkpoint?.deadline ? Math.max(0, input.checkpoint.deadline - Date.now()) : 300_000
  const signal = scheduled ? lifetime : AbortSignal.any([lifetime, AbortSignal.timeout(Math.min(300_000, budget))])
  if (budget <= 0 || (resume && resume.step > limit)) throw new Error('Research deadline expired.')
  const steps = [...(resume?.steps ?? [])]
  const plan = [...(resume?.plan ?? [])]
  const sources = new Map<string, Source>()
  const seen = new Set(resume?.seen ?? [])
  const passage = (source: Source, verifiedQuote?: string) => {
    const excerpt = verifiedQuote ?? source.excerpt
    const { hit } = source
    return { title: shortTitle(hit.documentTitle), text: excerpt }
  }
  const log = (kind: ResearchStep['kind'], request: string, response: string, passages: ResearchStep['passages'] = []) => {
    input.progress?.(response || request, { kind, request, response, passages, ...(input.placement && { placement: input.placement }) })
  }
  const stopped = (reason: string): ResearchReport => ({
    status: sources.size ? 'partial' : 'unavailable', plan, steps, findings: [], gaps: [reason],
  })
  if (!bases.length) return stopped('No selected knowledge base is available to this chat.')
  if (!decide) return stopped('No chat model is available. Continue with the standard knowledge tools.')
  const check = () => {
    lifetime.throwIfAborted()
    const omitted = service.omittedFor(input.agentId)
    if (!service.isEnabled() || JSON.stringify(scope()) !== JSON.stringify(bases) ||
      [...sources.values()].some(s => !s.current() || omitted.has(s.hit.chunkId))) {
      throw new Error('Research stopped because the selected sources or their access changed. Start a new search.')
    }
  }
  const recheck = async (_current = signal) => { check() }
  input.retainDeliveryCheck?.(recheck)
  if (resume?.sources.length) {
    for (const source of resume.sources) {
      if (service.researchEvidenceStamp(source.documentId) !== source.stamp) {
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
    if (!bases.includes(hit.baseId) || !current() ||
      service.omittedFor(input.agentId).has(hit.chunkId)) return
    const existing = [...sources.values()].find(s => s.hit.chunkId === hit.chunkId)
    const id = existing?.id ?? 'S' + (sources.size + 1)
    // Early results on a scanned page often mention the query in a header
    // and give the actual condition much further down. Keep more of these
    // pages, with a smaller budget for the long tail of follow-up hits.
    const crop = clipRange(hit.text, focus, expand ? 1200 : sources.size < 12 ? 420 : 180)
    const ranges = existing?.ranges ?? []
    if (existing && ranges.some(r => r.start <= crop.start && crop.end <= r.end)) {
      // The timeline describes this query even if it added no evidence.
      existing.excerpt = crop.text
      return expand ? existing.id : undefined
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
  // Each planner call is stateless. For corrections carry only the literal
  // excerpts that matched, never an unverified claim or the draft answer.
  // These are hints. A new finish must pass both checks again.
  let matchedQuotes = resume?.matchedQuotes?.filter(({ source, quote }) => {
    const item = sources.get(source)
    return item?.ranges.some(({ start, end }) => item.hit.text.slice(start, end).includes(quote))
  })
  // A malformed correction must not discard a previous exact match.
  // Rebuild citations from current sources and check them again. Never
  // recover a draft, award a credit, or continue past a cancellation.
  const incomplete = async (reason: string) => {
    const report = stopped(reason)
    if (!matchedQuotes?.length || signal.aborted) return report
    await recheck()
    for (const { source, quote } of matchedQuotes) {
      const item = sources.get(source)
      const row = item && finding({ source, quote, claim: quote }, sources, service)
      if (!row || !item || !await verifiedWindow(service, row, item, signal)) continue
      await recheck()
      if (signal.aborted) return stopped(reason)
      report.findings.push(row)
    }
    await recheck()
    if (signal.aborted) return stopped(reason)
    for (const row of report.findings) {
      log('verify', 'Recheck previous excerpt', 'Matched the quotation in ' + shortTitle(sources.get(row.source)!.hit.documentTitle),
        [passage(sources.get(row.source)!, row.quote)])
    }
    return report
  }
  let rejectedQuery = resume?.rejectedQuery
  let retrievalGap = resume?.retrievalGap ?? false
  // Duplicate searches and planner format errors must not spend a
  // quotation repair attempt. Both budgets survive checkpoint replay.
  let finishCorrections = resume?.finishCorrections ?? 0
  let invalidDecisions = resume?.invalidDecisions ?? 0
  let retriedLimit = resume?.retriedLimit ?? false
  for (let step = resume?.step ?? 0; step < limit; step++) {
    await recheck()
    // Reserve the next planner call before it starts. A crash can waste one
    // step, but replay can never buy additional calls or reset the deadline.
    input.checkpoint?.save({
      step: step + 1, plan, steps, seen: [...seen], feedback, rejectedQuery, retrievalGap, invalidDecisions, finishCorrections, retriedLimit,
      ...(matchedQuotes?.length && { matchedQuotes }),
      sources: [...sources.values()].map(source => ({
        id: source.id, documentId: source.hit.docId, stamp: source.stamp!, chunkId: source.hit.chunkId,
        index: source.hit.index, excerpt: source.excerpt, ranges: source.ranges,
      })),
    })
    const turn: ResearchTurn = {
      question, plan, history: steps, remaining: limit - step, searchesRemaining: 12 - seen.size, feedback,
      ...(matchedQuotes?.length && { matchedQuotes }),
      evidence: [...sources.values()].flatMap(({ id, hit, ranges }) => ranges.map(({ start, end }) => ({
        source: id, title: shortTitle(hit.documentTitle), index: hit.index,
        text: (start ? '…' : '') + hit.text.slice(start, end) + (end < hit.text.length ? '…' : ''),
      }))),
    }
    if (feedback) log('retry', rejectedQuery ?? 'Check the previous request', feedback)
    rejectedQuery = undefined
    const phase = !plan.length ? 'Planning the search'
      : turn.evidence.length ? `Checking ${turn.evidence.length} passages for missing facts` : 'Looking for another source'
    input.progress?.(phase + '…')
    let lastUpdate = Date.now()
    const activity = input.activity ?? input.progress
    const status = (message: string) => {
      if (signal.aborted || Date.now() - lastUpdate < 2500) return
      lastUpdate = Date.now()
      activity?.(message)
    }
    let generated = 0
    const onOutput = (n: number) => {
      generated = n
      status(phase + ' · ' + n.toLocaleString('en') + ' characters generated')
    }
    let action
    const requestedAt = Date.now()
    let queued = Boolean(input.schedule)
    const waiting = setInterval(() => {
      // A viewer disconnect or journal failure can throw from progress.
      // The awaited decision/checkpoint path owns any terminal failure.
      try {
        if (!generated) status(phase + (queued ? ' · queued for the model · ' : ' · waiting for the model · ') + Math.floor((Date.now() - requestedAt) / 1000) + 's')
      } catch { clearInterval(waiting) }
    }, 3000)
    waiting.unref()
    let dispatched = false
    try {
      signal.throwIfAborted()
      // Presence may invoke the callback again after a disconnect. Check
      // the captured publications immediately before every model request.
      const request = (active: AbortSignal, usage?: Meter) => {
        queued = false
        active.throwIfAborted()
        check()
        dispatched = true
        return decide(turn, active, onOutput, usage)
      }
      const authorized = async (active: AbortSignal) => request(active)
      action = await untilAbort(input.schedule ? input.schedule(signal, request, recheck) :
        input.presence ? input.presence.decide(signal, authorized) : authorized(signal), signal)
    } catch (error) {
      if (!dispatched && input.schedule) throw error
      await recheck()
      if (error instanceof ResearchContextLimit) return incomplete(error.message)
      if ((error instanceof ResearchOutputLimit || sources.size > 0) && !retriedLimit && !signal.aborted &&
          turn.remaining > 1 && (!input.checkpoint?.deadline || input.checkpoint.deadline - Date.now() > 5_000)) {
        retriedLimit = true
        feedback = error instanceof ResearchOutputLimit
          ? 'The previous step reached its output limit. Retry with one concise tool call.'
          : 'The model did not complete the previous action. Use the collected passages. Finish with verified findings and any essential gaps in one tool call.'
        continue
      }
      return signal.aborted ? stopped('Research time limit reached.') : incomplete('The selected model could not complete the research step.')
    } finally { clearInterval(waiting) }
    await recheck()
    feedback = !plan.length
      ? 'Return ONE search_library call. Include query (a string) and plan (an array of strings). Put extra searches in followUps in that same call.'
      : 'Return exactly one supplied tool call with JSON arguments. Keep extra searches in followUps in that call.'
    if (!action || !object(action.args)) {
      if (++invalidDecisions > 2) {
        return incomplete('The chat model did not return a valid tool call. Try a model with tool support or run separate ordinary searches.')
      }
      continue
    }
    const { name, args } = action
    if (name === 'finish_research' && plan.length) {
      const gaps = strings(args.gaps, 6)
      if (!gaps) {
        feedback = 'Use gaps: [] when complete. Otherwise give at most six short strings of 320 characters each.'
        if (++invalidDecisions > 5) return incomplete('The chat model repeatedly returned invalid finish_research arguments.')
        continue
      }
      const plannerGapCount = gaps.length
      if (!Array.isArray(args.findings) || args.findings.length > 8) {
        feedback = 'Use a findings array with at most eight entries. Prioritize one verified passage for each required subject.'
        if (++invalidDecisions > 5) return incomplete('The chat model repeatedly returned invalid finish_research arguments.')
        continue
      }
      if (!args.findings.length && !gaps.length) {
        feedback = 'A report needs a verified finding or a specific missing fact in gaps.'
        if (++invalidDecisions > 5) return incomplete('The chat model repeatedly returned empty finish_research reports.')
        continue
      }
      invalidDecisions = 0
      const findings: ResearchFinding[] = []
      const matched: NonNullable<ResearchTurn['matchedQuotes']> = []
      const rejected: number[] = []
      const corrections: string[] = []
      for (const [index, value] of args.findings.entries()) {
        const row = finding(value, sources, service)
        if (!row) {
          rejected.push(index + 1)
          corrections.push((index + 1) + ' — ' + quoteHint(value, sources))
          continue
        }
        const source = sources.get(row.source)!
        const window = await verifiedWindow(service, row, source, signal)
        await recheck()
        if (signal.aborted) return stopped('Research time limit reached.')
        if (!window) {
          rejected.push(index + 1)
          corrections.push((index + 1) + ' — original text did not match uniquely, include surrounding words')
          continue
        }
        findings.push(row)
        matched.push({ position: index + 1, source: row.source, quote: row.quote })
      }
      if (rejected.length) {
        // Tell a small planner which entries need work. Repeating an invalid
        // finish for the whole step budget cannot supply any new evidence.
        if (matched.length) matchedQuotes = matched
        feedback = 'Could not verify findings at positions ' + rejected.join(', ') +
          ' (counting from 1). ' + (matched.length ? 'Resubmit relevant matchedQuotes with claims. ' : '') + corrections.join('. ') +
          '. Preserve punctuation, each full quantity and units. Report a gap if unresolved.'
        if (step < limit - 1 && finishCorrections < 2) {
          finishCorrections++
          continue
        }
        if (!findings.length) return incomplete('No proposed quotation could be verified against the retrieved passages.')
        gaps.push('Some proposed findings were excluded because their quotations could not be verified.')
      }
      const missingRow = !gaps.length && incompleteTableSource(findings, sources)
      if (missingRow) {
        matchedQuotes = matched
        feedback = 'A claim about ' + missingRow + ' mentions a table row missing from its quotes. ' +
          'Include a separate finding for each required row, even with the same source handle. Reuse relevant matchedQuotes.'
        if (step < limit - 1 && finishCorrections < 2) {
          finishCorrections++
          continue
        }
        gaps.push('A table comparison could not be verified for every named row.')
      }
      if (retrievalGap) gaps.push('A search or ranking method was unavailable. Results may be incomplete.')
      // A causal sentence can fall between two individually correct quotes.
      // Preserve the original if the longer excerpt cannot be reverified.
      const selected = findings.slice()
      for (const [i, row] of selected.entries()) {
        const related = selected.filter(item => item !== row && item.source === row.source)
        if (row.tableHeading) continue
        const source = sources.get(row.source)!
        const others = related.map(other => other.quote)
        const quote = connectedQuote(source.hit.text, source.ranges, row.quote, others)
          ?? precedingExchange(source.hit.text, source.ranges, row.quote,
            [row.claim, ...related.map(item => item.claim)], [row.quote, ...others])
          ?? dialogueContext(source.hit.text, source.ranges, row.quote, row.claim, others)
          ?? namedContext(source.hit.text, source.ranges, row.quote, question, row.claim)
        const extended = quote && finding({ ...row, quote }, sources, service)
        if (!extended) continue
        const valid = await verifiedWindow(service, extended, source, signal)
        await recheck()
        if (signal.aborted) return stopped('Research time limit reached.')
        if (valid) findings[i] = extended
      }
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
        matchedQuotes = matched
        feedback = 'Omit the draft answer. Submit only findings with verified quotations and any essential gaps.'
        // This hint supplies no new evidence. Charge it to the same bounded
        // repair budget as other finish-correction loops so a planner cannot
        // spend every remaining step repeating an unsupported answer.
        if (step < limit - 1 && finishCorrections < 2) {
          finishCorrections++
          continue
        }
        gaps.push('The summary did not reference the verified findings.')
      }
      for (const row of findings) {
        const source = sources.get(row.source)!
        log('verify', row.claim, 'Matched the quotation in ' + shortTitle(source.hit.documentTitle), [passage(source, row.quote)])
      }
      log('review', question, gaps.length ? gaps.join('\n') : answer || 'Evidence checked.')
      steps.push('Finished evidence review')
      return {
        status: gaps.length ? 'partial' : 'complete', plan, steps, findings, gaps,
        ...(plannerGapCount && { plannerGapCount }),
        ...(answer && supported && !gaps.length ? { answer } : {}),
      }
    }
    if (step === limit - 1) break
    if (name === 'search_library') {
      const query = text(args.query, 500)
      const extra = args.followUps === undefined ? [] : strings(args.followUps, 2)
      if (!query || !extra) {
        feedback = !query ? 'Supply one nonempty query string up to 500 characters.'
          : 'followUps must be an array of at most two additional query strings, each up to 320 characters.'
        if (!plan.length ? ++invalidDecisions > 2 : ++invalidDecisions > 5) {
          return !plan.length
            ? stopped('The chat model could not create a search plan. Try separate ordinary searches.')
            : incomplete('The chat model repeatedly returned invalid search_library arguments.')
        }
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
        if (!questions?.length) {
          feedback = 'The first search needs a plan of one to five short questions, each up to 320 characters.'
          if (++invalidDecisions > 2) return stopped('The chat model could not create a search plan. Try separate ordinary searches.')
          continue
        }
        plan.push(...questions)
        log('plan', question, questions.map((item, i) => `${i + 1}. ${item}`).join('\n'))
      }
      invalidDecisions = 0
      input.progress?.(queries.map(q => `Searching “${q}”`).join(' · '))
      lastUpdate = Date.now()
      const scans = new Map<string, number>()
      const searches = await Promise.allSettled(queries.map(async query => {
        seen.add(query)
        const guards = new Map<string, () => boolean>()
        const result = await researchRead(signal, (active, deadlineAt) => service.search({ query, baseIds: bases, topK: 6, mode: 'auto' }, {
          focus: false, deadlineAt,
          onVectorScan: count => {
            if (active.aborted) return
            scans.set(query, count)
            const checked = [...scans.values()].reduce((n, value) => n + value, 0)
            status(`Searching “${query}” · ${checked.toLocaleString('en')} vector comparisons across ${queries.length === 1 ? 'this search' : 'these searches'}`)
          },
          signal: active, omitted: service.omittedFor(input.agentId),
          accepts: id => {
            if (!guards.has(id)) guards.set(id, service.documentReadGuard(id))
            return guards.get(id)!()
          },
        }))
        return { result, guards }
      }))
      await recheck()
      if (signal.aborted) return stopped('Research time limit reached.')
      if (searches.every(item => item.status === 'rejected' && item.reason instanceof ResearchReadTimeout)) {
        return stopped(new ResearchReadTimeout().message)
      }
      // Collect in request order so completion timing never changes a source handle.
      for (const [index, search] of searches.entries()) {
        const query = queries[index]!
        if (search.status === 'rejected') {
          retrievalGap = true
          log('search', query, 'Search unavailable.')
          steps.push(`Search “${query}” — unavailable`)
          continue
        }
        const { result, guards } = search.value
        const passages: ResearchStep['passages'] = []
        const ids = result.hits.flatMap(hit => {
          const guard = guards.get(hit.docId) ?? service.documentReadGuard(hit.docId)
          const id = add(hit, guard, query, false)
          const match = id ? sources.get(id) : [...sources.values()].find(s => s.hit.chunkId === hit.chunkId)
          if (match && guard() && match.current()) passages.push(passage(match))
          return id ? [id] : []
        })
        // One health definition for render and research. A deliberately
        // skipped reranker is not an availability failure; degraded rerank
        // and failed or partially covered lanes are.
        const health = searchDiagnostics(result)
        const warnings: string[] = [
          ...health.failedLanes.map(lane => lane + ' failed'),
          ...health.partialLanes.map(lane => lane + ' partially unavailable'),
          ...(health.rerankDegraded ? ['rerank degraded'] : []),
        ]
        if (health.unavailable || warnings.length) retrievalGap = true
        const failed = health.unavailable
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
      if (!source || typeof offset !== 'number' || !Number.isInteger(offset) || Math.abs(offset) > 2) {
        feedback = !source ? 'Use the exact source handle from the returned evidence, such as S1.'
          : 'Use an integer offset from -2 to 2. Zero expands this passage, 1 reads the next passage.'
        if (++invalidDecisions > 5) return incomplete('The chat model repeatedly returned invalid read_source arguments.')
        continue
      }
      const page = args.page
      if (page !== undefined && (args.offset !== undefined || typeof page !== 'number' || !Number.isSafeInteger(page) ||
          (page < 1 && page !== -1))) {
        feedback = 'Use a PDF page starting at 1 or -1 for the last indexed passage. Omit offset when using page.'
        if (++invalidDecisions > 5) return incomplete('The chat model repeatedly returned invalid read_source arguments.')
        continue
      }
      const focus = text(args.focus, 200) ?? question
      input.progress?.('Reading ' + shortTitle(source.hit.documentTitle))
      const relative = source.hit.index + offset
      const chunk = page !== undefined ? passageOnPage(service, source.hit.docId, page)
        : relative >= 0 ? service.chunkAtIndex(source.hit.docId, relative) : undefined
      const index = page === undefined ? relative : chunk?.index
      const previous = chunk && [...sources.values()].find(entry => entry.hit.chunkId === chunk.id)
      const id = chunk && chunk.index === index && chunk.docId === source.hit.docId && add({ ...chunk, chunkId: chunk.id,
        documentTitle: source.hit.documentTitle, score: 0 }, source.current, focus, true)
      const read = id && sources.get(id)
      // Bring the requested text to the end of the evidence list without
      // repeating it or changing its handle. Checkpoints retain map order.
      if (read) {
        sources.delete(read.id)
        sources.set(read.id, read)
      }
      const unchanged = read && read === previous
      const suffix = unchanged ? ' · already in evidence' : ''
      log('read', focus, read ? `${shortTitle(read.hit.documentTitle)} · passage ${read.hit.index + 1}${suffix}` : 'Passage unavailable.',
        read ? [passage(read)] : [])
      invalidDecisions = 0
      const location = page === undefined ? 'offset ' + offset : page === -1 ? 'last indexed passage' : 'PDF page ' + page
      steps.push(`Read ${source.id} at ${location} — ${id || 'unavailable'}${suffix}`)
      feedback = undefined
    } else {
      feedback = !plan.length && name === 'finish_research'
        ? 'Run search_library with a plan before calling finish_research.'
        : `Unknown tool "${String(name)}". Call search_library, read_source, or finish_research.`
      if (++invalidDecisions > 2) {
        return incomplete('The chat model repeatedly called an unsupported or premature tool during research.')
      }
    }
  }
  await recheck()
  return incomplete('The step limit was reached before a verified answer was returned.')
}
