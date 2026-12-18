import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'
import {
  buildAutoRetrieveMessage,
  type AutoRetrieveBackground,
} from '../src/tool-knowledge/index.js'

const rerankMock = vi.hoisted(() => vi.fn(async (
  _baseUrl: string,
  _model: string,
  _apiKey: string,
  _query: string,
  candidates: ReadonlyArray<{ id: string; text: string }>,
  _options: unknown,
) => new Map(candidates.map((candidate, index) => [candidate.id, 0.95 - index * 0.01]))))

vi.mock('../src/knowledge/rerank.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/knowledge/rerank.js')>()
  return { ...actual, rerankCandidates: rerankMock }
})

const TEST_CONFIG: Config = {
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

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = {
    bases: new FakeTable<string, unknown>(),
    documents: new FakeTable<string, unknown>(),
  }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: {
      get: () => globalValue,
      set: async (value: unknown) => { globalValue = value },
    },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

interface MountedService {
  service: KnowledgeService
  close(): Promise<void>
}

async function mountService(): Promise<MountedService> {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-auto-sqlite-'))
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  const service = ctx.get('knowledge') as KnowledgeService
  return {
    service,
    async close() {
      await fiber.dispose()
      await rm(dir, { recursive: true, force: true })
    },
  }
}

let agentSequence = 0
function agent(): { id: string } {
  agentSequence += 1
  return { id: `sqlite-auto-agent-${agentSequence}` }
}

function textOf(background: AutoRetrieveBackground | undefined): string {
  return background?.message.content[0]?.text ?? ''
}

afterEach(() => {
  rerankMock.mockClear()
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('auto retrieval through the real SQLite lane', () => {
  it('scores a local shortlist for chat, with a full semantic lane for research and vocabulary gaps', async () => {
    const { service, close } = await mountService()
    try {
      const base = await service.createBase({ name: 'Records', config: {
        embeddingProvider: 'openai', embeddingBaseUrl: 'https://fixture.invalid', embeddingModel: 'fixture',
        searchMode: 'lexical',
      } })
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] })))
      const target = await service.addTextDocument({ baseId: base.id, title: 'Contract', content: 'Cypress permit granted.' })
      await service.waitForIdle()
      const other = await service.addTextDocument({ baseId: base.id, title: 'Resolution', content: 'The authorization has passed.' })
      await service.waitForIdle()
      const db = new DatabaseSync(join(process.env.DSH_HOME!, 'chunks.sqlite'))
      try { db.exec('UPDATE passage_count_base SET n=500000') } finally { db.close() }
      const req = { baseId: base.id, query: 'Cypress permit', topK: 5 }
      const normal = await service.search({ ...req, mode: 'auto' })
      expect(normal.hits.map(hit => hit.docId)).toEqual([target.id])
      expect(normal.hits[0]?.vectorScore).toBeCloseTo(1)
      const semantic = await service.search({ ...req, query: 'synonymous concept', mode: 'auto' })
      expect(semantic.hits.map(hit => hit.docId)).toContain(other.id)
      const global = await service.deepResearch(req)
      expect(global.retrieval?.vector.succeeded).toBe(true)
      expect(global.hits.map(hit => hit.docId)).toContain(other.id)
      const lexical = await service.deepResearch({ ...req, mode: 'lexical' })
      expect(lexical.retrieval?.vector.attempted).toBe(false)
    } finally { await close() }
  })

  it('keeps an exact record set together when many unrelated records are closer in vector space', async () => {
    const { service, close } = await mountService()
    const send = vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
    vi.stubGlobal('fetch', send)
    try {
      const base = await service.createBase({ name: 'Permits', config: {
        embeddingProvider: 'openai', embeddingBaseUrl: 'https://fixture.invalid', embeddingModel: 'fixture',
      } })
      for (let i = 0; i < 25; i++) {
        await service.addTextDocument({ baseId: base.id, title: 'Decision ' + i, content: 'PX-' + (400 + i) + ' granted.' })
      }
      await service.waitForIdle()
      send.mockImplementation(async () => Response.json({ data: [{ embedding: [0, 1] }] }))
      for (const label of ['Handover', 'Directory', 'Signed terms']) {
        await service.addTextDocument({ baseId: base.id, title: label, content: label + ' for PX-347.' })
      }
      await service.waitForIdle()
      send.mockImplementation(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
      const result = await service.search({ query: 'PX-347', baseId: base.id, mode: 'hybrid', topK: 4 })
      expect(result.hits.slice(0, 3).map(hit => hit.documentTitle).sort()).toEqual(['Directory', 'Handover', 'Signed terms'])
      expect(result.hits[3]?.vectorScore).toBeCloseTo(1)
    } finally {
      vi.unstubAllGlobals()
      await close()
    }
  })

  it('retains a distinctive whole word during vector backfill despite dual-lane substring hits', async () => {
    const { service, close } = await mountService()
    const send = vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
    vi.stubGlobal('fetch', send)
    try {
      const base = await service.createBase({ name: 'Mixed', config: {
        embeddingProvider: 'openai', embeddingBaseUrl: 'https://fixture.invalid', embeddingModel: 'fixture',
      } })
      for (let i = 0; i < 36; i++) {
        await service.addTextDocument({ baseId: base.id, title: 'Catalog ' + i, content: 'Mercuryville news item ' + i })
      }
      await service.waitForIdle()
      send.mockImplementation(async () => new Response('offline', { status: 400 }))
      const record = await service.addTextDocument({ baseId: base.id, title: 'Record', content: 'Mercury permit granted.' })
      await service.waitForIdle()
      expect(service.listChunks(record.id)[0]?.embedding).toBeUndefined()
      send.mockImplementation(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
      const request = { baseId: base.id, query: 'Mercury', topK: 8 }
      const result = await service.search({ ...request, mode: 'hybrid' })
      expect(result.retrieval?.vector.returnedCount).toBeGreaterThanOrEqual(8)
      expect(result.retrieval?.lexical.returnedCount).toBeGreaterThanOrEqual(9)
      expect(result.hits.map(h => h.docId)).toContain(record.id)
      const common = await service.search({ ...request, query: 'Mercury news', mode: 'hybrid' })
      expect(common.hits.map(h => h.docId)).toContain(record.id)
      const vector = await service.search({ ...request, mode: 'vector' })
      expect(vector.hits.map(h => h.docId)).not.toContain(record.id)
    } finally {
      vi.unstubAllGlobals()
      await close()
    }
  }, 20_000)

  it('retrieves a project passage even when substring matches fill the global candidate pool', async () => {
    const mounted = await mountService()
    const { service } = mounted
    try {
      const encyclopedia = await service.createBase({ name: 'Encyclopedia' })
      const project = await service.createBase({ name: 'Aster project' })
      for (let i = 0; i < 26; i++) {
        await service.addTextDocument({ baseId: encyclopedia.id, title: 'Asterix ' + i,
          content: 'Asterix and the open exhibition. Asterix comics and cartoons. ' + i })
      }
      const rule = 'The Aster site may open three days after handover, once clearance is effective.'
      const doc = await service.addTextDocument({ baseId: project.id, title: 'Commissioning', content: rule + ' Other details.'.repeat(30) })
      const query = 'hey uh when is the esoonest aster can be open?'
      const result = await service.search({ query, topK: 3 })
      expect(result.hits[0]?.documentTitle).toBe('Commissioning')
      const mixed = await service.addTextDocument({ baseId: encyclopedia.id, title: 'Meeting', content: rule })
      const oneLibrary = await service.search({ query, baseId: encyclopedia.id, topK: 1 })
      expect(oneLibrary.hits[0]?.docId).toBe(mixed.id)
      expect(result.hits.some(hit => hit.baseId === encyclopedia.id)).toBe(true)
      expect(new Set(result.hits.map(hit => hit.chunkId)).size).toBe(result.hits.length)
      expect(textOf(await buildAutoRetrieveMessage(service, agent() as never, query))).toContain('Aster site may open')
      expect((await service.search({ query: 'Asterix comics', topK: 1 })).hits[0]?.baseId).toBe(encyclopedia.id)
      const restricted = await service.search({ query, baseIds: [encyclopedia.id] })
      expect(restricted.hits.every(hit => hit.baseId === encyclopedia.id)).toBe(true)
      expect((await service.search({ query, baseIds: [] })).hits).toEqual([])
      const excluded = await service.search({ query, filter: { excludeDocIds: [doc.id] } })
      expect(excluded.hits.some(hit => hit.docId === doc.id)).toBe(false)
      const omitted = await service.search({ query }, { omitted: new Set([result.hits[0]!.chunkId]) })
      expect(omitted.hits.some(hit => hit.chunkId === result.hits[0]!.chunkId)).toBe(false)
    } finally { await mounted.close() }
  })

  it('labels the mode from the lanes that ran, not from per-row scores (issue #16)', async () => {
    const mounted = await mountService()
    // Every input embeds to the same vector, so the vector lane always scores
    // while the lexical lane has nothing to match.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(
      JSON.stringify({ data: [{ embedding: [1, 0, 0] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )))
    try {
      await mounted.service.setConfig({
        embeddingProvider: 'openai',
        embeddingBaseUrl: 'http://embed.invalid',
        embeddingModel: 'lane-model',
        embeddingApiKey: 'k',
        searchMode: 'auto',
      })
      const base = await mounted.service.createBase({ name: 'lane-mode' })
      await mounted.service.addTextDocument({ baseId: base.id, title: 'd', content: 'alpha beta gamma' })

      // A query with no lexical overlap: one token whose trigrams appear nowhere
      // in the document, and no short term that would trigger the LIKE fallback.
      // The lane path therefore returns rows carrying ONLY a `vectorScore` — the
      // exact shape the old per-row inference (`some(hit => vectorScore &&
      // lexicalScore)`) read as "the vector path was skipped" and reported as
      // `mode: "lexical"`.
      const result = await mounted.service.search({ query: 'zzzzqqqq', baseId: base.id, mode: 'auto' })
      expect(result.retrieval?.vector.succeeded).toBe(true)
      expect(result.retrieval?.vector.returnedCount).toBeGreaterThan(0)
      expect(result.retrieval?.lexical.returnedCount).toBe(0)
      // Both lanes were consulted, so the strategy is hybrid — and it must never
      // be reported as lexical while the vector lane contributed.
      expect(result.mode).toBe('hybrid')
      expect(result.mode).not.toBe('lexical')
    } finally {
      vi.unstubAllGlobals()
      await mounted.close()
    }
  })

  it.each([
    ['年假', '年假申请需要提前三天在员工系统提交。', '年假'],
    ['年假申请', '年假申请需要提前三天在员工系统提交。', '年假申请'],
    ['E-1234', 'Fault E-1234 indicates a missing document.', 'E-1234'],
    ['Hey, E-1234?', 'Fault E-1234 indicates a missing document.', 'E-1234'],
    ['12345678', 'Order 12345678 has arrived.', '12345678'],
    ['年假怎么申请？', '年假申请需要提前三天在员工系统提交。', '年假申请'],
    ['体检', '年度体检可在健康中心页面预约时段。', '体检'],
    ['发票', '电子发票需要上传原件并填写费用归属。', '发票'],
    ['审批', '普通审批会在两个工作日内完成。', '审批'],
  ])('lets the exact or short query %s clear the real auto gate', async (query, content, expected) => {
    const mounted = await mountService()
    try {
      const base = await mounted.service.createBase({ name: 'manuals' })
      await mounted.service.addTextDocument({ baseId: base.id, title: expected, content })

      const background = await buildAutoRetrieveMessage(mounted.service, agent() as never, query)

      expect(background).toBeDefined()
      expect(textOf(background)).toContain(expected)
      expect(textOf(background)).toContain('[source:')
    } finally {
      await mounted.close()
    }
  })

  it('resolves a bare follow-up against the prior subject without returning it for a new topic', async () => {
    const { service, close } = await mountService()
    try {
      const base = await service.createBase({ name: 'Manuals' })
      await service.addTextDocument({ baseId: base.id, title: 'Shuttle schedule', content: 'The shuttle departs at noon.' })
      for (const name of ['Cafeteria', 'Reception', 'Gym', 'Laundry', 'Library']) {
        await service.addTextDocument({ baseId: base.id, title: name, content: name + ' is on the second floor.' })
      }
      const history = ['Where is the shuttle?']
      const question = (text: string) => buildAutoRetrieveMessage(service, agent() as never, text, undefined, history)
      expect(textOf(await question('When?'))).toContain('departs at noon')
      expect(await question('Parking?')).toBeUndefined()
    } finally { await close() }
  })

  it('keeps the requested order until the user asks about remote work', async () => {
    const { service, close } = await mountService()
    try {
      const base = await service.createBase({ name: 'Manuals' })
      for (const content of ['Order PX-348 is due on Tuesday.', 'Order PX-347 is due on Friday.',
        'Staff can work remotely on Mondays.']) {
        await service.addTextDocument({ baseId: base.id, title: content, content })
      }
      const order = 'Order PX-347'
      const remote = 'Is it possible to work remotely?'
      const ask = async (question: string, history: string[]) =>
        textOf(await buildAutoRetrieveMessage(service, agent() as never, question, undefined, history))
      for (const question of ['When is it due?', 'When is that due?']) {
        const result = await ask(question, [order])
        expect(result).toContain('PX-347 is due on Friday')
        expect(result).not.toMatch(/PX-348|remotely/)
      }
      for (const result of [await ask(remote, [order]), await ask('When?', [order, remote])]) {
        expect(result).toContain('work remotely on Mondays')
        expect(result).not.toContain('PX-')
      }
    } finally { await close() }
  })

  it('keeps short codes separate from greetings and history across scripts', async () => {
    const { service, close } = await mountService()
    try {
      const base = await service.createBase({ name: 'Manuals' })
      for (const content of ['HI报销条款 甲', 'TX报销条款 乙', 'OK leave rules', 'TX leave rules', 'IT support desk',
        'Bring it to the support desk', '停车位在东门', 'Shuttle departs at noon.', 'HR timetable.', 'Contact list.']) {
        await service.addTextDocument({ baseId: base.id, title: content, content })
      }
      const ask = async (text: string) => textOf(await buildAutoRetrieveMessage(service, agent() as never, text, undefined, ['shuttle']))
      for (const query of ['HI报销条款', 'HI 报销条款', 'HI 报销条款 in Manuals']) {
        const result = await ask(query)
        expect(result).toContain('甲')
        expect(result).not.toContain('乙')
      }
      const leave = await ask('OK leave')
      expect(leave).toContain('OK leave')
      expect(leave).not.toContain('TX leave')
      const support = await ask('IT support?')
      expect(support).toContain('IT support')
      expect(support).not.toMatch(/Bring it|Shuttle/)
      expect(await ask('停车呢？')).toContain('东门')
      const short = await buildAutoRetrieveMessage(service, agent() as never, 'What time?', undefined, ['停车'])
      expect(textOf(short)).toContain('东门')
      expect(await ask('Hi, when does the shuttle depart?')).toContain('departs at noon')
      expect(await ask('What time?')).toContain('departs at noon')
    } finally { await close() }
  })

  it('does not mistake first place for a strong common-word follow-up', async () => {
    const mounted = await mountService()
    try {
      const base = await mounted.service.createBase({ name: 'manuals' })
      await mounted.service.addTextDocument({ baseId: base.id, title: 'guide', content: 'travel expenses policy' })
      const search = vi.spyOn(mounted.service, 'search')
      const background = await buildAutoRetrieveMessage(mounted.service, agent() as never, 'What about travel?', undefined, ['Explain expenses policy'])
      expect(search.mock.calls[0]?.[0].queries).toHaveLength(1)
      const result = await search.mock.results[0]?.value
      expect(result.scoreKind).toBe('rrf')
      expect(result.hits[0]?.score).toBeGreaterThan(0.24)
      expect(result.hits[0]?.lexicalScore).toBeLessThan(0.12)
      expect(background).toBeUndefined()
    } finally { await mounted.close() }
  })

  it('runs remote rerank exactly once in auto search, skips service rerank, and keeps explicit rerank enabled', async () => {
    const mounted = await mountService()
    try {
      const base = await mounted.service.createBase({ name: 'remote-rerank' })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '报销步骤一',
        content: '报销发票流程第一步是上传电子发票。',
      })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '报销步骤二',
        content: '报销发票流程第二步是等待财务复核。',
      })
      await mounted.service.setConfig({
        rerankModel: 'remote-test-reranker',
        rerankBaseUrl: 'https://rerank.invalid',
        rerankApiKey: 'test-key',
      })
      const searchSpy = vi.spyOn(mounted.service, 'search')

      const background = await buildAutoRetrieveMessage(
        mounted.service,
        agent() as never,
        '报销发票流程是什么？',
      )

      expect(background).toBeDefined()
      expect(searchSpy).toHaveBeenCalledTimes(1)
      expect(searchSpy.mock.calls[0]?.[1]).toMatchObject({
        rerank: 'skip',
        signal: expect.any(AbortSignal),
        deadlineAt: expect.any(Number),
      })
      expect(rerankMock).toHaveBeenCalledTimes(1)
      expect(rerankMock.mock.calls[0]?.[1]).toBe('remote-test-reranker')
      expect(rerankMock.mock.calls[0]?.[5]).toMatchObject({ retries: 0, timeoutMs: expect.any(Number) })

      const explicit = await mounted.service.search({
        query: '报销发票流程',
        baseId: base.id,
        mode: 'lexical',
      })

      expect(explicit.reranked).toBe(true)
      expect(rerankMock).toHaveBeenCalledTimes(2)
      expect(rerankMock.mock.calls[1]?.[5]).toMatchObject({ retries: 1, timeoutMs: 60_000 })
    } finally {
      await mounted.close()
    }
  })

  it('never runs a local reranker in auto search but still runs it for explicit search', async () => {
    const mounted = await mountService()
    try {
      const base = await mounted.service.createBase({ name: 'local-rerank' })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '审批甲',
        content: '发票审批流程需要先核对金额。',
      })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '审批乙',
        content: '发票审批流程还需要检查费用归属。',
      })
      await mounted.service.setConfig({ rerankModel: 'local:Xenova/bge-reranker-base' })

      const background = await buildAutoRetrieveMessage(
        mounted.service,
        agent() as never,
        '审批',
      )

      expect(background).toBeDefined()
      expect(rerankMock).not.toHaveBeenCalled()

      const explicit = await mounted.service.search({
        query: '发票审批流程',
        baseId: base.id,
        mode: 'lexical',
      })

      expect(explicit.reranked).toBe(true)
      expect(rerankMock).toHaveBeenCalledTimes(1)
      expect(rerankMock.mock.calls[0]?.[1]).toBe('local:Xenova/bge-reranker-base')
    } finally {
      await mounted.close()
    }
  })

  it('commits a first hit, adds one deictic fresh delta, then suppresses delivered evidence', async () => {
    const mounted = await mountService()
    try {
      const base = await mounted.service.createBase({ name: '财务制度' })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '报销入口',
        content: '报销入口位于财务系统首页，提交后会生成受理编号。',
      })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '发票审批',
        content: '审批阶段需要核对发票原件，额度超过五千元需主管签字。',
      })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '合同审批',
        content: '审批阶段还要复核合同附件并确认成本中心。',
      })
      const sameAgent = agent()

      const first = await buildAutoRetrieveMessage(
        mounted.service,
        sameAgent as never,
        '报销入口在哪里？',
      )
      expect(first).toBeDefined()
      expect(textOf(first)).toContain('财务系统首页')
      first!.commit()

      const followUp = await buildAutoRetrieveMessage(
        mounted.service,
        sameAgent as never,
        'then 审批',
        undefined,
        ['报销入口在哪里？'],
      )
      expect(followUp).toBeDefined()
      expect(textOf(followUp)).toContain('审批阶段')
      expect(textOf(followUp)).not.toContain('财务系统首页')
      expect(textOf(followUp).match(/\[source:/g)).toHaveLength(1)
      const firstDelta = textOf(followUp)
      followUp!.commit()

      // The exact evidence already delivered cannot repeat. Because another
      // unseen approval chunk exists, the same-topic turn may contribute one
      // more fresh delta; after that the real SQLite candidate set is spent.
      const nextDelta = await buildAutoRetrieveMessage(
        mounted.service,
        sameAgent as never,
        'then 审批',
        undefined,
        ['报销入口在哪里？'],
      )
      expect(nextDelta).toBeDefined()
      expect(textOf(nextDelta)).not.toBe(firstDelta)
      expect(textOf(nextDelta).match(/\[source:/g)).toHaveLength(1)
      nextDelta!.commit()

      const exhausted = await buildAutoRetrieveMessage(
        mounted.service,
        sameAgent as never,
        'then 审批',
        undefined,
        ['报销入口在哪里？'],
      )
      expect(exhausted).toBeUndefined()
    } finally {
      await mounted.close()
    }
  })

  it('does not commit auto state when an owner aborts, so the same agent can retry', async () => {
    const mounted = await mountService()
    try {
      const base = await mounted.service.createBase({ name: '中止恢复' })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '年假申请',
        content: '年假申请需要提前三天在员工系统提交。',
      })
      const sameAgent = agent()
      const controller = new AbortController()
      const searchSpy = vi.spyOn(mounted.service, 'search')
      searchSpy.mockImplementationOnce(async (_request, execution) => await new Promise((resolve, reject) => {
        execution?.signal?.addEventListener('abort', () => reject(execution.signal?.reason), { once: true })
        void resolve
      }))

      const pending = buildAutoRetrieveMessage(
        mounted.service,
        sameAgent as never,
        '年假',
        controller.signal,
      )
      await Promise.resolve()
      controller.abort()
      expect(await pending).toBeUndefined()

      searchSpy.mockRestore()
      const retried = await buildAutoRetrieveMessage(
        mounted.service,
        sameAgent as never,
        '年假',
      )
      expect(retried).toBeDefined()
      expect(textOf(retried)).toContain('提前三天')
    } finally {
      await mounted.close()
    }
  })

  it('rejects filler, no-match text, short random digits, and an unmatched strict identifier', async () => {
    const mounted = await mountService()
    try {
      const base = await mounted.service.createBase({ name: '负例' })
      await mounted.service.addTextDocument({
        baseId: base.id,
        title: '普通制度',
        content: '普通制度只介绍办公用品领用流程。',
      })
      const sameAgent = agent()

      expect(await buildAutoRetrieveMessage(mounted.service, sameAgent as never, '好的好的好的')).toBeUndefined()
      expect(await buildAutoRetrieveMessage(mounted.service, sameAgent as never, '量子火箭燃料规范')).toBeUndefined()
      expect(await buildAutoRetrieveMessage(mounted.service, sameAgent as never, '12345')).toBeUndefined()
      expect(await buildAutoRetrieveMessage(mounted.service, sameAgent as never, '88888888')).toBeUndefined()
    } finally {
      await mounted.close()
    }
  })
})
