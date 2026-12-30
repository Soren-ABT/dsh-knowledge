import { Context } from '@deepseek-ai/cordis'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Config } from '../src/knowledge/config.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Store } from '../src/knowledge/store.js'
import type { BaseConfig } from '../src/knowledge/types.js'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/index.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const globalSource = {
  embeddingProvider: 'openai' as const, embeddingBaseUrl: 'https://global.invalid',
  embeddingApiKey: 'global-key', embeddingModel: 'global-model',
}
const privateSource = {
  embeddingProvider: 'openai' as const, embeddingBaseUrl: 'https://tenant.invalid',
  embeddingApiKey: 'tenant-key', embeddingModel: 'tenant-model',
}
const unavailable = { attempted: false, succeeded: false, returnedCount: 0, errorCode: 'embedding_unavailable' }

afterEach(() => { vi.restoreAllMocks() })

async function mount(backend: 'memory' | 'sqlite') {
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-scope-'))
  vi.stubEnv('DSH_HOME', dir)
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })
  if (backend === 'sqlite') {
    const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
    let global: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
    ctx.provide('storageDomain', { open: async () => ({
      name: 'knowledge',
      global: { get: () => global, set: async (value: unknown) => { global = value } },
      table: (name: keyof typeof tables) => tables[name],
      close: async () => {},
    }) })
  }
  const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    const { input } = JSON.parse(String(init?.body)) as { input: string[] }
    return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) })
  })
  await ctx.plugin(KnowledgeService, Config({} as Config))
  const service = ctx.knowledge
  await service.setConfig(globalSource)
  const store = (service as unknown as { store: Store }).store
  expect(Boolean(store.retrievalLane)).toBe(backend === 'sqlite')
  async function base(name: string, config: BaseConfig = {}) {
    return (await service.createBase({ name, config })).id
  }
  // Seed vectors directly so all HTTP calls observed below originate from search.
  async function add(baseId: string, id: string, model?: string, values = [1, 0]) {
    const text = 'invoice approval ' + id
    await store.putDocument({ id, baseId, title: id, sourceType: 'text', rawText: text, charCount: text.length,
      chunkCount: 1, createdAt: Date.now(), updatedAt: Date.now() })
    await store.putChunks([{ id: id + '-chunk', docId: id, baseId, text, index: 0, embedding: values, embeddingModel: model }])
  }
  return { service, send, base, add, store }
}

it('keeps compact pages on idempotent saves and releases them when switching backends', async () => {
  const { service, store } = await mount('sqlite')
  const drop = vi.spyOn(store.retrievalLane!, 'dropVectorIndex')
  await service.setConfig({ vectorIndex: 'compact' })
  expect(drop).toHaveBeenCalledTimes(1)
  await service.setConfig({ vectorIndex: 'compact' })
  expect(drop).toHaveBeenCalledTimes(1)
  await service.setConfig({ vectorIndex: 'int8' })
  expect(drop).toHaveBeenCalledTimes(2)
})

it('cannot restart a dropped index when a pending embedding returns', async () => {
  const { service, send, base, add, store } = await mount('sqlite')
  const baseId = await base('policies')
  await add(baseId, 'invoice')
  const query = { baseId, query: 'invoice', mode: 'vector' as const }
  await service.setConfig({ vectorIndex: 'int8' })
  await store.retrievalLane!.prepareVectorIndex!()
  const scan = vi.spyOn(store.retrievalLane!, 'vector')
  send.mockImplementationOnce(async () => {
    await service.setConfig({ vectorIndex: 'exact' })
    return Response.json({ data: [{ embedding: [1, 0] }] })
  })
  expect((await service.search(query)).retrieval?.vector.vectorMode).toBe('exact')
  // A cold int8 request would also report exact but would schedule a rebuild.
  expect(scan.mock.calls[0][3]?.vectorMode).toBe('exact')
  await service.setConfig({ vectorIndex: 'int8' })
  expect((await service.search(query)).retrieval?.vector.vectorMode).toBe('exact')
})

