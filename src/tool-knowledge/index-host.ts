import { MAX_RESEARCH_EVENTS } from './research-limits.js'
import { researchRead } from './research-read.js'
import { createHash, randomBytes } from 'node:crypto'
import { documentPage, libraryPage, readerCatalog } from './catalog.js'
import { chatReaderPattern, splitChatReaderRequired, verifyChatReader, type ChatReader } from '../knowledge/auth/chat-reader.js'
import type { SessionUser } from '../knowledge/auth/session.js'
import type { Context } from '@deepseek-ai/cordis'
import { SEARCH_TIMEOUT_MS } from '../knowledge/search-timeout.js'
import { z } from 'zod'
import type { KnowledgeService } from '../knowledge/index.js'
import { Capacity, untilAbort } from '../knowledge/shared-work.js'
import { serveIndex, type Channel } from './index-channel.js'
import { researchRequest, runResearch, ResearchOutputLimit, type Decide } from './research.js'
import { indexerRoute, modelDecisions } from './research-tool.js'
import { clipRange, portableEvidence, searchNotices, sourceLabel, CITATION_GUIDANCE } from './render.js'
import { requireDocumentEnabled, knowledgeUsage } from './tool-access.js'
import { retrieveForTurn } from './auto-retrieve.js'
import { IndexResearchJobs } from './index-research-jobs.js'

const id = z.string().min(1).max(160)
const page = { offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(), limit: z.number().int().min(1).max(100).optional() }
const scope = z.array(id).max(128).optional()
const session = z.object({ session: id })
const turn = session.extend({ run: z.string().regex(/^[a-f0-9]{64}$/) })
const request = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('health') }),
  session.extend({ kind: z.literal('stopResearch'), stopId: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.object({ kind: z.literal('usage'), origin: z.string().max(512) }),
  session.extend({ kind: z.literal('watch'), origin: z.string().max(512), message: id, rpc: id.optional(), reader: z.string().regex(chatReaderPattern).optional(),
    resumeJob: z.string().regex(/^[a-f0-9]{64}$/).optional() }),
  turn.extend({ kind: z.literal('context'), lifetime: z.string().uuid().optional(), delivered: z.boolean().optional(), text: z.string().max(16000) }),
  turn.extend({ kind: z.literal('bases'), baseId: id.optional(), ...page }),
  turn.extend({ kind: z.literal('documents'), baseId: id, ...page }),
  turn.extend({ kind: z.literal('search'), query: z.string().trim().min(1).max(2000), baseIds: scope,
    topK: z.number().int().min(1).max(8).optional() }),
  turn.extend({ kind: z.literal('read'), documentId: id, index: z.number().int().nonnegative().max(10000000) }),
  turn.extend({ kind: z.literal('research'), question: z.string().trim().min(1).max(2000), baseIds: scope,
    activity: z.boolean().optional(),
    maxSteps: z.number().int().min(3).max(16).optional(), after: z.number().int().min(0).max(MAX_RESEARCH_EVENTS).optional() }),
])
type Request = z.infer<typeof request>

function scopeOf(service: KnowledgeService, baseIds?: string[], reader?: SessionUser) {
  if (!service.isEnabled()) return []
  return service.resolveInvocationScope(baseIds).enabled.filter(b => reader ? service.baseEligibleForReaderTools(b.id) : service.baseVisibleToService(b.id))
}

