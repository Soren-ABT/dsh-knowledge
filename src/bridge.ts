/** Harness-only role. No knowledge store, file handling or model installer. */
import { shouldPreemptForProvider } from './knowledge/interactive-provider.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { SEARCH_RESPONSE_MS } from './knowledge/search-timeout.js'
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { pageParameters } from './tool-knowledge/catalog.js'
import { exchange } from './tool-knowledge/index-channel.js'
import { registerActivity } from './tool-knowledge/research-activity.js'
import { registerResearchTool, type ResearchBridge } from './tool-knowledge/research-tool.js'
import { ResearchOutputLimit, type ResearchReport } from './tool-knowledge/research.js'
import { notConfirmed } from './tool-knowledge/research-credit.js'
import { citeChat } from './tool-knowledge/chat-citations.js'
import { foldBackground, userTextOf, type AutoRetrieveBackground } from './tool-knowledge/auto-retrieve.js'
import { modelSearchScope } from './knowledge/search-scope.js'
import { untilAbort } from './knowledge/shared-work.js'
import { splitChatReaderEnabled } from './knowledge/auth/chat-reader.js'
import { observeChatReader } from './tool-knowledge/chat-reader-admission.js'

interface Watch {
  message: string
  rpc?: string
  reader?: string
  cancel: () => void
  stop: AbortController
  ready: Promise<string>
  preempt?: () => void
}
function unavailable(reason: string): ResearchReport {
  return { status: 'unavailable', gaps: [reason], steps: [], plan: [], findings: [] }
}

export class IndexClient implements ResearchBridge {
  private readonly turns = new Map<string, Watch>()
  constructor(private readonly path: string, readonly origin: string) {}

  async watch(session: string, message: string, rpc: string | undefined, cancel: () => void, reader?: string) {
    const last = this.turns.get(session)
    if (last?.message === message) return last.ready
    last?.stop.abort()
    const stop = new AbortController()
    let resolve!: (run: string) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<string>((ok, fail) => { resolve = ok; reject = fail })
    const watch: Watch = { message, rpc, reader, cancel, stop, ready: promise }
    this.turns.set(session, watch)
    void exchange(this.path, stop.signal, async peer => {
      peer.send({ kind: 'watch', session, message, rpc, origin: this.origin, reader })
      const ack = await untilAbort(peer.read(), AbortSignal.timeout(10000))
      if (ack.kind !== 'watching' || typeof ack.run !== 'string') throw new Error('Index connection unavailable.')
      if (ack.sharedHardware === true) watch.preempt = () => peer.send({ kind: 'interactive' })
      resolve(ack.run)
      // A long chat can reach its approval step late in the turn. Keep the
      // watch alive independently of the five-minute research deadline.
      const timer = setInterval(() => {
        try { peer.send({ kind: 'ping' }) } catch { stop.abort() }
      }, 60_000)
      timer.unref()
      try {
        for (;;) {
          const update = await peer.read()
          if (update.kind === 'pong') continue
          if (update.kind === 'cancel' && !stop.signal.aborted) cancel()
          return
        }
      } finally { clearInterval(timer) }
    }).catch(reject).finally(() => {
      if (this.turns.get(session) === watch) this.end(session)
    })
    return promise
  }
  // A local turn can use several model requests. Hold once on its existing
  // watch so disposal, idle and disconnection all release the same reservation.
  async selectProvider<T extends { provider?: string } | undefined>(session: string, next: () => Promise<T>): Promise<T> {
    const watch = this.turns.get(session)
    const selected = await next()
    if (watch?.preempt && this.turns.get(session) === watch && shouldPreemptForProvider(selected?.provider)) {
      try { watch.preempt() } catch { this.end(session) }
      watch.preempt = undefined
    }
    return selected
  }

  end(session: string) {
    this.turns.get(session)?.stop.abort()
    this.turns.delete(session)
  }
  dispose() { for (const id of this.turns.keys()) this.end(id) }

  private async current(session: string) {
    const watch = this.turns.get(session)
    if (!watch) throw new Error('The index connection is unavailable. Start a new turn.')
    const run = await watch.ready
    watch.stop.signal.throwIfAborted()
    return { run, lifetime: watch.stop.signal }
  }

  async usage(signal?: AbortSignal): Promise<string> {
    const timeout = AbortSignal.timeout(2500)
    try {
      return await exchange(this.path, signal ? AbortSignal.any([signal, timeout]) : timeout, async peer => {
        peer.send({ kind: 'usage', origin: this.origin })
        const reply = await peer.read()
        return reply.kind === 'result' && typeof reply.value === 'string' ? reply.value : ''
      })
    } catch {
      signal?.throwIfAborted()
      return ''
    }
  }

