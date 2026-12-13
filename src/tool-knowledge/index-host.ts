import { documentPage, libraryPage } from './catalog.js'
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

const id = z.string().min(1).max(160)
const page = { offset: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(), limit: z.number().int().min(1).max(100).optional() }
const scope = z.array(id).max(128).optional()
const session = z.object({ session: id })
const turn = session.extend({ run: z.string().regex(/^[a-f0-9]{64}$/) })
const request = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('usage'), origin: z.string().max(512) }),
  session.extend({ kind: z.literal('watch'), origin: z.string().max(512), message: id, rpc: id.optional() }),
  turn.extend({ kind: z.literal('context'), lifetime: z.string().uuid().optional(), delivered: z.boolean().optional(), text: z.string().max(16000) }),
  turn.extend({ kind: z.literal('bases'), baseId: id.optional(), ...page }),
  turn.extend({ kind: z.literal('documents'), baseId: id, ...page }),
  turn.extend({ kind: z.literal('search'), query: z.string().trim().min(1).max(2000), baseIds: scope,
    topK: z.number().int().min(1).max(8).optional() }),
  turn.extend({ kind: z.literal('read'), documentId: id, index: z.number().int().nonnegative().max(10000000) }),
  turn.extend({ kind: z.literal('research'), question: z.string().trim().min(1).max(2000), baseIds: scope,
    maxSteps: z.number().int().min(3).max(16).optional() }),
])
type Request = z.infer<typeof request>

function scopeOf(service: KnowledgeService, baseIds?: string[]) {
  if (!service.isEnabled()) return []
  return service.resolveInvocationScope(baseIds).enabled.filter(b => service.baseVisibleToService(b.id))
}

// Only bounded, model-visible text crosses this channel. In particular a
// SearchHit may also contain neighboring text and private storage metadata.
async function excerpts(service: KnowledgeService, req: Extract<Request, {kind: 'search' | 'read'}>, signal: AbortSignal) {
  const bases = scopeOf(service, req.kind === 'search' ? req.baseIds : undefined).map(b => b.id)
  if (!bases.length) return 'No visible libraries.'
  const guards = new Map<string, () => boolean>()
  const accepts = (doc: string) => {
    if (!guards.has(doc)) guards.set(doc, service.documentReadGuard(doc))
    return guards.get(doc)!()
  }
  const omitted = service.omittedFor(req.session)
  const query = req.kind === 'search' ? req.query : ''
  const result = req.kind === 'search'
    ? await service.search({ query, baseIds: bases, topK: req.topK ?? 4 }, {
      signal: AbortSignal.any([signal, AbortSignal.timeout(SEARCH_TIMEOUT_MS)]),
      deadlineAt: Date.now() + SEARCH_TIMEOUT_MS, accepts, omitted,
    })
    : undefined
  const hits = req.kind === 'read' ? (() => {
      const doc = requireDocumentEnabled(service, req.documentId)
      if (!bases.includes(doc.baseId) || !accepts(doc.id)) return []
      const chunk = service.chunkAtIndex(doc.id, req.index)
      return chunk ? [{ ...chunk, chunkId: chunk.id, docId: doc.id, documentTitle: doc.title, baseId: doc.baseId, score: 1 }] : []
    })() : result!.hits
  signal.throwIfAborted()
  const visible = new Set(scopeOf(service, bases).map(base => base.id))
  const lines: string[] = []
  for (const hit of hits) {
    if (!guards.get(hit.docId)?.() || !visible.has(hit.baseId) || omitted.has(hit.chunkId) ||
        !service.documentVisibleToService(hit.docId)) continue
    lines.push(portableEvidence(sourceLabel(hit), hit.text, clipRange(hit.text, query, 480), service.citationFor(hit)))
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
  const slots = new Capacity(2, 0, () => new Error('Research at capacity.'))
  const watchers = new Map<string, Channel>()
  return async (connection: Channel) => {
    const signal = AbortSignal.any([connection.signal, service.serviceSignal])
    const req = request.parse(await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(5000)])))
    await untilAbort(service.whenReady(), signal)
    const send = (value: unknown) => connection.send({ kind: 'result', value })
    if (req.kind === 'usage') {
      if (req.origin !== service.citationOrigin()) throw new Error('Public origins must match.')
      return send(knowledgeUsage(service))
    }
    if (req.kind === 'watch') {
      if (req.origin !== service.citationOrigin()) throw new Error('Public origins must match.')
      if (watchers.has(req.session)) throw new Error('Turn already running.')
      watchers.set(req.session, connection)
      const sharedHardware = process.env.DSH_KNOWLEDGE_SHARED_HARDWARE === '1'
      let reservation: string | undefined
      try {
        presence.begin(req.session, req.message, req.rpc, () => {
          if (!connection.signal.aborted) connection.send({ kind: 'cancel' })
        })
        const run = presence.currentRun(req.session)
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
      } finally {
        if (reservation) service.endInteractiveEmbedding(reservation)
        watchers.delete(req.session)
        presence.end(req.session)
      }
      return
    }
    const check = () => {
      signal.throwIfAborted()
      if (!watchers.has(req.session) || presence.currentRun(req.session) !== req.run) throw new Error('Expired research turn.')
    }
    check()
    if (req.kind === 'bases' || req.kind === 'documents') {
      if (!service.isEnabled()) throw new Error('Knowledge is disabled.')
      if (req.baseId !== undefined && !scopeOf(service).some(base => base.id === req.baseId)) throw new Error('No visible library.')
      return send(req.kind === 'bases' ? libraryPage(service, req) : documentPage(service, req, false))
    }
    if (req.kind === 'search' || req.kind === 'read') {
      const text = await excerpts(service, req, signal)
      check()
      return send(text)
    }
    if (req.kind === 'context') {
      const context = await retrieveForTurn(service, {
        id: req.session, delivered: req.delivered,
        historyId: req.lifetime && JSON.stringify([req.session, req.lifetime]), inject() {},
      }, req.text, signal, true)
      check()
      if (!context?.current()) return send(null)
      send(context.message)
      // Writing to the socket does not mean the agent accepted the message.
      const receipt = await untilAbort(connection.read(), AbortSignal.any([signal, AbortSignal.timeout(5000)]))
      check()
      if (receipt.kind !== 'folded' || !context.current()) return send(null)
      context.commit()
      return connection.send({ kind: 'committed' })
    }
    if (!researchRequest(service, req).bases.length) return connection.send({ kind: 'disabled' })
    const config = service.getConfig()
    const harness = config.researchPlacement === 'harness'
    const route = harness ? undefined : indexerRoute()
    const llm = ctx.get('llm')
    if (!harness && (!route || !llm)) return connection.send({ kind: 'unconfigured' })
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
      const report = await runResearch(service, {
        presence: run, placement: harness ? 'harness' : 'indexer', question: req.question, baseIds: req.baseIds, maxSteps: req.maxSteps, agentId: req.session, signal, progress,
      }, (state, deadline) => {
        check()
        return decide(state, deadline)
      })
      check()
      if (report.status === 'complete') {
        report.usageRecorded = await service.tryRecordResearch(run.runId, run.userId(), signal)
        check()
      }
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
