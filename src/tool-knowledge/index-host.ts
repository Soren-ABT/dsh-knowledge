import { createHash, randomBytes } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { z } from 'zod'
import type { KnowledgeService } from '../knowledge/index.js'
import { estimateContextTokens } from '../knowledge/context-protocol.js'
import { ensureWellFormed } from '../knowledge/text-safety.js'
import { buildAutoRetrieveMessage, type AutoRetrievePolicy } from './auto-retrieve.js'
import { chatReaderPattern, splitChatReaderEnabled, splitChatReaderRequired } from './chat-reader-admission.js'
import { MAX_INDEX_EVENTS, serveIndex, untilAbort, type Channel } from './index-channel.js'
import { readerSearchPolicy } from './reader-policy.js'
import { renderKnowledgeDocumentPage, renderKnowledgeSearchResult, SEARCH_RENDER_MAX_TOKENS } from './render.js'
import { requireDocumentEnabled } from './tool-access.js'

const SEARCH_TIMEOUT_MS = 60_000
const MAX_RESEARCH_ADMITTED = 16

const id = z.string().min(1).max(160)
const page = {
  offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  limit: z.number().int().min(1).max(100).optional(),
}
const scope = z.array(id).max(128).optional()
const sessionSchema = z.object({ session: id })
const turnSchema = sessionSchema.extend({ run: z.string().regex(/^[a-f0-9]{64}$/) })

const requestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('health') }),
  sessionSchema.extend({ kind: z.literal('stopResearch'), stopId: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ kind: z.literal('usage'), origin: z.string().max(512) }),
  sessionSchema.extend({
    kind: z.literal('watch'),
    origin: z.string().max(512),
    message: id,
    rpc: id.optional(),
    reader: z.string().regex(chatReaderPattern).optional(),
    resumeJob: z.string().regex(/^[a-f0-9]{64}$/).optional(),
  }),
  turnSchema.extend({
    kind: z.literal('context'),
    lifetime: z.string().uuid().optional(),
    delivered: z.boolean().optional(),
    text: z.string().max(16000),
  }),
  turnSchema.extend({ kind: z.literal('bases'), baseId: id.optional(), ...page }),
  turnSchema.extend({ kind: z.literal('documents'), baseId: id, ...page }),
  turnSchema.extend({
    kind: z.literal('search'),
    query: z.string().trim().min(1).max(2000),
    baseIds: scope,
    topK: z.number().int().min(1).max(8).optional(),
  }),
  turnSchema.extend({
    kind: z.literal('read'),
    documentId: id,
    index: z.number().int().nonnegative().max(10_000_000),
  }),
  turnSchema.extend({
    kind: z.literal('research'),
    question: z.string().trim().min(1).max(2000),
    baseIds: scope,
    activity: z.boolean().optional(),
    maxSteps: z.number().int().min(3).max(16).optional(),
    after: z.number().int().min(0).max(MAX_INDEX_EVENTS).optional(),
  }),
])

type IndexRequest = z.infer<typeof requestSchema>

export interface IndexReaderUser {
  readonly id: string
  readonly name?: string
  readonly kind?: string
  readonly directory?: { readonly userSid?: string }
}

export interface IndexChatReader {
  readonly user: IndexReaderUser
  readonly signal: AbortSignal
}

export interface IndexHostAuthExtension {
  mode?(): string
  sessionActive?(user: IndexReaderUser): boolean
  chatReaders?: { get(token: string): IndexChatReader | undefined }
}

