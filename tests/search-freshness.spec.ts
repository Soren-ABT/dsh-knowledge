import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RetrievalLane } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import type { KnowledgeChunk, KnowledgeDocument, SearchRequest } from '../src/knowledge/types.js'

afterEach(() => { vi.restoreAllMocks() })

// Mirror the WAL reader's behavior: a scan may finish with rows that were
// live when the snapshot started, after the writer has already committed.
async function fixture() {
  const store = new MemoryStore()
  for (const id of ['public', 'private']) {
    await store.putBase({ id, name: id, description: '', createdAt: 1, updatedAt: 1 })
  }
  for (const id of ['a', 'b', 'c']) {
    await store.putDocument({
      id, baseId: 'public', title: 'allowed-' + id, sourceType: 'text',
      chunkCount: 1, charCount: 10, createdAt: 1, updatedAt: 1,
    })
    await store.putChunkBatch([{
      id: 'chunk-' + id, docId: id, baseId: 'public', index: 0, text: 'invoice-' + id, embedding: [1, 0],
    }])
  }
  const effects = {
    duringScan: async () => {},
    duringRerank: async () => {},
  }
  const vector = async () => {
    const hits = store.listChunks('public').map((chunk, i) => ({ ...chunk, score: 1 - i / 10 }))
    await effects.duringScan()
    return { hits, total: hits.length }
  }
  const lane: RetrievalLane = {
    vector,
    async vectorMany(queries) {
      const result = await vector()
      return queries.map(() => result)
    },
    async lexical() { throw new Error('unexpected lexical fallback') },
  }
  Object.assign(store, { retrievalLane: lane })
  let config = resolveConfig(Config({} as Config), {
    embeddingProvider: 'openai', embeddingBaseUrl: 'https://embed.invalid', embeddingModel: 'fixture',
    rerankBaseUrl: 'https://score.invalid', rerankModel: 'test-score', siblingChunks: 1, mmrDiversity: 0,
  })
  const requests: string[][] = []
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const body = JSON.parse(String(init?.body))
    if (String(url).includes('embed.invalid')) {
      return Response.json({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0] })) })
    }
    requests.push(body.documents)
    if (requests.length === 1) await effects.duringRerank()
    return Response.json({ results: Array.from({ length: body.top_n }, (_, index) => ({ index, relevance_score: 1 - index / 10 })) })
  })
  const engine = new KnowledgeSearch(() => store, () => config, () => {})
  const search = (options: Partial<SearchRequest> = {}, skip = false) => engine.search({
    query: 'invoice', mode: 'vector', baseId: 'public', topK: 3, threshold: 0, ...options,
  }, { rerank: skip ? 'skip' : 'configured' })
  const edit = (changes: Partial<KnowledgeDocument>) => store.putDocument({ ...store.getDocument('a')!, ...changes })
  const updateChunk = (changes: Partial<KnowledgeChunk>) => store.putChunks([{ ...store.getChunk('chunk-a')!, ...changes }])
  const rotateKey = () => { config = { ...config, rerankApiKey: 'rotated' } }
  return { store, requests, effects, search, edit, updateChunk, rotateKey }
}