// Only bounded, model-visible text crosses this channel. In particular a
// SearchHit may also contain neighboring text and private storage metadata.
async function excerpts(service: KnowledgeService, req: Extract<Request, {kind: 'search' | 'read'}>, signal: AbortSignal, reader?: SessionUser) {
  const bases = scopeOf(service, req.kind === 'search' ? req.baseIds : undefined, reader).map(b => b.id)
  if (!bases.length) return reader ? 'No matching passages.' : 'No visible libraries.'
  const guards = new Map<string, () => boolean>()
  const accepts = (doc: string) => {
    if (!guards.has(doc)) guards.set(doc, service.documentReadGuard(doc))
    return guards.get(doc)!()
  }
  const omitted = service.omittedFor(req.session)
  const query = req.kind === 'search' ? req.query : ''
  if (req.kind === 'read' && reader && !await service.canAccessDocument(reader, req.documentId, signal, true)) return 'No matching passages.'
  const readDocument = req.kind === 'read'
    ? reader ? service.getDocumentHeader(req.documentId) : requireDocumentEnabled(service, req.documentId)
    : undefined
  if (readDocument && (!bases.includes(readDocument.baseId) || !accepts(readDocument.id))) return 'No matching passages.'
  const search = reader ? service.searchAuthorized.bind(service, reader) : service.search.bind(service)
  const result = req.kind === 'search'
    ? await search({ query, baseIds: bases, topK: req.topK ?? 4 }, {
      focus: true,
      ...(reader && { freshPermissions: true, rerank: 'skip' as const }),
      signal: AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]),
      deadlineAt: Date.now() + SEARCH_TIMEOUT_MS, accepts, omitted,
    })
    : undefined
  const hits = req.kind === 'read' && readDocument ? (() => {
    const chunk = service.chunkAtIndex(readDocument.id, req.index)
    return chunk ? [{ ...chunk, chunkId: chunk.id, docId: readDocument.id, documentTitle: readDocument.title, baseId: readDocument.baseId, score: 1 }] : []
  })() : result!.hits
  const allowed = reader ? await service.filterDocumentIds(reader, hits.map(hit => hit.docId), signal, true) : undefined
  signal.throwIfAborted()
  const visible = new Set(scopeOf(service, bases, reader).map(base => base.id))
  const lines: string[] = []
  for (const hit of hits) {
    if (!guards.get(hit.docId)?.() || !visible.has(hit.baseId) || omitted.has(hit.chunkId) ||
        !(allowed ? allowed.has(hit.docId) : service.documentVisibleToService(hit.docId))) continue
    const budget = req.kind === 'read' ? 480 : lines.length < 2 ? 320 : 150
    lines.push(portableEvidence(sourceLabel(hit), hit.text, clipRange(hit.text, query, budget), service.citationFor(hit)))
  }
  const { warning, unavailable } = result ? searchNotices(result) : { warning: '', unavailable: false }
  return warning + (lines.length ? CITATION_GUIDANCE + '\n\n' + lines.join('\n\n')
    : unavailable ? 'Search unavailable.' : 'No matching passages.')
}

function harnessDecisions(connection: Channel): Decide {
  let seq = 0
  // Keep exactly one outstanding read even when a viewer leaves mid-step.
  // An interrupted response cannot be used for a later attempt.
  let pending: Promise<any> | undefined
  return async (state, signal) => {
    const attempt = ++seq
    connection.send({ kind: 'decide', attempt, state })
    const pause = () => {
      if (!connection.signal.aborted) connection.send({ kind: 'pause', attempt })
    }
    signal.addEventListener('abort', pause, { once: true })
    try {
      for (;;) {
        pending ??= connection.read()
        const next = await untilAbort(pending, signal)
        pending = undefined
        if (next.kind !== 'decision') throw new Error('Unexpected research response.')
        if (next.attempt !== attempt) continue
        if (next.truncated) throw new ResearchOutputLimit()
        if (next.failed) throw new Error('Harness model unavailable.')
        return next.action
      }
    } finally { signal.removeEventListener('abort', pause) }
  }
}