export interface IndexHostServiceExtension {
  auth?: IndexHostAuthExtension
  serviceSignal?: AbortSignal
  citationOrigin?(): string | undefined
  beginInteractiveEmbedding?(id: string): void
  endInteractiveEmbedding?(id: string): void
  canAccessBase?(user: IndexReaderUser, baseId: string, signal: AbortSignal, strict?: boolean): Promise<boolean>
  canAccessDocument?(user: IndexReaderUser, docId: string, signal: AbortSignal, strict?: boolean): Promise<boolean>
  filterDocumentIds?(user: IndexReaderUser, docIds: string[], signal: AbortSignal, strict?: boolean): Promise<Set<string>>
  listBasesFor?(user: IndexReaderUser, baseIds: string[], signal: AbortSignal): Promise<Array<{ id: string; name?: string; description?: string; documentCount?: number; chunkCount?: number }>>
  chunkAtIndex?(docId: string, index: number): { index: number; heading?: string; text: string; sourceSpans?: NonNullable<ReturnType<KnowledgeService['getDocument']>['chunks']>[number]['sourceSpans'] } | undefined
  searchAuthorized?(user: IndexReaderUser, req: Parameters<KnowledgeService['search']>[0], options?: Parameters<KnowledgeService['search']>[1]): ReturnType<KnowledgeService['search']>
}

interface PlannerStreamEvent {
  type: string
  block?: { type: string; name?: string; arguments?: string }
  reason?: { kind: string }
}

interface PlannerLlm {
  stream(options: {
    provider: string
    model: string
    signal: AbortSignal
    maxTokens: number
    system: string
    messages: Array<{ role: string; content: Array<{ text: string }> }>
    tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>
    plannerPrincipal?: string
    onOutput?: (count: number) => void
    onUsage?: (usage: { queued?: boolean; queueMs?: number; inputTokens?: number; outputTokens?: number }) => void
  }): AsyncIterable<PlannerStreamEvent>
}

class Capacity {
  private used = 0
  private readonly waiting: Array<{ start(): void }> = []
  readonly maxAdmitted: number
  constructor(private readonly limit: number, maxAdmitted = Math.max(MAX_RESEARCH_ADMITTED, limit)) {
    this.maxAdmitted = maxAdmitted
  }

  get inFlight(): number {
    return this.used + this.waiting.length
  }

  canAdmit(activeCount = 0): boolean {
    return Math.max(this.inFlight, activeCount) < this.maxAdmitted
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted()
    if (this.waiting.length === 0 && this.used < this.limit) {
      this.used += 1
    } else {
      await new Promise<void>((resolve, reject) => {
        const waiter = {
          start: () => {
            signal?.removeEventListener('abort', onAbort)
            resolve()
          },
        }
        const onAbort = () => {
          const idx = this.waiting.indexOf(waiter)
          if (idx >= 0) this.waiting.splice(idx, 1)
          reject(signal!.reason)
        }
        this.waiting.push(waiter)
        signal?.addEventListener('abort', onAbort, { once: true })
      })
    }
    let released = false
    return () => {
      if (released) return
      released = true
      this.used -= 1
      while (this.waiting.length && this.used < this.limit) {
        this.used += 1
        this.waiting.shift()!.start()
      }
    }
  }
}

function buildUsagePrompt(service: KnowledgeService): string {
  if (!service.isEnabled()) return ''
  const bases = service.resolveInvocationScope().enabled.filter(
    base => service.getConfigFor(base.id).injectUsagePrompt !== false,
  )
  if (!bases.length) return ''
  const names: string[] = []
  let spent = 0
  for (const { name } of bases) {
    const label = name.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').trim()
    const cost = estimateContextTokens(label + ', ')
    if (!label || spent + cost > 160) continue
    names.push(label)
    spent += cost
  }
  const more = names.length < bases.length ? ' See knowledge_list_bases for the full list.' : ''
  return ensureWellFormed(names.length ? 'Available knowledge bases: ' + names.join(', ') + '.' + more : more.trim())
}

function expectedOrigin(ctx: Context, ext: IndexHostServiceExtension): string | undefined {
  if (typeof ext.citationOrigin === 'function') return ext.citationOrigin()
  const webServer = ctx.get('webServer') as { getOrigin?(): string | undefined } | undefined
  return process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN ?? webServer?.getOrigin?.()
}

function verifyReader(ext: IndexHostServiceExtension, token: string): IndexChatReader | undefined {
  if (!splitChatReaderEnabled() || !ext.auth?.chatReaders) return undefined
  if (ext.auth.mode?.() === 'none') return undefined
  const record = ext.auth.chatReaders.get(token)
  if (!record) return undefined
  if (ext.auth.sessionActive && !ext.auth.sessionActive(record.user)) return undefined
  return record
}