describe('live search evidence', () => {
  it.each([
    ['title exclusion', { titleExcludes: [' HIDDEN '] }, { title: 'hidden-a' }],
    ['title inclusion', { titleIncludes: 'Allowed' }, { title: 'other-a' }],
    ['updated time', { updatedBefore: 2 }, { updatedAt: 3 }],
    ['source type', { sourceTypes: ['text'] }, { sourceType: 'url' }],
  ] as const)('rechecks %s before sending a multi-query rerank, without rescanning the catalog', async (_, filter, change) => {
    const { store, requests, effects, search, edit } = await fixture()
    const list = vi.spyOn(store, 'listDocuments')
    effects.duringScan = () => edit(change)
    const result = await search({ filter, queries: ['receipt'] })
    expect(list).toHaveBeenCalledOnce()
    expect(result.hits.map(hit => hit.docId)).toEqual(['b', 'c'])
    expect(requests).toHaveLength(1)
    expect(requests[0]).toHaveLength(2)
    expect(requests[0].join(' ')).not.toContain('invoice-a')
  })

  it.each(['delete', 'move', 'rebuild', 'same-id update'])('refills a stale first hit after %s during a scan', async action => {
    const { store, effects, search, edit, updateChunk } = await fixture()
    effects.duringScan = async () => {
      if (action === 'delete') await store.deleteDocument('a')
      if (action === 'move') await edit({ baseId: 'private' })
      if (action === 'rebuild') await updateChunk({ id: 'replaced' })
      if (action === 'same-id update') await updateChunk({ text: 'new generation' })
    }
    const result = await search({ topK: 1, groupByDocument: true }, true)
    expect(result.hits.map(hit => hit.docId)).toEqual(['b'])
  })

  it('uses a single context read and only looks up the selected document for a stable unreranked query', async () => {
    const { store, search } = await fixture()
    const ranges = vi.spyOn(store, 'listChunksByIndexRanges')
    const doc = vi.spyOn(store, 'getDocument')
    expect((await search({ topK: 1 }, true)).hits[0].documentTitle).toBe('allowed-a')
    expect(ranges).toHaveBeenCalledOnce()
    expect(doc).toHaveBeenCalledOnce()
  })

  it('applies the live filter after reranking and falls back when a truncated response loses its only winner', async () => {
    const { effects, search, edit } = await fixture()
    effects.duringRerank = () => edit({ title: 'hidden' })
    const result = await search({ topK: 1, filter: { titleExcludes: ['hidden'] } })
    expect(result.hits.map(hit => hit.docId)).toEqual(['b'])
    expect(result.reranked).toBe(false)
    expect(result.scoreKind).toBe('vector_similarity')
    expect(result.rerank?.status).toBe('degraded')
  })

  it.each(['delete', 'move', 'rebuild', 'rename', 'neighbour', 'credentials'])('blocks stale HTTP retries after %s', async action => {
    const { store, effects, requests, search, edit, updateChunk, rotateKey } = await fixture()
    effects.duringRerank = async () => {
      if (action === 'delete') await store.deleteDocument('a')
      if (action === 'move') await edit({ baseId: 'private' })
      if (action === 'rebuild') await updateChunk({ id: 'replaced' })
      if (action === 'rename') await edit({ title: 'different' })
      if (action === 'neighbour') await store.putChunkBatch([{ ...store.getChunk('chunk-a')!, id: 'near', text: 'new neighbour', index: 1 }])
      if (action === 'credentials') rotateKey()
      throw new Error('temporary transport failure')
    }
    const result = await search()
    expect(requests).toHaveLength(1)
    expect(result.rerank?.status).toBe('degraded')
    if (['delete', 'move', 'rebuild'].includes(action)) expect(result.hits.map(hit => hit.docId)).toEqual(['b', 'c'])
    if (action === 'rename') expect(result.hits[0].documentTitle).toBe('different')
  })

  it('retains the transport retry when provider authorization and all evidence are still current', async () => {
    const { effects, requests, search } = await fixture()
    effects.duringRerank = async () => { throw new Error('temporary transport failure') }
    const result = await search()
    expect(requests).toHaveLength(2)
    expect(requests[1]).toEqual(requests[0])
    expect(result.reranked).toBe(true)
  })

  it('does not invoke the provider after two stale candidates leave only one live document', async () => {
    const { effects, requests, store, search } = await fixture()
    effects.duringScan = () => store.deleteDocuments(['a', 'b'])
    const result = await search()
    expect(result.hits.map(hit => hit.docId)).toEqual(['c'])
    expect(result.rerank).toMatchObject({ attempted: false, candidateCount: 1, status: 'not_needed' })
    expect(requests).toHaveLength(0)
  })
})
