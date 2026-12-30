import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  const service = ctx.get('knowledge') as KnowledgeService
  return {
    service,
    async close() {
      await (service as unknown as { store: { close(): Promise<void> } }).store.close()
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
    ['体检', '年度体检可在健康中心页面预约时段。', '体检'],
    ['发票', '电子发票需要上传原件并填写费用归属。', '发票'],
    ['审批', '普通审批会在两个工作日内完成。', '审批'],
  ])('lets the short Chinese query %s clear the real auto gate', async (query, content, expected) => {
    const mounted = await mountService()
    try {
      const base = await mounted.service.createBase({ name: `短中文-${expected}` })
      await mounted.service.addTextDocument({ baseId: base.id, title: expected, content })

      const background = await buildAutoRetrieveMessage(mounted.service, agent() as never, query)

      expect(background).toBeDefined()
      expect(textOf(background)).toContain(expected)
      expect(textOf(background)).toContain('[source:')
    } finally {
      await mounted.close()
    }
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
describe('reviewed SQLite auto retrieval', () => {
  it.each(['accepted', 'omission', 'revoked', 'edited', 'opt-out', 're-enable', 'redirect'] as const)('checks %s before delivery', async scenario => {
    const mounted = await mountService()
    const { service } = mounted
    try {
      const base = await service.createBase({ name: '资料库' })
      const content = '山谷展会领票地点在南馆，归还时间为周六。'
      const doc = await service.addTextDocument({ baseId: base.id, title: '展会规定', content })
      const dispose = service.registerEvidenceVerifier({ baseIds: [base.id], baseUrl: 'https://example.invalid/v1',
        model: 'review', apiKey: 'private-test' })
      expect(JSON.stringify(service.getConfig())).not.toContain('private-test')
      const question = '山谷展会在哪里领票？何时归还？'
      let calls = 0
      const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
        calls++
        const data = JSON.parse(JSON.parse(String(init?.body)).messages[1].content)
        if (scenario === 'redirect') return Response.redirect('https://example.invalid/redirection')
        if (calls === 1) {
          if (scenario === 'opt-out') await service.setEnabledBaseIds(null)
          if (scenario === 're-enable') {
            await service.setEnabled(false)
            await service.setEnabled(true)
          }
          expect(data).not.toHaveProperty('sources')
        } else {
          expect(data.sources).toEqual([{ source: 1, title: '展会规定', whole: true, text: content }])
          if (scenario === 'revoked') dispose()
          if (scenario === 'edited') await service.deleteDocument(doc.id)
        }
        const reply = calls === 1 ? { groups: [['展会领票地点'], ['展会归还时间']] }
          : { complete: true, proofs: (scenario === 'omission' ? [1] : [1, 2]).map(id => ({
            id, value: id === 1 ? '南馆' : '周六', citations: [{ source: 1, sentence: 1 }],
          })) }
        return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(reply) } }] }))
      })
      const response = await buildAutoRetrieveMessage(service, { ...agent(), inject() {} }, question)
      if (scenario === 'accepted') {
        expect(textOf(response)).toContain(content)
        expect(response?.message).not.toHaveProperty('answerCheck')
        expect(response?.answerCheck?.check({ parts: [{ ids: [1, 2], text: '南馆领票，周六归还。', refs: [[1, 1]] }] }))
          .toMatchObject({ ok: true, result: { citations: [{ quote: content }] } })
      } else expect(response).toBeUndefined()
      expect(fetch).toHaveBeenCalledTimes(['opt-out', 're-enable', 'redirect'].includes(scenario) ? 1 : 2)
      dispose()
    } finally {
      vi.restoreAllMocks()
      await mounted.close()
    }
  })
})
