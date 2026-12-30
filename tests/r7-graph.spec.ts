import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import * as inference from '../src/knowledge/graph-inference.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import { strongestSources } from '../src/knowledge/source-neighbors.js'
import { sourceEligible, sourceLibrary, snapshotCurrent, waitForSource } from '../src/knowledge/source-library.js'
import { TitleIndex, terms } from '../src/knowledge/title-index.js'
import type { KnowledgeChunk, KnowledgeDocument, SearchRequest } from '../src/knowledge/types.js'

const live: ChunkDatabase[] = []
beforeEach(() => {
  vi.stubEnv('DSH_KNOWLEDGE_GRAPH_DIR', undefined)
})
afterEach(() => {
  for (const sql of live.splice(0)) sql.close()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

const documents = [
  ['Green Lake', 'The Green Lake conservation project was set up by Celina Vane.'],
  ['Celina Vane', 'Celina Vane was born in Amber Ridge. Her mother was a schoolteacher.'],
  ['Amber Ridge', 'Amber Ridge lies in the Southgrove region.'],
  ['Orange Peel', 'Spiced marmalade uses citrus.'],
  ['Lunar Lander', 'Astronauts jumped across craters.'],
  ['Lacquerwork', 'Gilded bowls feature elaborate ornament.'],
  ['Tin Can', 'The seams are rolled.'],
  ['Lilacs', 'A shrub has purple flowers.'],
]
const query = 'Where was the founder of the Green Lake conservation project born?'
const request: SearchRequest = {
  baseId: 'b',
  query,
  mode: 'lexical',
  topK: 5,
  groupByDocument: true,
  adaptive: true,
  multiHop: true,
}

async function fixture(count = 8, memory = false) {
  const store = new MemoryStore()
  const sql = new ChunkDatabase(':memory:', null)
  live.push(sql)
  const config = resolveConfig(Config({} as Config), {
    searchMode: 'lexical',
    embeddingProvider: 'none',
    rerankModel: '',
    similarityThreshold: 0,
    siblingChunks: 0,
    mmrDiversity: 0,
  })
  for (const id of ['b', 'other'])
    await store.putBase({ id, name: id, description: '', createdAt: 1, updatedAt: 1 })
  const docs: KnowledgeDocument[] = []
  const chunks: KnowledgeChunk[] = []
  for (let i = 0; i <= count; i++) {
    const baseId = i === count ? 'other' : 'b'
    const [title, text] =
      baseId !== 'b'
        ? ['Green Lake conservation project', 'This private record mentions Celina Vane.']
        : (documents[i] ?? ['Appendix ' + i, 'Catalog entry number ' + i])
    const docId = 'record-' + i
    docs.push({
      id: docId,
      baseId,
      title,
      sourceType: 'text',
      chunkCount: 1,
      charCount: text.length,
      createdAt: 1,
    })
    await store.putDocument(docs[i])
    chunks.push({ id: 'fragment-' + i, docId, baseId, text, context: title, index: 0 })
  }
  if (memory) await store.putChunkBatch(chunks)
  else {
    sql.putChunkBatch(chunks)
    await sql.prepareWordIndex()
    Object.assign(store, {
      retrievalLane: sql,
      listChunksByIndexRanges: sql.listChunksByIndexRanges.bind(sql),
      listChunks: sql.listChunks.bind(sql),
    })
  }
  const service = new KnowledgeSearch(
    () => store,
    () => config,
    () => {},
  )
  const read = (signal?: AbortSignal) => sourceLibrary(store, 'b', () => {}, signal)
  return { store, sql, chunks, docs, service, read }
}

describe('local title and body index', () => {
  it('keeps stable tie order for a bounded shortlist with prior and newly selected sources', () => {
    const scores = new Map(Array.from({ length: 1029 }, (_, i) => [String(i), ((i * 731) % 31) - 16] as const))
    const prior = new Set(['0', '56', '72', '88'])
    const chosen = new Set(['3', '41', '29'])
    const expected = Array.from(scores)
      .filter(([id]) => !prior.has(id) && !chosen.has(id))
      .sort((a, b) => b[1] - a[1])
      .map(([id]) => id)
    for (const k of [0, 1, 2, 12, 52, 120, 2048]) {
      expect(strongestSources(scores, k, prior, chosen)).toEqual(expected.slice(0, k))
    }
  })
  it('resolves complete title spans and preserves ambiguous aliases without substring matches', () => {
    const t = new TitleIndex([
      { id: 'a', title: 'The White Rocks (film)' },
      { id: 'b', title: 'White Rocks (river)' },
      { id: 'c', title: 'Rock' },
    ])
    expect([...t.mentions(terms('White Rocks')).keys()].sort()).toEqual(['a', 'b'])
    expect(t.mentions(terms('Rockwell'))).toHaveLength(0)
    expect(t.mentions(terms('The White Rocks (film)')).get('a')?.exact).toBe(true)
  })
  it('retains no second catalog, takes no vectors and caches only the permitted base', async () => {
    const { read, store } = await fixture(220)
    const ranges = vi.spyOn(store, 'listChunksByIndexRanges')
    const first = await read()
    expect(first?.index.titles.size).toBe(220)
    expect(first?.index.titles.has('record-220')).toBe(false)
    expect(await read()).toBe(first)
    expect(ranges).toHaveBeenCalledTimes(3)
    for (const [items, embeddings] of ranges.mock.calls) {
      expect(embeddings).toBe(false)
      expect(items.length).toBeLessThanOrEqual(96)
      expect(items.every((v) => v.fromIdx === 0 && v.toIdx === 0 && v.docId !== 'record-220')).toBe(true)
    }
    await store.putDocument({ ...store.getDocument('record-220')!, title: 'Private rename' })
    expect(await read()).toBe(first)
  })
  it('coalesces a cold read and allows an independent waiter to cancel', async () => {
    const { read, store } = await fixture(205)
    const ranges = vi.spyOn(store, 'listChunksByIndexRanges')
    const stop = new AbortController()
    const owner = read()
    const waiting = read(stop.signal)
    const sibling = read()
    stop.abort()
    await expect(waiting).rejects.toThrow()
    const result = await owner
    expect(result).toBeDefined()
    expect(await sibling).toBe(result)
    expect(ranges).toHaveBeenCalledTimes(3)
  })
  it('lets the next waiter continue if the builder is cancelled', async () => {
    const { read } = await fixture(120)
    const stop = new AbortController()
    const owner = read(stop.signal)
    const other = read()
    stop.abort()
    await expect(owner).rejects.toThrow()
    expect((await other)?.index.titles.size).toBe(120)
  })
  it('cancels an invocation while the shared model is still loading', async () => {
    const { service } = await fixture()
    const stop = new AbortController()
    const error = new Error('Cancelled during model load')
    let start!: () => void
    let fail!: (reason: Error) => void
    const entered = new Promise<void>((resolve) => {
      start = resolve
    })
    const pending = new Promise<inference.GraphNetwork>((_, reject) => {
      fail = reject
    })
    vi.stubEnv('DSH_KNOWLEDGE_GRAPH_DIR', process.cwd())
    vi.spyOn(inference, 'graphNetwork').mockImplementation(() => {
      start()
      return pending
    })
    const loading = service.search(request, { signal: stop.signal })
    await entered
    stop.abort(error)
    try {
      await expect(loading).rejects.toBe(error)
    } finally {
      fail(new Error('Late model error'))
    }
    const response = await service.search(request)
    expect(response.graphRanked).toBe(true)
    expect(response.graphReader).toBe(false)
  })
  it('keeps other model waiters live and removes abort listeners on every exit', async () => {
    let ready!: (value: number) => void
    const shared = new Promise<number>((resolve) => {
      ready = resolve
    })
    const stop = new AbortController()
    const live = new AbortController()
    const cancelled = vi.spyOn(stop.signal, 'removeEventListener')
    const remaining = vi.spyOn(live.signal, 'removeEventListener')
    const first = waitForSource(shared, stop.signal)
    const second = waitForSource(shared, live.signal)
    stop.abort('cancel')
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    expect(cancelled).toHaveBeenCalledTimes(1)
    ready(7)
    await expect(second).resolves.toBe(7)
    expect(remaining).toHaveBeenCalledTimes(1)
    await expect(waitForSource(shared, stop.signal)).rejects.toMatchObject({ name: 'AbortError' })
    await expect(waitForSource(Promise.reject(new Error('Load error')), live.signal)).rejects.toThrow('Load error')
    expect(remaining).toHaveBeenCalledTimes(2)
  })
  it('abandons a cold read if the corpus or invocation changes across a yield', async () => {
    const { read, sql, chunks, store } = await fixture(118)
    const loading = read()
    sql.putChunkBatch([{ ...chunks[1], text: 'Replacement body with zephyrs.' }])
    expect(await loading).toBeUndefined()
    let allowed = true
    const revoked = sourceLibrary(store, 'b', () => {
      if (!allowed) throw Error('Revoked')
    })
    allowed = false
    await expect(revoked).rejects.toThrow('Revoked')
    const fresh = await read()
    expect(fresh?.index.content.retrieve(terms('zephyrs')).has(chunks[1].docId)).toBe(true)
  })
  it('separately invalidates same-ID content and renamed or removed metadata', async () => {
    const { read, sql, chunks, docs, store } = await fixture(12)
    const before = (await read())!
    const k = terms('schoolteacher')[0].key
    expect(before.index.content.df(k)).toBe(1)
    sql.putChunkBatch([{ ...chunks[1], text: 'Clouds.' }])
    expect(snapshotCurrent(store, before)).toBe(false)
    const replaced = (await read())!
    expect(replaced.index.content.df(k)).toBe(0)
    await store.putDocument({ ...docs[1], title: 'Celia' })
    expect(snapshotCurrent(store, replaced)).toBe(false)
    const renamed = (await read())!
    expect(renamed.index.titles.get(docs[1].id)?.original).toBe('Celia')
    await store.deleteDocument(docs[1].id)
    expect(snapshotCurrent(store, renamed)).toBe(false)
    expect((await read())?.index.titles.has(docs[1].id)).toBe(false)
  })
  it('reuses a complete neural ranking across page sizes but retires it on content changes', async () => {
    const { service, sql, chunks } = await fixture()
    vi.stubEnv('DSH_KNOWLEDGE_GRAPH_DIR', process.cwd())
    vi.stubEnv('DSH_KNOWLEDGE_GRAPH_MODE', 'reader')
    const read = vi.fn<inference.GraphNetwork['read']>(async (jobs) =>
      jobs.map(() => ({ relevance: 1, bridge: 0, final: 1 })),
    )
    const net: inference.GraphNetwork = {
      read,
      tokens: () => [3014],
      score: async (jobs) => jobs.map(() => 1),
    }
    vi.spyOn(inference, 'graphNetwork').mockResolvedValue(net)
    const first = await service.search(request, { invocation: true })
    expect(first.graphReader).toBe(true)
    const calls = read.mock.calls.length
    expect(calls).toBeGreaterThan(0)
    const second = await service.search({ ...request, topK: 2 }, { invocation: true })
    expect(second.graphReader).toBe(true)
    expect(second.hits).toEqual(first.hits.slice(0, 2))
    expect(read).toHaveBeenCalledTimes(calls)
    const change = 'Celina Vane was born in Silver Valley instead.'
    sql.putChunkBatch([{ ...chunks[1], text: change }])
    const third = await service.search(request, { invocation: true })
    expect(third.graphReader).toBe(true)
    expect(read.mock.calls.length).toBeGreaterThan(calls)
    expect(third.hits.find((h) => h.docId === 'record-1')?.text).toBe(change)
    expect(third.hits.every((h) => h.baseId === 'b')).toBe(true)
  })
  it('never caches a memory store without a chunk revision', async () => {
    const { read, store, chunks } = await fixture(8, true)
    const first = await read()
    expect(first).toBeDefined()
    await store.putChunkBatch([{ ...chunks[0], text: 'Kingfisher.' }])
    const second = await read()
    expect(second).not.toBe(first)
    expect(second?.index.content.retrieve(terms('Kingfisher')).has('record-0')).toBe(true)
    const large = await fixture(25, true)
    expect(sourceEligible(large.store, 'b')).toBe(false)
    expect(await large.read()).toBeUndefined()
  })
  it.each(['…?!', '', 'Green Lake ' + 'x'.repeat(260)])(
    'still searches source bodies with an unusable title %s',
    async (title) => {
      const { read, store, docs, service } = await fixture()
      await store.putDocument({ ...docs[1], title })
      const snapshot = await read()
      expect(snapshot?.index.titles.size).toBe(8)
      expect(snapshot?.index.titles.get(docs[1].id)).toMatchObject({ original: title, terms: [], occurrences: 1 })
      const result = await service.search(request)
      expect(result.graphRanked).toBe(true)
      expect(result.hits.every((h) => Number.isFinite(h.score))).toBe(true)
      expect(result.hits.find((h) => h.docId === docs[1].id)?.documentTitle).toBe(title)
    },
  )
  it('declines incomplete, oversized, multi-chunk or missing sources', async () => {
    const { read, store, docs, chunks, sql } = await fixture()
    for (const change of [{ incomplete: true }, { title: 'x'.repeat(4097) }, { chunkCount: 2 }]) {
      await store.putDocument({ ...docs[2], ...change })
      expect(await read()).toBeUndefined()
    }
    await store.putDocument(docs[2])
    sql.putChunkBatch([{ ...chunks[2], text: 'x'.repeat(32_769) }])
    expect(await read()).toBeUndefined()
    sql.putChunkBatch([{ ...chunks[2], baseId: 'other' }])
    expect(await read()).toBeUndefined()
  })
})

describe('graph search contract', () => {
  it('falls back locally for a missing or relative reader without changing the source list', async () => {
    const { service } = await fixture()
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Unexpected network call'))
    const prior = await service.search(request)
    expect(prior.graphReader).toBeUndefined()
    for (const setting of ['models/local', 'https://fixture.invalid/graph', process.cwd()]) {
      vi.stubEnv('DSH_KNOWLEDGE_GRAPH_DIR', setting)
      const result = await service.search(request)
      expect(result.graphReader).toBe(false)
      expect(result.hits).toEqual(prior.hits)
    }
    vi.stubEnv('DSH_KNOWLEDGE_GRAPH_MODE', 'contextual')
    const unavailable = await service.search(request)
    expect(unavailable).toMatchObject({ graphReader: false, graphContextual: false })
    expect(unavailable.hits).toEqual(prior.hits)
    expect(fetch).not.toHaveBeenCalled()
  })
  it('keeps live lexical components and suppresses unrelated padding and cross-base hits', async () => {
    const { service } = await fixture()
    const result = await service.search(request, { invocation: true })
    expect(result).toMatchObject({
      mode: 'lexical',
      graphRanked: true,
      scoreKind: 'graph_fusion',
      reranked: false,
    })
    expect(result.hits.map((h) => h.docId)).toEqual(expect.arrayContaining(['record-0', 'record-1']))
    expect(result.hits.every((h) => h.baseId === 'b' && !h.hop && typeof h.lexicalScore === 'number')).toBe(true)
    expect(result.hits.every((h) => ['record-0', 'record-1', 'record-2'].includes(h.docId))).toBe(true)
    expect(result.total).toBeGreaterThanOrEqual(result.hits.length)
    expect(
      result.hits.every((h, i) => h.score > 0 && h.score <= 1 && (!i || result.hits[i - 1].score >= h.score)),
    ).toBe(true)
    expect((await service.search({ ...request, topK: 2 })).hits).toEqual(result.hits.slice(0, 2))
  })
  it('keeps the old route for disabled options, identifiers, filters and multi-query calls', async () => {
    const { service, store, sql } = await fixture(26)
    const read = vi.spyOn(store, 'listDocuments')
    const revision = vi.spyOn(sql, 'sourceRevision')
    for (const opts of [
      { adaptive: false },
      { multiHop: false },
      { groupByDocument: false },
      { topK: 1 },
      { topK: 17 },
      { queries: ['Show Celina Vane'] },
      { query: 'Green Lake' },
      { query: 'Which region has error INV_35132?' },
      { filter: { titleIncludes: 'Green' } },
      { filter: { docIds: ['record-0'] } },
    ]) {
      const page = await service.search({ ...request, ...opts })
      expect(page.graphRanked, JSON.stringify(opts)).toBeUndefined()
      if (opts.filter) expect(page.hits.every((h) => h.docId === 'record-0')).toBe(true)
    }
    expect((await service.search(request, { deadlineAt: Date.now() + 30_000 })).graphRanked).toBeUndefined()
    // The pre-existing title predicate enumerates metadata once. It must
    // not initiate a new full-text index build.
    expect(read).toHaveBeenCalledTimes(1)
    expect(revision).not.toHaveBeenCalled()
  })
})
