import { expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { estimateContextTokens } from '../src/knowledge/context-protocol.js'
import type { KnowledgeService } from '../src/knowledge/index.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import type { SearchHit, SearchRequest, SearchResult } from '../src/knowledge/types.js'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/auto-retrieve.js'

const rerank = vi.hoisted(() => vi.fn())
const embed = vi.hoisted(() => vi.fn())
vi.mock('../src/knowledge/rerank.js', async original => ({
  ...await original<typeof import('../src/knowledge/rerank.js')>(), rerankCandidates: rerank,
}))
vi.mock('../src/knowledge/embed.js', async original => ({
  ...await original<typeof import('../src/knowledge/embed.js')>(), embedWarmLocal: embed,
}))

const query = 'fog evacuation protocol'
const answer = 'Evacuation during dense fog begins at the observatory.'
function hit(text = answer, fields: Partial<SearchHit> = {}): SearchHit {
  return {
    text, baseId: 'north', docId: crypto.randomUUID(), chunkId: crypto.randomUUID(), index: 0,
    score: 0.96, documentTitle: 'Handbook', ...fields,
  }
}

function hybrid(hits: SearchHit[]): SearchResult {
  return {
    query, mode: 'hybrid', scoreKind: 'rrf', elapsedMs: 0, total: hits.length, hits, reranked: false,
    retrieval: {
      requestedMode: 'hybrid', effectiveMode: 'hybrid',
      lexical: { attempted: true, succeeded: true, returnedCount: hits.filter(h => h.lexicalScore !== undefined).length },
      vector: { attempted: true, succeeded: true, returnedCount: hits.filter(h => h.vectorScore !== undefined).length },
    },
  }
}

function setup(hits: SearchHit[], lexicalHits: SearchHit[] = []) {
  const config = {
    autoRetrieve: true, autoRetrieveWeight: 3, searchMode: 'hybrid', embeddingProvider: 'local',
    embeddingModel: 'local-test', embeddingBaseUrl: '', embeddingApiKey: '', similarityThreshold: 0,
    rerankModel: '', rerankBaseUrl: '', rerankApiKey: '',
  }
  const north = { ...config }
  const south = { ...config }
  const status = { status: 'ready', runtimeState: 'loaded', model: config.embeddingModel }
  const probe = vi.fn(async () => status)
  const all = [{ id: 'north', name: 'Polar' }, { id: 'south', name: 'Coastal' }]
  const scope = { all, enabled: [...all] }
  const lexical: SearchResult = {
    query, mode: 'lexical', scoreKind: 'lexical_relevance', elapsedMs: 0,
    total: lexicalHits.length, hits: lexicalHits, reranked: false,
  }
  const search = vi.fn(async (request: SearchRequest, _execution: unknown) =>
    request.mode === 'hybrid' ? hybrid(hits) : lexical)
  const settings = vi.fn<KnowledgeService['rerankSettings']>(() => ({
    model: 'remote', baseUrl: 'https://example.invalid', apiKey: '',
  }))
  const service = {
    isEnabled: () => true, getConfig: () => config, getConfigFor: (id: string) => id === 'north' ? north : south,
    resolveInvocationScope: () => scope, getLocalModelStatus: probe, search, warn: vi.fn(), rerankSettings: settings,
  } as unknown as KnowledgeService
  const agent = { id: crypto.randomUUID(), inject() {} }
  const ask = (text = query, signal?: AbortSignal) => buildAutoRetrieveMessage(service, agent, text, signal)
  const read = async (text = query) => (await ask(text))?.message.content[0].text ?? ''
  return { config, north, south, scope, status, probe, search, settings, ask, read, service }
}

function residentSetup() {
  const a = hit(answer, { lexicalScore: 0.9 })
  const b = hit('Fog evacuation begins after the siren sounds.', { baseId: 'south', vectorScore: 0.91 })
  const weak = hit('Fog evacuation was held in the valley.', { vectorScore: 0.2 })
  const ctx = setup([a, b, weak])
  const score = vi.fn<KnowledgeService['scoreAutoEvidence']>(async () => [0.01, 0.92])
  ctx.service.scoreAutoEvidence = score
  ctx.config.rerankModel = ctx.north.rerankModel = ctx.south.rerankModel = 'local:Xenova/bge-reranker-base'
  return { ...ctx, a, b, weak, score }
}

it('requires an actual visible contact value even when the title contains a matching address', async () => {
  const title = '森林站值班邮箱 station@example.org'
  const request = '森林站值班邮箱是什么？'
  const missing = hit('森林站值班人员负责周末安全检查。', { documentTitle: title, lexicalScore: 0.96 })
  expect(await setup([missing]).read(request)).toBe('')
  const present = hit('森林站值班邮箱为 office@example.org。', { documentTitle: title, lexicalScore: 0.96 })
  expect(await setup([present]).read(request)).toContain('office@example.org')
})

it('checks eligible visible evidence with the resident local cross-encoder and admits only supported sources', async () => {
  const { read, score, settings, a, b, weak } = residentSetup()
  const result = await read()
  expect(score.mock.calls[0][1].map(item => item.hit.chunkId)).toEqual([a.chunkId, b.chunkId])
  expect(result).not.toContain(a.chunkId)
  expect(result).not.toContain(weak.chunkId)
  expect(result).toContain(b.chunkId)
  expect(settings).not.toHaveBeenCalled()
})

it('does not infer with mixed reranker settings or reuse a stale decision after a configuration change', async () => {
  const { south, read, score } = residentSetup()
  south.rerankModel = 'other'
  expect(await read()).toContain(answer)
  expect(score).not.toHaveBeenCalled()
  south.rerankModel = 'local:Xenova/bge-reranker-base'
  score.mockImplementationOnce(async () => { south.rerankModel = 'other'; return [0.9, 0.9] })
  expect(await read()).toBe('')
})

it('distinguishes an unavailable cross-encoder from stale evidence or a negative decision', async () => {
  const { read, score } = residentSetup()
  score.mockResolvedValueOnce(undefined).mockResolvedValueOnce(null).mockResolvedValueOnce([0.01, 0.1])
  expect(await read()).toContain(answer)
  expect(await read()).toBe('')
  expect(await read()).toBe('')
})

it('borrows only the resident model, preserves distinct citations and keeps both lanes off remote rerank', async () => {
  const main = hit(answer, { vectorScore: 0.85 })
  const extra = hit('Fog evacuation begins after the siren sounds.', { baseId: 'south', lexicalScore: 0.7 })
  const { search, settings, ask } = setup([main, extra])
  rerank.mockClear()
  const result = await ask()
  expect(search).toHaveBeenCalledWith(expect.objectContaining({ mode: 'hybrid', baseIds: ['north', 'south'] }),
    expect.objectContaining({ invocation: true, warmLocalModel: 'local-test', rerank: 'skip', deadlineAt: expect.any(Number) }))
  expect(settings).not.toHaveBeenCalled()
  expect(rerank).not.toHaveBeenCalled()
  const text = result!.message.content[0].text
  for (const source of [main, extra]) expect(text).toContain(source.chunkId)
  expect(estimateContextTokens(text)).toBeLessThanOrEqual(640)
  result!.commit()
  expect(await ask()).toBeUndefined()
})

it.each([
  ['global auto mode', 'config', 'searchMode', 'auto'],
  ['global vector mode', 'config', 'searchMode', 'vector'],
  ['global remote model', 'config', 'embeddingProvider', 'openai'],
  ['base auto mode', 'south', 'searchMode', 'auto'],
  ['base lexical mode', 'south', 'searchMode', 'lexical'],
  ['base remote provider', 'south', 'embeddingProvider', 'openai'],
  ['different model', 'south', 'embeddingModel', 'other'],
  ['different endpoint', 'south', 'embeddingBaseUrl', 'other'],
  ['different credentials', 'south', 'embeddingApiKey', 'other'],
  ['empty model', 'config', 'embeddingModel', ' '],
  ['on disk only', 'status', 'runtimeState', 'unloaded'],
  ['loading', 'status', 'runtimeState', 'loading'],
  ['probe model mismatch', 'status', 'model', 'other'],
  ['model error', 'status', 'status', 'error'],
] as const)('keeps the lexical request on %s', async (_, target, field, value) => {
  const service = setup([], [hit()])
  Object.assign(service[target], { [field]: value })
  expect(await service.read()).toContain(answer)
  expect(service.search).toHaveBeenCalledOnce()
  expect(service.search.mock.calls[0][0].mode).toBe('lexical')
  expect(service.search.mock.calls[0][1]).not.toHaveProperty('warmLocalModel')
  if (target !== 'status') expect(service.probe).not.toHaveBeenCalled()
})

it('scopes the readiness check and search to the explicitly named eligible base', async () => {
  const { south, search, read } = setup([hit(answer, { vectorScore: 0.82 })])
  south.embeddingProvider = 'openai'
  expect(await read('Polar fog evacuation protocol')).toContain(answer)
  expect(search.mock.calls[0][0]).toMatchObject({ baseId: 'north', mode: 'hybrid' })
  expect(search.mock.calls[0][0]).not.toHaveProperty('baseIds')
})

it('rechecks access after the probe, and drops replies after a model or permission change', async () => {
  const first = setup([hit()], [hit()])
  first.probe.mockImplementationOnce(async () => {
    first.scope.enabled.pop()
    return first.status
  })
  expect(await first.read()).toBe('')
  expect(first.search).not.toHaveBeenCalled()
  const second = setup([])
  second.search.mockImplementationOnce(async () => {
    second.north.embeddingModel = 'changed'
    return hybrid([hit(answer, { vectorScore: 0.9 })])
  })
  expect(await second.read()).toBe('')
  const third = setup([], [hit()])
  third.search.mockImplementationOnce(async () => {
    third.south.autoRetrieve = false
    throw new Error('revoked')
  })
  expect(await third.read()).toBe('')
  expect(third.search).toHaveBeenCalledOnce()
})

it('cancels a pending model probe without running either search', async () => {
  const { probe, search, ask } = setup([], [hit()])
  probe.mockImplementationOnce(() => new Promise(() => {}))
  const abort = new AbortController()
  const result = ask(query, abort.signal)
  abort.abort()
  expect(await result).toBeUndefined()
  expect(search).not.toHaveBeenCalled()
})

it('preserves the budget and local-only boundary on a model eviction', async () => {
  const { search, read, settings } = setup([], [hit(), hit('Fog evacuation protocol includes a roll call.')])
  search.mockRejectedValueOnce(new Error('worker no longer resident'))
  expect(await read()).toContain(answer)
  expect(search.mock.calls.map(([request]) => request.mode)).toEqual(['hybrid', 'lexical'])
  expect(search.mock.calls[0][1]).toMatchObject(search.mock.calls[1][1] as object)
  expect(settings).not.toHaveBeenCalled()
})

it('applies the lexical lead and group tests to lexical scores independently of fusion', async () => {
  const weak = hit('Fog evacuation: weak neighbour.', { score: 1, lexicalScore: 0.1, vectorScore: 0.15 })
  const winner = hit(answer, { score: 0.41, lexicalScore: 0.8 })
  const { read } = setup([weak, winner])
  expect(await read()).toContain(answer)
  expect(await read()).not.toContain('weak neighbour')
  expect(await setup([hit(answer, { lexicalScore: 0.2 }), hit(answer, { lexicalScore: 0.19 })]).read()).toBe('')
})

it('rejects high ranks without raw scores, valid diagnostics and independent visible support', async () => {
  for (const fields of [
    {}, { vectorScore: 0.23 }, { vectorScore: NaN }, { vectorScore: Infinity }, { vectorScore: 1.1 },
    { lexicalScore: NaN }, { lexicalScore: 0.04 },
    { vectorScore: 0.9, text: 'Evacuation during the heatwave.', documentTitle: query },
    { vectorScore: 0.9, text: 'Defogger and evacuationist training.' },
  ]) {
    const service = setup([hit(answer, fields)])
    expect(await service.read()).toBe('')
    expect(service.search.mock.calls[0][0].mode).toBe('hybrid')
  }
  const { search, read } = setup([])
  search.mockResolvedValueOnce({ ...hybrid([hit(answer, { vectorScore: 0.99 })]), retrieval: undefined })
  expect(await read()).toBe('')
})

it('does not let a foreign lane reach a remote reranker, even with a lexical mode label', async () => {
  const { search, config, read, settings } = setup([])
  config.searchMode = 'lexical'
  const hits = [hit(answer, { vectorScore: 0.97 }), hit('Evacuation in fog.', { vectorScore: 0.95 })]
  search.mockResolvedValueOnce({ ...hybrid(hits), mode: 'lexical', retrieval: undefined, scoreKind: 'lexical_relevance' })
  expect(await read()).toBe('')
  expect(settings).not.toHaveBeenCalled()
})

it('checks quoted subjects and conflicting periods in the rendered semantic anchor', async () => {
  const other = '冬季松柏计划展厅每日开放时间为十点。'
  const summer = '夏季花石计划展厅每日开放时间为九点。'
  const good = '冬季花石计划展厅每日开放时间为八点。'
  const { read } = setup([other, summer, good].map(text => hit(text, { vectorScore: 0.93 })))
  const text = await read('冬季“花石计划”展厅开放时间是几点？')
  expect(text).toContain(good)
  expect(text).not.toContain(other)
  expect(text).not.toContain(summer)
})

it('does not allow an ambiguous named list to override library weights, remaining budget or group scores', async () => {
  const first = hit('云杉保留期较短。')
  const second = hit('云杉保留期补充说明。')
  const low = hit('海棠保留期较长。', { score: 0.12 })
  const question = '比较云杉和海棠的保留期'
  const { read, settings, config, north } = setup([], [first, second, low])
  config.searchMode = 'lexical'
  settings.mockReturnValue(undefined)
  const text = await read(question)
  expect(text).toContain(first.chunkId)
  expect(text).toContain(second.chunkId)
  expect(text).not.toContain(low.chunkId)
  north.autoRetrieveWeight = 1
  expect(await read(question)).not.toContain(second.chunkId)
})

it('checks both similarity settings and the distance to the strongest supported candidate', async () => {
  const strong = hit(answer, { vectorScore: 0.94 })
  const weak = hit('Fog evacuation: another building.', { vectorScore: 0.68 })
  const text = await setup([strong, weak]).read()
  expect(text).toContain(answer)
  expect(text).not.toContain('another building')
  for (const target of ['north', 'config'] as const) {
    const service = setup([weak])
    service[target].similarityThreshold = 0.8
    expect(await service.read()).toBe('')
  }
})

it('retains quantity, identifier and scope checks for vector-only candidates', async () => {
  const cases = [
    ['牵引绳长度是多少米？', '牵引绳长度为 25 米。', '牵引绳质保 2 个月。'],
    ['设备 EQ-753 如何复位？', '按住 EQ-753 的复位按钮。', '按住 EQ-753B 的复位按钮。'],
  ]
  for (const [question, positive, negative] of cases) {
    const { read } = setup([
      hit(negative, { vectorScore: 0.98 }), hit(positive, { vectorScore: 0.94 }),
      hit(positive + ' unavailable', { vectorScore: 1, baseId: 'other' }),
    ])
    const text = await read(question)
    expect(text).toContain(positive)
    expect(text).not.toContain(negative)
    expect(text).not.toContain('unavailable')
  }
})

it.each([
  ['比较云杉和海棠的留存策略', '云杉', '海棠'],
  ['Compare cedar and juniper', 'cedar', 'juniper'],
  ['“暖风计划”与“光塔计划”的差异', '暖风计划', '光塔计划'],
])('reserves a seat for a lower-ranked named comparison subject in %s', async (question, a, b) => {
  const hits = [hit(a + ' 留存策略 A'), hit(a + ' 留存策略 B'), hit(a + ' 留存策略 C'), hit(b + ' 留存策略 D', { score: 0.76 })]
  const { config, north, settings, read } = setup([], hits)
  config.searchMode = 'lexical'
  north.autoRetrieveWeight = 2
  settings.mockReturnValue(undefined)
  const text = await read(question)
  expect(text).toContain(hits[0].chunkId)
  expect(text).toContain(hits[3].chunkId)
  expect(text).not.toContain(hits[1].chunkId)
})

it('covers three distinct names without filling seats with the shared predicate', async () => {
  const hits = ['high availability', 'cedar', 'cedar prime', 'juniper', 'alder']
    .map(name => hit(name + ' retention policy.'))
  const { config, settings, read } = setup([], hits)
  config.searchMode = 'lexical'
  settings.mockReturnValue(undefined)
  const text = await read('Compare cedar, juniper, and alder for retention policy')
  for (const i of [1, 3, 4]) expect(text).toContain(hits[i].chunkId)
  const pair = await read('Compare cedar and alder for retention policy')
  expect(pair).not.toContain('high availability')
})

it('recovers a paraphrase from a real SQLite hybrid pool whose common terms have negligible BM25', async () => {
  const db = new ChunkDatabase(':memory:')
  onTestFinished(() => db.close())
  const store = new MemoryStore()
  const base = { id: 'north', name: 'Polar', description: '', createdAt: 1, updatedAt: 1 }
  await store.putBase(base)
  const chunks = [answer, 'Fog affects visibility. The evacuation map is in storage.'].map((text, i) => ({
    id: 'chunk-' + i, docId: 'doc-' + i, baseId: base.id, text, index: 0,
    embeddingModel: 'local:local-test', embedding: i ? [0, 1] : [1, 0],
  }))
  for (const chunk of chunks) {
    await store.putDocument({
      id: chunk.docId, baseId: base.id, title: chunk.docId, sourceType: 'text',
      chunkCount: 1, charCount: chunk.text.length, createdAt: 1, updatedAt: 1,
    })
  }
  await store.putChunkBatch(chunks)
  db.putChunkBatch(chunks)
  Object.assign(store, { retrievalLane: db })
  const config = resolveConfig(Config({} as Config), {
    autoRetrieve: true, searchMode: 'hybrid', embeddingProvider: 'local', embeddingModel: 'local-test',
    siblingChunks: 0, mmrDiversity: 0, autoRetrieveWeight: 3,
  })
  const engine = new KnowledgeSearch(() => store, () => config, vi.fn())
  const status = { status: 'ready', model: config.embeddingModel, runtimeState: 'unloaded' }
  const service = {
    isEnabled: () => true, getConfig: () => config, getConfigFor: () => config,
    resolveInvocationScope: () => ({ all: [base], enabled: [base] }), getLocalModelStatus: async () => status,
    search: engine.search.bind(engine), warn: vi.fn(), rerankSettings: () => undefined,
  } as unknown as KnowledgeService
  const ask = () => buildAutoRetrieveMessage(service, { id: crypto.randomUUID(), inject() {} }, query)
  embed.mockClear()
  expect(await ask()).toBeUndefined()
  expect(embed).not.toHaveBeenCalled()
  status.runtimeState = 'loaded'
  embed.mockResolvedValueOnce([[1, 0]])
  const evidence = (await ask())?.message.content[0].text
  expect(embed).toHaveBeenCalledOnce()
  expect(evidence).toContain(answer)
  expect(evidence).not.toContain('in storage')
  embed.mockResolvedValueOnce([[-1, 0]])
  expect(await ask()).toBeUndefined()
})