export function indexHandler(ctx: Context) {
  const service = ctx.knowledge
  const presence = service.chatPresence
  const durable = new IndexResearchJobs(service)
  const slots = new Capacity(2, 0, () => new Error('Research at capacity.'))
  const watchers = new Map<string, { run: string; presenceRun: string | undefined; signal: AbortSignal; reader?: ChatReader }>()
  return async (connection: Channel) => {
    let signal = AbortSignal.any([connection.signal, service.serviceSignal])
    const req = request.parse(await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(5000)])))
    await untilAbort(service.whenReady(), signal)
    if (req.kind === 'health') return connection.send({ kind: 'health', version: 1 })
    if (req.kind === 'stopResearch') {
      return connection.send({ kind: await durable.cancel(req.session, req.stopId) })
    }
    const send = (value: unknown) => connection.send({ kind: 'result', value })
    if (req.kind === 'usage') {
      if (req.origin !== service.citationOrigin()) throw new Error('Public origins must match.')
      return send(splitChatReaderRequired() ? '' : knowledgeUsage(service))
    }
    if (req.kind === 'watch') {
      if (req.origin !== service.citationOrigin()) throw new Error('Public origins must match.')
      if (watchers.has(req.session)) throw new Error('Turn already running.')
      const reader = req.reader === undefined ? undefined : verifyChatReader(service.auth, req.reader)
      if (!reader && (req.reader !== undefined || splitChatReaderRequired())) throw new Error('Chat reader session unavailable.')
      if (reader) signal = AbortSignal.any([signal, reader.signal])
      const run = randomBytes(32).toString('hex')
      const sharedHardware = process.env.DSH_KNOWLEDGE_SHARED_HARDWARE === '1'
      let reservation: string | undefined
      try {
        presence.begin(req.session, req.message, req.rpc, () => {
          if (!connection.signal.aborted) connection.send({ kind: 'cancel' })
        }, reader?.user.id)
        const presenceRun = presence.currentRun(req.session)
        if (req.resumeJob && (!reader || !presenceRun || !durable.canResume(req.resumeJob, presenceRun, reader))) {
          return connection.send({ kind: 'error' })
        }
        watchers.set(req.session, { run, presenceRun, signal, reader })
        connection.send({ kind: 'watching', run, sharedHardware })
        for (;;) {
          const frame = await untilAbort(connection.read(), signal)
          if (frame.kind === 'interactive' && sharedHardware) {
            if (!reservation) {
              reservation = 'bridge:' + run
              service.beginInteractiveEmbedding(reservation)
            }
            continue
          }
          if (frame.kind !== 'ping') return
          connection.send({ kind: 'pong' })
        }
      } catch (error) {
        if (!connection.signal.aborted && reader?.signal.aborted) {
          connection.send({ kind: 'cancel' })
          return
        }
        throw error
      } finally {
        if (reservation) service.endInteractiveEmbedding(reservation)
        watchers.delete(req.session)
        presence.end(req.session)
      }
      return
    }
    const watch = watchers.get(req.session)
    if (!watch || watch.run !== req.run) throw new Error('Expired research turn.')
    const reader = watch.reader?.user
    signal = AbortSignal.any([signal, watch.signal])
    const check = () => {
      signal.throwIfAborted()
      if ((!reader && splitChatReaderRequired()) || watchers.get(req.session) !== watch || presence.currentRun(req.session) !== watch.presenceRun ||
        (reader && !service.auth.sessionActive(reader))) throw new Error('Expired research turn.')
    }
    check()
    if (req.kind === 'bases' || req.kind === 'documents') {
      if (!service.isEnabled()) throw new Error('Knowledge is disabled.')
      if (reader) {
        const page = await readerCatalog(service, reader, req, signal)
        check()
        return send(page)
      }
      if (req.baseId !== undefined && !scopeOf(service).some(base => base.id === req.baseId)) throw new Error('No visible library.')
      return send(req.kind === 'bases' ? libraryPage(service, req) : documentPage(service, req, false))
    }
    if (req.kind === 'search' || req.kind === 'read') {
      const text = await excerpts(service, req, signal, reader)
      check()
      return send(text)
    }
    if (req.kind === 'context') {
      const context = await retrieveForTurn(service, {
        id: req.session, delivered: req.delivered,
        historyId: req.lifetime && JSON.stringify([req.session, req.lifetime, reader?.id]), inject() {},
      }, req.text, signal, true, reader)
      check()
      if (!context?.current() || (context.recheck && !await context.recheck())) return send(null)
      check()
      send(context.message)
      // Writing to the socket does not mean the agent accepted the message.
      const receipt = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      check()
      if (receipt.kind !== 'folded' || !context.current() || (context.recheck && !await context.recheck())) return send(null)
      check()
      context.commit()
      return connection.send({ kind: 'committed' })
    }
    const candidates = researchRequest(service, { ...req, reader }).bases
    const baseIds = reader ? (await researchRead(signal, active => Promise.all(candidates.map(async id =>
      await service.canAccessBase(reader, id, active, true) ? id : undefined)))).filter(id => id !== undefined) : candidates
    check()
    const indexerOnly = process.env.DSH_KNOWLEDGE_INDEXER_ONLY === '1'
    const durableReader = indexerOnly ? watch.reader : undefined
    if (!baseIds.length && !durableReader) return connection.send({ kind: 'disabled' })
    const config = service.getConfig()
    const harness = !indexerOnly && config.researchPlacement === 'harness'
    const route = harness ? undefined : indexerRoute()
    const llm = ctx.get('llm')
    if (!harness && (!route || !llm)) return connection.send({ kind: 'unconfigured' })
    if (durableReader && watch.presenceRun) {
      // Apply router fairness to the authenticated reader across all their
      // chats. Keep the account name and directory ID out of model payloads.
      const { user } = durableReader
      const principal = createHash('sha256').update(JSON.stringify([user.kind, user.directory?.userSid ?? user.id])).digest('hex')
      return durable.handle(connection, {
        ...req, turnId: watch.presenceRun, reader: durableReader, allowedBases: baseIds,
        markRunning: () => { presence.research(req.session) },
      }, signal, check, modelDecisions(llm!, route!, principal))
    }
    if (!presence.claim(req.session)) return connection.send({ kind: 'duplicate' })
    connection.send({ kind: 'approve', harness })
    const approved = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(185000)]))
    if (approved.kind !== 'confirm') return
    check()
    const release = await slots.acquire(1, signal)
    try {
      const run = presence.research(req.session, harness ? config.researchDisconnectSeconds ?? 15 : undefined)!
      const decide = harness ? harnessDecisions(connection) : modelDecisions(llm!, route!)
      const progress = (preview: string, step?: unknown) => {
        check()
        connection.send({ kind: 'progress', preview, step })
      }
      progress(harness ? 'Planning in Harness…' : 'Planning on the indexing server…')
      let recheck: (() => Promise<void>) | undefined
      const report = await runResearch(service, {
        presence: run, placement: harness ? 'harness' : 'indexer', question: req.question,
        baseIds: reader ? baseIds : req.baseIds, maxSteps: req.maxSteps, agentId: req.session, signal, progress, reader,
        retainDeliveryCheck: verify => { recheck = verify },
      }, (state, deadline) => {
        check()
        return decide(state, deadline)
      })
      check()
      if (report.status === 'complete') {
        report.usageRecorded = await service.tryRecordResearch(run.runId, run.userId(), signal)
        check()
      }
      if (reader) await recheck?.()
      check()
      send(report)
    } finally { release() }
  }
}

export function registerIndexHost(ctx: Context) {
  const socket = process.env.DSH_KNOWLEDGE_INDEX_SOCKET
  if (!socket) return
  ctx.effect(() => {
    const ready = serveIndex(socket, indexHandler(ctx))
    void ready.catch(error => ctx.logger('knowledge').error('Cannot start index connection', error))
    return async () => { const stop = await ready; await stop() }
  }, 'knowledge: private index connection')
}