  async request(session: string, signal: AbortSignal, payload: Record<string, unknown>,
    fold?: (message: AutoRetrieveBackground['message']) => unknown) {
    const { run, lifetime } = await this.current(session)
    return exchange(this.path, AbortSignal.any([lifetime, signal, AbortSignal.timeout(payload.kind === 'search' ? SEARCH_RESPONSE_MS : 60_000)]), async peer => {
      peer.send({ ...payload, session, run })
      const reply = await peer.read()
      if (reply.kind !== 'result') throw new Error('The indexer could not complete this request.')
      if (payload.kind !== 'context' || !reply.value) return reply.value
      signal.throwIfAborted()
      lifetime.throwIfAborted()
      const folded = fold ? fold(reply.value) : reply.value
      signal.throwIfAborted()
      lifetime.throwIfAborted()
      peer.send({ kind: 'folded' })
      if ((await peer.read()).kind !== 'committed') throw new Error('The retrieved context expired.')
      return folded
    })
  }

  execute: ResearchBridge['execute'] = async (args, session, signal, confirm, decide, progress) => {
    const original = this.turns.get(session)
    if (!original) throw new Error('The index connection is unavailable. Start a new turn.')
    const deadline = AbortSignal.timeout(500000)
    const caller = AbortSignal.any([signal, deadline])
    const payload = { kind: 'research', session, question: args.question, maxSteps: args.maxSteps,
      baseIds: modelSearchScope(args.baseId, args.baseIds) }
    let after = 0
    let approved = false
    let durable = false
    let retries = 0
    for (;;) {
      caller.throwIfAborted()
      try {
        if (retries) {
          const current = this.turns.get(session)
          if (current && current.message !== original.message) throw new Error('The research turn already ended.')
          await this.watch(session, original.message, original.rpc, original.cancel, original.reader)
        }
        const { run, lifetime } = await this.current(session)
        const cancellation = new AbortController()
        const guard = AbortSignal.any([lifetime, deadline, cancellation.signal])
        return await exchange(this.path, guard, async peer => {
          const stop = () => {
            // Let an explicit Stop reach the job before closing the subscriber.
            if (!durable || !approved) { cancellation.abort(); return }
            try { peer.send({ kind: 'cancel' }) } catch { cancellation.abort(); return }
            const timer = setTimeout(() => cancellation.abort(), 2500)
            timer.unref()
          }
          signal.addEventListener('abort', stop, { once: true })
          let active: AbortController | undefined
          try {
            caller.throwIfAborted()
            peer.send({ ...payload, run, ...(after ? { after } : {}) })
            const ack = await peer.read()
            if (ack.kind === 'disabled') return unavailable('No enabled knowledge base is available for this question.')
            if (ack.kind === 'duplicate') return unavailable(notConfirmed)
            if (ack.kind === 'unconfigured') return unavailable('Ask an administrator to configure an indexing server research model.')
            if (ack.kind === 'storage-required') return unavailable('The indexing server needs persistent storage for research.')
            if (ack.kind === 'conflict') return unavailable('A different investigation was already approved for this chat turn.')
            if (ack.kind !== 'approve' && ack.kind !== 'attached') throw new Error('Indexer unavailable.')
            durable ||= ack.durable === true
            if (ack.harness && !decide) return unavailable('Configure a chat model with tool support in Harness.')
            if (ack.kind === 'approve') {
              if (!approved) approved = await untilAbort(confirm(), caller)
              caller.throwIfAborted()
              if (!approved) {
                if (durable) {
                  peer.send({ kind: 'decline' })
                  await untilAbort(peer.read(), AbortSignal.timeout(2500)).catch(() => undefined)
                }
                return unavailable(notConfirmed)
              }
              peer.send({ kind: 'confirm' })
            } else approved = true
            for (;;) {
              const packet = await peer.read()
              if (packet.kind === 'progress') {
                if (durable && (!Number.isSafeInteger(packet.seq) || packet.seq !== after + 1)) {
                  throw new Error('Research timeline is out of order.')
                }
                if (durable) { after = packet.seq; retries = 0 }
                progress(packet.preview, packet.step)
              } else if (packet.kind === 'result') {
                caller.throwIfAborted()
                return packet.value as ResearchReport
              } else if (packet.kind === 'pause') {
                active?.abort()
                progress('Paused until you reopen this chat.')
              } else if (packet.kind === 'decide' && ack.harness && decide) {
                active?.abort()
                active = new AbortController()
                const request = AbortSignal.any([guard, peer.signal, active.signal])
                const reply = (value: object) => {
                  if (!request.aborted) peer.send({ kind: 'decision', attempt: packet.attempt, ...value })
                }
                void decide(packet.state, request).then(action => reply({ action }), error =>
                  reply(error instanceof ResearchOutputLimit ? { truncated: true } : { failed: true })).catch(() => active?.abort())
              } else throw new Error('Research stopped on the indexing server.')
            }
          } finally {
            active?.abort()
            signal.removeEventListener('abort', stop)
          }
        })
      } catch (error) {
        caller.throwIfAborted()
        if (!durable || !approved || ++retries > 8) throw error
        await delay(Math.min(retries * 500, 2500), undefined, { signal: caller, ref: false })
      }
    }
  }

}

const output = {
  schema: { type: 'object', additionalProperties: false, properties: { text: { type: 'string', required: true } } } as const,
  render: (_args: unknown, value: { text: string }) => [{ type: 'text' as const, text: value.text }],
}