async function resolveScopeBases(
  service: KnowledgeService,
  ext: IndexHostServiceExtension,
  baseIds: string[] | undefined,
  reader: IndexReaderUser | undefined,
  signal: AbortSignal,
) {
  if (!service.isEnabled()) return []
  const enabled = service.resolveInvocationScope(baseIds).enabled
  if (!reader || !ext.canAccessBase) return enabled
  const checks = await Promise.all(enabled.map(async base => (
    await ext.canAccessBase!(reader, base.id, signal, true) ? base : undefined
  )))
  return checks.filter((base): base is NonNullable<typeof base> => base !== undefined)
}

async function executeSearchOrRead(
  service: KnowledgeService,
  ext: IndexHostServiceExtension,
  req: Extract<IndexRequest, { kind: 'search' | 'read' }>,
  signal: AbortSignal,
  reader?: IndexReaderUser,
): Promise<string> {
  const bases = (await resolveScopeBases(service, ext, req.kind === 'search' ? req.baseIds : undefined, reader, signal))
    .map(base => base.id)
  if (!bases.length) return reader ? 'No matching passages.' : 'No visible libraries.'

  if (req.kind === 'read') {
    if (reader && ext.canAccessDocument && !await ext.canAccessDocument(reader, req.documentId, signal, true)) {
      return 'No matching passages.'
    }
    let doc: ReturnType<KnowledgeService['getDocument']>
    if (reader) {
      try {
        doc = service.getDocument(req.documentId, { includeChunks: false })
      } catch {
        return 'No matching passages.'
      }
    } else {
      doc = requireDocumentEnabled(service, req.documentId)
    }
    if (!bases.includes(doc.baseId)) return 'No matching passages.'
    const chunk = typeof ext.chunkAtIndex === 'function'
      ? ext.chunkAtIndex(req.documentId, req.index)
      : service.getDocument(req.documentId, { includeChunks: true }).chunks?.find(item => item.index === req.index)
    if (!chunk) return 'No matching passages.'
    return renderKnowledgeDocumentPage({
      title: doc.title,
      chunkCount: doc.chunkCount,
      chunks: [{ index: chunk.index, heading: chunk.heading, text: chunk.text, sourceSpans: chunk.sourceSpans }],
      processing: doc.processing,
      truncated: false,
    })
  }

  const searchFn = reader && ext.searchAuthorized
    ? ext.searchAuthorized.bind(ext, reader)
    : service.search.bind(service)
  const result = await searchFn(
    { query: req.query, baseIds: bases, topK: req.topK ?? 4 },
    {
      ...readerSearchPolicy(reader),
      signal: AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]),
    },
  )
  let hits = result.hits
  if (reader && ext.filterDocumentIds && hits.length) {
    const allowed = await ext.filterDocumentIds(reader, hits.map(hit => hit.docId), signal, true)
    hits = hits.filter(hit => allowed.has(hit.docId))
  }
  signal.throwIfAborted()
  if (!hits.length) return 'No matching passages.'
  const baseNames = new Map(service.listBases().map(base => [base.id, base.name]))
  return renderKnowledgeSearchResult(
    { ...result, hits },
    baseId => baseNames.get(baseId),
    { maxTokens: SEARCH_RENDER_MAX_TOKENS },
  )
}

const plannerTools = [
  {
    name: 'search_library',
    description: 'Search visible knowledge bases for relevant evidence.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        plan: { type: 'array', items: { type: 'string' } },
      },
      required: ['query'],
    },
  },
  {
    name: 'finish_research',
    description: 'Finish the investigation with verified findings and remaining gaps.',
    parameters: {
      type: 'object',
      properties: {
        findings: { type: 'array', items: { type: 'object' } },
        gaps: { type: 'array', items: { type: 'string' } },
      },
      required: ['findings', 'gaps'],
    },
  },
]

interface PlannerResearchFinding {
  source: string
  quote: string
  claim: string
  baseId?: string
  documentId?: string
  chunkId?: string
  citation?: string
}

interface PlannerProgressStep {
  kind: 'search'
  query: string
  hitCount: number
}

