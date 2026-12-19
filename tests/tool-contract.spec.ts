import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { runtimeSettings, type EmbeddingRuntime } from '../src/knowledge/embedding-runtime.js'
import { MultiLaneEmbedder } from '../src/knowledge/multilane-embed.js'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fakeDomain } from './helpers/memory-kv-table.js'
import { parseOriginalSourceUrl } from '../src/knowledge/citations.js'
import { IndexClient } from '../src/bridge.js'
import { exchange, serveIndex } from '../src/tool-knowledge/index-channel.js'
import { chatReaderCookie, promptReaderCookie } from '../src/knowledge/auth/chat-reader.js'
import type { SessionUser } from '../src/knowledge/auth/session.js'
import { indexHandler } from '../src/tool-knowledge/index-host.js'
import { modelDecisions, render as renderResearch } from '../src/tool-knowledge/research-tool.js'
import { runResearch, type ResearchReport, type ResearchTurn } from '../src/tool-knowledge/research.js'
import { researchCheckpoint, type ResearchCheckpoint } from '../src/tool-knowledge/research-checkpoint.js'
import { ToolCallId, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { estimateContextTokens, KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'
import type { DirectorySyncResult, KnowledgeBase, KnowledgeDocument } from '../src/knowledge/types.js'
import * as ToolKnowledge from '../src/tool-knowledge/index.js'
import { toolOutput } from '../src/tool-knowledge/tool-schemas.js'

it('omits optional JSON keys while preserving aliases by value and rejecting lossy data', () => {
  const shared = { missing: undefined, value: 3 }
  const result = toolOutput({ a: shared, b: shared, ['__proto__']: shared })
  expect(Object.keys(result)).toEqual(['a', 'b', '__proto__'])
  expect(result.a).toEqual({ value: 3 })
  expect(result.a).not.toBe(shared)
  const cyclic: { self?: unknown } = {}
  cyclic.self = cyclic
  for (const value of [cyclic, [undefined], Array(1), new Date(0), new Map(), NaN, Infinity, 1n]) {
    expect(() => toolOutput(value)).toThrow()
  }
})

const DEFAULT_CONFIG: Config = {
  embeddingProvider: 'none',
  embeddingBaseUrl: '',
  embeddingModel: '',
  embeddingApiKey: '',
  rerankModel: '',
  rerankBaseUrl: '',
  rerankApiKey: '',
  localRerankTimeoutMs: 60_000,
  smartChunk: true,
  chunkSeparator: '\n\n',
  chunkSize: 800,
  chunkOverlap: 100,
  topK: 6,
  searchMode: 'auto',
  similarityThreshold: 0,
  mmrDiversity: 0,
  rrfVectorWeight: 1,
  embeddingBatchSize: 32,
  siblingChunks: 1,
  localModelCacheDir: '',
  hfEndpoint: '',
  chunkStorePath: '',
  documentProcessorProvider: 'builtin',
  mineruApiKey: '',
  mineruApiHost: '',
  semanticChunk: false,
  semanticChunkThreshold: 0.75,
  chunkTokenLimit: 0,
  conflictStrategy: 'rename',
  urlRefreshHours: 0,
  imageCaptionProvider: 'off',
  imageCaptionModel: '',
  imageCaptionBaseUrl: '',
  imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true,
  autoRetrieve: true,
  autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60_000,
}

interface Harness {
  ctx: Context
  knowledge: KnowledgeService
  primaryBase: KnowledgeBase
  foreignBase: KnowledgeBase
  primaryDoc: KnowledgeDocument
  foreignDoc: KnowledgeDocument
  grepDoc: KnowledgeDocument
}

function fakeWebServer() {
  return { register: () => () => {} }
}

async function mountHarness(config: Partial<Config> = {}): Promise<Harness> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  if (config.chunkStorePath) ctx.provide('storageDomain', { open: async () => fakeDomain() })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, ...config })
  await ctx.plugin(ToolKnowledge)
  const knowledge = ctx.get('knowledge') as unknown as KnowledgeService
  const primaryBase = await knowledge.createBase({
    name: 'primary',
    config: { smartChunk: false, chunkSeparator: '||', siblingChunks: 1 },
  })
  const foreignBase = await knowledge.createBase({
    name: 'foreign',
    config: { smartChunk: false, chunkSeparator: '||', siblingChunks: 1 },
  })
  const primaryDoc = await knowledge.addTextDocument({
    baseId: primaryBase.id,
    title: 'primary manual',
    content: 'alpha opening evidence||needle invoice policy||alpha continuation evidence||alpha final evidence',
  })
  const foreignDoc = await knowledge.addTextDocument({
    baseId: foreignBase.id,
    title: 'foreign manual',
    content: 'foreign opening||foreign needle evidence||foreign ending',
  })
  const grepDoc = await knowledge.addTextDocument({
    baseId: primaryBase.id,
    title: 'grep manual',
    content: 'first line\ninvoice CODE-42 amount is 120\nlast line',
  })
  await knowledge.waitForIdle()
  return { ctx, knowledge, primaryBase, foreignBase, primaryDoc, foreignDoc, grepDoc }
}

let callSequence = 0
const signal = new AbortController().signal

async function execute(ctx: Context, name: string, args: unknown, withModel = false): Promise<ToolExecutionResult> {
  const id = ToolCallId(`knowledge-contract-${++callSequence}`)
  const batch = await ctx.tools.execute({
    signal,
    ...(withModel && { agent: { ctx, id: 'chat', model: { current: () => ({ provider: 'fixture', model: 'selected' }) } } as never }),
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
  })
  const [outcome] = batch.results
  if (outcome?.callId !== id) throw new Error(`DSH returned no matching result for ${name}`)
  return outcome.result
}

