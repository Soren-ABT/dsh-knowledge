import { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { exchange, untilAbort } from '../src/tool-knowledge/index-channel.js'
import { indexHandler, type IndexHostServiceExtension, type IndexReaderUser } from '../src/tool-knowledge/index-host.js'
import { readerSearchPolicy } from '../src/tool-knowledge/reader-policy.js'
import { IndexClient, registerBridge, researchOutputSchema } from '../src/bridge.js'
import { apply as applyToolKnowledge } from '../src/tool-knowledge/index.js'
import { registerPublicViewer } from '../src/tool-knowledge/bridge-viewer.js'
import { observeChatReader } from '../src/tool-knowledge/chat-reader-admission.js'
import { mountNativeTools } from './helpers/native-tools.js'

const READER_TOKEN = 'A'.repeat(43)
const ORIGIN = 'https://kb.example'

function createReaderFixture(overrides: Partial<IndexHostServiceExtension> & {
  bases?: Array<{ id: string; name: string }>
  outlineNodes?: Array<{ depth: number; docId: string; title: string; type: string; status: string }>
  searchHits?: Array<Record<string, unknown>>
  llm?: unknown
} = {}) {
  const prevChatReaders = process.env.DSH_KNOWLEDGE_CHAT_READERS
  const prevReqReader = process.env.DSH_KNOWLEDGE_REQUIRE_READER
  const prevModel = process.env.DSH_KNOWLEDGE_RESEARCH_MODEL
  process.env.DSH_KNOWLEDGE_CHAT_READERS = '1'
  delete process.env.DSH_KNOWLEDGE_REQUIRE_READER
  if (overrides.llm) process.env.DSH_KNOWLEDGE_RESEARCH_MODEL = 'test-planner'

  const readerUser: IndexReaderUser = { id: 'reader-1', name: 'Alice', kind: 'local' }
  const readerAbort = new AbortController()
  const bases = overrides.bases ?? [
    { id: 'base-public', name: 'Public' },
    { id: 'base-secret', name: 'Secret' },
  ]
  const searchCalls: Array<{ req: unknown; options: unknown; authorized: boolean }> = []
  const rerankSettingsCalls: unknown[] = []

  const service = {
    isEnabled: () => true,
    whenReady: async () => {},
    getConfig: () => ({
      autoRetrieve: true,
      autoRetrieveWeight: 3,
      autoRetrieveCitation: true,
      rerankModel: 'remote-reranker',
      rerankBaseUrl: 'https://rerank.example',
      rerankApiKey: 'secret-key',
    }),
    getConfigFor: () => ({
      autoRetrieve: true,
      autoRetrieveWeight: 3,
      injectUsagePrompt: true,
      rerankModel: 'remote-reranker',
      rerankBaseUrl: 'https://rerank.example',
      rerankApiKey: 'secret-key',
      embeddingProvider: 'none',
      embeddingModel: '',
    }),
    rerankSettings: (participating: unknown) => {
      rerankSettingsCalls.push(participating)
      return { model: 'remote-reranker', baseUrl: 'https://rerank.example', apiKey: 'secret-key' }
    },
    resolveInvocationScope: (requested?: string[]) => {
      const enabled = requested ? bases.filter(b => requested.includes(b.id)) : bases
      return { all: bases, enabled }
    },
    listBases: () => bases.map(b => ({ ...b, description: '', documentCount: 2, chunkCount: 2 })),
    listBaseOutline: (baseId: string) => ({
      baseId,
      totalItems: (overrides.outlineNodes ?? []).length,
      nodes: overrides.outlineNodes ?? [],
    }),
    listDocuments: () => [],
    search: async (req: unknown, options: unknown) => {
      searchCalls.push({ req, options, authorized: false })
      return {
        query: (req as { query: string }).query,
        mode: 'lexical',
        scoreKind: 'lexical_relevance' as const,
        hits: overrides.searchHits ?? [],
        total: (overrides.searchHits ?? []).length,
        reranked: false,
        elapsedMs: 1,
      }
    },
    warn: () => {},
    auth: {
      mode: () => 'local',
      sessionActive: () => true,
      chatReaders: new Map([[READER_TOKEN, { user: readerUser, signal: readerAbort.signal }]]),
    },
    citationOrigin: () => ORIGIN,
    ...overrides,
    ...(overrides.searchAuthorized ? {
      searchAuthorized: async (user: IndexReaderUser, req: unknown, options: unknown) => {
        searchCalls.push({ req, options, authorized: true })
        return overrides.searchAuthorized!(user, req as never, options as never)
      },
    } : {}),
  }

  const ctx = {
    knowledge: service,
    get(name: string) {
      if (name === 'llm') return overrides.llm
      return undefined
    },
  }

  const handler = indexHandler(ctx as never)
  const cleanup = () => {
    readerAbort.abort()
    if (prevChatReaders === undefined) delete process.env.DSH_KNOWLEDGE_CHAT_READERS
    else process.env.DSH_KNOWLEDGE_CHAT_READERS = prevChatReaders
    if (prevReqReader === undefined) delete process.env.DSH_KNOWLEDGE_REQUIRE_READER
    else process.env.DSH_KNOWLEDGE_REQUIRE_READER = prevReqReader
    if (prevModel === undefined) delete process.env.DSH_KNOWLEDGE_RESEARCH_MODEL
    else process.env.DSH_KNOWLEDGE_RESEARCH_MODEL = prevModel
  }

  return { handler, searchCalls, rerankSettingsCalls, cleanup }
}

async function openWatch(
  handler: ReturnType<typeof indexHandler>,
  session: string,
  reader?: string,
) {
  const stop = new AbortController()
  let resolveRun!: (run: string) => void
  const ready = new Promise<string>(resolve => { resolveRun = resolve })
  const loop = exchange(handler, stop.signal, async peer => {
    peer.send({ kind: 'watch', session, message: 'msg-1', origin: ORIGIN, ...(reader ? { reader } : {}) })
    const ack = await peer.read()
    resolveRun(ack.run)
    await peer.read()
  }).catch(() => {})
  const run = await ready
  return {
    run,
    close: async () => {
      stop.abort()
      await loop
    },
  }
}

describe('Carbon Audit #1 backport regressions', () => {
  it('untilAbort attaches rejection handler when signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort(new Error('already-aborted'))
    let unhandled = false
    const onUnhandled = () => { unhandled = true }
    process.on('unhandledRejection', onUnhandled)
    try {
      const delayedReject = new Promise<string>((_resolve, reject) => {
        setTimeout(() => reject(new Error('late-rejection')), 10)
      })
      await expect(untilAbort(delayedReject, controller.signal)).rejects.toThrow('already-aborted')
      await new Promise(resolve => setTimeout(resolve, 40))
      expect(unhandled).toBe(false)
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('readerSearchPolicy returns local-only rerank for readers and empty object otherwise', () => {
    expect(readerSearchPolicy({ id: 'u1' })).toEqual({ rerank: 'local' })
    expect(readerSearchPolicy(undefined)).toEqual({})
  })

  it('filters outline nodes via filterDocumentIds and recomputes totalItems for bases with baseId', async () => {
    const fixture = createReaderFixture({
      canAccessBase: async (_user, baseId) => baseId === 'base-public',
      filterDocumentIds: async (_user, docIds) => new Set(docIds.filter(id => id !== 'doc-restricted')),
      outlineNodes: [
        { depth: 0, docId: 'doc-allowed-1', title: 'Public Policy', type: 'text', status: 'completed' },
        { depth: 0, docId: 'doc-restricted', title: 'Executive Salaries', type: 'text', status: 'completed' },
        { depth: 0, docId: 'doc-allowed-2', title: 'Onboarding', type: 'text', status: 'completed' },
      ],
    })
    const watch = await openWatch(fixture.handler, 'sess-outline', READER_TOKEN)
    try {
      const reply = await exchange(fixture.handler, AbortSignal.timeout(3000), async peer => {
        peer.send({ kind: 'bases', session: 'sess-outline', run: watch.run, baseId: 'base-public' })
        return peer.read()
      })
      expect(reply.kind).toBe('result')
      expect(reply.value.totalItems).toBe(2)
      expect(reply.value.nodes.map((n: { docId: string }) => n.docId)).toEqual(['doc-allowed-1', 'doc-allowed-2'])
    } finally {
      await watch.close()
      fixture.cleanup()
    }
  })

  it('uses ext.listBasesFor on paged visible bases to return ACL-filtered documentCount and chunkCount', async () => {
    const listBasesForCalls: Array<{ userId: string; baseIds: string[] }> = []
    const fixture = createReaderFixture({
      bases: [
        { id: 'base-a', name: 'Alpha' },
        { id: 'base-secret', name: 'Secret' },
        { id: 'base-b', name: 'Beta' },
        { id: 'base-c', name: 'Gamma' },
      ],
      canAccessBase: async (_user, baseId) => baseId !== 'base-secret',
      listBasesFor: async (user, baseIds) => {
        listBasesForCalls.push({ userId: user.id, baseIds })
        return baseIds.map(id => ({
          id,
          description: `ACL summary for ${id}`,
          documentCount: id === 'base-b' ? 1 : 0,
          chunkCount: id === 'base-b' ? 3 : 0,
        }))
      },
    })
    const watch = await openWatch(fixture.handler, 'sess-bases-acl', READER_TOKEN)
    try {
      const reply = await exchange(fixture.handler, AbortSignal.timeout(3000), async peer => {
        peer.send({ kind: 'bases', session: 'sess-bases-acl', run: watch.run, offset: 1, limit: 1 })
        return peer.read()
      })
      expect(reply.kind).toBe('result')
      expect(listBasesForCalls).toEqual([{ userId: 'reader-1', baseIds: ['base-b'] }])
      expect(reply.value).toEqual({
        totalItems: 3,
        offset: 1,
        limit: 1,
        bases: [{
          id: 'base-b',
          name: 'Beta',
          description: 'ACL summary for base-b',
          documentCount: 1,
          chunkCount: 3,
        }],
      })
    } finally {
      await watch.close()
      fixture.cleanup()
    }
  })

  it('enforces reader ACLs in context (canAccessBase, searchAuthorized, filterDocumentIds, no remote rerank)', async () => {
    const hits = [
      {
        chunkId: 'c-secret',
        docId: 'doc-secret',
        baseId: 'base-public',
        documentTitle: 'Restricted Memo',
        index: 0,
        text: 'Invoice reimbursement policy requires CFO signoff for travel claims over 5000 USD.',
        score: 9.5,
      },
      {
        chunkId: 'c-public',
        docId: 'doc-public',
        baseId: 'base-public',
        documentTitle: 'Employee Handbook',
        index: 0,
        text: 'Invoice reimbursement policy requires manager approval within 14 days of travel.',
        score: 8.2,
      },
    ]
    const fixture = createReaderFixture({
      canAccessBase: async (_user, baseId) => baseId === 'base-public',
      filterDocumentIds: async (_user, docIds) => new Set(docIds.filter(id => id === 'doc-public')),
      searchAuthorized: async (_user, req) => ({
        query: req.query,
        mode: 'lexical',
        scoreKind: 'lexical_relevance' as const,
        hits: hits as never,
        total: hits.length,
        reranked: false,
        elapsedMs: 1,
      }),
    })
    const watch = await openWatch(fixture.handler, 'sess-context', READER_TOKEN)
    try {
      const reply = await exchange(fixture.handler, AbortSignal.timeout(3000), async peer => {
        peer.send({
          kind: 'context',
          session: 'sess-context',
          run: watch.run,
          text: 'What is the invoice reimbursement policy for travel?',
        })
        const first = await peer.read()
        if (first.kind === 'result' && first.value) {
          peer.send({ kind: 'folded' })
          await peer.read()
        }
        return first
      })
      expect(fixture.searchCalls).toHaveLength(1)
      expect(fixture.searchCalls[0].authorized).toBe(true)
      expect((fixture.searchCalls[0].req as { baseIds?: string[] }).baseIds).toEqual(['base-public'])
      expect(fixture.rerankSettingsCalls).toHaveLength(0)
      expect(reply.kind).toBe('result')
      expect(reply.value).not.toBeNull()
      const rendered = reply.value.content[0].text as string
      expect(rendered).toContain('manager approval within 14 days')
      expect(rendered).not.toContain('CFO signoff')
    } finally {
      await watch.close()
      fixture.cleanup()
    }
  })

  it('spreads readerSearchPolicy in search and planner research for authenticated readers', async () => {
    let plannerStep = 0
    const llm = {
      async *stream() {
        if (plannerStep++ === 0) {
          yield {
            type: 'block-end',
            block: {
              type: 'tool-call',
              name: 'search_library',
              arguments: JSON.stringify({ query: 'policy', plan: ['check policy'] }),
            },
          }
        } else {
          yield {
            type: 'block-end',
            block: {
              type: 'tool-call',
              name: 'finish_research',
              arguments: JSON.stringify({ findings: [], gaps: [] }),
            },
          }
        }
      },
    }
    const fixture = createReaderFixture({
      llm,
      canAccessBase: async (_user, baseId) => baseId === 'base-public',
      searchAuthorized: async (_user, req) => ({
        query: req.query,
        mode: 'lexical',
        scoreKind: 'lexical_relevance' as const,
        hits: [],
        total: 0,
        reranked: false,
        elapsedMs: 1,
      }),
    })
    const watch = await openWatch(fixture.handler, 'sess-policy', READER_TOKEN)
    try {
      await exchange(fixture.handler, AbortSignal.timeout(3000), async peer => {
        peer.send({ kind: 'search', session: 'sess-policy', run: watch.run, query: 'policy' })
        await peer.read()
      })
      await exchange(fixture.handler, AbortSignal.timeout(3000), async peer => {
        peer.send({ kind: 'research', session: 'sess-policy', run: watch.run, question: 'What is the policy?' })
        const ack = await peer.read()
        expect(ack.kind).toBe('approve')
        peer.send({ kind: 'confirm' })
        for (;;) {
          const frame = await peer.read()
          if (frame.kind === 'result') break
        }
      })
      expect(fixture.searchCalls).toHaveLength(2)
      expect(fixture.searchCalls[0].options).toMatchObject({ rerank: 'local' })
      expect(fixture.searchCalls[1].options).toMatchObject({ rerank: 'local' })
    } finally {
      await watch.close()
      fixture.cleanup()
    }
  })

  it('rejects research with busy before sending approve when slots admission capacity is full', async () => {
    const llm = {
      async *stream() {
        yield {
          type: 'block-end',
          block: { type: 'tool-call', name: 'finish_research', arguments: JSON.stringify({ findings: [], gaps: [] }) },
        }
      },
    }
    const fixture = createReaderFixture({ llm })
    const watches: Array<{ run: string; close: () => Promise<void> }> = []
    const heldControllers: AbortController[] = []
    const heldLoops: Array<Promise<void>> = []
    try {
      for (let i = 0; i < 16; i++) {
        const session = `sess-cap-${i}`
        const w = await openWatch(fixture.handler, session)
        watches.push(w)
        const ctrl = new AbortController()
        heldControllers.push(ctrl)
        let approved!: () => void
        const waitApprove = new Promise<void>(resolve => { approved = resolve })
        heldLoops.push(
          exchange(fixture.handler, ctrl.signal, async peer => {
            peer.send({ kind: 'research', session, run: w.run, question: `Question ${i}` })
            const ack = await peer.read()
            expect(ack.kind).toBe('approve')
            approved()
            await peer.read()
          }).catch(() => {}),
        )
        await waitApprove
      }

      const overflowWatch = await openWatch(fixture.handler, 'sess-cap-overflow')
      watches.push(overflowWatch)
      const overflowAck = await exchange(fixture.handler, AbortSignal.timeout(3000), async peer => {
        peer.send({ kind: 'research', session: 'sess-cap-overflow', run: overflowWatch.run, question: 'Overflow?' })
        return peer.read()
      })
      expect(overflowAck).toEqual({ kind: 'busy' })
    } finally {
      for (const ctrl of heldControllers) ctrl.abort()
      await Promise.all(heldLoops)
      for (const w of watches) await w.close()
      fixture.cleanup()
    }
  })

  it('wires interactive userQuestions confirmation and live progress in bridge knowledge_research', async () => {
    const setupBridge = (userQuestions?: { ask: ReturnType<typeof vi.fn> }) => {
      const tools = new Map<string, { execute: (args: any, exec: any) => Promise<any> }>()
      const listeners = new Map<string, (...args: any[]) => any>()
      const emitted: Array<{ event: string; payload: unknown }> = []
      const ctx = {
        on(event: string, listener: (...args: any[]) => any) {
          listeners.set(event, listener)
          return () => listeners.delete(event)
        },
        emit(event: string, payload: unknown) {
          emitted.push({ event, payload })
        },
        get(name: string) {
          if (name === 'userQuestions') return userQuestions
          return undefined
        },
        effect() {},
        systemPrompt: { section() {} },
        tools: {
          register(tool: { name: string; execute: (args: any, exec: any) => Promise<any> }) {
            tools.set(tool.name, tool)
          },
        },
      }
      const receivedFrames: string[] = []
      const endpoint = async (peer: import('../src/tool-knowledge/index-channel.js').Channel) => {
        const req = await peer.read()
        if (req.kind === 'watch') {
          peer.send({ kind: 'watching', run: 'a'.repeat(64) })
          await peer.read()
          return
        }
        if (req.kind === 'context') {
          peer.send({ kind: 'result', value: null })
          return
        }
        if (req.kind === 'research') {
          peer.send({ kind: 'approve', durable: true, stopId: 'b'.repeat(64), jobId: 'c'.repeat(64), harness: false })
          const reply = await peer.read()
          receivedFrames.push(reply.kind)
          if (reply.kind === 'decline') {
            peer.send({ kind: 'declined' })
            return
          }
          peer.send({ kind: 'activity', preview: 'Planning the search…' })
          peer.send({ kind: 'progress', seq: 1, preview: 'Searched: policy', step: { kind: 'search', query: 'policy', hitCount: 1 } })
          peer.send({ kind: 'result', value: { status: 'complete', plan: [], steps: [], findings: [], gaps: [] } })
        }
      }
      registerBridge(ctx as never, endpoint, ORIGIN)
      return { tools, listeners, emitted, receivedFrames }
    }

    const startTurn = async (listeners: Map<string, (...args: any[]) => any>, agentId: string) => {
      const preStep = listeners.get('agent/pre-step')!
      const msg = { id: 'm1', role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Run research' }] }
      await preStep(
        { agent: { id: agentId }, messages: [msg], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [msg] }),
      )
    }

    // 1. Fails closed when userQuestions service is absent (never auto-approves).
    const noUi = setupBridge(undefined)
    await startTurn(noUi.listeners, 'agent-no-ui')
    const denied = await noUi.tools.get('knowledge_research')!.execute(
      { question: 'What changed?' },
      { agent: { id: 'agent-no-ui' }, callId: 'call-1', signal: new AbortController().signal },
    )
    expect(denied.status).toBe('unavailable')
    expect(denied.gaps[0]).toContain('not confirmed')
    expect(noUi.receivedFrames).toEqual(['decline'])

    // 2. Approves via userQuestions.ask and reports live progress via exec.reportProgress + ctx.emit.
    const ask = vi.fn(async (req: any) => {
      expect(req.questions).toHaveLength(1)
      expect(req.questions[0].intent).toMatchObject({ kind: 'approval', approve: 'Run research', reject: 'Decline' })
      expect(req.questions[0].detail).toBe('What changed?')
      return { answers: [{ id: req.questions[0].id, selected: ['Run research'] }] }
    })
    const withUi = setupBridge({ ask })
    await startTurn(withUi.listeners, 'agent-with-ui')
    const progressUpdates: Array<{ preview: string; step?: unknown }> = []
    const approved = await withUi.tools.get('knowledge_research')!.execute(
      { question: 'What changed?' },
      {
        agent: { id: 'agent-with-ui' },
        callId: 'call-2',
        signal: new AbortController().signal,
        reportProgress: (update: { preview: string; step?: unknown }) => progressUpdates.push(update),
      },
    )
    expect(ask).toHaveBeenCalledTimes(1)
    expect(approved.status).toBe('complete')
    expect(withUi.receivedFrames).toEqual(['confirm'])
    expect(progressUpdates.some(u => u.preview === 'Planning the search…')).toBe(true)
    expect(progressUpdates.some(u => u.preview === 'Searched: policy' && (u.step as { kind?: string })?.kind === 'search')).toBe(true)
    expect(withUi.emitted.some(e => e.event === 'knowledge/research-progress')).toBe(true)
  })

  it('validates index-host research outputs (complete, partial, unavailable) against bridge defineTool schema', async () => {
    let scenario: 'complete' | 'truncated' | 'malformed' | 'max-steps' = 'complete'
    let turnStep = 0
    const llm = {
      async *stream() {
        if (scenario === 'truncated') {
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
          return
        }
        if (scenario === 'malformed') {
          yield { type: 'block-end', block: { type: 'tool-call', name: 'search_library', arguments: '{not-json' } }
          return
        }
        if (scenario === 'max-steps') {
          yield {
            type: 'block-end',
            block: { type: 'tool-call', name: 'search_library', arguments: JSON.stringify({ query: 'policy', plan: ['check'] }) },
          }
          return
        }
        if (turnStep++ === 0) {
          yield {
            type: 'block-end',
            block: { type: 'tool-call', name: 'search_library', arguments: JSON.stringify({ query: 'policy', plan: ['check policy'] }) },
          }
        } else {
          yield {
            type: 'block-end',
            block: {
              type: 'tool-call',
              name: 'finish_research',
              arguments: JSON.stringify({
                findings: [{ source: 'S1', quote: 'Approval required', claim: 'Needs approval', unexpectedField: 'must-strip' }],
                gaps: [],
              }),
            },
          }
        }
      },
    }
    const fixture = createReaderFixture({
      llm,
      searchHits: [{
        chunkId: 'chunk-1',
        docId: 'doc-1',
        baseId: 'base-public',
        documentTitle: 'Policy Manual',
        index: 0,
        text: 'Approval required for travel claims.',
        score: 4.5,
      }],
    })
    const ctx = new Context()
    await mountNativeTools(ctx)
    let approveResearch = true
    ;(ctx as unknown as { provide(name: string, value: unknown): void }).provide('userQuestions', {
      ask: async (req: { questions: Array<{ id: string }> }) => ({
        answers: [{ id: req.questions[0]!.id, selected: [approveResearch ? 'Run research' : 'Decline'] }],
      }),
    })
    const progressEvents: Array<{ preview: string; step?: unknown }> = []
    ;(ctx as unknown as { on(event: string, listener: (payload: { preview: string; step?: unknown }) => void): () => void })
      .on('knowledge/research-progress', payload => progressEvents.push(payload))
    registerBridge(ctx, fixture.handler, ORIGIN)

    const startTurnFor = async (agentId: string, msgId: string) => {
      const msg = { id: msgId, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: 'Check policy' }] }
      await (ctx as unknown as {
        waterfall(event: string, payload: unknown, next: () => Promise<unknown>): Promise<unknown>
      }).waterfall(
        'agent/pre-step',
        { agent: { id: agentId }, messages: [msg], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [msg] }),
      )
    }

    const executeResearch = async (callId: string, agentId: string, args: Record<string, unknown>) => {
      const batch = await ctx.tools.execute({
        agent: { id: agentId } as never,
        signal: AbortSignal.timeout(5000),
        calls: [{ type: 'tool-call', id: callId as never, name: 'knowledge_research', arguments: JSON.stringify(args) }],
      })
      const [outcome] = batch.results
      expect(outcome?.callId).toBe(callId)
      return outcome!.result
    }

    try {
      expect(researchOutputSchema.properties.status.enum).toEqual(['complete', 'partial', 'unavailable'])

      // 1. Complete outcome passes DSH defineTool output schema validation (strips unknown finding keys & enriches metadata).
      scenario = 'complete'
      turnStep = 0
      approveResearch = true
      await startTurnFor('agent-schema-1', 'm-complete')
      const completeRes = await executeResearch('call-complete', 'agent-schema-1', { question: 'What is the policy?' })
      expect(completeRes.isError).toBe(false)
      if (!completeRes.isError) {
        const value = completeRes.value as { status: string; steps: string[]; findings: Array<Record<string, unknown>> }
        expect(value.status).toBe('complete')
        expect(value.steps).toEqual(['Searched: policy (1 hit)'])
        expect(value.findings).toEqual([{
          source: 'S1',
          quote: 'Approval required',
          claim: 'Needs approval',
          baseId: 'base-public',
          documentId: 'doc-1',
          chunkId: 'chunk-1',
        }])
      }
      expect(progressEvents.some(e => e.preview === 'Searched: policy' && (e.step as { kind?: string; hitCount?: number })?.kind === 'search' && (e.step as { hitCount?: number })?.hitCount === 1)).toBe(true)

      // 2. Truncated, malformed, and max-steps outcomes return status 'partial' (NEVER 'incomplete') and pass schema validation.
      for (const mode of ['truncated', 'malformed', 'max-steps'] as const) {
        scenario = mode
        await startTurnFor(`agent-schema-${mode}`, `m-${mode}`)
        const partialRes = await executeResearch(`call-${mode}`, `agent-schema-${mode}`, { question: 'What is the policy?', maxSteps: 3 })
        expect(partialRes.isError).toBe(false)
        if (!partialRes.isError) {
          expect((partialRes.value as { status: string }).status).toBe('partial')
        }
      }

      // 3. Declined confirmation returns status 'unavailable' and passes schema validation.
      scenario = 'complete'
      approveResearch = false
      await startTurnFor('agent-schema-declined', 'm-declined')
      const declinedRes = await executeResearch('call-declined', 'agent-schema-declined', { question: 'What is the policy?' })
      expect(declinedRes.isError).toBe(false)
      if (!declinedRes.isError) {
        expect((declinedRes.value as { status: string }).status).toBe('unavailable')
      }
    } finally {
      await ctx.fiber.dispose()
      fixture.cleanup()
    }
  })

  it('registers HTTP hooks on webserver/request (never connection/request) and exposes chatReaders for in-process reader mode', async () => {
    const prevReqReader = process.env.DSH_KNOWLEDGE_REQUIRE_READER
    const prevChatReaders = process.env.DSH_KNOWLEDGE_CHAT_READERS
    const prevGrounded = process.env.DSH_KNOWLEDGE_GROUNDED
    const prevOrigin = process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN
    try {
      process.env.DSH_KNOWLEDGE_REQUIRE_READER = '1'
      delete process.env.DSH_KNOWLEDGE_CHAT_READERS
      delete process.env.DSH_KNOWLEDGE_GROUNDED
      delete process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN

      // 1. tool-knowledge/index.ts throws when reader-required/grounded mode lacks a public origin.
      const makeCtx = (citationOrigin?: string) => {
        const events = new Map<string, Array<(...args: any[]) => any>>()
        const toolNames: string[] = []
        const ctx = {
          knowledge: {
            isEnabled: () => true,
            whenReady: async () => {},
            ...(citationOrigin ? { citationOrigin: () => citationOrigin } : {}),
          },
          on(event: string, listener: (...args: any[]) => any) {
            const list = events.get(event) ?? []
            list.push(listener)
            events.set(event, list)
            return () => {}
          },
          effect() {},
          systemPrompt: { section() {} },
          tools: { register(tool: { name: string }) { toolNames.push(tool.name) } },
          get() { return undefined },
        }
        return { ctx, events, toolNames }
      }

      const missingOrigin = makeCtx(undefined)
      expect(() => applyToolKnowledge(missingOrigin.ctx as never)).toThrow(/public origin/i)

      // 2. With citationOrigin present, combined tool-knowledge delegates to registerBridge(ctx, indexHandler(ctx), origin),
      //    registers middlewares on 'webserver/request' (not 'connection/request'), and reports chatReaders: true on /api/knowledge/research-mode.
      const combined = makeCtx(ORIGIN)
      applyToolKnowledge(combined.ctx as never)
      expect(combined.events.has('connection/request')).toBe(false)
      const webHandlers = combined.events.get('webserver/request') ?? []
      expect(webHandlers.length).toBeGreaterThanOrEqual(2) // research-mode + observeChatReader
      expect(combined.toolNames).toContain('knowledge_research')
      expect(combined.toolNames).not.toContain('knowledge_create_base')

      // Invoke /api/knowledge/research-mode through the registered webserver/request middleware chain.
      let statusCode = 0
      let bodyText = ''
      const res = {
        writeHead(code: number) { statusCode = code; return res },
        end(chunk?: string) { if (chunk) bodyText += chunk },
      }
      const dispatch = async (req: Record<string, unknown>) => {
        statusCode = 0
        bodyText = ''
        let idx = 0
        const next = async (): Promise<void> => {
          const fn = webHandlers[idx++]
          if (fn) await fn(req, res, next)
        }
        await next()
      }
      await dispatch({ method: 'GET', url: '/api/knowledge/research-mode', headers: {} })
      expect(statusCode).toBe(200)
      expect(JSON.parse(bodyText)).toEqual({ researchOnly: false, chatReaders: true })

      // 3. observeChatReader listens on webserver/request for /api/session/prompt/research-reader.
      const renewed: Array<[string, string]> = []
      const readerCtx = makeCtx(ORIGIN)
      observeChatReader(readerCtx.ctx as never, ORIGIN, (id, ticket) => renewed.push([id, ticket]))
      expect(readerCtx.events.has('connection/request')).toBe(false)
      const renewHandler = readerCtx.events.get('webserver/request')?.[0]
      expect(renewHandler).toBeTypeOf('function')
      await renewHandler!(
        {
          method: 'POST',
          url: '/api/session/prompt/research-reader',
          headers: { origin: ORIGIN, 'x-knowledge-session': 'sess-1', cookie: `dsh_kb_chat_reader=${READER_TOKEN}` },
        },
        res,
        async () => {},
      )
      expect(statusCode).toBe(204)
      expect(renewed).toEqual([['sess-1', READER_TOKEN]])

      // 4. registerPublicViewer listens on webserver/request and rejects non-loopback peers, forwarding headers, cross-site Sec-Fetch-Site, and foreign/null Origin with 403.
      const viewerCtx = makeCtx(ORIGIN)
      registerPublicViewer(viewerCtx.ctx as never, 'http://127.0.0.1:8780')
      expect(viewerCtx.events.has('connection/request')).toBe(false)
      const viewerHandler = viewerCtx.events.get('webserver/request')?.[0]
      expect(viewerHandler).toBeTypeOf('function')
      const callViewer = async (headers: Record<string, string>, remoteAddress = '127.0.0.1') => {
        statusCode = 0
        await viewerHandler!(
          {
            method: 'GET',
            url: '/api/knowledge/viewer/documents/doc-1/text-window',
            headers,
            socket: { remoteAddress },
          },
          res,
          async () => {},
        )
        return statusCode
      }
      expect(await callViewer({ host: 'evil.example' }, '203.0.113.10')).toBe(403)
      expect(await callViewer({ host: '127.0.0.1:4173', 'x-forwarded-for': '203.0.113.10' })).toBe(403)
      expect(await callViewer({ host: '127.0.0.1:4173', forwarded: 'for=203.0.113.10' })).toBe(403)
      expect(await callViewer({ host: '127.0.0.1:4173', 'x-real-ip': '203.0.113.10' })).toBe(403)
      expect(await callViewer({ host: '127.0.0.1:4173', 'sec-fetch-site': 'cross-site' })).toBe(403)
      expect(await callViewer({ host: '127.0.0.1:4173', 'sec-fetch-site': 'same-site' })).toBe(403)
      expect(await callViewer({ host: '127.0.0.1:4173', origin: 'null' })).toBe(403)
      expect(await callViewer({ host: '127.0.0.1:4173', origin: 'https://evil.example' })).toBe(403)

      // Matching Origin + Sec-Fetch-Site: none passes the guard and invokes upstream fetch.
      const origFetch = globalThis.fetch
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }))
      globalThis.fetch = fetchMock as unknown as typeof fetch
      try {
        const viewerRes = Object.assign(new PassThrough(), {
          headersSent: false,
          writeHead(code: number) { statusCode = code; this.headersSent = true; return this },
        })
        viewerRes.resume()
        statusCode = 0
        await viewerHandler!(
          {
            method: 'GET',
            url: '/api/knowledge/viewer/documents/doc-1/text-window',
            headers: {
              host: '127.0.0.1:4173',
              'sec-fetch-site': 'none',
              origin: 'http://127.0.0.1:4173',
            },
            socket: { remoteAddress: '127.0.0.1' },
          },
          viewerRes,
          async () => {},
        )
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(statusCode).toBe(200)
      } finally {
        globalThis.fetch = origFetch
      }
    } finally {
      if (prevReqReader === undefined) delete process.env.DSH_KNOWLEDGE_REQUIRE_READER
      else process.env.DSH_KNOWLEDGE_REQUIRE_READER = prevReqReader
      if (prevChatReaders === undefined) delete process.env.DSH_KNOWLEDGE_CHAT_READERS
      else process.env.DSH_KNOWLEDGE_CHAT_READERS = prevChatReaders
      if (prevGrounded === undefined) delete process.env.DSH_KNOWLEDGE_GROUNDED
      else process.env.DSH_KNOWLEDGE_GROUNDED = prevGrounded
      if (prevOrigin === undefined) delete process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN
      else process.env.DSH_KNOWLEDGE_PUBLIC_ORIGIN = prevOrigin
    }
  })

  it('enforces DSH_KNOWLEDGE_RESEARCH_ONLY=1 upload blocking (403) and tool guard/restriction in bridge', async () => {
    const prevResearchOnly = process.env.DSH_KNOWLEDGE_RESEARCH_ONLY
    process.env.DSH_KNOWLEDGE_RESEARCH_ONLY = '1'
    const ctx = new Context()
    await mountNativeTools(ctx)
    try {
      // Register a non-knowledge tool to verify ctx.tools.guard blocks it in research-only mode.
      ctx.tools.register(defineTool({
        name: 'shell_exec',
        description: 'Run a shell command',
        parameters: { cmd: { type: 'string', required: true } },
        output: {
          schema: { type: 'object', additionalProperties: false, properties: { ok: { type: 'boolean', required: true } } } as const,
          render: () => [{ type: 'text' as const, text: 'ok' }],
        },
        async execute() { return { ok: true } },
      }))

      const webHandlers: Array<(req: any, res: any, next: () => Promise<void>) => Promise<void>> = []
      const origOn = ctx.on.bind(ctx)
      ;(ctx as unknown as { on(event: string, listener: any): () => void }).on = (event: string, listener: any) => {
        if (event === 'webserver/request') {
          webHandlers.push(listener)
          return () => {}
        }
        return origOn(event as never, listener)
      }

      registerBridge(ctx, async () => {}, ORIGIN)

      const invokeHttp = async (method: string, url: string) => {
        let status = 0
        let headers: Record<string, string> = {}
        let body = ''
        let passedNext = false
        const res = {
          writeHead(code: number, hdrs: Record<string, string> = {}) { status = code; headers = hdrs; return res },
          end(chunk?: string) { if (chunk) body += chunk },
        }
        let idx = 0
        const next = async (): Promise<void> => {
          const fn = webHandlers[idx++]
          if (fn) await fn({ method, url, headers: {} }, res, next)
          else passedNext = true
        }
        await next()
        return { status, headers, body, passedNext }
      }

      // 1. GET /api/knowledge/research-mode returns researchOnly: true with x-content-type-options: nosniff.
      const modeRes = await invokeHttp('GET', '/api/knowledge/research-mode')
      expect(modeRes.status).toBe(200)
      expect(modeRes.headers['x-content-type-options']).toBe('nosniff')
      expect(JSON.parse(modeRes.body)).toMatchObject({ researchOnly: true })

      // 2. POST uploadFile* and uploadImage* are blocked with HTTP 403.
      for (const path of [
        '/api/session/uploadFile',
        '/api/session/uploadFileBinary?session=1',
        '/api/session/uploadImage',
        '/api/session/uploadImageStream',
      ]) {
        const blocked = await invokeHttp('POST', path)
        expect(blocked.status).toBe(403)
        expect(blocked.passedNext).toBe(false)
        expect(JSON.parse(blocked.body)).toMatchObject({ error: expect.stringMatching(/disabled/i) })
      }

      // 3. Unrelated routes pass through to next().
      const passthrough = await invokeHttp('POST', '/api/session/other')
      expect(passthrough.passedNext).toBe(true)

      // 4. Non-knowledge tools are monotonically denied by ctx.tools.guard.
      const batch = await ctx.tools.execute({
        signal: AbortSignal.timeout(5000),
        calls: [{ type: 'tool-call', id: 'call-shell' as never, name: 'shell_exec', arguments: JSON.stringify({ cmd: 'echo hi' }) }],
      })
      expect(batch.results[0]!.result.isError).toBe(true)
      if (batch.results[0]!.result.isError) {
        expect(batch.results[0]!.result.error.message).toMatch(/knowledge research tools/i)
      }

      // 5. agent/pre-step restricts scoped agent tools to the allowed knowledge reader tool set.
      const restricted: Array<{ allow: string[] }> = []
      const fakeAgent = {
        id: 'agent-ro',
        ctx: { tools: { restrict: (filter: { allow: string[] }) => { restricted.push(filter); return () => {} } } },
      }
      await (ctx as unknown as {
        waterfall(event: string, payload: unknown, next: () => Promise<unknown>): Promise<unknown>
      }).waterfall(
        'agent/pre-step',
        { agent: fakeAgent, messages: [], signal: new AbortController().signal },
        async () => ({ kind: 'enter', messages: [] }),
      )
      expect(restricted).toHaveLength(1)
      expect(new Set(restricted[0]!.allow)).toEqual(new Set([
        'knowledge_list_bases',
        'knowledge_list_documents',
        'knowledge_search',
        'knowledge_read_document',
        'knowledge_research',
      ]))
    } finally {
      await ctx.fiber.dispose()
      if (prevResearchOnly === undefined) delete process.env.DSH_KNOWLEDGE_RESEARCH_ONLY
      else process.env.DSH_KNOWLEDGE_RESEARCH_ONLY = prevResearchOnly
    }
  })

  it('emits durable: false on standalone index-host approve so IndexClient does not retry and duplicate runs on drop', async () => {
    let streamAttempts = 0
    let dropFirstStream = true
    const llm = {
      async *stream() {
        streamAttempts++
        if (dropFirstStream) {
          dropFirstStream = false
          throw new Error('simulated upstream socket drop')
        }
        yield {
          type: 'block-end',
          block: { type: 'tool-call', name: 'finish_research', arguments: JSON.stringify({ findings: [], gaps: [] }) },
        }
      },
    }
    const fixture = createReaderFixture({ llm })
    const watch = await openWatch(fixture.handler, 'sess-nondurable')
    try {
      // 1. Direct protocol check: index-host sends durable: false on approve.
      const approveFrame = await exchange(fixture.handler, AbortSignal.timeout(3000), async peer => {
        peer.send({ kind: 'research', session: 'sess-nondurable', run: watch.run, question: 'Check durability' })
        const frame = await peer.read()
        peer.send({ kind: 'decline' })
        await peer.read()
        return frame
      })
      expect(approveFrame.kind).toBe('approve')
      expect(approveFrame.durable).toBe(false)
    } finally {
      await watch.close()
    }

    // 2. End-to-end via IndexClient: dropping mid-research throws once and never auto-confirms a duplicate run.
    const client = new IndexClient(fixture.handler, ORIGIN)
    try {
      await client.watch('sess-nondurable-drop', 'msg-drop', undefined, () => {})
      const confirm = vi.fn(async () => true)
      await expect(
        client.execute({ question: 'Drop mid-run' }, 'sess-nondurable-drop', AbortSignal.timeout(5000), confirm, undefined, () => {}),
      ).rejects.toThrow()
      expect(confirm).toHaveBeenCalledTimes(1)
      expect(streamAttempts).toBe(1)
    } finally {
      client.dispose()
      fixture.cleanup()
    }
  })
})
