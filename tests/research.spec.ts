import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { Config, KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import * as ToolKnowledge from '../src/tool-knowledge/index.js'
import { runResearch } from '../src/tool-knowledge/research.js'
import { MathScratch } from '../src/tool-knowledge/research-math.js'
import { notConfirmed } from '../src/tool-knowledge/research-credit.js'
import { FakeTable } from './helpers/memory-kv-table.js'
import { mountNativeTools } from './helpers/native-tools.js'

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

async function createService(extra?: (ctx: Context) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'kb-research-'))
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  extra?.(ctx)
  const fiber = await ctx.plugin(KnowledgeService, {
    ...Config({} as Config), embeddingProvider: 'none', embeddingModel: '', rerankModel: '', chunkStorePath: join(dir, 'chunks.sqlite'),
  })
  onTestFinished(async () => {
    await fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  return { ctx, service }
}

async function execTool(ctx: Context, name: string, args: unknown, callId: string, agent: unknown): Promise<ToolExecutionResult> {
  const id = ToolCallId(callId)
  const batch = await ctx.tools.execute({
    signal: new AbortController().signal,
    agent: agent as never,
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
  })
  const [outcome] = batch.results
  if (outcome?.callId !== id) throw new Error(`Missing result for ${name}`)
  return outcome.result
}

it('allows a quotation correction after two duplicate searches', async () => {
  const { service } = await createService()
  const base = await service.createBase({ name: 'Records' })
  const quote = 'The permit for Raven Hill expires in July.'
  await service.addTextDocument({ baseId: base.id, title: 'Permit', content: quote })
  await service.waitForIdle()
  let calls = 0
  const report = await runResearch(service, {
    question: 'When does the permit expire?', baseIds: [base.id], signal: new AbortController().signal, maxSteps: 5,
  }, async turn => {
    if (++calls <= 3) return { name: 'search_library', args: { query: 'Raven Hill', plan: ['Find the permit'] } }
    if (calls === 5) expect(turn.feedback).toContain('Could not verify')
    return { name: 'finish_research', args: { gaps: [], findings: [{
      source: 'S1', claim: 'Permit expires in July', quote: calls === 4 ? quote.replace('July', 'June') : quote,
    }] } }
  })
  expect(calls).toBe(5)
  expect(report.status).toBe('complete')
  expect(report.findings[0]?.quote).toBe(quote)
})

it('bounds retries of an unsupported draft answer', async () => {
  const { service } = await createService()
  const base = await service.createBase({ name: 'Records' })
  const quote = 'The permit for Raven Hill expires in July.'
  await service.addTextDocument({ baseId: base.id, title: 'Permit', content: quote })
  await service.waitForIdle()
  let calls = 0
  const report = await runResearch(service, {
    question: 'When does the permit expire?', baseIds: [base.id], signal: new AbortController().signal, maxSteps: 10,
  }, async () => {
    calls++
    if (calls === 1) return { name: 'search_library', args: { query: 'Raven Hill', plan: ['Find the permit'] } } as never
    // A draft answer with no citation handles can never become supported by
    // repeating the same instruction. It must stop after the repair budget.
    return { name: 'finish_research', args: {
      gaps: [], findings: [{ source: 'S1', claim: 'Permit expires in July', quote }],
      answer: 'The permit expires in July.',
    } } as never
  })
  expect(calls).toBe(4)
  expect(report.status).toBe('partial')
  expect(report.gaps.join(' ')).toContain('did not reference the verified findings')
})

it('caps repeated unknown tools and malformed tool arguments at three invalid decisions', async () => {
  const { service } = await createService()
  const base = await service.createBase({ name: 'Records' })
  await service.addTextDocument({ baseId: base.id, title: 'Permit', content: 'Raven Hill expires in July.' })
  await service.waitForIdle()

  let unknownCalls = 0
  const feedbacks: string[] = []
  const unknownReport = await runResearch(service, {
    question: 'When does the permit expire?', baseIds: [base.id], signal: new AbortController().signal, maxSteps: 10,
  }, async turn => {
    unknownCalls++
    if (turn.feedback) feedbacks.push(turn.feedback)
    return { name: 'bogus_tool', args: {} } as never
  })
  expect(unknownCalls).toBe(3)
  expect(unknownReport.status).toBe('unavailable')
  expect(feedbacks.some(msg => msg.includes('Unknown tool'))).toBe(true)

  let badReadCalls = 0
  const badReadReport = await runResearch(service, {
    question: 'When does the permit expire?', baseIds: [base.id], signal: new AbortController().signal, maxSteps: 10,
  }, async () => {
    badReadCalls++
    if (badReadCalls === 1) return { name: 'search_library', args: { query: 'Raven Hill', plan: ['Find permit'] } } as never
    return { name: 'read_source', args: { source: 'S99', offset: 0 } } as never
  })
  expect(badReadCalls).toBe(7)
  expect(badReadReport.status).toBe('partial')
})

describe('knowledge_research credit confirmation, capacity and omit invariants', () => {
  async function mountWithTools(options: {
    ask?: (req: unknown) => Promise<{ answers: Array<{ id: string; selected: string[] }> }>
    stream?: () => AsyncIterable<unknown>
    durable?: boolean
  } = {}) {
    const { ctx, service } = await createService(root => {
      if (options.durable) root.provide('storageDomain', { open: async () => fakeDomain() })
      if (options.ask) root.provide('userQuestions', { ask: options.ask })
      if (options.stream) root.provide('llm', { stream: options.stream } as never)
    })
    await mountNativeTools(ctx)
    await ctx.plugin(ToolKnowledge)
    const base = await service.createBase({ name: 'Records' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'Permit', content: 'The permit for Raven Hill expires in July.' })
    await service.waitForIdle()
    return { ctx, service, base, doc }
  }

  it('does not expose an un-billed depth=deep bypass on knowledge_search', async () => {
    const { ctx } = await mountWithTools()
    const tool = ctx.tools.get('knowledge_search')
    expect(tool).toBeDefined()
    expect('depth' in (tool!.parameters ?? {})).toBe(false)
  })

  it('checks capacity before prompting for credit confirmation and releases claim on decline/failure', async () => {
    let releaseFirst!: () => void
    let releaseSecond!: () => void
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve })
    const secondBlocked = new Promise<void>(resolve => { releaseSecond = resolve })
    let streamCalls = 0
    const ask = vi.fn(async () => ({ answers: [{ id: 'knowledge.research.credit', selected: ['Confirm'] }] }))
    const { ctx, service, base } = await mountWithTools({
      durable: true,
      ask,
      stream: async function* () {
        const index = ++streamCalls
        if (index === 1) await firstBlocked
        if (index === 2) await secondBlocked
        yield { type: 'block-end', index: 0, block: {
          type: 'tool-call', id: ToolCallId('c' + index), name: 'search_library',
          arguments: JSON.stringify({ query: 'Raven Hill', plan: ['Find permit'] }),
        } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    })
    const makeAgent = (id: string) => ({ id, session: {}, model: { current: () => ({ provider: 'mock', model: 'mock' }) } })

    // 1. Declining confirmation releases turn.claimed so the turn is not stuck.
    service.chatPresence.begin('agent-decline', 'm1', undefined, () => {})
    ask.mockResolvedValueOnce({ answers: [{ id: 'knowledge.research.credit', selected: ['Cancel'] }] })
    const declined = await execTool(ctx, 'knowledge_research', { question: 'When does Raven Hill expire?', baseId: base.id },
      'decline-1', makeAgent('agent-decline'))
    expect(declined.isError).toBe(false)
    expect((declined.value as { gaps: string[] }).gaps[0]).toBe(notConfirmed)
    // Claim was released on decline, so claim() can succeed again on the same turn.
    expect(service.chatPresence.claim('agent-decline')).toBe(true)
    service.chatPresence.release('agent-decline')

    // 2. Fill both active slots, then ensure a 3rd request fails BEFORE prompting for confirmation.
    const askBeforeFull = ask.mock.calls.length
    const p1 = execTool(ctx, 'knowledge_research', { question: 'First run', baseId: base.id, maxSteps: 3 },
      'run-1', makeAgent('agent-1'))
    const p2 = execTool(ctx, 'knowledge_research', { question: 'Second run', baseId: base.id, maxSteps: 3 },
      'run-2', makeAgent('agent-2'))
    // Wait until both investigations have entered llm.stream (slots occupied).
    await vi.waitFor(() => expect(streamCalls).toBe(2))
    expect(ask.mock.calls.length).toBe(askBeforeFull + 2)

    const third = await execTool(ctx, 'knowledge_research', { question: 'Third run', baseId: base.id },
      'run-3', makeAgent('agent-3'))
    expect(third.isError).toBe(true)
    expect(third.content.map(b => b.type === 'text' ? b.text : '').join(' ')).toContain('Two investigations are already active')
    // Crucial invariant: userQuestions.ask was NOT called for the 3rd request!
    expect(ask.mock.calls.length).toBe(askBeforeFull + 2)

    releaseFirst()
    releaseSecond()
    await Promise.allSettled([p1, p2])
  })

  it('omits chunks via knowledge_omit_results and clears omissions on agent disposal', async () => {
    const { ctx, service, base, doc } = await mountWithTools()
    const chunks = service.listChunks(doc.id)
    expect(chunks.length).toBeGreaterThan(0)
    const agent = { id: 'agent-omit', session: {} }

    const before = await execTool(ctx, 'knowledge_search', { query: 'Raven Hill', baseId: base.id }, 's1', agent)
    expect((before.value as { hits: Array<{ chunkId: string }> }).hits.map(h => h.chunkId)).toContain(chunks[0]!.id)

    const omitted = await execTool(ctx, 'knowledge_omit_results', { chunkIds: [chunks[0]!.id] }, 'o1', agent)
    expect(omitted.isError).toBe(false)
    expect((omitted.value as { omitted: number }).omitted).toBe(1)

    const after = await execTool(ctx, 'knowledge_search', { query: 'Raven Hill', baseId: base.id }, 's2', agent)
    expect((after.value as { hits: Array<{ chunkId: string }> }).hits.map(h => h.chunkId)).not.toContain(chunks[0]!.id)

    ctx.emit('agent/disposed', { agent } as never)
    expect(service.omittedFor(agent.id).size).toBe(0)
  })

  it('records combined knowledge_research runs into researchJournal and exposes totals and run history over HTTP', async () => {
    const quote = 'The permit for Raven Hill expires in July.'
    let step = 0
    const ask = vi.fn(async () => ({ answers: [{ id: 'knowledge.research.credit', selected: ['Confirm'] }] }))
    const { ctx, service, base } = await mountWithTools({
      durable: true,
      ask,
      stream: async function* () {
        step++
        if (step === 1) {
          yield { type: 'usage', usage: { inputTokens: 120, outputTokens: 30 } }
          yield { type: 'block-end', index: 0, block: {
            type: 'tool-call', id: ToolCallId('step-1'), name: 'search_library',
            arguments: JSON.stringify({ query: 'Raven Hill', plan: ['When does the permit expire?'] }),
          } }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
        yield { type: 'usage', usage: { inputTokens: 200, outputTokens: 50 } }
        yield { type: 'block-end', index: 0, block: {
          type: 'tool-call', id: ToolCallId('step-2'), name: 'finish_research',
          arguments: JSON.stringify({
            gaps: [],
            findings: [{ source: 'S1', claim: 'The permit expires in July.', quote }],
          }),
        } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
      },
    })
    const agent = { id: 'agent-telemetry', session: {}, model: { current: () => ({ provider: 'mock', model: 'mock' }) } }
    const result = await execTool(ctx, 'knowledge_research', { question: 'When does Raven Hill expire?', baseId: base.id },
      'telemetry-1', agent)
    expect(result.isError).toBe(false)
    const report = result.value as { status: string; usageRecorded?: boolean; findings: Array<{ quote: string }> }
    expect(report.status).toBe('complete')
    expect(report.usageRecorded).toBe(true)
    expect(report.findings[0]?.quote).toBe(quote)

    const route = knowledgeRoute(service)
    const server = createServer(route.handler)
    await new Promise<void>((resolve, reject) => server.on('error', reject).listen(0, '127.0.0.1', () => resolve()))
    onTestFinished(() => new Promise<void>(resolve => server.close(() => resolve())))
    const port = (server.address() as { port: number }).port

    const totalsRes = await fetch(`http://127.0.0.1:${port}/knowledge/usage/research-totals`)
    expect(totalsRes.status).toBe(200)
    const totalsJson = await totalsRes.json() as { ok: boolean; value: Array<Record<string, unknown>> }
    expect(totalsJson.ok).toBe(true)
    expect(totalsJson.value).toHaveLength(1)
    expect(totalsJson.value[0]).toMatchObject({
      userId: 'local',
      completed: 1,
      partial: 0,
      cancelled: 0,
      unavailable: 0,
      calls: 2,
      meteredCalls: 2,
      reservedSteps: 2,
      inputTokens: 320,
      outputTokens: 80,
      totalTokens: 400,
    })

    const runsRes = await fetch(`http://127.0.0.1:${port}/knowledge/usage/research?userId=local`)
    expect(runsRes.status).toBe(200)
    const runsJson = await runsRes.json() as { ok: boolean; value: { items: Array<Record<string, unknown>> } }
    expect(runsJson.ok).toBe(true)
    expect(runsJson.value.items).toHaveLength(1)
    expect(runsJson.value.items[0]).toMatchObject({
      outcome: 'complete',
      calls: 2,
      meteredCalls: 2,
      reservedSteps: 2,
      inputTokens: 320,
      outputTokens: 80,
      totalTokens: 400,
    })
  })
})

it('evaluates numeric calculations safely in MathScratch without leaking across sessions', async () => {
  const scratch = new MathScratch()
  const sessionA = {}
  const sessionB = {}
  const signal = new AbortController().signal
  expect(await scratch.run(sessionA, 'a = 6 * 7\nprint(a)', 'calc', signal)).toBe('42')
  expect(await scratch.run(sessionA, 'print(a + 8)', 'calc', signal)).toBe('50')
  await expect(scratch.run(sessionB, 'print(a)', 'calc', signal)).rejects.toThrow()
  await expect(scratch.run(sessionA, 'import os\nprint(1)', undefined, signal)).rejects.toThrow()
  scratch.remove(sessionA)
  await expect(scratch.run(sessionA, 'print(a)', 'calc', signal)).rejects.toThrow()
})