export const inject = ['tools', 'systemPrompt', 'webServer']
export function apply(ctx: Context) {
  const remote = process.env.DSH_KNOWLEDGE_SERVER_URL
  if (remote && !remote.startsWith('tls://')) throw new Error('Knowledge server requires tls://hostname:port.')
  const socket = remote || process.env.DSH_KNOWLEDGE_BRIDGE_SOCKET
  const origin = process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN
  if (!socket || !origin || new URL(origin).origin !== origin ||
      !(origin.startsWith('https://') || /^http:\/\/127\.0\.0\.1:\d+$/.test(origin))) {
    throw new Error('Configure the knowledge server or private index socket and public HTTPS origin for the chat bridge.')
  }
  const client = new IndexClient(socket, origin)
  const readerFor = splitChatReaderEnabled() ? observeChatReader(ctx, origin) : undefined
  ctx.effect(() => () => client.dispose(), 'knowledge: disconnect from indexer')
  registerActivity(ctx)
  registerResearchTool(ctx, client)
  ctx.on('llm/stream', (options, next) => citeChat(options, next(), origin))
  ctx.on('agent/request', ({ agent }, next) => agent?.id ? client.selectProvider(agent.id, next) : next())
  ctx.on('agent/status', ({ agent, status }) => { if (status === 'idle') client.end(agent.id) })
  // Idle closes the watch, but only disposal ends the retrieval lifetime.
  const lifetimes = new Map<string, { lifetime: string; delivered: boolean }>()
  ctx.on('agent/disposed', ({ agent }) => {
    lifetimes.delete(agent.id)
    client.end(agent.id)
  })
  ctx.on('agent/pre-step', async ({ agent, messages, signal }, next) => {
    const decision = await next()
    if (decision.kind !== 'enter' || signal.aborted) return decision
    const prompt = [...decision.messages].reverse().find(m => m.source?.kind === 'user')
    if (!prompt) return decision
    const source = prompt.source
    const rpc = source && 'rpcId' in source && typeof source.rpcId === 'string' ? source.rpcId : undefined
    try {
      const state = lifetimes.get(agent.id) ?? { lifetime: randomUUID(), delivered: false }
      lifetimes.set(agent.id, state)
      await client.watch(agent.id, prompt.id, rpc, () => {
        if (agent.status === 'running') agent.cancel({ kind: 'user' }, { keepInbox: true })
      }, readerFor?.(agent.id, messages))
      const text = userTextOf(messages)
      if (!text || text.length > 16000) return decision
      const folded = await client.request(agent.id, signal, { kind: 'context', text, ...state },
        message => foldBackground(decision.messages, messages, message as never))
      if (folded && !signal.aborted) {
        state.delivered = true
        return { ...decision, messages: folded }
      }
    } catch {
      signal.throwIfAborted()
      // A disconnected indexer must not prevent unrelated chat. Explicit
      // searches still return an error rather than an empty search result.
    }
    return decision
  })
  // The synchronous section provider cannot query the indexer. Resolve
  // policy for this assembly only, without caching another turn's settings.
  ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
    const assembly = await next()
    const text = await client.usage(context.signal)
    if (text) assembly.sections.push({ name: 'knowledge:usage', text, interpolate: false })
    return assembly
  })
  ctx.tools.register(defineTool({
    name: 'knowledge_search', description: 'Search internal documents for evidence and clickable citations.',
    parameters: { query: { type: 'string', required: true },
      baseId: { type: 'string', description: 'One enabled base. Omit when using baseIds.' }, baseIds: { type: 'array', items: { type: 'string' } },
      topK: { type: 'number', description: '1–8 passages.' } },
    output,
    async execute(args, exec) {
      return { text: String(await client.request(exec.agent?.id ?? '', exec.signal, { kind: 'search', query: args.query,
        topK: args.topK, baseIds: modelSearchScope(args.baseId, args.baseIds) })) }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'knowledge_read_document', description: 'Read one bounded passage from a visible document using its zero-based chunk index.',
    parameters: { documentId: { type: 'string', required: true }, index: { type: 'number', required: true } }, output,
    async execute(args, exec) {
      return { text: String(await client.request(exec.agent?.id ?? '', exec.signal, { ...args, kind: 'read' })) }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'knowledge_list_bases', description: 'List enabled libraries or give a baseId to outline its folders and documents.',
    parameters: { ...pageParameters, baseId: { type: 'string' } }, output,
    async execute(args, exec) {
      return { text: JSON.stringify(await client.request(exec.agent?.id ?? '', exec.signal, { ...args, kind: 'bases' })) }
    },
  }))
  ctx.tools.register(defineTool({
    name: 'knowledge_list_documents', description: 'Browse documents and their IDs in one visible library.',
    parameters: { ...pageParameters, baseId: { type: 'string', required: true } }, output,
    async execute(args, exec) {
      return { text: JSON.stringify(await client.request(exec.agent?.id ?? '', exec.signal, { ...args, kind: 'documents' })) }
    },
  }))
}