interface PlannerResearchReport {
  status: 'complete' | 'partial' | 'unavailable'
  plan: string[]
  steps: string[]
  findings: PlannerResearchFinding[]
  gaps: string[]
  usageRecorded: boolean
}

async function runPlannerResearch(
  service: KnowledgeService,
  ext: IndexHostServiceExtension,
  llm: PlannerLlm,
  model: string,
  provider: string,
  req: Extract<IndexRequest, { kind: 'research' }>,
  baseIds: string[],
  reader: IndexReaderUser | undefined,
  principal: string | undefined,
  signal: AbortSignal,
  progress: (preview: string, step?: PlannerProgressStep) => void,
): Promise<PlannerResearchReport> {
  const maxSteps = req.maxSteps ?? 6
  const plan: string[] = []
  const steps: string[] = []
  const evidence: Array<{ source: string; baseId: string; docId: string; chunkId: string; title: string; text: string }> = []
  let seq = 0

  for (let step = 0; step < maxSteps; step++) {
    signal.throwIfAborted()
    progress(step === 0 ? 'Planning the search…' : 'Reviewing collected evidence…')
    const turnState = JSON.stringify({ question: req.question, plan, evidence })
    let toolName = ''
    let toolArgs = ''
    let truncated = false
    for await (const event of llm.stream({
      provider,
      model,
      signal,
      maxTokens: 2048,
      system: 'Investigate the user question using search_library and conclude with finish_research.',
      messages: [{ role: 'user', content: [{ text: turnState }] }],
      tools: plannerTools,
      plannerPrincipal: principal,
      onOutput: () => {},
      onUsage: () => {},
    })) {
      if (event.type === 'block-end' && event.block?.type === 'tool-call') {
        toolName = event.block.name ?? ''
        toolArgs = event.block.arguments ?? ''
      } else if (event.type === 'finish' && event.reason?.kind === 'max-tokens') {
        truncated = true
      }
    }
    signal.throwIfAborted()
    if (truncated || !toolName) {
      return { status: 'partial', plan, steps, findings: [], gaps: ['Planner did not return a valid action.'], usageRecorded: false }
    }
    let parsedArgs: Record<string, unknown>
    try {
      parsedArgs = JSON.parse(toolArgs || '{}') as Record<string, unknown>
    } catch {
      return { status: 'partial', plan, steps, findings: [], gaps: ['Planner returned malformed arguments.'], usageRecorded: false }
    }
    if (toolName === 'finish_research') {
      const evidenceBySource = new Map(evidence.map(item => [item.source, item]))
      const findings: PlannerResearchFinding[] = Array.isArray(parsedArgs.findings)
        ? parsedArgs.findings.flatMap(raw => {
          if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
          const item = raw as Record<string, unknown>
          const source = typeof item.source === 'string' ? item.source : ''
          const quote = typeof item.quote === 'string' ? item.quote : ''
          const claim = typeof item.claim === 'string' ? item.claim : ''
          if (!source && !quote && !claim) return []
          const matched = evidenceBySource.get(source)
          return [{
            source,
            quote,
            claim,
            ...(matched?.baseId ? { baseId: matched.baseId } : typeof item.baseId === 'string' ? { baseId: item.baseId } : {}),
            ...(matched?.docId ? { documentId: matched.docId } : typeof item.documentId === 'string' ? { documentId: item.documentId } : {}),
            ...(matched?.chunkId ? { chunkId: matched.chunkId } : typeof item.chunkId === 'string' ? { chunkId: item.chunkId } : {}),
            ...(typeof item.citation === 'string' ? { citation: item.citation } : {}),
          }]
        })
        : []
      const gaps = Array.isArray(parsedArgs.gaps) ? parsedArgs.gaps.map(String) : []
      return { status: 'complete', plan, steps, findings, gaps, usageRecorded: true }
    }
    if (toolName === 'search_library') {
      const query = typeof parsedArgs.query === 'string' ? parsedArgs.query.trim() : ''
      if (Array.isArray(parsedArgs.plan) && !plan.length) {
        for (const item of parsedArgs.plan) if (typeof item === 'string') plan.push(item)
      }
      if (!query) continue
      const searchFn = reader && ext.searchAuthorized
        ? ext.searchAuthorized.bind(ext, reader)
        : service.search.bind(service)
      const result = await searchFn(
        { query, baseIds, topK: 5 },
        { ...readerSearchPolicy(reader), signal },
      )
      let hits = result.hits
      if (reader && ext.filterDocumentIds && hits.length) {
        const allowed = await ext.filterDocumentIds(reader, hits.map(hit => hit.docId), signal, true)
        hits = hits.filter(hit => allowed.has(hit.docId))
      }
      for (const hit of hits) {
        const source = `S${++seq}`
        evidence.push({ source, baseId: hit.baseId, docId: hit.docId, chunkId: hit.chunkId, title: hit.documentTitle, text: hit.text })
      }
      const stepRecord: PlannerProgressStep = { kind: 'search', query, hitCount: hits.length }
      steps.push(`Searched: ${query} (${hits.length} ${hits.length === 1 ? 'hit' : 'hits'})`)
      progress(`Searched: ${query}`, stepRecord)
    }
  }
  return { status: 'partial', plan, steps, findings: [], gaps: ['Research reached maximum steps.'], usageRecorded: false }
}