it('stops before a second batch when invocation is disabled', async () => {
  const { service, send, base, add } = await mount('sqlite')
  const id = await base('shared', { embeddingBatchSize: 2 })
  await add(id, 'first')
  send.mockImplementationOnce(async () => {
    await service.setEnabled(false)
    return Response.json({ data: [{ embedding: [1, 0] }, { embedding: [0, 1] }] })
  })
  await expect(service.search({
    baseId: id, query: 'invoice', queries: ['approval', 'payment', 'deadline'],
  }, { invocation: true })).rejects.toThrow(/invocation scope changed/)
  expect(send).toHaveBeenCalledOnce()
  expect(JSON.parse(String(send.mock.calls[0][1]?.body)).input).toEqual(['invoice', 'approval'])
})

it('checks the selection again before each legacy Ollama prompt', async () => {
  const { service, send, base, add } = await mount('sqlite')
  const id = await base('legacy', { embeddingProvider: 'ollama' })
  await add(id, 'policy')
  send.mockResolvedValueOnce(new Response(null, { status: 404 })).mockImplementationOnce(async () => {
    await service.setEnabledBaseIds(null)
    return Response.json({ embedding: [1, 0] })
  })
  await expect(service.search({
    baseId: id, query: 'invoice', queries: ['approval'],
  }, { invocation: true })).rejects.toThrow(/invocation scope changed/)
  expect(send.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual(['/api/embed', '/api/embeddings'])
})

it('keeps manual HTTP retrieval independent of the tool invocation switch', async () => {
  const request = globalThis.fetch
  const { service, send, base, add } = await mount('sqlite')
  const id = await base('manual')
  await add(id, 'policy')
  await service.setEnabled(false)
  await service.setEnabledBaseIds(null)
  const route = knowledgeRoute(service)
  const server = createServer(route.handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing listener')
    const result = await request(`http://127.0.0.1:${address.port}/knowledge/search`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ baseId: id, query: 'invoice', mode: 'vector' }),
    })
    expect(result.status).toBe(200)
    expect(await result.json()).toMatchObject({ value: { hits: [{ docId: 'policy' }] } })
    expect(send).toHaveBeenCalledOnce()
  } finally {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
  }
})