function resultText(result: ToolExecutionResult): string {
  return result.content
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function valueOf<T>(result: ToolExecutionResult): T {
  expect(result.isError, resultText(result)).toBe(false)
  if (result.isError) throw new Error(resultText(result))
  return result.value as unknown as T
}

function expectToolError(result: ToolExecutionResult, pattern: RegExp): void {
  expect(result.isError).toBe(true)
  expect(resultText(result)).toMatch(pattern)
}

describe('durable standalone research', () => {
  const origin = 'https://durable-kb.example'
  const reader: SessionUser = { id: 'alice', name: 'Alice', kind: 'local', groups: [], permissions: ['read'] }

  async function profile(file: string, domain: ReturnType<typeof fakeDomain>, stream: (opts: GenerateOptions) => AsyncIterable<unknown>) {
    const ctx = new Context()
    ctx.provide('webServer', fakeWebServer())
    ctx.provide('storageDomain', { open: async () => domain })
    ctx.provide('llm', { stream } as never)
    await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, authMode: 'local', chunkStorePath: file })
    const knowledge = ctx.get('knowledge') as KnowledgeService
    await knowledge.whenReady()
    return { ctx, knowledge }
  }

  function enable() {
    vi.stubEnv('DSH_KNOWLEDGE_REQUIRE_READER', '1')
    vi.stubEnv('DSH_KNOWLEDGE_INDEXER_ONLY', '1')
    vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', origin)
    vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_PROVIDER', 'fixture')
    vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_MODEL', 'fixture')
    onTestFinished(() => { vi.unstubAllEnvs() })
  }

  function ticket(service: KnowledgeService) {
    const session = service.auth.createSession(reader, 600)
    const credential = promptReaderCookie(chatReaderCookie(service.auth, session.token, true))
    if (!credential) throw new Error('No chat delegation')
    return credential
  }

  function turnOf(opts: GenerateOptions): ResearchTurn {
    return JSON.parse((opts.messages[0]!.content[0] as { text: string }).text) as ResearchTurn
  }

  function action(turn: ResearchTurn) {
    return !turn.plan.length
      ? { name: 'search_library', args: { query: 'needle invoice policy', plan: ['Find the rule'] } }
      : { name: 'finish_research', args: { gaps: [], findings: [{
        source: turn.evidence.find(hit => hit.text.includes('needle invoice policy'))?.source,
        claim: 'Invoice policy was found.', quote: 'needle invoice policy',
      }] } }
  }

  async function *response(turn: ResearchTurn) {
    const step = action(turn)
    yield { type: 'block-end', index: 0, block: {
      type: 'tool-call', name: step.name, id: ToolCallId('fixture'), arguments: JSON.stringify(step.args),
    } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }

  it('shows the current operation before it finishes, then cancels the right job during reconnect', async () => {
    enable()
    const dir = await mkdtemp(join(tmpdir(), 'kb-stop-'))
    let modelSignal: AbortSignal | undefined
    const { ctx, knowledge } = await profile(join(dir, 'db.sqlite'), fakeDomain(), async function* (opts) {
      modelSignal = opts.signal
      await new Promise<void>(resolve => opts.signal!.addEventListener('abort', () => resolve(), { once: true }))
      yield* response(turnOf(opts))
    })
    const handle = indexHandler(ctx)
    const client = new IndexClient(handle, origin)
    try {
      const base = await knowledge.createBase({ name: 'Demo' })
      await knowledge.addTextDocument({ baseId: base.id, title: 'Record', content: 'needle invoice policy' })
      await knowledge.waitForIdle()
      const cancel = new AbortController()
      const progress = vi.fn()
      const session = 'transient-disconnect'
      await client.watch(session, 'original', 'rpc-one', vi.fn(), ticket(knowledge))
      const run = client.execute({ question: 'Invoice policy?' }, session, cancel.signal, async () => true, undefined, progress)
      void run.catch(() => undefined)
      await vi.waitFor(() => {
        expect(progress.mock.calls.map(([preview]) => preview)).toContain('Planning the search…')
        expect(modelSignal).toBeDefined()
      })
      // Both the watch and the research subscriber close. The durable job
      // must outlive that disconnect, but not a subsequent explicit Stop.
      client.end(session)
      await new Promise(resolve => setTimeout(resolve, 30))
      expect(modelSignal!.aborted).toBe(false)
      cancel.abort()
      await expect(run).rejects.toThrow()
      await vi.waitFor(() => expect(modelSignal!.aborted).toBe(true))
      expect((await knowledge.usageOverview()).research.completed).toBe(0)
    } finally {
      client.dispose()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('shares the model between three investigations without blocking ordinary retrieval or charging twice', async () => {
    enable()
    const dir = await mkdtemp(join(tmpdir(), 'kb-parallel-'))
    const requests: string[] = []
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let active = 0
    let peak = 0
    const { ctx, knowledge } = await profile(join(dir, 'db.sqlite'), fakeDomain(), async function* (opts) {
      const state = turnOf(opts)
      requests.push(state.question)
      peak = Math.max(peak, ++active)
      try {
        await gate
        yield* response(state)
      } finally { active-- }
    })
    const client = new IndexClient(indexHandler(ctx), origin)
    const signal = AbortSignal.timeout(10000)
    const questions = ['Find the invoice policy', 'Is there a policy?', 'Which invoice rule applies?']
    try {
      const base = await knowledge.createBase({ name: 'Records' })
      await knowledge.addTextDocument({ baseId: base.id, title: 'Policy', content: 'needle invoice policy' })
      await knowledge.waitForIdle()
      const token = ticket(knowledge)
      const started = vi.fn()
      const jobs = questions.map(async (question, i) => {
        const session = 'parallel-research-' + i
        await client.watch(session, 'question-' + i, undefined, vi.fn(), token)
        return client.execute({ question }, session, signal, async () => true, undefined,
          preview => { if (preview === 'Planning the search…') started() })
      })
      const done = Promise.all(jobs)
      void done.catch(() => undefined)
      await vi.waitFor(() => expect(started).toHaveBeenCalledTimes(3))
      await client.watch('foreground', 'ordinary-request', undefined, vi.fn(), token)
      expect(await client.request('foreground', signal, { kind: 'search', query: 'needle' })).toContain('invoice policy')
      expect(requests).toHaveLength(1)
      release()
      expect((await done).map(r => r.status)).toEqual(['complete', 'complete', 'complete'])
      expect(peak).toBe(1)
      expect(new Set(requests.slice(0, 3))).toEqual(new Set(questions))
      expect((await knowledge.usageOverview()).research).toMatchObject({
        completed: 3, work: [{ userId: 'alice', calls: 6, completed: 3, minutesPerToken: null }],
      })
    } finally {
      release()
      client.dispose()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('gives the planner a finish-only recovery after a broken follow-up call with usable evidence', async () => {
    enable()
    const dir = await mkdtemp(join(tmpdir(), 'kb-planner-recovery-'))
    const actions: string[][] = []
    const { ctx, knowledge } = await profile(join(dir, 'db.sqlite'), fakeDomain(), async function* (opts) {
      actions.push(opts.tools!.map(tool => tool.name))
      if (actions.length === 2) throw new Error('Expected one planner action')
      yield* response(turnOf(opts))
    })
    const client = new IndexClient(indexHandler(ctx), origin)
    try {
      const base = await knowledge.createBase({ name: 'Records' })
      await knowledge.addTextDocument({ baseId: base.id, title: 'Policy', content: 'needle invoice policy' })
      await knowledge.waitForIdle()
      await client.watch('recover-final', 'question', undefined, vi.fn(), ticket(knowledge))
      const result = await client.execute({ question: 'Invoice policy?' }, 'recover-final', AbortSignal.timeout(5000),
        async () => true, undefined, vi.fn())
      expect(actions[2]).toEqual(['finish_research'])
      expect(result).toMatchObject({ status: 'complete', findings: [{ quote: 'needle invoice policy' }] })
      expect((await knowledge.usageOverview()).research.completed).toBe(1)
    } finally {
      client.dispose()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('keeps all 72 hits through twelve durable searches and an expanded passage', async () => {
    enable()
    const dir = await mkdtemp(join(tmpdir(), 'kb-full-search-'))
    let widest = 0
    let excerpt = 0
    const { ctx, knowledge } = await profile(join(dir, 'db.sqlite'), fakeDomain(), async function* (opts) {
      const state = turnOf(opts)
      const n = 12 - state.searchesRemaining!
      widest = Math.max(widest, state.evidence.length)
      excerpt = Math.max(excerpt, ...state.evidence.map(e => e.text.length))
      const action = n < 12
        ? { name: 'search_library', args: { query: 'recordgroup' + n + 'x', ...(!n && { plan: ['Locate a record'] }) } }
        : !state.history.some(item => item.startsWith('Read '))
          ? { name: 'read_source', args: { source: 'S1', offset: 0 } }
          : { name: 'finish_research', args: { gaps: [], findings: [{
            source: 'S1', claim: 'Record found', quote: 'recordgroup0x was archived.',
          }] } }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', name: action.name,
        id: ToolCallId('fixture'), arguments: JSON.stringify(action.args) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })
    const client = new IndexClient(indexHandler(ctx), origin)
    try {
      const base = await knowledge.createBase({ name: 'Records', config: { chunkSize: 6000, smartChunk: false } })
      for (let n = 0; n < 72; n++) {
        await knowledge.addTextDocument({ baseId: base.id, title: 'Entry ' + n,
          content: 'recordgroup' + Math.floor(n / 6) + 'x was archived. Item ' + n + '. ' + 'Background text. '.repeat(160) })
      }
      await knowledge.waitForIdle()
      await client.watch('many', 'request', undefined, vi.fn(), ticket(knowledge))
      const report = await client.execute({ question: 'Find records' }, 'many', AbortSignal.timeout(15000),
        async () => true, undefined, vi.fn())
      expect(widest).toBe(72)
      expect(excerpt).toBeGreaterThan(2400)
      expect(report.status).toBe('complete')
      expect((await knowledge.usageOverview()).research.completed).toBe(1)
    } finally {
      client.dispose()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  }, 20000)

  it.runIf(process.platform !== 'win32')('delivers identical reader evidence over in-process and split channels', async () => {
    enable()
    const dir = await mkdtemp(join(tmpdir(), 'kb-channel-parity-'))
    const path = join(dir, 'index.sock')
    const { ctx, knowledge } = await profile(join(dir, 'db.sqlite'), fakeDomain(), async function* () {})
    const handler = indexHandler(ctx)
    const stop = await serveIndex(path, handler)
    const local = new IndexClient(handler, origin)
    const remote = new IndexClient(path, origin)
    try {
      await knowledge.setConfig({ autoRetrieve: true, autoRetrieveMode: 'every' })
      const base = await knowledge.createBase({ name: 'Demo library' })
      for (const title of ['Travel', 'Landscape', 'Archive']) {
        await knowledge.addTextDocument({ baseId: base.id, title, content: title + ' expenses and office records.' })
      }
      const doc = await knowledge.addFileDocument({ baseId: base.id, fileName: 'Commissioning.txt',
        contentBase64: Buffer.from('The Aster site may open three calendar days after handover.').toString('base64') })
      await knowledge.waitForIdle()
      const signal = AbortSignal.timeout(8000)
      const run = async (client: IndexClient, session: string) => {
        await client.watch(session, 'message', undefined, vi.fn(), ticket(knowledge))
        const context = await client.request(session, signal, { kind: 'context', text: 'Aster site may open three calendar days after handover' })
        const search = await client.request(session, signal, { kind: 'search', query: 'Aster site' })
        const read = await client.request(session, signal, { kind: 'read', documentId: doc.id, index: 0 })
        return { context: context?.content, search, read }
      }
      const result = await run(local, 'local')
      expect(result.search).toContain('Commissioning.txt')
      expect(result.read).toContain('three calendar days')
      expect(JSON.stringify(result.context)).toContain('Aster')
      expect(await run(remote, 'remote')).toEqual(result)
    } finally {
      local.dispose()
      remote.dispose()
      await stop()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('closes changed library selections without inference or a credit', async () => {
    enable()
    const dir = await mkdtemp(join(tmpdir(), 'kb-research-scope-'))
    const path = join(dir, 'index.sock')
    const decisions: ResearchTurn[] = []
    const { ctx, knowledge } = await profile(join(dir, 'db.sqlite'), fakeDomain(), async function* (opts) {
      decisions.push(turnOf(opts))
      yield* response(turnOf(opts))
    })
    const stop = await serveIndex(path, indexHandler(ctx))
    const client = new IndexClient(path, origin)
    try {
      const a = await knowledge.createBase({ name: 'A' })
      const b = await knowledge.createBase({ name: 'B' })
      await knowledge.addTextDocument({ baseId: a.id, title: 'Rules', content: 'needle invoice policy' })
      await knowledge.waitForIdle()
      await knowledge.setEnabledBaseIds([a.id, b.id])
      await client.watch('selection', 'message', 'rpc', vi.fn(), ticket(knowledge))
      const report = await client.execute({ question: 'Invoice policy?' }, 'selection', AbortSignal.timeout(5000),
        async () => { await knowledge.setEnabledBaseIds([a.id]); return true }, undefined, vi.fn())
      expect(report.status).toBe('unavailable')
      expect(decisions).toHaveLength(0)
      expect((await knowledge.usageOverview()).research.completed).toBe(0)
    } finally {
      client.dispose()
      await stop()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('continues after a socket disconnect, replays after the cursor and records a single credit', async () => {
    enable()
    const dir = await mkdtemp(join(tmpdir(), 'kb-durable-link-'))
    const path = join(dir, 'index.sock')
    const signal = AbortSignal.timeout(10000)
    const decisions: ResearchTurn[] = []
    let releaseDecision!: () => void
    const gate = new Promise<void>(resolve => { releaseDecision = resolve })
    const { ctx, knowledge } = await profile(join(dir, 'data.sqlite'), fakeDomain(), async function* (opts) {
      const turn = turnOf(opts)
      decisions.push(turn)
      if (decisions.length === 2) await gate
      if (decisions.length === 3) {
        await new Promise<void>(resolve => {
          if (opts.signal?.aborted) resolve()
          else opts.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return
      }
      yield* response(turn)
    })
    const handle = indexHandler(ctx)
    let dropped = false
    const stop = await serveIndex(path, channel => handle({
      ...channel,
      send(packet) {
        channel.send(packet)
        if (!dropped && (packet as { seq?: number }).seq === 1) {
          dropped = true
          throw new Error('Fixture disconnected the first subscription.')
        }
      },
    }))
    const client = new IndexClient(path, origin)
    try {
      const base = await knowledge.createBase({ name: 'Research' })
      const document = await knowledge.addTextDocument({ baseId: base.id, title: 'Manual', content: 'needle invoice policy' })
      await knowledge.waitForIdle()
      const session = 'durable-session'
      const run = await client.watch(session, 'message', 'request-1', vi.fn(), ticket(knowledge))
      const request = { kind: 'research', session, run, question: 'Invoice policy?', baseIds: [base.id] }
      const progress = vi.fn()
      const firstApproval = vi.fn(async () => true)
      const pending = client.execute({ question: 'Invoice policy?', baseId: base.id },
        session, signal, firstApproval, undefined, progress)
      void pending.catch(() => undefined)
      await vi.waitFor(() => {
        expect(dropped).toBe(true)
        expect(decisions).toHaveLength(2)
      })
      releaseDecision()
      expect(await pending).toMatchObject({ status: 'complete', usageRecorded: true })
      expect(firstApproval).toHaveBeenCalledTimes(1)
      expect(progress.mock.calls.filter(([preview]) => preview === 'Planning on the indexing server…')).toHaveLength(1)
      const cursor = 1
      await exchange(path, signal, async peer => {
        peer.send({ ...request, after: cursor })
        expect(await peer.read()).toMatchObject({ kind: 'attached' })
        let packet = await peer.read()
        expect(packet.seq).toBe(cursor + 1)
        while (packet.kind === 'progress') packet = await peer.read()
        expect(packet).toMatchObject({ kind: 'result', value: { status: 'complete', usageRecorded: true } })
      })
      const confirm = vi.fn(async () => true)
      const replay = await client.execute({ question: 'Invoice policy?', baseId: base.id }, session, signal, confirm, undefined, vi.fn())
      expect(replay).toMatchObject({ status: 'complete', usageRecorded: true })
      expect(confirm).not.toHaveBeenCalled()
      const conflict = await client.execute({ question: 'Different question', baseId: base.id }, session, signal, confirm, undefined, vi.fn())
      expect(conflict).toMatchObject({ status: 'unavailable' })
      const old = knowledge.getDocumentHeader(document.id)
      await (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store.putDocument({ ...old, title: 'Replaced' })
      const cleared = await client.execute({ question: 'Invoice policy?', baseId: base.id }, session, signal, confirm, undefined, vi.fn())
      expect(cleared).toMatchObject({ status: 'unavailable', usageRecorded: true, findings: [], gaps: [expect.stringContaining('access changed')] })
      expect(cleared.elapsedMs).toBe(replay.elapsedMs)
      expect(replay.elapsedMs).toBeGreaterThan(0)
      expect(decisions).toHaveLength(2)
      expect((await knowledge.usageOverview()).research).toMatchObject({ completed: 1, uniqueUsers: 1 })
      const declined = { question: 'Declined turn', baseId: base.id }
      await client.watch('declined', 'message', 'request-3', vi.fn(), ticket(knowledge))
      const save = vi.spyOn(knowledge.researchJournal!, 'saveResearchJob').mockImplementation(() => { throw new Error('disk full') })
      try {
        const no = await client.execute(declined, 'declined', signal, async () => false, undefined, vi.fn())
        expect(no.status).toBe('unavailable')
        const again = await client.execute(declined, 'declined', signal, confirm, undefined, vi.fn())
        expect(again.status).toBe('unavailable')
        expect(save).not.toHaveBeenCalled()
        expect(confirm).not.toHaveBeenCalled()
        expect(decisions).toHaveLength(2)
      } finally { save.mockRestore() }
      const cancel = new AbortController()
      await client.watch('stop-session', 'message', 'request-2', vi.fn(), ticket(knowledge))
      const interrupted = client.execute({ question: 'Stop this investigation?', baseId: base.id },
        'stop-session', cancel.signal, firstApproval, undefined, vi.fn())
      void interrupted.catch(() => undefined)
      await vi.waitFor(() => expect(decisions).toHaveLength(3))
      cancel.abort()
      await expect(interrupted).rejects.toThrow()
      const stopped = await client.execute({ question: 'Stop this investigation?', baseId: base.id },
        'stop-session', signal, confirm, undefined, vi.fn())
      expect(stopped).toMatchObject({ status: 'unavailable', gaps: [expect.stringContaining('cancelled')] })
      expect((await knowledge.usageOverview()).research.completed).toBe(1)

    } finally {
      releaseDecision()
      client.dispose()
      await stop()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32').each(['stop', 'resume', 'renew'])('honors %s on the last SQLite checkpoint after restart', async mode => {
    enable()
    const dir = await mkdtemp(join(tmpdir(), 'kb-durable-resume-'))
    const path = join(dir, 'index.sock')
    const file = join(dir, 'data.sqlite')
    const domain = fakeDomain()
    const signal = AbortSignal.timeout(10000)
    const decisions: ResearchTurn[] = []
    const saved = await profile(file, domain, async function* (opts) {
      const turn = turnOf(opts)
      decisions.push(turn)
      if (decisions.length === 2) {
        await new Promise<void>(resolve => {
          if (opts.signal?.aborted) resolve()
          else opts.signal?.addEventListener('abort', () => resolve(), { once: true })
        })
        return
      }
      yield* response(turn)
    })
    const stop = await serveIndex(path, indexHandler(saved.ctx))
    const client = new IndexClient(path, origin)
    let baseId!: string
    let stopId: string | undefined
    let live: Promise<ResearchReport> | undefined
    const approval = vi.fn(async () => true)
    const progress = vi.fn()
    try {
      const base = await saved.knowledge.createBase({ name: 'Journaled sources' })
      baseId = base.id
      await saved.knowledge.addTextDocument({ baseId, title: 'Notice', content: 'needle invoice policy' })
      await saved.knowledge.waitForIdle()
      const run = await client.watch('same-session', 'same-message', 'same-prompt', vi.fn(), ticket(saved.knowledge))
      if (mode === 'renew') {
        live = client.execute({ question: 'Invoice policy?', baseId }, 'same-session', signal, approval, undefined, progress)
        void live.catch(() => undefined)
        await vi.waitFor(() => expect(decisions).toHaveLength(2))
      } else await exchange(path, signal, async peer => {
        peer.send({ kind: 'research', session: 'same-session', run, question: 'Invoice policy?', baseIds: [baseId] })
        const ack = await peer.read()
        expect(ack).toMatchObject({ kind: 'approve' })
        stopId = ack.stopId
        peer.send({ kind: 'confirm' })
        await vi.waitFor(() => expect(decisions).toHaveLength(2))
      })
      expect((await saved.knowledge.usageOverview()).research.completed).toBe(0)
    } finally {
      if (!live) client.dispose()
      await stop()
      await saved.ctx.fiber.dispose()
    }
    const restored = await profile(file, domain, async function* (opts) {
      const turn = turnOf(opts)
      decisions.push(turn)
      yield* response(turn)
    })
    const stopRestored = await serveIndex(path, indexHandler(restored.ctx))
    const reconnected = new IndexClient(path, origin)
    try {
      if (mode === 'stop') {
        const stopJob = (session: string) => exchange(path, signal, async peer => {
          peer.send({ kind: 'stopResearch', session, stopId })
          return (await peer.read()).kind
        })
        expect(await stopJob('different-session')).toBe('unknown')
        expect(await stopJob('same-session')).toBe('stopped')
        expect(await stopJob('same-session')).toBe('stopped')
      }
      if (live) {
        await vi.waitFor(() => expect(progress.mock.calls.some(([s]) => s.startsWith('Sign in to Knowledge'))).toBe(true),
          { timeout: 3000 })
        client.renew('same-session', ticket(restored.knowledge))
        expect(await live).toMatchObject({ status: 'complete', usageRecorded: true })
        expect(approval).toHaveBeenCalledTimes(1)
        expect(decisions).toHaveLength(3)
        expect((await restored.knowledge.usageOverview()).research.completed).toBe(1)
        return
      }
      await reconnected.watch('same-session', 'same-message', 'same-prompt', vi.fn(), ticket(restored.knowledge))
      const restoredReport = await reconnected.execute({ question: 'Invoice policy?', baseId },
        'same-session', signal, approval, undefined, progress)
      if (mode === 'stop') {
        expect(progress.mock.calls.some(([, item]) => item?.kind === 'search')).toBe(true)
        expect(restoredReport).toMatchObject({ status: 'unavailable', gaps: [expect.stringContaining('cancelled')] })
        expect(approval).not.toHaveBeenCalled()
        expect(decisions).toHaveLength(2)
        expect((await restored.knowledge.usageOverview()).research).toMatchObject({ completed: 0, work: [{ cancelled: 1 }] })
        return
      }
      expect(restoredReport).toMatchObject({ status: 'complete', usageRecorded: true })
      expect(approval).not.toHaveBeenCalled()
      expect(decisions).toHaveLength(3)
      expect(decisions[2]).toMatchObject({ remaining: 14, searchesRemaining: 11, plan: ['Find the rule'] })
      expect(decisions[2]!.evidence).toEqual(expect.arrayContaining([expect.objectContaining({ text: 'needle invoice policy' })]))
      expect((await restored.knowledge.usageOverview()).research.completed).toBe(1)
    } finally {
      client.dispose()
      reconnected.dispose()
      await stopRestored()
      await restored.ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('model-facing knowledge tool contracts', () => {
  let harness: Harness

  beforeAll(async () => {
    harness = await mountHarness()
  })

  afterAll(() => harness?.ctx.fiber.dispose())

  beforeEach(async () => {
    await harness.knowledge.setEnabled(true)
    await harness.knowledge.setEnabledBaseIds([])
    await harness.knowledge.setConfig({ injectUsagePrompt: true, acknowledgeFirst: true })
  })

  it.runIf(process.platform !== 'win32')('holds shared hardware only for a live, co-located local chat', async () => {
    const { knowledge, ctx } = await mountHarness()
    const dir = await mkdtemp(join(tmpdir(), 'kb-priority-'))
    const path = join(dir, 'index.sock')
    const stop = await serveIndex(path, indexHandler(ctx))
    const client = new IndexClient(path, 'https://kb.example')
    const hold = vi.spyOn(knowledge, 'beginInteractiveEmbedding')
    const release = vi.spyOn(knowledge, 'endInteractiveEmbedding')
    const local = async () => ({ provider: 'ollama' })
    vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', 'https://kb.example')
    try {
      vi.stubEnv('DSH_KNOWLEDGE_SHARED_HARDWARE', '0')
      await client.watch('remote', 'first', undefined, vi.fn())
      await client.selectProvider('remote', local)
      vi.stubEnv('DSH_KNOWLEDGE_SHARED_HARDWARE', '1')
      await client.watch('here', 'first', undefined, vi.fn())
      await client.selectProvider('here', async () => ({ provider: 'cloud' }))
      expect(hold).not.toHaveBeenCalled()
      await client.selectProvider('here', local)
      await client.selectProvider('here', local)
      await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(1))
      client.end('here')
      await vi.waitFor(() => expect(release).toHaveBeenCalledWith(hold.mock.calls[0]![0]))
      await client.watch('here', 'second', undefined, vi.fn())
      const late = client.selectProvider('here', local)
      client.end('here')
      await late
      await client.watch('other', 'third', undefined, vi.fn())
      await client.selectProvider('other', local)
      await vi.waitFor(() => expect(hold).toHaveBeenCalledTimes(2))
      client.dispose()
      await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(2))
    } finally {
      client.dispose()
      await stop()
      await ctx.fiber.dispose()
      vi.unstubAllEnvs()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it.runIf(process.platform !== 'win32')('keeps originals on the indexer and runs both placement policies over a real private connection', async () => {
    const { knowledge, ctx, primaryBase, foreignDoc, primaryDoc } = await mountHarness()
    const dir = await mkdtemp(join(tmpdir(), 'kb-link-'))
    const path = join(dir, 'index.sock')
    const stop = await serveIndex(path, indexHandler(ctx))
    const client = new IndexClient(path, 'https://kb.example')
    const plan = (turn: ResearchTurn) => {
      const source = turn.evidence.find(hit => hit.text.includes('needle invoice policy'))?.source
      return !turn.plan.length
        ? { name: 'search_library', args: { query: 'needle', plan: ['Find the invoice rule'] } }
        : { name: 'finish_research', args: { findings: [{ source, quote: 'needle invoice policy', claim: 'Found the invoice policy.' }], gaps: [] } }
    }
    const routes: string[] = []
    ctx.provide('llm', {
      async *stream(opts: GenerateOptions) {
        routes.push(opts.model)
        const action = plan(JSON.parse((opts.messages[0]!.content[0] as { text: string }).text))
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', name: action.name, id: ToolCallId('step'), arguments: JSON.stringify(action.args) } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    } as never)
    vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', 'https://kb.example')
    vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_PROVIDER', 'fixture')
    vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_MODEL', 'remote')
    try {
      await client.watch('catalog', 'first', undefined, vi.fn())
      const browse = (args: Record<string, unknown>) => client.request('catalog', signal, args)
      const firstPage = await browse({ kind: 'bases', limit: 1 })
      expect(firstPage).toMatchObject({ totalItems: 2, nextOffset: 1 })
      const lastPage = await browse({ kind: 'bases', offset: 1, limit: 1 })
      expect(lastPage).not.toHaveProperty('nextOffset')
      expect(lastPage).not.toEqual(firstPage)
      await knowledge.setEnabledBaseIds([primaryBase.id])
      await expect(browse({ kind: 'documents', baseId: foreignDoc.baseId })).rejects.toThrow()
      await expect(browse({ kind: 'bases', baseId: foreignDoc.baseId })).rejects.toThrow()
      expect(await browse({ kind: 'bases', baseId: primaryBase.id })).toMatchObject({ nodes: expect.arrayContaining([expect.objectContaining({ docId: primaryDoc.id })]) })
      const docs = await browse({ kind: 'documents', baseId: primaryBase.id })
      expect(docs).toMatchObject({ documents: expect.arrayContaining([expect.objectContaining({ id: primaryDoc.id })]) })
      expect(JSON.stringify(docs)).not.toContain('sourcePath')
      await expect(browse({ kind: 'bases', limit: 101 })).rejects.toThrow()
      client.end('catalog')
      await knowledge.setConfig({ acknowledgeFirst: true, injectUsagePrompt: true })
      expect(await client.usage(signal)).toContain('briefly acknowledge')
      await knowledge.setConfig({ injectUsagePrompt: false })
      expect(await client.usage(signal)).toBe('')
      await knowledge.setConfig({ injectUsagePrompt: true })
      await knowledge.setEnabled(false)
      expect(await client.usage(signal)).toBe('')
      await client.watch('off', 'message', undefined, vi.fn())
      const blocked = vi.fn(async () => true)
      const inactive = await client.execute({ question: 'Invoice policy?' }, 'off', signal, blocked, undefined, vi.fn())
      expect(inactive.status).toBe('unavailable')
      expect(blocked).not.toHaveBeenCalled()
      client.end('off')
      await knowledge.setEnabled(true)
      await knowledge.setConfig({ autoRetrieve: true, autoRetrieveMode: 'first' })
      const context = async (lifetime: string, message: string, delivered = false) => {
        await client.watch('reuse', message, undefined, vi.fn())
        const result = await client.request('reuse', signal, { kind: 'context', text: 'needle invoice policy', lifetime, delivered })
        client.end('reuse')
        return result
      }
      const first = '32100000-0000-4000-8000-000000000001'
      const cancelled = new AbortController()
      await client.watch('reuse', 'aborted', undefined, vi.fn())
      await expect(client.request('reuse', cancelled.signal, { kind: 'context', text: 'needle invoice policy', lifetime: first },
        () => cancelled.abort())).rejects.toThrow()
      client.end('reuse')
      expect(await context(first, 'm1')).toBeTruthy()
      expect(await context(first, 'm2')).toBeNull()
      // A cold indexer has no history for this lifetime. The chat still does.
      const resumed = '32100000-0000-4000-8000-000000000003'
      expect(await context(resumed, 'resumed', true)).toBeNull()
      await knowledge.setConfig({ autoRetrieveMode: 'every' })
      expect(await context(resumed, 'every', true)).toBeTruthy()
      await knowledge.setConfig({ autoRetrieveMode: 'first' })
      expect(await context('32100000-0000-4000-8000-000000000002', 'm3')).toBeTruthy()
      for (const placement of ['harness', 'indexer'] as const) {
        const name = 'chat-' + placement
        await knowledge.setConfig({ researchPlacement: placement, researchDisconnectSeconds: 1 })
        await client.watch(name, 'message-1', undefined, vi.fn())
        const result = await client.request(name, signal, { kind: 'search', query: 'needle' })
        expect(result).toContain('needle invoice policy')
        expect(result).not.toContain('foreign')
        const offline = { attempted: true, succeeded: false, returnedCount: 0, errorCode: 'offline' }
        const search = vi.spyOn(knowledge, 'search').mockResolvedValueOnce({
          query: 'probe', mode: 'hybrid', total: 0, hits: [], reranked: false, elapsedMs: 4,
          retrieval: { requestedMode: 'hybrid', effectiveMode: 'hybrid', lexical: offline, vector: offline },
        })
        try {
          const failure = await client.request(name, signal, { kind: 'search', query: 'probe' })
          expect(failure).toContain('Search unavailable')
          expect(failure).toContain('vector (offline)')
        } finally { search.mockRestore() }
        expect(await client.request(name, signal, { kind: 'read', documentId: primaryDoc.id, index: 1 })).toContain('needle')
        // Row offsets drift after a gap. Only the exact stored index can identify a passage.
        const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
        const all = knowledge.listChunks(primaryDoc.id)
        try {
          await store.deleteChunks(primaryDoc.id)
          await store.putChunks(all.filter(row => row.index !== 1))
          const readAt = (index: number) => client.request(name, signal, { kind: 'read', documentId: primaryDoc.id, index })
          expect.soft(await readAt(1)).toBe('No matching passages.')
          expect.soft(await readAt(2)).toContain('alpha continuation evidence')
        } finally { await store.putChunks(all) }
        await expect(client.request(name, signal, { kind: 'read', documentId: foreignDoc.id, index: 0 })).rejects.toThrow()
        const confirm = vi.fn(async () => true)
        const decide = vi.fn(async (turn: ResearchTurn) => plan(turn))
        const progress = vi.fn()
        const run = () => client.execute({ question: 'Invoice policy?' }, name, signal, confirm, decide, progress)
        const report = await run()
        expect(report.gaps).toEqual([])
        expect(report.status).toBe('complete')
        expect(report.findings[0]?.quote).toBe('needle invoice policy')
        expect((await run()).status).toBe('unavailable')
        expect(confirm).toHaveBeenCalledTimes(1)
        expect(decide).toHaveBeenCalledTimes(placement === 'harness' ? 2 : 0)
        expect(progress.mock.calls.some(([, row]) => row?.kind === 'verify' && row.placement === placement)).toBe(true)
        client.end(name)
      }
      await knowledge.setConfig({ researchPlacement: 'harness' })
      await client.watch('failed', 'call', undefined, vi.fn())
      const failed = vi.fn(async () => { throw new Error('Provider offline') })
      const result = await client.execute({ question: 'Invoice policy?' }, 'failed', signal, async () => true, failed, vi.fn())
      expect(failed).toHaveBeenCalledTimes(1)
      expect(result.gaps).toEqual(['The selected model could not complete the research step.'])
      client.end('failed')
      expect(routes).toEqual(['remote', 'remote'])
      expect((await knowledge.usageOverview()).research.completed).toBe(2)
      const meter = vi.spyOn(knowledge, 'recordCompletedResearch').mockImplementation(() => { throw new Error('disk full') })
      await client.watch('meter', 'message', undefined, vi.fn())
      const preserved = await client.execute({ question: 'Invoice policy?' }, 'meter', signal, async () => true, async turn => plan(turn), vi.fn())
      expect(preserved).toMatchObject({ status: 'complete', usageRecorded: false })
      expect(preserved.findings[0]?.quote).toBe('needle invoice policy')
      expect(meter).toHaveBeenCalledTimes(3)
      expect(new Set(meter.mock.calls.map(([id]) => id)).size).toBe(1)
      client.end('meter')
    } finally {
      vi.unstubAllEnvs()
      client.dispose()
      await stop()
      await ctx.fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('returns JSON evidence immediately after file import with optional processor fields absent', async () => {
    const { ctx, knowledge, foreignBase } = harness
    const doc = await knowledge.addFileDocument({
      baseId: foreignBase.id, fileName: 'new.txt', contentBase64: Buffer.from('Fresh file evidence').toString('base64'),
    })
    try {
      await knowledge.waitForIdle()
      const result = await execute(ctx, 'knowledge_read_evidence', { documentId: doc.id })
      expect(valueOf(result)).toMatchObject({ blocks: [{ text: 'Fresh file evidence' }] })
    } finally { await knowledge.deleteDocument(doc.id) }
  })

  it('lets the active model plan, read context, pursue a lead and correct an unsupported quote', async () => {
    const { ctx, primaryBase, grepDoc } = harness
    const calls: Array<{ turn: ResearchTurn; tools: string[]; provider: string; model: string }> = []
    ctx.provide('llm', {
      async *stream(opts: GenerateOptions) {
        const turn: ResearchTurn = JSON.parse((opts.messages[0]!.content[0] as { text: string }).text)
        calls.push({ turn, tools: opts.tools!.map(t => t.name), provider: opts.provider, model: opts.model })
        const source = turn.evidence.find(s => s.text.includes('needle invoice policy'))?.source
        const amount = turn.evidence.find(s => s.text.includes('CODE-42'))?.source
        const [name, args] = calls.length === 1 ? ['search_library', { query: 'needle', plan: ['Find policy', 'Check invoice'] }]
          : calls.length === 2 ? ['read_source', { source, offset: 1 }]
          : calls.length === 3 ? ['search_library', { query: 'CODE-42' }]
          : ['finish_research', { gaps: [], findings: [{ claim: 'The amount is 120.', source: amount,
            quote: calls.length === 4 ? 'amount is 12' : 'invoice CODE-42 amount is 120' }] }]
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', name, id: ToolCallId('step'), arguments: JSON.stringify(args) } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    } as never)
    const beforeRuns = (await harness.knowledge.usageOverview()).research
    const research = () => execute(ctx, 'knowledge_research', { question: 'Which invoice?', baseId: primaryBase.id, maxSteps: 5 }, true)
    const ask = vi.fn()
    ctx.provide('userQuestions', { ask } as never)
    for (const invalid of [{ question: ' ' }, { question: 'Invoice?', maxSteps: 17 }])
      expectToolError(await execute(ctx, 'knowledge_research', invalid, true), /question|maxSteps/)
    for (const baseIds of [[], ['stale-library']]) {
      const result = await execute(ctx, 'knowledge_research', { question: 'Invoice?', baseIds }, true)
      expect(result).toMatchObject({ value: { status: 'unavailable' } })
    }
    expect(ask).not.toHaveBeenCalled()
    for (const selected of [['Cancel'], [], ['Confirm', 'Cancel']]) {
      ask.mockResolvedValueOnce({ answers: [{ id: 'knowledge.research.credit', selected }] })
      const cancelled = await research()
      expect(cancelled).toMatchObject({ value: { status: 'unavailable' } })
      expect(cancelled).not.toHaveProperty('concludesTurn', true)
      expect(resultText(cancelled)).toContain('ordinary knowledge_search')
      expect(calls).toHaveLength(0)
      expect((await harness.knowledge.usageOverview()).research).toEqual(beforeRuns)
    }
    ask.mockResolvedValueOnce({ answers: [{ id: 'knowledge.research.credit', selected: ['Confirm'] }] })
    const meter = vi.spyOn(harness.knowledge, 'recordCompletedResearch').mockImplementationOnce(() => { throw new Error('busy') })
    const response = await research()
    expect(meter).toHaveBeenCalledTimes(2)
    expect(meter.mock.calls[0]).toEqual(meter.mock.calls[1])
    meter.mockRestore()
    expect(resultText(response)).toContain('One research credit recorded.')
    expect(ask).toHaveBeenCalledTimes(4)
    expect(ask.mock.calls[3]?.[0].questions).toMatchObject([{
      question: 'This will use one credit.', options: [{ label: 'Confirm' }, { label: 'Cancel' }],
    }])
    const report = valueOf<ResearchReport>(response)
    expect(report).toMatchObject({ status: 'complete', plan: ['Find policy', 'Check invoice'], gaps: [],
      findings: [{ documentId: grepDoc.id, baseId: primaryBase.id, quote: 'invoice CODE-42 amount is 120' }] })
    expect((await harness.knowledge.usageOverview()).research).toMatchObject({
      completed: beforeRuns.completed + 1, unattributed: beforeRuns.unattributed + 1, uniqueUsers: beforeRuns.uniqueUsers,
    })
    expect(report.timeline?.map(item => item.kind)).toEqual(['plan', 'search', 'read', 'search', 'retry', 'verify', 'review'])
    expect(report.timeline?.[1]?.request).toBe('needle')
    expect(report.timeline?.[2]?.passages).toMatchObject([{ title: 'primary manual', text: 'alpha continuation evidence' }])
    expect(report.timeline?.[5]?.passages).toMatchObject([{ title: 'grep manual', text: 'invoice CODE-42 amount is 120' }])
    expect(JSON.stringify(report.timeline)).not.toContain('foreign')
    expect(report.elapsedMs).toBeGreaterThanOrEqual(0)
    expect(calls).toHaveLength(5)
    expect(calls[0]!.tools).toEqual(['search_library'])
    expect(calls[1]!.tools).toEqual(['search_library', 'read_source', 'finish_research'])
    expect(calls[4]!.tools).toEqual(['finish_research'])
    expect(calls.every(c => c.model === 'selected' && c.provider === 'fixture')).toBe(true)
    expect(calls[2]!.turn.evidence.some(s => s.text === 'alpha continuation evidence')).toBe(true)
    expect(JSON.stringify(calls)).not.toContain('foreign')
    expect(calls[4]!.turn.feedback).toMatch(/quantity/)
    expect(resultText(response)).toContain('> invoice CODE-42 amount is 120')
    expect(resultText(response)).toContain(grepDoc.id)
  })

  it('validates the workflow scope, model availability and step budget before research', async () => {
    const { ctx, primaryBase } = harness
    const beforeRuns = (await harness.knowledge.usageOverview()).research
    const tool = 'knowledge_research'
    const question = 'invoice'
    expectToolError(await execute(ctx, tool, { question, maxSteps: 17 }), /maxSteps|integer/)
    expectToolError(await execute(ctx, tool, { question, maxSteps: 3.5 }), /maxSteps|integer/)
    expectToolError(await execute(ctx, tool, { question, baseIds: [], baseId: primaryBase.id }), /either/)
    expectToolError(await execute(ctx, tool, { question, baseIds: ['different'], baseId: primaryBase.id }), /either/)
    const repeated = await execute(ctx, tool, { question, baseIds: [primaryBase.id], baseId: primaryBase.id })
    expect(valueOf<ResearchReport>(repeated).status).toBe('unavailable')
    expectToolError(await execute(ctx, tool, { question: ' ' }), /question/)
    expect(valueOf<ResearchReport>(await execute(ctx, tool, { question })).gaps[0]).toMatch(/chat model/)
    const unavailable = await execute(ctx, tool, { question, baseIds: [] })
    expect(valueOf<ResearchReport>(unavailable).gaps[0]).toMatch(/No selected/)
    expect(unavailable.meta).toMatchObject({ status: 'unavailable', timeline: [], gaps: [expect.stringMatching(/No selected/)] })
    expect((await harness.knowledge.usageOverview()).research).toEqual(beforeRuns)
  })

  it('bounds invalid decisions and refuses invented findings or hidden neighboring passages', async () => {
    const { knowledge, primaryDoc, primaryBase } = harness
    const agentId = 'restricted-investigation'
    knowledge.omitChunks(agentId, [knowledge.listChunks(primaryDoc.id, 1, 2)[0]!.id])
    const decide = vi.fn(async (turn: ResearchTurn) => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle', plan: ['find'] } }
      if (turn.remaining === 2) return { name: 'read_source', args: { source: 'S1', offset: 1 } }
      return { name: 'finish_research', args: { findings: [{ source: 'S1', claim: 'claimed', quote: 'invented' }], gaps: [] } }
    })
    const report = await runResearch(knowledge, { question: 'test', maxSteps: 3, signal, agentId, baseIds: [primaryBase.id] }, decide)
    expect(decide).toHaveBeenCalledTimes(3)
    expect(decide.mock.calls[2]![0].evidence).toHaveLength(1)
    expect(report.steps.at(-1)).toContain('unavailable')
    expect(report).toMatchObject({ status: 'partial', findings: [] })
  })

  it('checks evidence before replaying an interrupted model decision', async () => {
    const { knowledge, primaryBase, primaryDoc } = harness
    const agentId = 'reconnected-investigation'
    let requests = 0
    const presence = {
      async decide<T>(deadline: AbortSignal, call: (active: AbortSignal) => Promise<T>) {
        if (requests === 0) return call(deadline)
        const interrupted = new AbortController()
        const first = call(interrupted.signal)
        interrupted.abort()
        await first.catch(() => undefined)
        knowledge.omitChunks(agentId, knowledge.listChunks(primaryDoc.id, 10, 0).map(c => c.id))
        return call(deadline)
      },
    }
    await expect(runResearch(knowledge, { question: 'test', signal, agentId, baseIds: [primaryBase.id], presence }, async turn => {
      requests++
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle', plan: ['find'] } }
      throw new Error('interrupted')
    })).rejects.toThrow(/access changed/)
    expect(requests).toBe(2)
  })

  it('discards research if evidence access changes during synthesis', async () => {
    const { knowledge, primaryBase, primaryDoc } = harness
    const agentId = 'changed-investigation'
    await expect(runResearch(knowledge, { question: 'test', signal, agentId, baseIds: [primaryBase.id] }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle', plan: ['find'] } }
      knowledge.omitChunks(agentId, knowledge.listChunks(primaryDoc.id, 10, 0).map(c => c.id))
      return { name: 'finish_research', args: { gaps: ['incomplete'], findings: [] } }
    })).rejects.toThrow(/access changed/)
  })

  it('cancels research even when the decision adapter ignores cancellation', async () => {
    const controller = new AbortController()
    const pending = runResearch(harness.knowledge, { question: 'test', signal: controller.signal }, () => new Promise(() => {}))
    controller.abort(new Error('user cancelled'))
    await expect(pending).rejects.toThrow('user cancelled')
  })

  it('bounds a stalled durable search after waiting longer than five minutes in the planner queue', async () => {
    vi.useFakeTimers()
    const search = vi.spyOn(harness.knowledge, 'search').mockImplementation(() => new Promise(() => {}))
    try {
      const pending = runResearch(harness.knowledge, {
        question: 'invoice', signal, baseIds: [harness.primaryBase.id],
        checkpoint: { deadline: 0, save: () => {} },
        schedule: async (active, call, authorize) => {
          await new Promise(resolve => setTimeout(resolve, 480_000))
          await authorize(active)
          return call(active, () => {})
        },
      }, async () => ({ name: 'search_library', args: { query: 'needle', plan: ['find'] } }))
      await vi.advanceTimersByTimeAsync(480_000)
      const execution = search.mock.calls[0]?.[1]
      expect(execution?.deadlineAt).toBe(Date.now() + 300_000)
      expect(execution?.signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(300_001)
      expect(execution?.signal?.aborted).toBe(true)
      expect(await pending).toMatchObject({ status: 'unavailable', gaps: [expect.stringMatching(/timed out/)] })
      expect(search).toHaveBeenCalledTimes(1)
    } finally {
      search.mockRestore()
      vi.useRealTimers()
    }
  })

  it('propagates Stop into a pending quotation read even when its adapter does not settle', async () => {
    const controller = new AbortController()
    const read = vi.spyOn(harness.knowledge, 'getCitationText').mockImplementation(() => new Promise(() => {}))
    try {
      const pending = runResearch(harness.knowledge, {
        question: 'invoice', signal: controller.signal, baseIds: [harness.primaryBase.id],
      }, async turn => !turn.plan.length
        ? { name: 'search_library', args: { query: 'needle', plan: ['find'] } }
        : { name: 'finish_research', args: { gaps: [], findings: [
          { source: 'S1', claim: 'Policy', quote: 'needle invoice policy' },
        ] } })
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(1))
      const active = read.mock.calls[0]?.[2]
      controller.abort(new Error('reader stopped'))
      await expect(pending).rejects.toThrow('reader stopped')
      expect(active?.aborted).toBe(true)
    } finally {
      read.mockRestore()
    }
  })

  it('retains mounted originals and document tool links across a library rebuild', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-rebuild-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const { ctx, knowledge } = await mountHarness({ externalOriginals: true, chunkStorePath: join(dir, 'chunks.sqlite') })
    onTestFinished(() => ctx.fiber.dispose())
    const origin = 'https://library.test'
    const spy = vi.spyOn(knowledge, 'citationOrigin').mockReturnValue(origin)
    onTestFinished(() => { spy.mockRestore() })
    const file = join(dir, 'notice.txt')
    await writeFile(file, 'A notice from a mounted directory.')
    const source = await knowledge.createBase({ name: 'Originals' })
    await knowledge.importFileFromPath(source.id, file)
    await knowledge.waitForIdle()
    const rebuilt = await knowledge.restoreBase(source.id, 'Rebuilt')
    for (const base of [source, rebuilt]) {
      const doc = knowledge.listDocuments(base.id)[0]!
      expect(knowledge.getDocumentHeader(doc.id).externalOriginal).toBe(true)
      const raw = await knowledge.openRawDownload(doc.id)
      try { expect(raw?.fileName).toBe('notice.txt') } finally { await raw?.release() }
      for (const name of ['knowledge_get_document', 'knowledge_read_document']) {
        const result = await execute(ctx, name, { documentId: doc.id })
        expect(resultText(result)).toContain('[notice.txt](' + origin + '/knowledge/documents/' + doc.id)
      }
    }
  })

  it('keeps verified findings and intact uploaded-file links on a mixed final step', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-research-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const { ctx, knowledge, primaryBase: base } = await mountHarness({ chunkStorePath: join(dir, 'chunks.sqlite') })
    onTestFinished(() => ctx.fiber.dispose())
    const origin = 'https://library.test'
    const spy = vi.spyOn(knowledge, 'citationOrigin').mockReturnValue(origin)
    onTestFinished(() => { spy.mockRestore() })
    const quote = 'Research fixture subtotal is 32 USD.'
    const wrapped = quote.replace('fixture ', 'fixture\n')
    const doc = await knowledge.addFileDocument({ baseId: base.id, fileName: 'totals.txt', contentBase64: Buffer.from(wrapped).toString('base64') })
    await knowledge.waitForIdle()
    const [chunk] = knowledge.listChunks(doc.id)
    for (const [name, args] of [
      ['knowledge_get_document', { documentId: doc.id }],
      ['knowledge_get_document', { documentId: doc.id, anchorIndex: 0 }],
      ['knowledge_read_document', { documentId: doc.id }],
    ] as const) {
      const result = await execute(ctx, name, args)
      const link = /\[totals\.txt\]\(([^)]+)\)/.exec(resultText(result))?.[1]
      expect(link).toBeDefined()
      expect(parseOriginalSourceUrl(link!, origin)).toMatchObject({
        documentId: doc.id, chunkId: chunk!.id, processingRevision: chunk!.processingRevision,
      })
    }
    const report = await runResearch(knowledge, { question: 'Find subtotal', baseIds: [base.id], signal, maxSteps: 3 }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'subtotal', plan: ['find'] } }
      return { name: 'finish_research', args: { gaps: [], findings: [
        { claim: '32 USD', source: 'S1', quote }, { claim: 'not supported', source: 'S99', quote },
      ] } }
    })
    expect(report.status).toBe('partial')
    expect(report.gaps.join(' ')).toContain('excluded')
    expect(report.findings).toHaveLength(1)
    const finding = report.findings[0]!
    expect(finding.quote).toBe(wrapped)
    const href = finding.citation.match(/\]\((https:[^)]+)\)/)?.[1]
    expect(href, finding.citation).toBeDefined()
    expect(parseOriginalSourceUrl(href!, origin)).toMatchObject({ documentId: doc.id, chunkId: finding.chunkId })
    expect(parseOriginalSourceUrl(href!, origin)?.excerpt).toBe('0-' + quote.length)
    expect(JSON.stringify(report)).not.toContain('not supported')
  })

  it('preserves a causal sentence in a verified contiguous quotation even if findings arrive in reverse order', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'Workshop' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const start = 'The attendant entered the room.'
    const cause = 'She pressed the switch.'
    const end = 'The lights came on.'
    await knowledge.addTextDocument({ baseId: base.id, title: 'Room', content: [start, cause, end].join(' ') })
    await knowledge.waitForIdle()
    const report = await runResearch(knowledge, { question: 'Why did the lights come on?', signal, baseIds: [base.id] },
      async turn => !turn.plan.length ? { name: 'search_library', args: { query: 'lights', plan: ['Cause'] } } :
        { name: 'finish_research', args: { gaps: [], findings: [end, start].map(quote => ({ source: 'S1', claim: 'Event', quote })) } })
    expect(report.findings.map(row => row.quote)).toEqual([cause + ' ' + end, start])
    expect(report.findings[0]?.citation).toContain('> ' + cause + ' ' + end)
  })

  it('rechecks the speaker and the selected sentence as a single clickable passage', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-speaker-'))
    onTestFinished(() => rm(dir, { recursive: true, force: true }))
    const { ctx, knowledge, primaryBase: base } = await mountHarness({ chunkStorePath: join(dir, 'chunks.sqlite') })
    onTestFinished(() => ctx.fiber.dispose())
    const origin = vi.spyOn(knowledge, 'citationOrigin').mockReturnValue('https://library.test')
    onTestFinished(() => { origin.mockRestore() })
    const quote = 'It takes half an hour.'
    const speech = '“The crossing,” said the captain, “is open. ' + quote + '”'
    await knowledge.addFileDocument({ baseId: base.id, fileName: 'Ferry.txt', contentBase64: Buffer.from(speech).toString('base64') })
    await knowledge.waitForIdle()
    const report = await runResearch(knowledge, { question: 'How long is the crossing?', signal, baseIds: [base.id] },
      async turn => !turn.plan.length ? { name: 'search_library', args: { query: 'crossing', plan: ['Duration'] } } :
        { name: 'finish_research', args: { gaps: [], findings: [{ source: 'S1', claim: 'Half an hour', quote }] } })
    expect(report.findings[0]?.quote).toBe(speech)
    expect(report.findings[0]?.citation).toContain('excerpt=0-' + speech.length)
    expect(renderResearch(report)).toContain('> ' + speech)
  })

  it('keeps table headings with verified rows without widening the citation or repeating headers', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'Capacity' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const header = 'SITE\nTOTAL CAPACITY\nSTAFF SEATS'
    const rows = ['North Hall\n120\n3', 'South Hall\n92\n4']
    const records = [rows[0], 'Annex\nX\n4', 'Balcony\nN/A\n—', rows[1]]
    await knowledge.addTextDocument({ baseId: base.id, title: 'Seating', content: [header, ...records].join('\n') })
    await knowledge.waitForIdle()
    const report = await runResearch(knowledge, { question: 'Hall capacity', signal, baseIds: [base.id] }, async turn =>
      !turn.plan.length ? { name: 'search_library', args: { query: 'Hall', plan: ['Capacity'] } } :
        { name: 'finish_research', args: { gaps: [], findings: rows.map(quote => ({ source: 'S1', claim: 'Count', quote })) } })
    expect(report.findings.map(row => row.quote)).toEqual(rows)
    expect(report.findings.map(row => row.tableHeading)).toEqual(rows.map(() => 'SITE TOTAL CAPACITY STAFF SEATS'))
    const rendered = renderResearch(report)
    expect(rendered.match(/STAFF SEATS/g)).toHaveLength(1)
    expect(rendered).toContain('S numbers identify excerpts.')
    expect(rendered.match(/^\[S\d+\]/gm)).toEqual(['[S1]', '[S2]'])
    expect(report.findings.map(row => row.source)).toEqual(['S1', 'S1'])
    expect(rendered).not.toContain('Finished evidence review')
    expect(rendered).toContain('> North Hall\n> 120\n> 3')
    expect(rendered).not.toMatch(/Annex|Balcony/)
    expect(renderResearch(report, undefined, false)).not.toContain('credit')
    const limited = renderResearch({ ...report, findings: [
      { ...report.findings[0]!, citation: 'x'.repeat(50_000) }, report.findings[1]!,
    ] })
    expect(limited).toContain('Some details were omitted')
    expect(limited).not.toContain('[S1]')
    expect(limited).toContain('SITE TOTAL CAPACITY STAFF SEATS"\n[S2]')
    expect(limited).toContain('> South Hall')
    const interleaved = renderResearch({ ...report, findings: [
      report.findings[0]!, { ...report.findings[0]!, chunkId: 'another', tableHeading: 'SITE VISITORS' }, report.findings[1]!,
    ] })
    expect(interleaved.match(/Table heading .+/g)).toEqual([
      'Table heading (source text) "SITE TOTAL CAPACITY STAFF SEATS"',
      'Table heading (source text) "SITE VISITORS"',
      'Table heading (source text) "SITE TOTAL CAPACITY STAFF SEATS"',
    ])
  })

  it('requests a missing table row from the planner before handing off a comparison', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'Equipment' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const rows = ['East Hall\n5,420', 'West Hall\n4,995']
    const claim = 'East Hall has 5,420 lights and West Hall has 4,995 lights.'
    const content = ['HALL', 'NUMBER OF LIGHTS', ...rows].join('\n')
    await knowledge.addTextDocument({ baseId: base.id, title: 'Lights', content })
    await knowledge.waitForIdle()
    for (const mode of ['separate', 'contiguous', 'uncorrected']) {
      const turns: ResearchTurn[] = []
      const report = await runResearch(knowledge, { question: 'Compare lights', signal, baseIds: [base.id] }, async turn => {
        turns.push(turn)
        if (!turn.plan.length) return { name: 'search_library', args: { query: 'lights', plan: ['lights'] } }
        const selected = mode === 'contiguous' ? [rows.join('\n')] : turn.feedback && mode === 'separate' ? rows : rows.slice(0, 1)
        return { name: 'finish_research', args: { gaps: [], findings: selected.map(quote => ({ source: 'S1', claim, quote })) } }
      })
      if (mode !== 'contiguous') expect(turns[2]?.feedback).toContain('table row')
      expect(turns).toHaveLength(mode === 'contiguous' ? 2 : mode === 'separate' ? 3 : 4)
      if (mode === 'uncorrected') {
        expect(report.status).toBe('partial')
        expect(report.gaps.join(' ')).toContain('every named row')
      } else {
        expect(report.gaps).toEqual([])
        expect(report.findings[0]?.tableHeading).toBe('HALL NUMBER OF LIGHTS')
        expect(renderResearch(report)).toContain('> West Hall\n> 4,995')
      }
    }
  })

  it('suggests a unique visible handle on a mismatch but requires the planner to confirm the corrected source', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'Memos' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    for (const title of ['North', 'South'])
      await knowledge.addTextDocument({ baseId: base.id, title, content: title + ' signed the revised contract.' })
    await knowledge.waitForIdle()
    const records: ResearchTurn[] = []
    const quote = 'North signed the revised contract.'
    let correct: string | undefined
    const report = await runResearch(knowledge, { question: 'Check contract', signal, baseIds: [base.id] }, async turn => {
      records.push(turn)
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'contract', plan: ['Check signature'] } }
      correct = turn.evidence.find(row => row.text === quote)!.source
      const wrong = turn.evidence.find(row => row.source !== correct)!.source
      return { name: 'finish_research', args: { gaps: [], findings: [{ claim: 'Signed', quote, source: turn.feedback ? correct : wrong }] } }
    })
    expect(records).toHaveLength(3)
    expect(records[2]?.feedback).toContain('check ' + correct + ' for that exact text')
    expect(records[2]?.feedback).not.toContain(quote)
    expect(report.findings[0]?.source).toBe(correct)
  })

  it('keeps only matched text for a stateless correction and validates the new submission independently', async () => {
    const snapshots: ResearchCheckpoint[] = []
    const quote = 'needle invoice policy'
    const proposal = [
      { source: 'S1', claim: 'Speculation', quote: 'not in the file' },
      { source: 'S1', claim: 'An interpretation', quote },
    ]
    const report = await runResearch(harness.knowledge, {
      question: 'invoice', signal, baseIds: [harness.primaryBase.id],
      checkpoint: { deadline: 0, save: state => { snapshots.push(researchCheckpoint.parse(state)) } },
    }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle', plan: ['find'] } }
      if (!turn.feedback) return { name: 'finish_research', args: { findings: proposal, gaps: [] } }
      expect(turn.matchedQuotes).toEqual([{ position: 2, source: 'S1', quote }])
      expect(JSON.stringify(turn)).not.toMatch(/Speculation|not in the file|An interpretation/)
      return { name: 'finish_research', args: { findings: [], gaps: ['The policy does not establish this.'] } }
    })
    expect(snapshots.at(-1)?.matchedQuotes).toEqual([{ position: 2, source: 'S1', quote }])
    expect(report.findings).toEqual([])
    expect(renderResearch(report)).toContain('If the requested relationship is missing')
    expect(renderResearch(report)).not.toContain('Begin with the direct answer')
  })

  it('keeps provisional handles and guesses in the review, apart from evidence and service diagnostics', async () => {
    const guess = 'S8 may prove the other office signed the invoice.'
    const report = await runResearch(harness.knowledge, {
      question: 'invoice', signal, baseIds: [harness.primaryBase.id], maxSteps: 3,
    }, async turn => !turn.plan.length
      ? { name: 'search_library', args: { query: 'needle', plan: ['find'] } }
      : { name: 'finish_research', args: { gaps: [guess], findings: [
        { source: 'S1', claim: 'Policy', quote: 'needle invoice policy' },
        { source: 'S8', claim: 'Unverified', quote: 'an invented quotation' },
      ] } })
    expect(report.gaps[0]).toBe(guess)
    expect(report.plannerGapCount).toBe(1)
    const text = renderResearch(report)
    expect(text).not.toMatch(/S8|other office|invented/)
    expect(text).toContain('needle invoice policy')
    expect(text).toContain('excluded because')
  })

  it('points to invalid quotes and retains only verified findings after two unsuccessful corrections', async () => {
    const prompts: Array<string | undefined> = []
    const report = await runResearch(harness.knowledge, {
      question: 'invoice', signal, baseIds: [harness.primaryBase.id],
    }, async turn => {
      prompts.push(turn.feedback)
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle', plan: ['find'] } }
      return { name: 'finish_research', args: { findings: [
        { source: 'S1', claim: 'Policy', quote: 'needle invoice policy' },
        { source: 'S1', claim: 'Invalid', quote: 'a sentence made up for the test' },
      ], gaps: [], answer: 'Unverified conclusion [S1]' } }
    })
    expect(prompts).toHaveLength(4)
    expect(prompts.slice(2).every(text => text?.includes('positions 2 '))).toBe(true)
    expect(report.status).toBe('partial')
    expect(report.answer).toBeUndefined()
    expect(report.findings.map(f => f.claim)).toEqual(['Policy'])
    expect(report.gaps.join(' ')).toContain('excluded')
  })

  it.each([true, false])('reopens earlier matches after malformed corrections, viewer still matches = %s', async matches => {
    const { knowledge, primaryBase } = harness
    const checked = vi.spyOn(knowledge, 'getCitationText')
    onTestFinished(() => checked.mockRestore())
    const quote = 'needle invoice policy'
    const report = await runResearch(knowledge, { question: 'invoice', baseIds: [primaryBase.id], signal },
      async turn => {
        if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle', plan: ['find'] } }
        if (turn.feedback) {
          if (!matches) checked.mockRejectedValue(new Error('Page unavailable'))
          return undefined
        }
        return { name: 'finish_research', args: { gaps: [], answer: 'Unsupported [S9]', findings: [
          { source: 'S1', quote, claim: 'A speculative interpretation' },
          { source: 'S9', quote: 'not a match', claim: 'Bad' },
        ] } }
      })
    expect(checked).toHaveBeenCalledTimes(2)
    expect(report.status).toBe('partial')
    expect(report.answer).toBeUndefined()
    expect(report.findings.map(row => row.quote)).toEqual(matches ? [quote] : [])
    expect(JSON.stringify(report)).not.toMatch(/speculative|Unsupported|not a match/)
  })

  it('allows sixteen decisions, identifies repeated searches and keeps the last decision for review', async () => {
    const remaining: number[] = []
    const retries: string[] = []
    const report = await runResearch(harness.knowledge, {
      question: 'invoice', signal, baseIds: [harness.primaryBase.id],
      progress: (_, step) => { if (step?.kind === 'retry') retries.push(step.request) },
    }, async turn => {
      remaining.push(turn.remaining)
      if (turn.remaining === 1) return { name: 'finish_research', args: { gaps: ['Missing date'], findings: [] } }
      return { name: 'search_library', args: { plan: ['Find invoice'], query: 'invoice' } }
    })
    expect(remaining).toEqual(Array.from({ length: 16 }, (_, i) => 16 - i))
    expect(retries).toEqual(Array(14).fill('invoice'))
    expect(report.gaps).toContain('Missing date')
    expect(report.steps.filter(s => s.startsWith('Search'))).toHaveLength(1)
  })

  it('times out without waiting for a stalled model and reports no fabricated evidence', async () => {
    const timeout = new AbortController()
    const spy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout.signal)
    try {
      const task = runResearch(harness.knowledge, { question: 'test', signal }, () => new Promise(() => {}))
      expect(spy).toHaveBeenCalledWith(300_000)
      timeout.abort()
      expect(await task).toMatchObject({ status: 'unavailable', findings: [], gaps: ['Research time limit reached.'] })
    } finally { spy.mockRestore() }
  })

  it('drops only the optional uncited draft for any model and preserves all evidence for validation', async () => {
    const turn = { question: 'test', plan: ['check'], history: [], evidence: [], remaining: 1 }
    const evidence = { findings: [{ claim: 'claim', quote: 'quote', source: 'S1' }], gaps: ['missing fact'] }
    for (const [provider, answer] of [['configured', 'Uncited'], ['configured', 'Wrong [S9]'], ['other', 'Uncited']] as const) {
      const args = { ...evidence, answer }
      const decide = modelDecisions({ async *stream(options) {
        const finish = options.tools?.find(t => t.name === 'finish_research')
        expect(finish?.parameters).toHaveProperty('properties.findings')
        expect(finish?.parameters).not.toHaveProperty('properties.answer')
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('finish'),
          name: 'finish_research', arguments: JSON.stringify(args) } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      } }, { provider, model: 'selected' })
      expect((await decide(turn, signal))?.args).toEqual(answer === 'Uncited' ? evidence : args)
    }
  })

  it('recovers a malformed initial plan with one model-selected query and no extra searches', async () => {
    const inputs: GenerateOptions[] = []
    const decide = modelDecisions({ async *stream(options) {
      inputs.push(options)
      const first = inputs.length === 1
      const args = first ? { query: 'needle', plan: ['policy'], followUps: ['a', 'b', 'c'] }
        : inputs.length === 2 ? { query: 'needle', followUps: ['ignored'] }
          : { gaps: [], findings: [{ source: 'S1', quote: 'needle invoice policy', claim: 'Policy' }] }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('step'),
        name: inputs.length < 3 ? 'search_library' : 'finish_research', arguments: JSON.stringify(args) } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } }, { provider: 'configured', model: 'selected' })
    const report = await runResearch(harness.knowledge, {
      question: 'Which policy applies?', signal, baseIds: [harness.primaryBase.id],
    }, decide)
    expect(inputs).toHaveLength(3)
    expect(inputs[1]?.tools?.[0]?.parameters).toMatchObject({ required: ['query'] })
    expect(inputs[1]?.tools?.[0]?.parameters).not.toHaveProperty('properties.followUps')
    expect(inputs[2]?.tools?.[0]?.parameters).toHaveProperty('properties.followUps')
    expect(report.plan).toEqual(['needle'])
    expect(report.steps.filter(step => step.startsWith('Search'))).toHaveLength(1)
    expect(report.findings[0]?.quote).toBe('needle invoice policy')
  })

  it('never executes truncated tool calls and bounds recovery for any provider', async () => {
    const { knowledge, primaryBase } = harness
    const attempts: number[] = []
    const decide = modelDecisions({ async *stream(options) {
      attempts.push(options.maxTokens!)
      expect(options.reasoningEffort).toBeUndefined()
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: ToolCallId('cut'),
        name: 'search_library', arguments: '{"query":' } }
      yield { type: 'finish', reason: { kind: 'max-tokens' } }
    } }, { provider: 'configured', model: 'selected' })
    const report = await runResearch(knowledge, { question: 'find the invoice', baseIds: [primaryBase.id], signal }, decide)
    expect(attempts).toEqual([8192, 8192])
    expect(report).toMatchObject({ status: 'unavailable', steps: [], findings: [] })
  })

  it('stops offering search when its budget is exhausted and reserves the final decision for review', async () => {
    const turn = { question: 'test', plan: ['check'], history: [], evidence: [], remaining: 3, searchesRemaining: 0 }
    const offered: string[][] = []
    const decide = modelDecisions({ async *stream(opts: GenerateOptions) {
      offered.push(opts.tools?.map(tool => tool.name) ?? [])
      yield { type: 'finish', reason: { kind: 'stop' } }
    } }, { provider: 'fixture', model: 'selected' })
    await decide(turn, signal)
    await decide({ ...turn, remaining: 1 }, signal)
    expect(offered).toEqual([['read_source', 'finish_research'], ['finish_research']])
  })

  it('ignores incomplete responses and never executes multiple model decisions together', async () => {
    const turn = { question: 'test', plan: [], history: [], evidence: [], remaining: 5 }
    const route = { provider: 'fixture', model: 'selected' }
    const block = { type: 'tool-call', id: ToolCallId('a'), name: 'search_library', arguments: '{}' } as const
    const truncated = modelDecisions({ async *stream() {
      yield { type: 'block-end', index: 0, block }
    } }, route)
    await expect(truncated(turn, signal)).rejects.toThrow('Incomplete')
    const multi = modelDecisions({ async *stream() {
      yield { type: 'block-end', index: 0, block }
      yield { type: 'block-end', index: 1, block: { ...block, id: ToolCallId('b') } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    } }, route)
    expect(await multi(turn, signal)).toBeUndefined()
  })

  it('recovers from an invalid opening action using one bounded search with independent subjects', async () => {
    const turns: ResearchTurn[] = []
    const report = await runResearch(harness.knowledge, {
      question: 'invoice and policy', baseIds: [harness.primaryBase.id], signal,
    }, async turn => {
      turns.push(turn)
      if (turns.length === 1) return undefined
      if (!turn.plan.length) return { name: 'search_library', args: {
        query: 'invoice', followUps: ['policy', 'needle'], plan: ['Find the invoice', 'Check the policy'],
      } }
      return { name: 'finish_research', args: {
        findings: [{ source: 'S1', claim: 'Policy', quote: 'needle invoice policy' }], gaps: [],
      } }
    })
    expect(turns[1]?.feedback).toContain('ONE search_library')
    expect(turns[1]?.searchesRemaining).toBe(12)
    expect(turns[2]?.searchesRemaining).toBe(9)
    expect(report.findings).toHaveLength(1)
  })

  it('explains rejected action fields without sending unverified values back to the planner', async () => {
    const feedback: string[] = []
    const actions = [
      { name: 'search_library', args: { query: 'invoice', plan: ['Find the invoice'] } },
      { name: 'read_source', args: { source: 'S50' } },
      { name: 'read_source', args: { source: 'S1', offset: '1' } },
      { name: 'search_library', args: { query: 'policy', followUps: ['a', 'b', 'c'] } },
      { name: 'finish_research', args: { gaps: ['x'.repeat(321)], findings: [] } },
      { name: 'finish_research', args: { gaps: [], findings: Array(9).fill({}) } },
      { name: 'finish_research', args: { gaps: ['Incomplete evidence'], findings: [] } },
    ]
    await runResearch(harness.knowledge, { question: 'invoice', baseIds: [harness.primaryBase.id], signal },
      async turn => {
        if (turn.feedback) feedback.push(turn.feedback)
        return actions.shift()
      })
    expect(feedback).toEqual(['exact source handle', 'integer offset', 'at most two', 'six short strings', 'eight entries']
      .map(fragment => expect.stringContaining(fragment)))
    expect(feedback.join(' ')).not.toContain('S50')
  })

  it('links the entire short verified quote even when it equals the search excerpt', async () => {
    const { knowledge, primaryBase } = harness
    const quote = 'needle invoice policy'
    const path = vi.spyOn(knowledge, 'citationPathFor').mockReturnValue('/knowledge/documents/test/raw?chunk=part&processingRevision=rev')
    onTestFinished(() => path.mockRestore())
    const links: Array<string | undefined> = []
    const report = await runResearch(knowledge, { question: 'needle', baseIds: [primaryBase.id], signal,
      progress: (_, step) => { if (step?.kind === 'verify') links.push(step.passages[0]?.href) } }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle', plan: ['Find policy'] } }
      return { name: 'finish_research', args: { findings: [{ source: 'S1', claim: 'Policy', quote }], gaps: [] } }
    })
    expect(report.status).toEqual('complete')
    expect(links).toEqual([expect.stringContaining('excerpt=0-' + quote.length)])
  })

  it('verifies normalized tab spacing in prose and returns the original characters', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'rates' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const content = 'Interest is 5\tpercent annually.'
    await knowledge.addTextDocument({ baseId: base.id, title: 'Interest', content })
    await knowledge.waitForIdle()
    const result = await runResearch(knowledge, { question: 'Interest', baseIds: [base.id], signal, maxSteps: 3 }, async turn =>
      !turn.plan.length ? { name: 'search_library', args: { query: 'Interest', plan: ['Find rate'] } }
        : { name: 'finish_research', args: { findings: [{ source: 'S1', claim: 'Interest', quote: 'Interest is 5 percent' }], gaps: [] } })
    expect(result.findings.map(row => row.quote)).toEqual(['Interest is 5\tpercent'])
  })

  it.each([['Storage temperature is 32 degrees', ' Fahrenheit'], ['Area is 5', ' square metres'], ['Budget 5', ' CHF million'], ['Budget USD 5 million', ' to USD 8 million'], ['Budget 5 million USD', ' to 8 million USD'], ['合同金额为500', '万美元'], ['参与者5', '万人'], ['Revenue was $5', ' million'], ['销售额5', ' 亿元'], ['Weight 5', ' kg'], ['销售额5', '亿元'], ['净重为500克', '±10克'], ['返利为10%', '至20%']])('requires the entire qualified amount after %s', async (quote, rest) => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'terms' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    await knowledge.addTextDocument({ baseId: base.id, title: 'payment terms', content: 'payment terms ' + quote + rest })
    await knowledge.waitForIdle()
    for (const candidate of [quote, quote + rest]) {
      const result = await runResearch(knowledge, { question: 'payment terms', baseIds: [base.id], signal, maxSteps: 3 }, async turn =>
        !turn.plan.length ? { name: 'search_library', args: { query: 'payment terms', plan: ['Look up terms'] } }
          : { name: 'finish_research', args: { findings: [{ source: 'S1', claim: candidate, quote: candidate }], gaps: [] } })
      expect(result.findings.map(row => row.quote)).toEqual(candidate === quote ? [] : [candidate])
    }
  })

  it('requires a sign before a currency code in verified quotes', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'ledger' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    await knowledge.addTextDocument({ baseId: base.id, title: 'ledger', content: 'Net change -USD 500 million.' })
    await knowledge.waitForIdle()
    for (const quote of ['USD 500 million', '500 million', '-USD 500 million']) {
      const result = await runResearch(knowledge, { question: 'Net change', baseIds: [base.id], signal, maxSteps: 3 }, async turn =>
        !turn.plan.length ? { name: 'search_library', args: { query: 'Net change', plan: ['Check ledger'] } }
          : { name: 'finish_research', args: { findings: [{ source: 'S1', claim: quote, quote }], gaps: [] } })
      expect(result.findings.map(row => row.quote)).toEqual(quote.startsWith('-') ? [quote] : [])
    }
  })

  it.each(['[S1, S99]', '(S99, S1)', '[S1, S99', '[S1 / S99]', '[S1, S2]'])('validates all summary references in %s', async group => {
    const { knowledge, primaryBase } = harness
    const quote = 'needle invoice policy'
    const report = await runResearch(knowledge, { question: 'needle', baseIds: [primaryBase.id], signal, maxSteps: 3 }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'needle', plan: ['Find policy'] } }
      return { name: 'finish_research', args: { answer: 'Opened [S1]. Exception ' + group + '.',
        findings: [{ source: 'S1', claim: 'Policy', quote }], gaps: [] } }
    })
    expect(report.findings).toHaveLength(1)
    expect(report.status).toBe('partial')
    expect(report.answer).toBeUndefined()
  })

  it.each([['# First\nalpha\n\n---\n\nbeta', 'alpha', 'alpha beta'], ['Notice requires 5 days.', 'Notice', 'Notice requires 5'],
    ['Battery capacity is 5000 mAh.', 'Battery', 'Battery capacity is 5000'],
    ['Opening time 09:30', 'Opening', 'Opening time 09'], ['Ratio 3 : 2', 'Ratio', 'Ratio 3'],
    ['Growth was 12 percent.', 'Growth', 'Growth was 12'], ['Change of 12 basis points.', 'Change', 'Change of 12 basis'],
    ['Notice requires 5 business days.', 'Notice', 'Notice requires 5'], ['Notice requires 5 DAYS.', 'Notice', 'Notice requires 5'],
    ['Invoices 42\n-123', 'Invoices', '42 -123'], ['A 12 basis-point increase.', 'increase', 'A 12 basis'],
    ['Cargo weighed 5 tonnes.', 'Cargo', 'Cargo weighed 5'], ['Notice requires 3 quarters.', 'Notice', 'Notice requires 3'],
    ['A 5-day notice.', 'notice', 'A 5'], ['Invoices 42\t123', 'Invoices', '42 123'], ['Invoices 42\t-123', 'Invoices', '42 -123']])(
    'rejects an incomplete or stitched finding in %s', async (content, query, quote) => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'sections', config: { smartChunk: true } })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const doc = await knowledge.addTextDocument({ baseId: base.id, title: 'Notes.md', content })
    await knowledge.waitForIdle()
    expect(knowledge.listChunks(doc.id)[0]!.text.replace(/\s+/g, ' ')).toContain(quote)
    const result = await runResearch(knowledge, { question: query, baseIds: [base.id], signal, maxSteps: 3 }, async turn =>
      !turn.plan.length ? { name: 'search_library', args: { query, plan: ['Find passage'] } }
        : { name: 'finish_research', args: { findings: [{ source: 'S1', claim: 'Finding', quote }], gaps: [] } })
    expect(result.findings).toEqual([])
    expect(result.status).not.toBe('complete')
  })

  it('keeps product identifiers in prose distinct from references', async () => {
    const { knowledge, primaryBase } = harness
    const answer = 'Use Amazon S3-compatible storage [S1].'
    const report = await runResearch(knowledge, { question: 'needle', baseIds: [primaryBase.id], signal, maxSteps: 3 }, async turn =>
      !turn.plan.length ? { name: 'search_library', args: { query: 'needle', plan: ['Find policy'] } }
        : { name: 'finish_research', args: { answer,
          findings: [{ source: 'S1', claim: 'Policy', quote: 'needle invoice policy' }], gaps: [] } })
    expect(report).toMatchObject({ status: 'complete', answer })
  })

  it('accepts an exact Chinese claim following a numbered article', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'leave' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const quote = '所有员工都有带薪假期。'
    await knowledge.addTextDocument({ baseId: base.id, title: 'leave', content: '根据第3条规定' + quote })
    await knowledge.waitForIdle()
    const result = await runResearch(knowledge, { question: '带薪假期', baseIds: [base.id], signal, maxSteps: 3 }, async turn =>
      !turn.plan.length ? { name: 'search_library', args: { query: '带薪假期', plan: ['Check policy'] } }
        : { name: 'finish_research', args: { findings: [{ source: 'S1', claim: quote, quote }], gaps: [] } })
    expect(result.findings[0]?.quote).toBe(quote)
  })

  it.each(['123.45', '123 USD', '123'])('checks a numeric quote against the full publication for %s', async amount => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'invoice', config: { smartChunk: false, chunkSize: 64, chunkOverlap: 0 } })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const quote = 'Total due 123'
    const doc = await knowledge.addTextDocument({ baseId: base.id, title: 'Total due',
      content: 'a'.repeat(242) + ' Total due ' + amount + ' and ' + 'b'.repeat(62 - amount.length) })
    await knowledge.waitForIdle()
    expect(knowledge.listChunks(doc.id)[0]?.text).toMatch(/Total due 123$/)
    const report = await runResearch(knowledge, { question: 'Total due?', baseIds: [base.id], signal, maxSteps: 3 }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'Total due', plan: ['Check invoice'] } }
      return { name: 'finish_research', args: { findings: [{ source: 'S1', claim: quote, quote }], gaps: [] } }
    })
    expect(report.status).toBe(amount === '123' ? 'complete' : 'partial')
    expect(report.findings.length).toBe(amount === '123' ? 1 : 0)
  })

  it('brings a reread passage to the end of the evidence without changing handles or duplicating text', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'Records' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    for (const title of ['First', 'Second', 'Third'])
      await knowledge.addTextDocument({ baseId: base.id, title, content: 'Correction notice for ' + title })
    await knowledge.waitForIdle()
    const seen: ResearchTurn[] = []
    await runResearch(knowledge, { question: 'Find notices', baseIds: [base.id], signal, maxSteps: 4 }, async turn => {
      seen.push(turn)
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'Correction notice', plan: ['Find records'] } }
      if (turn.remaining > 1) return { name: 'read_source', args: { source: 'S1' } }
      return { name: 'finish_research', args: { findings: [], gaps: ['No dates'] } }
    })
    expect(seen[1]!.evidence.map(row => row.source)).toEqual(['S1', 'S2', 'S3'])
    expect(seen[3]!.evidence.map(row => row.source)).toEqual(['S2', 'S3', 'S1'])
    expect(seen[3]!.evidence.at(-1)).toEqual(seen[1]!.evidence[0])
    expect(seen[3]!.history.join(' ')).toContain('already in evidence')
  })

  it('expands a long passage and retains both ends after a second search on the same chunk', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'archive', config: { smartChunk: false, chunkSize: 8000, chunkSeparator: '||' } })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const first = 'Handover requires approval.'
    const last = 'Certification requires a clearance letter.'
    await knowledge.addTextDocument({ baseId: base.id, title: 'a'.repeat(119) + '📚', content: first + ' Filing procedures.'.repeat(330) + ' ' + last })
    await knowledge.waitForIdle()
    const turns: ResearchTurn[] = []
    const logs: Array<{ kind: string; passages: Array<{ text: string }> }> = []
    onTestFinished(() => { expect(JSON.stringify(logs)).not.toMatch(/\\ud83d(?!\\udcda)/i) })
    const report = await runResearch(knowledge, { question: 'Handover?', baseIds: [base.id], signal, maxSteps: 5,
      progress: (_, step) => { if (step) logs.push(step) } }, async turn => {
      turns.push(turn)
      if (turns.length === 1) return { name: 'search_library', args: { query: 'Handover', plan: ['Check dependencies'] } }
      if (turns.length === 2) return { name: 'read_source', args: { source: 'S1', focus: 'Handover' } }
      if (turns.length === 3) return { name: 'search_library', args: { query: 'Certification' } }
      if (turns.length === 4) return { name: 'search_library', args: { query: 'approval' } }
      return { name: 'finish_research', args: { findings: [first, last].map(quote => ({ source: 'S1', claim: quote, quote })), gaps: [] } }
    })
    expect(turns[2]!.evidence[0]!.text.length).toBeGreaterThan(turns[1]!.evidence[0]!.text.length)
    expect(turns[2]!.evidence[0]!.text).not.toContain(last)
    expect(turns[3]!.evidence.at(-1)?.text).toContain(last)
    expect(logs.filter(row => row.kind === 'search').at(-1)?.passages[0]?.text).toContain(first)
    expect(report.findings.map(row => row.quote)).toEqual([first, last])
  })

  it('retains a later condition when the lead search term is in a page header', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'field reports' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const quote = 'Site entry requires a clearance letter.'
    await knowledge.addTextDocument({ baseId: base.id, title: 'Report',
      content: 'Handover records. ' + 'Filing procedures. '.repeat(35) + quote })
    await knowledge.waitForIdle()
    const report = await runResearch(knowledge, { question: 'Handover?', baseIds: [base.id], signal }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'Handover', plan: ['Check dependencies'] } }
      const source = turn.evidence.find(row => row.text.includes(quote))?.source
      return { name: 'finish_research', args: { findings: [{ source, claim: 'Entry requires clearance', quote }], gaps: [] } }
    })
    expect(report.status).toBe('complete')
  })

  it('merges independent follow-ups in order and requires evidence for every answer reference', async () => {
    const { knowledge } = harness
    const base = await knowledge.createBase({ name: 'launch evidence' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const facts = [
      'The Aster opening depends on the handover in Maple and the clearance in Cedar.',
      'Maple handover occurred on May 2 with a delay of three calendar days.',
      'Cedar clearance takes effect on May 9 and is mandatory before opening.',
    ]
    for (const [index, content] of facts.entries()) {
      await knowledge.addTextDocument({ baseId: base.id, title: 'Report ' + index, content })
    }
    await knowledge.waitForIdle()
    const events: string[] = []
    const search = knowledge.search.bind(knowledge)
    let unblock!: () => void
    const gate = new Promise<void>(resolve => { unblock = resolve })
    const spy = vi.spyOn(knowledge, 'search').mockImplementation(async (request, execution) => {
      if (request.query === 'May 2') await gate
      const result = await search(request, execution)
      if (request.query === 'mandatory') unblock()
      events.push(request.query)
      return result
    })
    onTestFinished(() => { spy.mockRestore() })
    const result = await runResearch(knowledge, { question: 'When can Aster open?', baseIds: [base.id], maxSteps: 4, signal }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { plan: ['Find Aster dependencies'], query: 'Aster' } }
      if (turn.remaining === 3) return { name: 'search_library', args: { query: 'May 2', followUps: ['mandatory', 'Aster'] } }
      return { name: 'finish_research', args: {
        answer: turn.remaining === 2 ? 'Opening on May 3 (S99)' : 'May 9 (S1) [S2] (S3)',
        findings: facts.map((quote, i) => ({ source: turn.evidence.find(row => row.text === quote)?.source, quote, claim: 'Fact ' + (i + 1) })),
        gaps: [],
      } }
    })
    expect(events).toEqual(['Aster', 'mandatory', 'May 2'])
    expect(result).toMatchObject({ status: 'complete', answer: 'May 9 [S1] [S2] [S3]' })
    expect(result.findings.map(row => row.source)).toEqual(['S1', 'S2', 'S3'])
    expect(new Set(result.findings.map(row => row.documentId)).size).toBe(3)
  })

  it('pages long inventories with bounded rows and stable continuation in both tool views', async () => {
    const { knowledge, ctx } = harness
    const base = await knowledge.createBase({ name: 'paged inventory' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    for (let i = 0; i < 110; i++) await store.putDocument({ id: 'item-' + i, baseId: base.id, title: 'An unusually long title '.repeat(100) + i,
      sourceType: 'text', charCount: 0, chunkCount: 0, createdAt: i })
    for (const tool of ['knowledge_list_bases', 'knowledge_list_documents']) {
      let offset = 0
      const seen = new Set<string>()
      for (;;) {
        const result = await execute(ctx, tool, { baseId: base.id, limit: 100, offset })
        const value = valueOf<{ nextOffset?: number; totalItems: number; nodes?: Array<{ docId: string }>; documents?: Array<{ id: string }> }>(result)
        expect(value.totalItems).toBe(110)
        expect(JSON.stringify(value).length).toBeLessThan(12500)
        for (const id of value.nodes?.map(n => n.docId) ?? value.documents!.map(n => n.id)) { expect(seen.has(id)).toBe(false); seen.add(id) }
        if (value.nextOffset === undefined) break
        expect(resultText(result)).toContain('offset ' + value.nextOffset)
        expect(value.nextOffset).toBeGreaterThan(offset)
        offset = value.nextOffset
      }
      expect(seen.size).toBe(110)
      expect(resultText(await execute(ctx, tool, { baseId: base.id, offset: 110 }))).toContain('End of results')
    }
  })

  it.each(['knowledge_reindex_document', 'knowledge_reindex_base'])('finishes %s with a cold and warm CPU pool during chat', async tool => {
    const { knowledge, ctx } = await mountHarness()
    const pool = new MultiLaneEmbedder({
      python: process.execPath, workerPath: fileURLToPath(new URL('./fixtures/fake-embed-worker.mjs', import.meta.url)),
      modelDir: tmpdir(), lanes: 'cpu:1', cpuAffinity: false,
    })
    const internal = knowledge as unknown as {
      localEmbedder?: MultiLaneEmbedder
      binding?: EmbeddingRuntime
    }
    try {
      const base = await knowledge.createBase({ name: 'Chat edits' })
      const doc = await knowledge.addTextDocument({ baseId: base.id, title: 'Records', content: 'Long record of changes. '.repeat(60) })
      await knowledge.waitForIdle()
      // Keep service, tool dispatch and worker scheduling real. Substitute only the encoder.
      internal.localEmbedder = pool
      const embed = vi.spyOn(pool, 'embed')
      const reserve = vi.spyOn(pool, 'setToolWriteActive')
      const configFor = knowledge.getConfigFor.bind(knowledge)
      const settings = { ...configFor(base.id), embeddingProvider: 'local' as const, embeddingModel: '', chunkOverlap: 0 }
      internal.binding = { settings: runtimeSettings(settings), identity: 'fixture', unchanged: () => true, embed: pool.embed.bind(pool) }
      vi.spyOn(knowledge, 'getConfigFor').mockImplementation(id => id === base.id ? settings : configFor(id))
      knowledge.beginInteractiveEmbedding('chat')
      for (const size of [350, 210]) {
        settings.chunkSize = size
        embed.mockClear()
        const result = await execute(ctx, tool, { baseId: base.id, ...(tool === 'knowledge_reindex_document' && { documentId: doc.id }) })
        expect(result.isError, resultText(result)).toBe(false)
        expect(embed).toHaveBeenCalled()
        const chunks = knowledge.listChunks(doc.id)
        expect(chunks.length).toBeGreaterThan(1)
        expect(chunks.every(c => c.embedding?.length === 2)).toBe(true)
        expect(reserve).toHaveBeenLastCalledWith(false)
        expect(pool.status().interactivePaused).toBe(true)
        expect(pool.status().lanes[0].pending).toBe(0)
      }
    } finally {
      knowledge.endInteractiveEmbedding('chat')
      await ctx.fiber.dispose()
      await pool.dispose()
    }
  }, 15000)

  it('reports a degraded single-document repair without passing provider details to the model', async () => {
    const { knowledge, primaryBase, primaryDoc, ctx } = harness
    const spy = vi.spyOn(knowledge, 'reindexDocument').mockResolvedValueOnce({ ...primaryDoc, embeddingError: 'provider details' })
    try {
      const result = await execute(ctx, 'knowledge_reindex_document', { baseId: primaryBase.id, documentId: primaryDoc.id })
      expect(valueOf(result)).toMatchObject({ lexicalOnlyAfterFailure: true })
      expect(resultText(result)).toContain('Only lexical search')
      expect(resultText(result)).not.toContain('provider details')
    } finally { spy.mockRestore() }
  })

  it('lets an agent discover a bound directory and observes partial sync failures', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-tool-sync-'))
    const base = await harness.knowledge.createBase({ name: 'agent wiki' })
    onTestFinished(async () => { await harness.knowledge.deleteBase(base.id); await rm(path, { recursive: true, force: true }) })
    const source = await harness.knowledge.importDirectoryTree(base.id, path)
    const listed = valueOf<{ documents: Array<{ id: string; sourceType: string; sourcePath?: string }> }>(await execute(harness.ctx, 'knowledge_list_documents', { baseId: base.id }))
    expect(listed.documents).toContainEqual(expect.objectContaining({ id: source.sourceId, sourceType: 'directory', sourcePath: expect.any(String) }))
    await writeFile(join(path, 'paper.md'), 'New research evidence with $E=mc^2$.')
    await writeFile(join(path, 'broken.pptx'), Buffer.from('invalid presentation'))
    const result = await execute(harness.ctx, 'knowledge_reindex_document', { baseId: base.id, documentId: source.sourceId })
    const value = valueOf<{ sync: DirectorySyncResult }>(result)
    expect(value.sync).toMatchObject({ status: 'partial', created: 1, failed: 1 })
    expect(value.sync.items).toContainEqual(expect.objectContaining({ relativePath: 'broken.pptx', action: 'failed', error: expect.objectContaining({ message: expect.any(String) }) }))
    expect(resultText(result)).toContain('failed=1')
    expect(resultText(result)).toContain('broken.pptx')
    const sweep = await execute(harness.ctx, 'knowledge_reindex_base', { baseId: base.id })
    const baseResult = valueOf<{ failed: number; items: unknown[] }>(sweep)
    expect(resultText(sweep)).toContain('Source roots reindexed=')
    expect(resultText(sweep)).toContain(`failed items=${baseResult.failed}`)
    expect(baseResult.failed).toBeGreaterThan(0)
    expect(baseResult.items.length).toBeGreaterThan(0)
  })

  it('returns a schema-valid lower bound when quota stops a directory rescan', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-tool-quota-'))
    const { knowledge, ctx } = harness
    const base = await knowledge.createBase({ name: 'quota tree' })
    onTestFinished(async () => { await knowledge.deleteBase(base.id); await rm(path, { recursive: true, force: true }) })
    const source = await knowledge.importDirectoryTree(base.id, path, undefined, 'tool-payer')
    knowledge.setUserControls('tool-payer', { storageLimitBytes: 1 })
    await writeFile(join(path, 'new.md'), 'New evidence')
    const result = await execute(ctx, 'knowledge_reindex_document', { baseId: base.id, documentId: source.sourceId })
    expect(valueOf<{ sync: DirectorySyncResult }>(result).sync).toMatchObject({ status: 'partial', failed: 1, unprocessed: 0 })
    expect(resultText(result)).toContain('other folders may remain unscanned')
  })

  it('lists base names once and leaves behavioral guidance in the search tool (#36)', async () => {
    const assembly = await harness.ctx.systemPrompt.assemble()
    const usage = assembly.sections.find(section => section.name === 'knowledge:usage')
    const text = usage?.text ?? ''
    // Names are paired with their ids so the model can target a base, and the
    // guidance lives here rather than being duplicated by every tool schema.
    expect(text).toContain(`Selected internal knowledge bases: primary (${harness.primaryBase.id}), foreign (${harness.foreignBase.id}).`)
    expect(text).toContain('Before searching, briefly acknowledge')
    expect(text).toContain('Use them for questions about policies, reports, contracts')
    expect(text).toContain('Otherwise cite the source label')
    expect(text).not.toContain('extraQueries')
    expect(text).not.toContain('proactively')
  })

  it('hides a reconciling shared drive item in model reads, outlines and counts', async () => {
    const { ctx, knowledge, primaryBase, primaryDoc, grepDoc } = await mountHarness({ authMode: 'ad' })
    onTestFinished(() => ctx.fiber.dispose())
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const managed = store.getDocument(primaryDoc.id)!
    await store.putDocument({ ...managed, sharePointDriveId: 'drive', sharePointItemId: 'item' })
    const base = store.getBase(primaryBase.id)!
    await store.putBase({ ...base, config: { ...base.config, shared: true, sharepoint: { driveId: 'drive', target: 'drive', reconciliation: 'pending' } } })
    for (const name of ['knowledge_get_document', 'knowledge_read_document', 'knowledge_read_evidence']) {
      expectToolError(await execute(ctx, name, { documentId: managed.id }), /not found/i)
    }
    const report = await runResearch(knowledge, { question: 'policy', signal, baseIds: [base.id] }, async turn => {
      if (!turn.plan.length) return { name: 'search_library', args: { query: 'invoice', plan: ['policy'] } }
      return { name: 'finish_research', args: { findings: [], gaps: turn.evidence.map(s => s.title) } }
    })
    expect(report.gaps).toEqual(['grep manual'])
    const listing = valueOf<{ documents: Array<{ id: string }> }>(await execute(ctx, 'knowledge_list_documents', { baseId: base.id }))
    expect(listing.documents.map(doc => doc.id)).toEqual([grepDoc.id])
    const outline = valueOf<{ nodes: Array<{ docId: string }> }>(await execute(ctx, 'knowledge_list_bases', { baseId: base.id }))
    expect(outline.nodes.map(doc => doc.docId)).toEqual([grepDoc.id])
    const bases = valueOf<{ bases: Array<{ id: string; documentCount: number }> }>(await execute(ctx, 'knowledge_list_bases', {}))
    expect(bases.bases.find(row => row.id === base.id)?.documentCount).toBe(1)
    expect(valueOf(await execute(ctx, 'knowledge_stats', { baseId: base.id }))).toMatchObject({ documentCount: 1 })
    await store.putBase({ ...base, config: { ...base.config, shared: true, sharepoint: { driveId: 'drive', target: 'drive' } } })
    expect(valueOf(await execute(ctx, 'knowledge_stats', { baseId: base.id }))).toMatchObject({ documentCount: 2 })
  })

  it('accepts permission diagnostics in a light search without hits', async () => {
    const acl = { mode: 'postfilter' as const, checked: 1, hidden: 1, elapsedMs: 3 }
    const mock = vi.spyOn(harness.knowledge, 'search').mockResolvedValueOnce({
      query: 'probe', mode: 'lexical', total: 0, hits: [], reranked: false, elapsedMs: 4, acl,
    })
    try {
      expect(valueOf(await execute(harness.ctx, 'knowledge_search', { query: 'probe' }))).toMatchObject({ hits: [], acl })
    } finally { mock.mockRestore() }
  })

  it('reports the final rank fusion for deep research, including follow-ups', async () => {
    const { ctx, knowledge, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const result = await knowledge.deepResearch({ query: 'needle invoice policy', mode: 'lexical', baseId: primaryBase.id })
    expect(result.research.rounds).toBeGreaterThan(1)
    expect(result).toMatchObject({ scoreKind: 'rrf', reranked: false, mode: 'lexical' })
    expect(result).not.toHaveProperty('rerank')
    expect(result.hits.length).toBeGreaterThan(0)
  })

  it('reports reranking for each pass while keeping the final fusion score', async () => {
    const { ctx, knowledge, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const search = knowledge.searchAuthorized.bind(knowledge)
    let pass = 0
    vi.spyOn(knowledge, 'searchAuthorized').mockImplementation(async (...args) => {
      const result = await search(...args)
      const applied = ++pass === 1
      return { ...result, reranked: applied, rerank: {
        configured: true, provider: 'local', model: 'fixture', applied, status: applied ? 'applied' : 'skipped',
        attempted: applied, candidateCount: result.hits.length,
        ...(!applied && { error: { code: 'busy' as const, message: 'busy', retryable: true } }),
      } }
    })
    const result = await knowledge.deepResearch({ query: 'needle invoice policy', mode: 'lexical', baseId: primaryBase.id })
    expect(result).toMatchObject({ scoreKind: 'rrf', reranked: false })
    expect(result.research.reranks?.slice(0, 2)).toEqual([
      { round: 1, status: 'applied' }, { round: 2, status: 'skipped', errorCode: 'busy' },
    ])
    expect(ToolKnowledge.renderKnowledgeSearchResult(result)).toContain('Round 2 rerank skipped (busy)')
  })

  it('reports an empty title filter as no matches even when both lanes are idle', async () => {
    for (const depth of ['light', 'deep']) {
      const result = await execute(harness.ctx, 'knowledge_search', { query: 'needle', titleIncludes: 'unknown catalog', depth })
      expect(result.isError).toBe(false)
      expect(resultText(result)).toContain('no matches')
      expect(resultText(result)).not.toContain('search unavailable')
      if (depth === 'deep') expect(result.value).toMatchObject({ research: { notes: ['No passages matched the deep pass.'] } })
    }
  })

  it('distinguishes unavailable retrieval from a completed search with no matches', () => {
    const idle = { attempted: false, succeeded: false, returnedCount: 0 }
    const failed = { ...idle, attempted: true, errorCode: 'embedding_unavailable' }
    const completed = { ...idle, attempted: true, succeeded: true }
    const render = (lexical = idle, vector = idle) => ToolKnowledge.renderKnowledgeSearchResult({
      query: 'probe', mode: 'hybrid', total: 0, hits: [], reranked: false, elapsedMs: 4,
      retrieval: { requestedMode: 'hybrid', effectiveMode: 'hybrid', lexical, vector },
    })
    expect(render()).toContain('search unavailable')
    expect(render(idle, failed)).toContain('vector (embedding_unavailable)')
    expect(render(idle, failed)).not.toContain('no matches')
    expect(render(completed, failed)).toContain('no matches')
    expect(render(completed, failed)).toContain('vector (embedding_unavailable)')
  })

  it('clamps deep-search limits before the first round and after fusion', async () => {
    const { ctx, knowledge, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    for (const title of ['one', 'two']) await knowledge.addTextDocument({
      baseId: primaryBase.id, title, content: 'needle invoice policy ' + title,
    })
    const spy = vi.spyOn(knowledge, 'searchAuthorized')
    const request = { query: 'needle invoice policy', mode: 'lexical' as const, baseId: primaryBase.id }
    const many = await knowledge.deepResearch({ ...request, topK: 100 })
    expect(many.hits.length).toBeGreaterThan(1)
    expect(spy.mock.calls[0]?.[1].topK).toBe(50)
    expect((await knowledge.deepResearch({ ...request, topK: 1.5 })).hits).toHaveLength(1)
    spy.mockClear()
    await knowledge.deepResearch(request)
    expect(spy.mock.calls[0]?.[1].topK).toBe(20)
  })

  it('drops first-round evidence and follow-up notes after its publication changes', async () => {
    const { ctx, knowledge, primaryDoc, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const search = knowledge.searchAuthorized.bind(knowledge)
    let rounds = 0
    vi.spyOn(knowledge, 'searchAuthorized').mockImplementation(async (...args) => {
      if (++rounds === 2) await knowledge.deleteDocument(primaryDoc.id)
      return search(...args)
    })
    const result = await knowledge.deepResearch({ query: 'needle invoice policy', mode: 'lexical', baseId: primaryBase.id })
    expect(rounds).toBeGreaterThan(1)
    expect(result.hits.some(hit => hit.docId === primaryDoc.id)).toBe(false)
    expect(result.research.notes.join(' ')).not.toContain(primaryDoc.title)
  })

  it('invalidates prepared auto-retrieve context before delivery when a source is replaced', async () => {
    const { ctx, knowledge, primaryDoc, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    await knowledge.setEnabledBaseIds([primaryBase.id])
    const background = await ToolKnowledge.buildAutoRetrieveMessage(knowledge, { id: 'guarded-context', inject() {} }, 'What is the needle invoice policy?')
    expect(background?.current()).toBe(true)
    await knowledge.deleteDocument(primaryDoc.id)
    expect(background?.current()).toBe(false)
  })

  it('drains active searches before closing storage and forwards the model invocation signal', async () => {
    const { ctx, knowledge } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const engine = (knowledge as unknown as { searchEngine: import('../src/knowledge/search.js').KnowledgeSearch }).searchEngine
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const events: string[] = []
    const close = store.close.bind(store)
    vi.spyOn(store, 'close').mockImplementation(async () => { events.push('close'); return close() })
    let arrived!: () => void
    let seen = new Promise<void>(resolve => { arrived = resolve })
    vi.spyOn(engine, 'search').mockImplementation(async (_request, options) => {
      const signal = options!.signal!
      arrived()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => setTimeout(resolve, 8), { once: true }))
      events.push('settled')
      throw signal.reason
    })
    const abort = new AbortController()
    const call = ctx.tools.execute({ signal: abort.signal, calls: [{ type: 'tool-call', id: ToolCallId('cancel-search'), name: 'knowledge_search', arguments: JSON.stringify({ query: 'fixture' }) }] })
    await seen
    abort.abort()
    await call.catch(() => {})
    await vi.waitFor(() => expect(events).toEqual(['settled']))
    seen = new Promise<void>(resolve => { arrived = resolve })
    const inflight = knowledge.deepResearch({ query: 'fixture' }).catch(() => {})
    await seen
    await ctx.fiber.dispose()
    await inflight
    expect(events).toEqual(['settled', 'settled', 'close'])
  })

  it('never borrows one base’s remote reranker for an unrelated base', async () => {
    const { ctx, knowledge, primaryBase, foreignBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const settings = { autoRetrieve: true, rerankBaseUrl: 'https://one.invalid', rerankModel: 'ranker' }
    await knowledge.renameBase(primaryBase.id, { config: settings })
    expect(knowledge.rerankSettings([primaryBase])?.baseUrl).toBe(settings.rerankBaseUrl)
    expect(knowledge.rerankSettings([primaryBase, foreignBase])).toBeUndefined()
    await knowledge.renameBase(foreignBase.id, { config: settings })
    expect(knowledge.rerankSettings([primaryBase, foreignBase])?.baseUrl).toBe(settings.rerankBaseUrl)
  })

  it('omits the acknowledgement instruction when the operator turns it off', async () => {
    await harness.knowledge.setConfig({ acknowledgeFirst: false })
    const text = (await harness.ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'knowledge:usage')?.text ?? ''
    expect(text).toContain('Selected internal knowledge bases:')
    expect(text).not.toContain('Before searching, briefly acknowledge')
    expect(text).toContain('Start the final reply with the direct answer')
    await harness.knowledge.setConfig({ acknowledgeFirst: true })
  })

  it.each(['idle', 'disposed'])('ignores late provider selections after %s and permits agent ID reuse', async state => {
    const { knowledge, ctx } = harness
    const service = knowledge as unknown as {
      selectInteractiveProvider(id: string, next: () => Promise<{ provider: string }>): Promise<{ provider: string }>
    }
    const begin = vi.spyOn(knowledge, 'beginInteractiveEmbedding')
    const agent = { id: 'delayed-selection' }
    try {
      let resolve!: (value: { provider: string }) => void
      const old = service.selectInteractiveProvider(agent.id, () => new Promise(done => { resolve = done }))
      if (state === 'disposed') ctx.emit('agent/disposed', { agent } as never)
      else ctx.emit('agent/status', { agent, status: 'idle' } as never)
      const fresh = service.selectInteractiveProvider(agent.id, async () => ({ provider: 'local' }))
      resolve({ provider: 'local' })
      await Promise.all([old, fresh])
      expect(begin).toHaveBeenCalledExactlyOnceWith(agent.id)
    } finally {
      begin.mockRestore()
      knowledge.endInteractiveEmbedding(agent.id)
    }
  })

  it('forgets omissions and releases interactive work when an agent is disposed', () => {
    const { knowledge, ctx } = harness
    expect(() => knowledge.omitChunks(undefined, ['passage'])).toThrow('active conversation')
    const id = knowledge.listChunks(harness.primaryDoc.id, 1, 0)[0]!.id
    expect(knowledge.omitChunks('first-chat', ['unknown', id, id])).toBe(1)
    expect(knowledge.omittedFor('first-chat').has('unknown')).toBe(false)
    expect(() => knowledge.omitChunks('first-chat', Array(4097).fill(id))).toThrow(/4096/)
    knowledge.omitChunks('second-chat', [id])
    knowledge.beginInteractiveEmbedding('first-chat')
    const end = vi.spyOn(knowledge, 'endInteractiveEmbedding')
    try {
      ctx.emit('agent/disposed', { agent: { id: 'first-chat' } } as never)
      expect(end).toHaveBeenCalledWith('first-chat')
      expect(knowledge.omittedFor('first-chat').size).toBe(0)
      expect(knowledge.omittedFor('second-chat').has(id)).toBe(true)
      expect(knowledge.omitChunks('first-chat', [id])).toBe(1)
    } finally {
      end.mockRestore()
      for (const id of ['first-chat', 'second-chat']) ctx.emit('agent/disposed', { agent: { id } } as never)
    }
  })

  it('updates manual guidance on a live profile without registering the tool again', async () => {
    const { ctx, knowledge } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const usage = async () => (await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'knowledge:usage')?.text ?? ''
    for (const autoRetrieveMode of ['manual', 'every', 'manual'] as const) {
      await knowledge.setConfig({ autoRetrieveMode, autoRetrieve: true, injectUsagePrompt: true })
      expect((await usage()).includes('Automatic retrieval is off')).toBe(autoRetrieveMode === 'manual')
    }
    await knowledge.setConfig({ injectUsagePrompt: false })
    expect(await usage()).toBe('')
  })

  it('honors acknowledgement overrides only for bases in the prompt', async () => {
    const { ctx, knowledge, primaryBase, foreignBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const usage = async () => (await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'knowledge:usage')?.text ?? ''
    await knowledge.setConfig({ acknowledgeFirst: false, injectUsagePrompt: true })
    await knowledge.renameBase(primaryBase.id, { config: { acknowledgeFirst: true } })
    const mixed = await usage()
    expect(mixed).toContain('Before searching a base marked [acknowledge first]')
    expect(mixed).toContain(`primary (${primaryBase.id}) [acknowledge first]`)
    expect(mixed).not.toContain(`foreign (${foreignBase.id}) [acknowledge first]`)
    await knowledge.renameBase(primaryBase.id, { config: { injectUsagePrompt: false } })
    const selected = await usage()
    expect(selected).not.toContain(primaryBase.id)
    expect(selected).toContain('knowledge_list_bases for the full current list')
    expect(knowledge.resolveInvocationScope().enabled.some(base => base.id === primaryBase.id)).toBe(true)
    await knowledge.renameBase(primaryBase.id, { config: { injectUsagePrompt: true } })
    await knowledge.setEnabledBaseIds([foreignBase.id])
    expect(await usage()).not.toContain('[acknowledge first]')
    await knowledge.setEnabledBaseIds([primaryBase.id])
    expect(await usage()).toContain('Before searching, briefly acknowledge')
    await knowledge.setConfig({ acknowledgeFirst: true })
    await knowledge.renameBase(primaryBase.id, { config: { acknowledgeFirst: false } })
    expect(await usage()).not.toContain('Before searching')
  })

  it('repairs malformed metadata in registered tool text and usage prompts (#51)', async () => {
    const { ctx, knowledge } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const name = 'surrogate\uD83D\u{1F4DD}\uDCDD metadata'
    const safeName = 'surrogate\uFFFD\u{1F4DD}\uFFFD metadata'
    const assertSafeText = (result: ToolExecutionResult): void => {
      valueOf(result)
      const text = resultText(result)
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
      expect(text).toContain(safeName)
    }
    const created = await execute(ctx, 'knowledge_create_base', { name })
    const base = valueOf<{ id: string; name: string }>(created)
    expect(base.name).toBe(name)
    assertSafeText(created)
    const added = await execute(ctx, 'knowledge_add_document', {
      baseId: base.id, title: name, content: 'Unicode evidence for a local regression.',
    })
    const doc = valueOf<{ id: string; title: string }>(added)
    expect(doc.title).toBe(name)
    assertSafeText(added)
    await knowledge.waitForIdle()
    assertSafeText(await execute(ctx, 'knowledge_list_bases', {}))
    assertSafeText(await execute(ctx, 'knowledge_list_bases', { baseId: base.id }))
    assertSafeText(await execute(ctx, 'knowledge_list_documents', { baseId: base.id }))
    assertSafeText(await execute(ctx, 'knowledge_reindex_document', { baseId: base.id, documentId: doc.id }))
    const usage = (await ctx.systemPrompt.assemble()).sections.find(section => section.name === 'knowledge:usage')
    expect(usage?.text).toContain(safeName)
    expect(usage?.text).not.toContain(name)
    expect(knowledge.listBases().find(item => item.id === base.id)?.name).toBe(name)
  })

  it('can suppress the usage section while knowledge_search remains usable (#36)', async () => {
    await harness.knowledge.setConfig({ injectUsagePrompt: false })
    const assembly = await harness.ctx.systemPrompt.assemble()
    expect(assembly.sections.find(section => section.name === 'knowledge:usage')?.text ?? '').toBe('')
    expect(harness.knowledge.getConfig().autoRetrieve).toBe(true)
    const result = await execute(harness.ctx, 'knowledge_search', { query: 'needle invoice', mode: 'lexical' })
    expect(valueOf<{ hits: unknown[] }>(result).hits.length).toBeGreaterThan(0)
  })

  it('honors per-base prompt preferences independently of search scope (#36)', async () => {
    await harness.knowledge.renameBase(harness.foreignBase.id, { config: { ...harness.foreignBase.config, injectUsagePrompt: false } })
    const assembly = await harness.ctx.systemPrompt.assemble()
    const text = assembly.sections.find(section => section.name === 'knowledge:usage')?.text ?? ''
    expect(text).toContain(`primary (${harness.primaryBase.id})`)
    expect(text).not.toContain('foreign')
    expect(harness.knowledge.enabledBases().map(base => base.id)).toContain(harness.foreignBase.id)
    await harness.knowledge.renameBase(harness.foreignBase.id, { config: harness.foreignBase.config })
  })

  it('stops paging when the physical index ends before the advertised count', async () => {
    const { knowledge, primaryDoc: doc, ctx } = harness
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const rows = knowledge.listChunks(doc.id).filter(c => c.index !== 1)
    const list = vi.spyOn(store, 'listChunksByDoc').mockImplementation((_id, limit, offset = 0) =>
      rows.slice(offset, limit === undefined ? undefined : offset + limit))
    try {
      for (const chunkOffset of [1, 3]) {
        const result = await execute(ctx, 'knowledge_get_document', { documentId: doc.id, chunkOffset, chunkLimit: 2 })
        expect(valueOf<{ nextChunkOffset?: number }>(result).nextChunkOffset).toBeUndefined()
        expect(resultText(result)).toContain('incomplete')
        expect(resultText(result)).not.toContain('continue with')
      }
    } finally { list.mockRestore() }
  })

  it('retains sparse passage anchors and reports the gap after count reconciliation', async () => {
    const { knowledge, primaryDoc: doc, ctx } = harness
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const all = knowledge.listChunks(doc.id)
    const original = store.getDocument(doc.id)!
    try {
      await store.deleteChunks(doc.id)
      await store.putChunks([all[0]!, all[2]!])
      await store.putDocument({ ...original, chunkCount: 2 })
      const page = await execute(ctx, 'knowledge_get_document', { documentId: doc.id })
      expect.soft(resultText(page)).toContain('incomplete')
      expect.soft(resultText(page)).toContain('alpha continuation evidence')
      expect(() => knowledge.getDocumentContext(doc.id, { anchorIndex: 1 })).toThrow(/outside/)
      expect(knowledge.getDocumentContext(doc.id, { anchorIndex: 2 }).contextWindow.anchorIndex).toBe(2)
      await store.deleteChunks(doc.id)
      await store.putChunks(all.slice(1))
      await store.putDocument({ ...original, chunkCount: all.length - 1 })
      const flags = { hasMoreBefore: false, hasMoreAfter: true }
      expect.soft(knowledge.getDocumentContext(doc.id, { anchorIndex: 1, after: 1 }).contextWindow).toMatchObject(flags)
      const { attachContextWindows } = await import('../src/knowledge/search-context.js')
      const row = all[1]!
      const hit = { chunkId: row.id, docId: doc.id, baseId: doc.baseId, index: 1, text: row.text,
        processingRevision: row.processingRevision, score: 1, documentTitle: doc.title }
      expect(attachContextWindows(store, [hit], 'needle', 1, 2000)[0]?.contextWindow).toMatchObject(flags)
    } finally {
      await store.putChunks(all)
      await store.putDocument(original)
    }
  })

  it('keeps legacy chunk pagination bounded and reports page continuation', async () => {
    const result = await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      chunkOffset: 1,
      chunkLimit: 2,
    })
    const value = valueOf<{
      readMode: 'page'
      chunks: Array<{ index: number; text: string }>
      nextChunkOffset?: number
      truncated: boolean
    }>(result)

    expect(value.readMode).toBe('page')
    expect(value.chunks.map(chunk => chunk.index)).toEqual([1, 2])
    expect(value.nextChunkOffset).toBe(3)
    expect(value.truncated).toBe(true)
    expect(resultText(result)).toContain('continue with chunkOffset=3')
  })

  it('reads an ordered context window through a stable chunk anchor', async () => {
    const chunks = harness.knowledge.listChunks(harness.primaryDoc.id)
    const result = await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      anchorChunkId: chunks[1].id,
      before: 1,
      after: 1,
      maxTokens: 128,
      focus: 'needle',
    })
    const value = valueOf<{
      readMode: 'context'
      contextWindow: {
        anchorChunkId: string
        anchorIndex: number
        before: Array<{ index: number }>
        anchor: { index: number; text: string }
        after: Array<{ index: number }>
      }
    }>(result)

    expect(value.readMode).toBe('context')
    expect(value.contextWindow.anchorChunkId).toBe(chunks[1].id)
    expect(value.contextWindow.anchorIndex).toBe(1)
    expect([
      ...value.contextWindow.before,
      value.contextWindow.anchor,
      ...value.contextWindow.after,
    ].map(chunk => chunk.index)).toEqual([0, 1, 2])
    expect(value.contextWindow.anchor.text).toContain('needle')
    expect(resultText(result)).toContain('>>>')
  })

  it('rejects pagination/anchor mixing and multiple anchor forms', async () => {
    const chunks = harness.knowledge.listChunks(harness.primaryDoc.id)
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      chunkOffset: 0,
      anchorChunkId: chunks[1].id,
    }), /pagination|chunkOffset|anchor/i)
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      anchorChunkId: chunks[1].id,
      anchorIndex: 1,
    }), /exactly one|anchorChunkId|anchorIndex/i)
  })

  it('rejects stale and mismatched anchors', async () => {
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      anchorChunkId: 'stale-chunk-id',
    }), /stale|no longer exists/i)

    const foreignAnchor = harness.knowledge.listChunks(harness.foreignDoc.id)[1]
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      anchorChunkId: foreignAnchor.id,
    }), /does not belong/i)
  })

  it('enforces enabled-base scope for document reads and unscoped search', async () => {
    await harness.knowledge.setEnabledBaseIds([harness.primaryBase.id])
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.foreignDoc.id,
      chunkOffset: 0,
      chunkLimit: 1,
    }), /not enabled/i)

    const search = await execute(harness.ctx, 'knowledge_search', { query: 'needle', topK: 10 })
    const value = valueOf<{ hits: Array<{ baseId: string }> }>(search)
    expect(value.hits.length).toBeGreaterThan(0)
    expect(value.hits.every(hit => hit.baseId === harness.primaryBase.id)).toBe(true)
  })

  it.each([
    { query: '  needle  ', userMessage: 'unrelated fallback' },
    { query: '  ', userMessage: '  needle ' },
  ])('uses the first nonblank search input and returns documentTitle for $query', async args => {
    const result = await execute(harness.ctx, 'knowledge_search', args)
    const value = valueOf<{ query: string; hits: Array<{ documentTitle: string }> }>(result)
    expect(value.query).toBe('needle')
    expect(value.hits[0]?.documentTitle).toEqual(expect.any(String))
  })

  it('rejects stale single-base searches with either saved scope and depth', async () => {
    const { ctx, knowledge, primaryBase } = harness
    const stale = await knowledge.createBase({ name: 'temporary' })
    await knowledge.deleteBase(stale.id)
    for (const saved of [[], [primaryBase.id]]) {
      await knowledge.setEnabledBaseIds(saved)
      for (const depth of ['light', 'deep']) {
        expectToolError(await execute(ctx, 'knowledge_search', { query: 'needle', depth, baseId: stale.id }), /not enabled/i)
      }
    }
  })

  it('intersects a requested base list with the saved invocation scope', async () => {
    const { ctx, knowledge, primaryBase, foreignBase } = harness
    const search = async (baseIds: string[]) => valueOf<{ hits: { baseId: string }[] }>(
      await execute(ctx, 'knowledge_search', { query: 'needle', baseIds }),
    ).hits
    expect((await search([foreignBase.id])).map(hit => hit.baseId)).toContain(foreignBase.id)
    await knowledge.setEnabledBaseIds([primaryBase.id])
    const hits = await search([primaryBase.id, foreignBase.id])
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every(hit => hit.baseId === primaryBase.id)).toBe(true)
    expect(await search([foreignBase.id, 'missing'])).toEqual([])
    expect(await search([])).toEqual([])
    expectToolError(await execute(ctx, 'knowledge_search', { query: 'needle', baseId: foreignBase.id, baseIds: [] }), /either/)
  })

  it('treats empty document and source-type filters as match-nothing', async () => {
    const emptyDocuments = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle',
      docIds: [],
    }))
    expect(emptyDocuments.hits).toEqual([])

    const emptySourceTypes = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle',
      sourceTypes: [],
    }))
    expect(emptySourceTypes.hits).toEqual([])
  })

  it('forwards ID and title exclusions while retaining the enabled-base scope (#39)', async () => {
    await harness.knowledge.setEnabledBaseIds([harness.primaryBase.id])
    for (const exclusions of [
      { excludeDocIds: [harness.primaryDoc.id] },
      { titleExcludes: [' PRIMARY ', '', 'primary'] },
    ]) {
      const result = valueOf<{ hits: Array<{ docId: string; baseId: string }> }>(await execute(harness.ctx, 'knowledge_search', {
        query: 'invoice', topK: 10, ...exclusions,
      }))
      expect(result.hits.map(hit => hit.docId)).toEqual([harness.grepDoc.id])
      const absent = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
        query: 'needle', mode: 'lexical', ...exclusions,
      }))
      expect(absent.hits).toEqual([])
      expect(result.hits.every(hit => hit.baseId === harness.primaryBase.id)).toBe(true)
    }
    const overlapping = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle', docIds: [harness.primaryDoc.id], excludeDocIds: [harness.primaryDoc.id],
    }))
    expect(overlapping.hits).toEqual([])
    const baseline = valueOf<{ hits: Array<{ docId: string }> }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle', topK: 10,
    }))
    const noop = valueOf<{ hits: Array<{ docId: string }> }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle', topK: 10, excludeDocIds: ['unknown'], titleExcludes: ['  '],
    }))
    expect(noop.hits.map(hit => hit.docId)).toEqual(baseline.hits.map(hit => hit.docId))
    const combined = valueOf<{ hits: Array<{ docId: string }> }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'invoice', extraQueries: ['needle'],
      docIds: [harness.primaryDoc.id, harness.grepDoc.id, harness.foreignDoc.id],
      excludeDocIds: [harness.primaryDoc.id], titleExcludes: ['foreign'],
    }))
    expect(combined.hits.map(hit => hit.docId)).toEqual([harness.grepDoc.id])
  })

  it.each(['extraQueries', 'keywords'])('keeps an exact alternate term from %s in deep lexical search', async field => {
    const result = valueOf<{ research: { queries: string[] }; hits: Array<{ docId: string }> }>(
      await execute(harness.ctx, 'knowledge_search', { depth: 'deep', mode: 'lexical', query: 'astronomyzzzz',
        [field]: ['invoice'], baseId: harness.primaryBase.id, docIds: [harness.grepDoc.id] }))
    expect(result.research.queries).toContain('invoice')
    expect(result.hits.map(hit => hit.docId)).toContain(harness.grepDoc.id)
    expect(result.hits.every(hit => hit.docId === harness.grepDoc.id)).toBe(true)
  })

  it('rejects exclusion values that do not match the tool array schemas (#39)', async () => {
    for (const exclusions of [
      { excludeDocIds: 'not-an-array' }, { excludeDocIds: [42] },
      { titleExcludes: 'not-an-array' }, { titleExcludes: [null] },
    ]) {
      expectToolError(await execute(harness.ctx, 'knowledge_search', { query: 'needle', ...exclusions }), /array|string|excludeDocIds|titleExcludes/i)
    }
  })

  it('renders chunkIndex in every source label and one continuation hint', async () => {
    const result = await execute(harness.ctx, 'knowledge_search', {
      query: 'alpha evidence',
      baseId: harness.primaryBase.id,
      topK: 3,
    })
    const value = valueOf<{ hits: Array<{ index: number }> }>(result)
    expect(value.hits.length).toBeGreaterThan(1)
    const rendered = resultText(result)
    for (const hit of value.hits) expect(rendered).toContain(`chunkIndex=${hit.index}`)
    expect(rendered.match(/Need more context\?/g)).toHaveLength(1)
    expect(rendered).toContain('anchorChunkId=')
  })

  it('keeps explicit search evidence on the linked page when a long neighbor fills the budget', () => {
    const part = (index: number, text: string) => ({ index, text, chunkId: 'p' + index, textStart: 0, textEnd: text.length,
      truncatedStart: false, truncatedEnd: false })
    const anchor = part(2, 'Refund policy on page two permits returns.')
    const rendered = ToolKnowledge.renderKnowledgeSearchResult({
      query: 'Refund policy', mode: 'lexical', total: 1, reranked: false, elapsedMs: 1,
      hits: [{ ...anchor, baseId: 'base', docId: 'doc', documentTitle: 'Policy', score: .9, contextWindow: {
        anchorChunkId: anchor.chunkId, anchorIndex: anchor.index, anchor, after: [],
        before: [part(1, 'Refund policy on page one ' + 'more '.repeat(9000))],
        estimatedTokens: 12000, hasMoreBefore: false, hasMoreAfter: false,
      } }],
    })
    expect(rendered).toContain('page two permits returns')
    expect(rendered).not.toContain('page one')
    expect(rendered).toContain('chunkId=p2')
  })

  it.each([false, true])('keeps explicit-search rendering inside its global token budget (deep=%s)', deep => {
    const longHits = Array.from({ length: 50 }, (_, index) => ({
      chunkId: `chunk-${index}`,
      docId: `doc-${index}`,
      baseId: harness.primaryBase.id,
      documentTitle: `manual ${index}`,
      index,
      text: `${'long visible evidence '.repeat(600)} TARGET-${index}`,
      score: 1 - index / 100,
    }))
    const rendered = ToolKnowledge.renderKnowledgeSearchResult({
      query: 'visible evidence',
      ...(deep ? { research: { rounds: 3, queries: Array(4).fill('語'.repeat(2000)) } } : {}),
      mode: 'lexical',
      total: longHits.length,
      reranked: false,
      elapsedMs: 1,
      hits: longHits,
    })

    expect(rendered.startsWith('Multi-round search ·')).toBe(deep)
    expect(rendered).toContain('manual 0')
    expect(estimateContextTokens(rendered)).toBeLessThanOrEqual(ToolKnowledge.SEARCH_RENDER_MAX_TOKENS)
    expect(rendered.match(/Need more context\?/g)).toHaveLength(1)
  })

  it('renders grep character offsets and a direct continuation location', async () => {
    const result = await execute(harness.ctx, 'knowledge_read_document', {
      documentId: harness.grepDoc.id,
      pattern: 'CODE-42',
      maxMatches: 5,
    })
    const value = valueOf<{
      matches: Array<{ line: number; charStart: number; charEnd: number; snippet: string }>
    }>(result)
    expect(value.matches).toHaveLength(1)
    const match = value.matches[0]
    expect(match.charStart).toBeGreaterThanOrEqual(0)
    expect(match.charEnd).toBeGreaterThan(match.charStart)
    const rendered = resultText(result)
    expect(rendered).toContain(`[chars ${match.charStart}-${match.charEnd}]`)
    expect(rendered).toContain('knowledge_read_document')
    expect(rendered).toContain('charStart=')
    expect(rendered).toContain('charEnd=')
  })
})