export function indexHandler(ctx: Context) {
  const service = ctx.knowledge
  const ext = service as KnowledgeService & IndexHostServiceExtension
  const configuredSlots = Number(process.env.DSH_KNOWLEDGE_PLANNER_SLOTS)
  const slotLimit = Number.isSafeInteger(configuredSlots) && configuredSlots > 0
    ? Math.min(MAX_RESEARCH_ADMITTED, configuredSlots)
    : 2
  const slots = new Capacity(slotLimit, MAX_RESEARCH_ADMITTED)
  const watchers = new Map<string, {
    run: string
    signal: AbortSignal
    reader?: IndexChatReader
    supersede: () => void
  }>()
  const activeResearch = new Map<string, { session: string; stop: AbortController }>()

  return async (connection: Channel) => {
    let signal = ext.serviceSignal ? AbortSignal.any([connection.signal, ext.serviceSignal]) : connection.signal
    const parsed = requestSchema.safeParse(
      await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(5000)])),
    )
    if (!parsed.success) {
      connection.send({ kind: 'error', code: 'invalid_request', message: parsed.error.issues[0]?.message ?? 'Invalid request.' })
      return
    }
    const req = parsed.data
    await untilAbort(service.whenReady(), signal)

    if (req.kind === 'health') return connection.send({ kind: 'health', version: 1 })
    if (req.kind === 'stopResearch') {
      const key = `${req.session}:${req.stopId}`
      const running = activeResearch.get(key)
      if (running) {
        running.stop.abort()
        activeResearch.delete(key)
        return connection.send({ kind: 'stopped' })
      }
      return connection.send({ kind: 'finished' })
    }

    const send = (value: unknown) => connection.send({ kind: 'result', value })
    const allowedOrigin = expectedOrigin(ctx, ext)

    if (req.kind === 'usage') {
      if (allowedOrigin && req.origin !== allowedOrigin) throw new Error('Public origins must match.')
      return send(splitChatReaderRequired() ? '' : buildUsagePrompt(service))
    }

    if (req.kind === 'watch') {
      if (allowedOrigin && req.origin !== allowedOrigin) throw new Error('Public origins must match.')
      const reader = req.reader === undefined ? undefined : verifyReader(ext, req.reader)
      if (!reader && (req.reader !== undefined || splitChatReaderRequired())) {
        return connection.send({ kind: 'error', code: 'reader_required', message: 'Chat reader session unavailable.' })
      }
      const prior = watchers.get(req.session)
      if (prior) {
        if (prior.reader?.user.id !== reader?.user.id) throw new Error('Turn already running.')
        prior.supersede()
      }
      const own = new AbortController()
      signal = AbortSignal.any([signal, own.signal, ...(reader ? [reader.signal] : [])])
      const run = randomBytes(32).toString('hex')
      const sharedHardware = process.env.DSH_KNOWLEDGE_SHARED_HARDWARE === '1'
      let reservation: string | undefined
      const entry = { run, signal, reader, supersede: () => own.abort() }
      watchers.set(req.session, entry)
      try {
        connection.send({ kind: 'watching', run, sharedHardware })
        for (;;) {
          // Client sends keepalive pings every 60s; reclaim half-open sockets after 150s of silence.
          const frame = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(150_000)]))
          if (frame.kind === 'interactive' && sharedHardware) {
            if (!reservation) {
              reservation = 'bridge:' + run
              ext.beginInteractiveEmbedding?.(reservation)
            }
            continue
          }
          if (frame.kind !== 'ping') return
          connection.send({ kind: 'pong' })
        }
      } catch (error) {
        if (own.signal.aborted) return
        if (!connection.signal.aborted && reader?.signal.aborted) {
          connection.send({ kind: 'cancel' })
          return
        }
        throw error
      } finally {
        if (reservation) ext.endInteractiveEmbedding?.(reservation)
        if (watchers.get(req.session) === entry) watchers.delete(req.session)
      }
    }

    const watch = watchers.get(req.session)
    if (!watch || watch.run !== req.run) throw new Error('Expired research turn.')
    const reader = watch.reader?.user
    signal = AbortSignal.any([signal, watch.signal])
    const check = () => {
      signal.throwIfAborted()
      if (
        (!reader && splitChatReaderRequired()) ||
        watchers.get(req.session) !== watch ||
        (reader && ext.auth?.sessionActive && !ext.auth.sessionActive(reader))
      ) {
        throw new Error('Expired research turn.')
      }
    }
    check()

    if (req.kind === 'bases') {
      if (!service.isEnabled()) throw new Error('Knowledge is disabled.')
      const visible = await resolveScopeBases(service, ext, undefined, reader, signal)
      check()
      const offset = req.offset ?? 0
      const limit = req.limit ?? 50
      if (req.baseId !== undefined) {
        if (!visible.some(base => base.id === req.baseId)) throw new Error('No visible library.')
        const outline = service.listBaseOutline(req.baseId)
        let allNodes = outline.nodes
        if (reader && ext.filterDocumentIds && allNodes.length) {
          const allowed = await ext.filterDocumentIds(reader, allNodes.map(node => node.docId), signal, true)
          check()
          allNodes = allNodes.filter(node => allowed.has(node.docId))
        }
        const nodes = allNodes.slice(offset, offset + limit)
        return send({ baseId: req.baseId, totalItems: allNodes.length, offset, limit, nodes })
      }
      const pageBases = visible.slice(offset, offset + limit)
      const baseList = pageBases.length === 0
        ? []
        : reader && ext.listBasesFor
          ? await ext.listBasesFor(reader, pageBases.map(base => base.id), signal)
          : service.listBases()
      check()
      const summaries = new Map(baseList.map(base => [base.id, base]))
      const items = pageBases.map(base => {
        const info = summaries.get(base.id)
        return {
          id: base.id,
          name: base.name,
          description: info?.description ?? '',
          documentCount: info?.documentCount ?? 0,
          chunkCount: info?.chunkCount ?? 0,
        }
      })
      return send({ totalItems: visible.length, offset, limit, bases: items })
    }

    if (req.kind === 'documents') {
      if (!service.isEnabled()) throw new Error('Knowledge is disabled.')
      const visible = await resolveScopeBases(service, ext, [req.baseId], reader, signal)
      check()
      if (!visible.some(base => base.id === req.baseId)) throw new Error('No visible library.')
      let docs = service.listDocuments(req.baseId)
      if (reader && ext.filterDocumentIds && docs.length) {
        const allowed = await ext.filterDocumentIds(reader, docs.map(doc => doc.id), signal, true)
        docs = docs.filter(doc => allowed.has(doc.id))
      }
      check()
      const offset = req.offset ?? 0
      const limit = req.limit ?? 50
      return send({
        baseId: req.baseId,
        totalItems: docs.length,
        offset,
        limit,
        documents: docs.slice(offset, offset + limit).map(doc => ({
          id: doc.id, title: doc.title, sourceType: doc.sourceType, chunkCount: doc.chunkCount,
        })),
      })
    }

    if (req.kind === 'search' || req.kind === 'read') {
      const text = await executeSearchOrRead(service, ext, req, signal, reader)
      check()
      return send(text)
    }

    if (req.kind === 'context') {
      const historyId = req.lifetime ? JSON.stringify([req.session, req.lifetime, reader?.id]) : req.session
      let policy: AutoRetrievePolicy | undefined
      if (reader) {
        const visible = await resolveScopeBases(service, ext, undefined, reader, signal)
        check()
        if (!visible.length) return send(null)
        policy = {
          allowedBaseIds: visible.map(base => base.id),
          search: ext.searchAuthorized ? ext.searchAuthorized.bind(ext, reader) : undefined,
          filterDocumentIds: ext.filterDocumentIds
            ? (docIds, filterSignal) => ext.filterDocumentIds!(reader, docIds, filterSignal, true)
            : undefined,
          disableRemoteRerank: true,
          searchOptions: readerSearchPolicy(reader),
        }
      }
      const background = await buildAutoRetrieveMessage(
        service,
        { id: historyId, inject() {} },
        req.text,
        signal,
        undefined,
        policy,
      )
      check()
      if (!background) return send(null)
      send(background.message)
      // Writing to the socket does not mean the agent accepted the message.
      const receipt = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      check()
      if (receipt.kind !== 'folded') return send(null)
      background.commit()
      return connection.send({ kind: 'committed' })
    }

    // req.kind === 'research'
    const bases = await resolveScopeBases(service, ext, req.baseIds, reader, signal)
    check()
    if (!bases.length) return connection.send({ kind: 'disabled' })
    const llm = ctx.get('llm' as never) as PlannerLlm | undefined
    const researchModel = process.env.DSH_KNOWLEDGE_RESEARCH_MODEL
    const researchProvider = process.env.DSH_KNOWLEDGE_RESEARCH_PROVIDER ?? 'private-router'
    if (!llm || !researchModel) return connection.send({ kind: 'unconfigured' })
    if (!slots.canAdmit(activeResearch.size)) return connection.send({ kind: 'busy' })

    const stopId = randomBytes(32).toString('hex')
    const jobId = randomBytes(32).toString('hex')
    const stopController = new AbortController()
    const key = `${req.session}:${stopId}`
    activeResearch.set(key, { session: req.session, stop: stopController })
    connection.send({ kind: 'approve', durable: false, stopId, jobId, harness: false })
    try {
      const approved = await untilAbort(connection.read(), AbortSignal.any([signal, stopController.signal, AbortSignal.timeout(185_000)]))
      if (approved.kind !== 'confirm') {
        if (approved.kind === 'decline') connection.send({ kind: 'declined' })
        return
      }
      check()
      const jobSignal = AbortSignal.any([signal, stopController.signal])
      const release = await slots.acquire(jobSignal)
      let progressSeq = 0
      const principal = createHash('sha256')
        .update(reader
          ? JSON.stringify([reader.kind ?? 'local', reader.directory?.userSid ?? reader.id])
          : JSON.stringify(['session', req.session]))
        .digest('hex')
      try {
        const report = await runPlannerResearch(
          service, ext, llm, researchModel, researchProvider,
          req, bases.map(base => base.id), reader, principal, jobSignal,
          (preview, step) => {
            check()
            if (step !== undefined) {
              connection.send({ kind: 'progress', seq: ++progressSeq, preview, step })
            } else {
              connection.send({ kind: 'activity', preview })
            }
          },
        )
        check()
        send(report)
      } finally {
        release()
      }
    } finally {
      activeResearch.delete(key)
    }
  }
}

export function registerIndexHost(ctx: Context): void {
  const socket = process.env.DSH_KNOWLEDGE_INDEX_SOCKET
  if (!socket) return
  ctx.effect(() => {
    const ready = serveIndex(socket, indexHandler(ctx))
    void ready.catch(error => ctx.logger('knowledge').error('Cannot start index connection', error))
    return async () => {
      const stop = await ready
      await stop()
    }
  }, 'knowledge: private index connection')
}