describe.each(['memory', 'sqlite'] as const)('%s query embedding scope', backend => {
  it('checks current selection before the first provider call', async () => {
    const { service, send, base, add } = await mount(backend)
    const id = await base('restricted')
    const other = await base('other')
    await add(id, 'policy')
    await service.setEnabledBaseIds([other])
    await expect(service.search({ query: 'invoice', baseIds: [id, other] }, { invocation: true }))
      .rejects.toThrow(/invocation scope changed/)
    expect(send).not.toHaveBeenCalled()
  })

  it.each(['openai', 'ollama'] as const)('does not retry a revoked %s request', async provider => {
    const { service, send, base, add } = await mount(backend)
    const id = await base('shared', { embeddingProvider: provider })
    await add(id, 'policy')
    send.mockImplementation(async () => {
      await service.setEnabledBaseIds(null)
      throw new Error('temporary network error')
    })
    await expect(service.search({ query: 'invoice', baseId: id }, { invocation: true }))
      .rejects.toThrow(/invocation scope changed/)
    expect(send).toHaveBeenCalledOnce()
  })

  it('reports the actual vector path and counts shared rescoring only once', async () => {
    const { service, base, add, store } = await mount(backend)
    const baseId = await base('terms')
    await add(baseId, 'first')
    await add(baseId, 'second', 'openai:global-model', [0.8, 0.6])
    const query = { baseId, query: 'invoice', mode: 'vector' as const }
    await service.setConfig({ vectorIndex: 'int8' })
    const cold = await service.search(query)
    expect(cold.retrieval?.vector.vectorMode).toBe('exact')
    // Wait on the builder itself, independent of host scheduling speed.
    await store.retrievalLane?.prepareVectorIndex?.()
    const warm = await service.search({ ...query, queries: ['approval', 'valid'] })
    expect(warm.retrieval?.vector).toEqual({
      attempted: true, succeeded: true, returnedCount: 6,
      ...(backend === 'sqlite' ? { vectorMode: 'int8', rescored: 2 } : { vectorMode: 'exact' }),
    })
    const forced = await service.search({ ...query, exactVector: true })
    expect(forced.retrieval?.vector.vectorMode).toBe('exact')
    expect(forced.retrieval?.vector.rescored).toBeUndefined()
    expect(forced.hits.map(hit => hit.docId)).toEqual(warm.hits.map(hit => hit.docId))
  })

  it('does not send single or expanded queries from a disabled base or an empty selection', async () => {
    const { service, send, base, add } = await mount(backend)
    const id = await base('private', { embeddingProvider: 'none' })
    await add(id, 'policy')
    for (const queries of [undefined, ['approval']]) {
      for (const scope of [{ baseId: id }, { baseIds: [id, id, 'deleted'] }, {}]) {
        const args = { query: 'invoice', queries, ...scope }
        const auto = await service.search(args)
        expect(auto.mode).toBe('lexical')
        expect(auto.retrieval?.vector.errorCode).toBeUndefined()
        const explicit = await service.search({ ...args, mode: 'vector' })
        expect(explicit.hits.map(hit => hit.docId)).toEqual(['policy'])
        expect(explicit.retrieval?.vector).toEqual(unavailable)
      }
      for (const baseIds of [[], ['deleted']]) {
        expect((await service.search({ query: 'invoice', queries, baseIds })).hits).toHaveLength(0)
      }
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('shares matching private settings and excludes stale tagged vectors before limiting', async () => {
    const { service, send, base, add } = await mount(backend)
    const a = await base('departments', privateSource)
    const b = await base('payroll', privateSource)
    await add(a, 'current', 'openai:tenant-model', [0.8, 0.6])
    await add(a, 'stale', 'openai:other')
    await add(b, 'legacy', undefined, [0.6, 0.8])
    const single = await service.search({ query: 'invoice', mode: 'vector', baseIds: [a] })
    expect(single.hits.map(hit => hit.docId)).toEqual(['current'])
    expect(single.retrieval?.lexical.attempted).toBe(false)
    const multiple = await service.search({ query: 'invoice', queries: ['approval'], mode: 'vector',
      baseIds: [a, b], filter: { excludeDocIds: ['unrelated'] } }, { deadlineAt: Date.now() + 5000 })
    expect(multiple.hits.map(hit => hit.docId)).toEqual(['current', 'legacy'])
    expect(multiple.retrieval?.vector).toEqual({ attempted: true, succeeded: true, returnedCount: 4 })
    expect(send.mock.calls.map(([, init]) => JSON.parse(String(init?.body)).input)).toEqual(
      backend === 'sqlite' ? [['invoice'], ['invoice', 'approval']] : [['invoice'], ['invoice'], ['approval']],
    )
    for (const [url, options] of send.mock.calls) {
      expect(String(url)).toBe('https://tenant.invalid/embeddings')
      expect(new Headers(options?.headers).get('authorization')).toBe('Bearer tenant-key')
      expect(JSON.parse(String(options?.body)).model).toBe('tenant-model')
    }
  })

  it.each([
    { embeddingProvider: 'none' as const },
    { embeddingProvider: 'ollama' as const },
    { embeddingBaseUrl: 'https://other.invalid' },
    { embeddingApiKey: 'other-key' },
    { embeddingModel: 'other-model' },
  ])('falls back without disclosing the query across different settings %o', async override => {
    const { service, send, base, add } = await mount(backend)
    const a = await base('first')
    const b = await base('second', override)
    await add(a, 'policy')
    await add(b, 'receipts')
    for (const args of [{}, { baseIds: [a, b], mode: 'hybrid' as const, queries: ['approval'] }]) {
      const result = await service.search({ query: 'invoice', ...args })
      expect(result.hits).toHaveLength(2)
      expect(result.mode).toBe('lexical')
      expect(result.retrieval?.vector).toEqual(unavailable)
      expect(result.hits.every(hit => hit.vectorScore === undefined)).toBe(true)
    }
    expect(send).not.toHaveBeenCalled()
  })

  it('ignores a vector returned after credentials change and keeps remote error bodies out of logs', async () => {
    const { service, send, base, add } = await mount(backend)
    const id = await base('private', privateSource)
    await add(id, 'invoice')
    const warn = vi.spyOn(service, 'warn').mockImplementation(() => {})
    send.mockImplementationOnce(async () => {
      await service.renameBase(id, { config: { embeddingApiKey: 'rotated-key' } })
      return Response.json({ data: [{ embedding: [1, 0] }] })
    }).mockResolvedValueOnce(new Response('invoice secret rotated-key', { status: 400 }))
    for (let i = 0; i < 2; i++) {
      const result = await service.search({ query: 'invoice secret', baseIds: [id] })
      expect(result.mode).toBe('lexical')
      expect(result.retrieval?.vector).toEqual(unavailable)
    }
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('HTTP 400'))
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/invoice|secret|rotated-key/)
  })

  it('keeps proactive retrieval lexical even with a remote vector model configured', async () => {
    const { service, send, base, add } = await mount(backend)
    const id = await base('manual', privateSource)
    await add(id, 'timeline')
    const background = await buildAutoRetrieveMessage(service, { id: 'scope-agent', inject: () => {} }, 'invoice approval')
    expect(background).toBeDefined()
    expect(send).not.toHaveBeenCalled()
  })

  it('respects a lexical default and a rerank opt-out even when that base has no top hits', async () => {
    const { service, send, base, add } = await mount(backend)
    await service.setConfig({ rerankBaseUrl: 'https://rerank.invalid', rerankModel: 'remote' })
    const a = await base('shared')
    const b = await base('private', { searchMode: 'lexical', rerankEnabled: false })
    await add(a, 'first')
    await add(a, 'second')
    const result = await service.search({ query: 'invoice', baseIds: [a, b], queries: ['approval'] })
    expect(result.hits).toHaveLength(2)
    expect(result.mode).toBe('lexical')
    expect(result.reranked).toBe(false)
    expect(send).not.toHaveBeenCalled()
  })

  it('keeps mismatched vectors out of hybrid diversity scoring without hiding their text', async () => {
    const { service, base, add } = await mount(backend)
    const id = await base('private', { ...privateSource, mmrDiversity: 0.1 })
    await add(id, 'current-a', 'openai:tenant-model')
    await add(id, 'current-b', 'openai:tenant-model')
    await add(id, 'unrelated-vector', 'openai:other', [0, 1])
    const result = await service.search({ query: 'invoice', baseId: id, mode: 'hybrid' })
    expect(result.hits).toHaveLength(3)
    expect(result.hits.at(-1)?.docId).toBe('unrelated-vector')
    expect(result.hits.at(-1)?.vectorScore).toBeUndefined()
  })

  it('checks the entire requested scope again before reranking after an embedding request', async () => {
    const { service, send, base, add } = await mount(backend)
    await service.setConfig({ rerankBaseUrl: 'https://rerank.invalid', rerankModel: 'remote' })
    const a = await base('shared')
    const b = await base('other')
    await add(a, 'policy')
    await add(a, 'timeline')
    send.mockImplementationOnce(async () => {
      await service.renameBase(b, { config: { rerankEnabled: false } })
      return Response.json({ data: [{ embedding: [1, 0] }] })
    })
    const result = await service.search({ query: 'invoice', baseIds: [a, b] })
    expect(result.hits).toHaveLength(2)
    expect(result.reranked).toBe(false)
    expect(send).toHaveBeenCalledTimes(1)
  })
})
