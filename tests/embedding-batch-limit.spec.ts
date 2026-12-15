/**
 * Remote embedding batch-cap regression (issue #62). OpenAI-compatible
 * endpoints such as DashScope/Bailian can cap the number of inputs per request
 * at 20–25. The import must shrink the batch and retry the same slice instead
 * of failing the whole document.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { FakeTable } from './helpers/memory-kv-table.js'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { embedTexts } from '../src/knowledge/embed.js'
import type { Config } from '../src/knowledge/config.js'
import type { Store } from '../src/knowledge/store.js'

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

const TEST_CONFIG: Config = {
  embeddingProvider: 'openai', embeddingBaseUrl: 'http://embed.invalid', embeddingModel: 'qwen3.7-text-embedding-flash', embeddingApiKey: 'k',
  rerankModel: '', rerankBaseUrl: '', rerankApiKey: '', localRerankTimeoutMs: 60000,
  smartChunk: true, chunkSeparator: '\n\n', chunkSize: 64, chunkOverlap: 0,
  topK: 6, searchMode: 'vector', similarityThreshold: 0, mmrDiversity: 0,
  rrfVectorWeight: 1, embeddingBatchSize: 32, siblingChunks: 0,
  localModelCacheDir: '', hfEndpoint: '', chunkStorePath: '',
  documentProcessorProvider: 'builtin', mineruApiKey: '', mineruApiHost: '',
  semanticChunk: false, semanticChunkThreshold: 0.75, chunkTokenLimit: 0,
  conflictStrategy: 'rename', urlRefreshHours: 0,
  imageCaptionProvider: 'off', imageCaptionModel: '', imageCaptionBaseUrl: '', imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true, autoRetrieve: true, autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

const homes: Array<{ dispose(): Promise<void>; dir: string }> = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const { dispose, dir } of homes.splice(0)) {
    await dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

async function mount(overrides: Partial<Config> = {}, persisted?: { dir: string; domain: ReturnType<typeof fakeDomain> }): Promise<KnowledgeService> {
  const dir = persisted?.dir ?? await mkdtemp(join(tmpdir(), 'kb-i62-'))
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => persisted?.domain ?? fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, ...overrides, chunkStorePath: join(dir, 'chunks.sqlite') })
  homes.push({ dispose: () => fiber.dispose(), dir })
  return ctx.get('knowledge') as KnowledgeService
}

const paragraphs = (count: number): string => Array.from({ length: count }, (_, index) =>
  // Keep each paragraph above the short-block merge threshold so these tests
  // still exercise one chunk per paragraph.
  `第 ${index + 1} 段：这是用于测试嵌入批次的段落内容，长度足够形成独立分块（补充说明，避免被短块合并）。`).join('\n\n')

const storeOf = (service: KnowledgeService): Store => (service as unknown as { store: Store }).store

function stubCappedEndpoint(limit: number | ((request: number) => number)) {
  const calls: Array<{ inputs: string[]; ok: boolean }> = []
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] }
    const cap = typeof limit === 'number' ? limit : limit(calls.length)
    const ok = input.length <= cap
    calls.push({ inputs: input, ok })
    return new Response(JSON.stringify(ok
      ? { data: input.map(text => ({ embedding: [Number(/第 (\d+) 段/.exec(text)?.[1] ?? 1), 1, 0] })) }
      : { error: { message: `batch size is invalid, it should not be larger than ${cap}: input.contents` } }), {
      status: ok ? 200 : 400, headers: { 'content-type': 'application/json' },
    })
  }))
  return calls
}

describe('remote embedding batch caps (issue #62)', () => {
  it('halves the slice and completes the document when the endpoint caps inputs at 20', async () => {
    const calls: Array<{ size: number; ok: boolean }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] }
      const inputs = body.input ?? []
      if (inputs.length > 20) {
        calls.push({ size: inputs.length, ok: false })
        return new Response(JSON.stringify({
          error: {
            message: '<400> InternalError.Algo.InvalidParameter: Value error, batch size is invalid, it should not be larger than 20.: input.contents',
            type: 'invalid_request_error', code: 'invalid_parameter_error',
          },
        }), { status: 400, headers: { 'content-type': 'application/json' } })
      }
      calls.push({ size: inputs.length, ok: true })
      return new Response(JSON.stringify({ data: inputs.map(() => ({ embedding: [1, 0, 0] })) }), {
        status: 200, headers: { 'content-type': 'application/json' },
      })
    }))

    const service = await mount()
    const base = await service.createBase({ name: 'issue62' })
    const big = await service.addTextDocument({ baseId: base.id, title: 'big', content: paragraphs(30) })
    const small = await service.addTextDocument({ baseId: base.id, title: 'small', content: paragraphs(10) })
    await service.waitForIdle()

    const store = storeOf(service)
    const embedded = (id: string): number => store.listChunksByDoc(id).filter(chunk => chunk.embedding !== undefined).length

    expect(store.listChunksByDoc(big.id)).toHaveLength(30)
    expect(embedded(big.id)).toBe(30)
    expect(store.getDocument(big.id)?.embeddingError).toBeUndefined()
    expect(embedded(small.id)).toBe(10)

    // One over-cap request, then the retried halves — no 3× retry storm of the
    // same oversized batch (the old behavior), and no repeated failures.
    // The actual 30-input request halves to 15, then stays at 15.
    expect(calls.filter(call => !call.ok)).toEqual([{ size: 30, ok: false }])
    expect(calls.filter(call => call.ok).map(call => call.size)).toEqual([15, 15, 10])
  }, 120_000)

  it('keeps semantic chunking active when segment requests exceed the endpoint cap', async () => {
    const calls = stubCappedEndpoint(20)
    const service = await mount({ semanticChunk: true })
    const base = await service.createBase({ name: 'semantic-cap' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'semantic', content: paragraphs(30) })
    await service.waitForIdle()

    expect(calls.map(call => call.inputs.length)).toEqual([30, 15, 15])
    expect(calls.filter(call => call.ok).flatMap(call => call.inputs)).toEqual(paragraphs(30).split('\n\n'))
    expect(storeOf(service).getDocument(doc.id)?.embeddingError).toBeUndefined()
    expect(storeOf(service).listChunksByDoc(doc.id).every(chunk => chunk.embedding !== undefined)).toBe(true)
  })

  it('reduces the actual tail batch without resending the same oversized slice', async () => {
    const calls = stubCappedEndpoint(1)
    const service = await mount({ embeddingBatchSize: 128 })
    const base = await service.createBase({ name: 'short-tail' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'tail', content: paragraphs(3) })
    await service.waitForIdle()

    expect(calls.map(call => call.inputs.length)).toEqual([3, 1, 1, 1])
    expect(storeOf(service).getDocument(doc.id)?.embeddingError).toBeUndefined()
    expect(storeOf(service).listChunksByDoc(doc.id).filter(chunk => chunk.embedding !== undefined)).toHaveLength(3)
  })

  it('stops immediately if the provider rejects even one input', async () => {
    const calls = stubCappedEndpoint(0)
    const service = await mount()
    const base = await service.createBase({ name: 'single-failure' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'single', content: paragraphs(1) })
    await service.waitForIdle()

    expect(calls.map(call => call.inputs.length)).toEqual([1])
    expect(storeOf(service).getDocument(doc.id)?.embeddingError).toContain('batch size is invalid')
    expect(storeOf(service).listChunksByDoc(doc.id)).toHaveLength(1)
    expect(storeOf(service).listChunksByDoc(doc.id)[0].embedding).toBeUndefined()
  })

  it('keeps partial vectors private, reports the failure across restart, and resumes only missing batches', async () => {
    const persisted = { dir: await mkdtemp(join(tmpdir(), 'kb-checkpoint-')), domain: fakeDomain() }
    let service = await mount({ embeddingBatchSize: 2 }, persisted)
    const base = await service.createBase({ name: 'checkpoint' })
    const first = stubCappedEndpoint(call => call === 0 ? 2 : 0)
    const accepted = await service.addFileDocument({ baseId: base.id, fileName: 'report.txt',
      contentBase64: Buffer.from(paragraphs(8)).toString('base64') })
    expect(accepted.indexingStatus).toBe('queued')
    await service.waitForIdle()
    expect(first.filter(call => call.ok)).toHaveLength(1)
    const check = (completed: number) => {
      const store = storeOf(service)
      expect(service.getDocument(accepted.id, { includeChunks: false })).toMatchObject({
        errorCode: 'embedding_provider', embeddingProgress: { completed, total: 8 } })
      expect(service.listDocuments(base.id)[0]).toMatchObject({ status: 'failed', embedded: false, chunkCount: 8 })
      expect(service.indexingStatus().filter(job => job.docId === accepted.id)).toMatchObject([
        { status: 'failed', phase: 'embedding', progress: completed / 8 * 100, error: { code: 'embedding_provider' } }])
      expect(store.listChunksByDoc(accepted.id).every(chunk => chunk.embedding === undefined)).toBe(true)
      expect(store.getStagedDocumentGeneration(accepted.id)?.chunks).toHaveLength(completed)
    }
    check(2)
    await homes.pop()!.dispose()
    service = await mount({ embeddingBatchSize: 2 }, persisted)
    await service.whenReady()
    await service.waitForIdle()
    check(2)
    const second = stubCappedEndpoint(call => call === 0 ? 2 : 0)
    await expect(service.reindexDocument(accepted.id)).rejects.toThrow('completed batches retained')
    check(4)
    const last = stubCappedEndpoint(2)
    await service.reindexDocument(accepted.id)
    const all = [...first, ...second, ...last].filter(call => call.ok).flatMap(call => call.inputs)
    expect(all).toHaveLength(8)
    expect(new Set(all).size).toBe(8)
    expect(last.flatMap(call => call.inputs)).toHaveLength(4)
    expect(storeOf(service).getStagedDocumentGeneration(accepted.id)).toBeUndefined()
    expect(service.listDocuments(base.id)[0]).toMatchObject({ status: 'completed', embedded: true })
    expect(service.getDocument(accepted.id)).not.toHaveProperty('embeddingProgress')
    expect(service.indexingStatus().some(job => job.status === 'failed')).toBe(false)
  })

  it('recognizes a legacy partially embedded generation at reopen without invoking a provider', async () => {
    const persisted = { dir: await mkdtemp(join(tmpdir(), 'kb-legacy-coverage-')), domain: fakeDomain() }
    let service = await mount({ embeddingProvider: 'none' }, persisted)
    const base = await service.createBase({ name: 'legacy' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'legacy', content: paragraphs(3) })
    const store = storeOf(service)
    const rows = store.listChunksByDoc(doc.id)
    await store.putChunks(rows.map((row, i) => i === 0 ? { ...row, embedding: [1, 0], embeddingModel: 'old' } : row))
    await homes.pop()!.dispose()
    service = await mount({ embeddingProvider: 'none' }, persisted)
    await service.whenReady()
    expect(service.getDocument(doc.id)).toMatchObject({ errorCode: 'interrupted', embeddingProgress: { completed: 1, total: 3 } })
    expect(service.listDocuments(base.id)[0].status).toBe('failed')
    expect(service.indexingStatus().find(job => job.docId === doc.id)).toMatchObject({ status: 'failed', progress: 33 })
  })

  it('shares one SQL vector scan between four queries on the public search path', async () => {
    const calls = stubCappedEndpoint(32)
    const service = await mount()
    const base = await service.createBase({ name: 'multi-query' })
    await service.addTextDocument({ baseId: base.id, title: 'policy', content: paragraphs(12) })
    const scan = vi.spyOn(storeOf(service).retrievalLane!, 'vectorMany')
    calls.length = 0
    const result = await service.search({ baseId: base.id, query: 'first', queries: ['second', 'third', 'fourth'], mode: 'vector', topK: 2 })
    expect(calls).toEqual([{ inputs: ['first', 'second', 'third', 'fourth'], ok: true }])
    expect(result.hits).toHaveLength(2)
    expect(scan).toHaveBeenCalledTimes(1)
    expect(scan.mock.calls[0][0]).toHaveLength(4)
  })

  it('retries a rejected query batch without losing variants or repeating a database scan', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'small endpoint' })
    const calls = stubCappedEndpoint(2)
    const scan = vi.spyOn(storeOf(service).retrievalLane!, 'vectorMany')
    await service.search({ baseId: base.id, query: 'first', queries: ['second', 'third', 'fourth'], mode: 'vector' })
    expect(calls.map(call => call.inputs.length)).toEqual([4, 2, 2])
    expect(scan).toHaveBeenCalledTimes(1)
    expect(scan.mock.calls[0][0]).toHaveLength(4)
  })

  it('restores out-of-order provider responses and rejects duplicate, missing and malformed vectors', async () => {
    const a = { index: 0, embedding: [2, 0] }
    const b = { index: 1, embedding: [0, 3] }
    const call = (data: unknown[]) => {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data })))
      return embedTexts('openai', 'https://example.invalid', 'test', '', ['one','two'])
    }
    await expect(call([b, a])).resolves.toEqual([[1, 0], [0, 1]])
    for (const bad of [a, { embedding: [3, 0] }, { ...b, index: 2 },
      { ...b, embedding: [null, 3] }, { ...b, embedding: [1] }, null]) {
      await expect(call([a, bad])).rejects.toThrow('embedding response')
    }
  })

  it('preserves completed batches and vector order when the endpoint lowers its cap mid-import', async () => {
    const calls = stubCappedEndpoint(request => request === 0 ? 32 : 5)
    const service = await mount()
    const base = await service.createBase({ name: 'dynamic-cap' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'dynamic', content: paragraphs(70) })
    await service.waitForIdle()

    expect(calls.filter(call => !call.ok).map(call => call.inputs.length)).toEqual([32, 16, 8])
    const successfulInputs = calls.filter(call => call.ok).flatMap(call => call.inputs)
    const chunks = storeOf(service).listChunksByDoc(doc.id)
    expect(chunks).toHaveLength(70)
    expect(successfulInputs).toHaveLength(70)
    expect(storeOf(service).getDocument(doc.id)?.embeddingError).toBeUndefined()
    for (const [index, chunk] of chunks.entries()) {
      expect(successfulInputs[index]).toContain(chunk.text)
      const value = index + 1
      expect(chunk.embedding?.[0]).toBeCloseTo(value / Math.hypot(value, 1))
      expect(chunk.embedding?.[1]).toBeCloseTo(1 / Math.hypot(value, 1))
    }
  })
})
