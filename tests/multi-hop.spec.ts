import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase, type RetrievalLane } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { expandMultiHop, type MultiHopOptions } from '../src/knowledge/multi-hop.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import type { SearchHit, SearchRequest, SearchResult } from '../src/knowledge/types.js'

afterEach(() => { vi.restoreAllMocks() })

function hit(chunkId: string, text: string, changes: Partial<SearchHit> = {}): SearchHit {
  return {
    chunkId, docId: chunkId, documentTitle: chunkId, baseId: 'allowed', index: 0, text,
    score: 0.36, lexicalScore: 0.36, ...changes,
  }
}

function result(query: string, ...hits: SearchHit[]): SearchResult {
  return { query, mode: 'lexical', scoreKind: 'lexical_relevance', total: 100, reranked: false, elapsedMs: 2, hits }
}

function options(matches: SearchHit[], changes: Partial<MultiHopOptions> = {}): MultiHopOptions {
  return {
    topK: 4, scope: ['allowed'],
    lexical: async request => result(request.query, ...matches),
    refresh: hits => [...hits], ...changes,
  }
}

const via = hit('via', 'Furnace retrofit: ST-806.')
const target = hit('target', 'ST-806 has approval from accounting.', { score: 0.98, lexicalScore: 0.98 })
const first = result('Who approved the furnace retrofit?', via, hit('other', 'Furnace retrofit.'))

describe('bounded lexical expansion', () => {
  it('keeps the winning anchor and the evidence, and scopes the only lookup to its original base', async () => {
    const filter = { excludeDocIds: ['excluded'], sourceTypes: ['text'] as const, updatedAfter: 4 }
    const signal = new AbortController().signal
    const deadlineAt = Date.now() + 10_000
    const lexical = vi.fn<MultiHopOptions['lexical']>(async request => result(request.query,
      hit('collision', 'ST-806-beta approved.'),
      hit('denied', 'ST-806 approved.', { baseId: 'also-allowed' }),
      hit('excluded', 'ST-806 approved.'), via, target))
    const expanded = await expandMultiHop(first, options([], {
      topK: 2, scope: ['allowed', 'also-allowed'], lexical, signal, deadlineAt, filter,
    }))
    expect(lexical).toHaveBeenCalledExactlyOnceWith({
      query: 'ST-806', baseId: 'allowed', baseIds: ['allowed'], filter, mode: 'lexical', mmr: false, topK: 10,
    }, { rerank: 'skip', signal, deadlineAt })
    expect(expanded.hits).toEqual([via, {
      ...target, hop: { kind: 'identifier', focus: 'ST-806', viaChunkId: 'via', scoreKind: 'lexical_relevance' },
    }])
    expect(first.hits[1].chunkId).toBe('other')
    expect(target.hop).toBeUndefined()
  })

  it.each([
    ['改造工作由谁负责？', '改造工作参阅《暗星手册》。', '暗星手册', '负责人为陈夏。', 'quote'],
    ['Where is the connector?', 'Connector: “amber cord”.', 'amber cord', 'Aisle 8.', 'quote'],
    ['Who conducts the audit?', 'The audit falls to Birch Meadow Institute.', 'Birch Meadow Institute', 'Lead examiner Elif.', 'name'],
    ['合作单位的负责人是谁？', '合作单位是Copper Fields公司。', 'Copper Fields', '联系人张宁。', 'name'],
    ['Where is the visitor desk?', 'Visitor desk belongs to AeroPark.', 'AeroPark', 'Second floor.', 'name'],
    ['Who certifies the meter?', 'The meter uses 5890443.', '5890443', 'Leena approves each batch.', 'identifier'],
    ['Where is the invoice?', 'Invoice: RDX-NQ.', 'RDX-NQ', 'Filed at the depot.', 'identifier'],
    ['试验组的使用寿命是多少？', '试验组：水晶基板。', '水晶基板', '使用寿命为七年。', 'terms'],
    ['What is the relay lifespan?', 'Relay: smoked quartz.', 'smoked quartz', 'The lifespan is 37 months.', 'terms'],
  ])('tracks the exact bridge while resolving %s', async (query, text, focus, answer, kind) => {
    const anchor = hit('origin', text)
    const linked = hit('answer', answer, { heading: focus, processingRevision: 'revision' })
    const expanded = await expandMultiHop(result(query, anchor), options([linked]))
    expect(expanded.hits).toEqual([anchor, {
      ...linked, hop: { kind, focus, viaChunkId: 'origin', scoreKind: 'lexical_relevance' },
    }])
  })

  it('requires an additional query aspect for inferred word pairs and skips repeated boilerplate', async () => {
    const relay = hit('relay', 'Relay: smoked quartz.')
    const query = 'What is the relay lifespan?'
    const candidates = [hit('topic', 'Smoked quartz is a mineral.'), hit('fragment', 'Smoked wood lifespan is short.')]
    expect((await expandMultiHop(result(query, relay), options(candidates))).hits).toEqual([relay])
    const lexical = vi.fn<MultiHopOptions['lexical']>()
    const repeated = hit('copy', 'Relay: smoked quartz.')
    await expandMultiHop(result(query, relay, repeated), options([], { lexical }))
    expect(lexical).not.toHaveBeenCalled()
  })

  it('requires whole English words on both sides of an inferred link', async () => {
    const relay = hit('relay', 'Relay: smoked quartz.')
    const software = hit('software', 'Smoked quartz software release notes.')
    const lease = hit('lease', 'Smoked quartz LEASE: twelve months.')
    const origin = result('Relay lease', relay)
    expect((await expandMultiHop(origin, options([software]))).hits).toEqual([relay])
    const mixed = hit('mixed', 'Relay: smoked quartz. Release notes.')
    const answer = await expandMultiHop(result('Relay lease', mixed), options([software, lease]))
    expect(answer.hits.map(h => h.chunkId)).toEqual(['mixed', 'lease'])
  })

  it.each([['FR-31', '5'], ['RDX-NQ', '-ZZ']])('rejects truncated keys such as %s and hidden neighbours', async (key, suffix) => {
    const visible = 'Invoice: ' + key
    const excerpt = {
      chunkId: 'index', index: 0, text: visible, textStart: 0, textEnd: visible.length,
      truncatedStart: false, truncatedEnd: true,
    }
    const anchor = hit('index', visible + suffix + '. Hidden code AB-772.', {
      contextWindow: {
        anchorChunkId: 'index', anchorIndex: 0, before: [], anchor: excerpt,
        after: [{ ...excerpt, index: 1, chunkId: 'near', text: 'See A-47.' }],
        estimatedTokens: 5, hasMoreAfter: false, hasMoreBefore: false,
      },
    })
    const lookup = vi.fn<MultiHopOptions['lexical']>(async request => result(request.query))
    await expandMultiHop(result('Invoice', anchor), options([], { lexical: lookup }))
    expect(lookup).not.toHaveBeenCalled()
  })

  it('uses at most two distinct short probes without following a third hop', async () => {
    const many = hit('many', 'Archive: KM-39, KM-39, T-984, X-837, FN-527. “' + 'p'.repeat(300) + '”')
    const lexical = vi.fn<MultiHopOptions['lexical']>(async request =>
      result(request.query, hit(request.query, request.query + '. Continued in QR-20.')))
    const expanded = await expandMultiHop(result('Archive', many), options([], { lexical }))
    expect(lexical).toHaveBeenCalledTimes(2)
    expect(new Set(lexical.mock.calls.map(([req]) => req.query))).toEqual(new Set(['KM-39', 'T-984']))
    expect(expanded.hits).toHaveLength(3)
  })

  it('deduplicates chunks and respects document grouping, including long documents', async () => {
    const sibling = { ...target, docId: 'via', index: 40 }
    expect((await expandMultiHop(first, options([sibling, sibling]))).hits.map(h => h.chunkId))
      .toEqual(['via', 'target', 'other'])
    expect((await expandMultiHop(first, options([sibling], { groupByDocument: true }))).hits).toEqual(first.hits)
    const existing = result(first.query, via, first.hits[1], { ...target, score: 0.08, lexicalScore: 0.08 })
    const promoted = await expandMultiHop(existing, options([target]))
    expect(promoted.hits.map(h => h.chunkId)).toEqual(['via', 'target', 'other'])
    expect(promoted.hits[1]).toMatchObject({ score: 0.98, lexicalScore: 0.98, hop: { viaChunkId: 'via' } })
  })

  it('never leaves an orphan link when the source is revoked or no longer mentions the bridge', async () => {
    const removed = await expandMultiHop(first, options([target], {
      refresh: hits => hits.filter(h => h.chunkId !== via.chunkId),
    }))
    expect(removed.hits).toEqual(first.hits.slice(1))
    const changed = await expandMultiHop(first, options([target], {
      refresh: hits => hits.map(h => h === via ? hit('via', 'Link withdrawn.') : h),
    }))
    expect(changed.hits.map(h => h.chunkId)).toEqual(['via', 'other'])
  })

  it('does not open another lane with a one-row budget, an empty allow-list or no authorized bases', async () => {
    const lexical = vi.fn<MultiHopOptions['lexical']>()
    for (const controls of [{ topK: 1 }, { filter: { docIds: [] } }, { scope: [] }]) {
      await expandMultiHop(first, options([], { lexical, ...controls }))
    }
    expect(lexical).not.toHaveBeenCalled()
  })

  it('propagates cancellation and absolute deadlines, including while the lexical pass yields', async () => {
    const controller = new AbortController()
    const lexical = vi.fn<MultiHopOptions['lexical']>(async () => {
      controller.abort()
      return result('ST-806', target)
    })
    await expect(expandMultiHop(first, options([], { lexical, deadlineAt: 0 }))).rejects.toMatchObject({ name: 'TimeoutError' })
    expect(lexical).not.toHaveBeenCalled()
    await expect(expandMultiHop(first, options([], { lexical, signal: controller.signal })))
      .rejects.toMatchObject({ name: 'AbortError' })
    expect(lexical).toHaveBeenCalledOnce()
  })
})

async function engineFixture(rerank = false) {
  const store = new MemoryStore()
  const scope = ['allowed', 'second']
  for (const id of scope) await store.putBase({ id, name: id, description: '', createdAt: 1, updatedAt: 1 })
  await store.setInvocationSettings({ enabled: true, enabledBaseIds: scope })
  for (const row of [
    via, hit('other', 'Furnace history.'), target,
    hit('withdrawn', 'ST-806.'), hit('held', 'ST-806.'), hit('elsewhere', 'ST-806.', { baseId: 'second' }),
  ]) {
    await store.putDocument({
      id: row.docId, baseId: row.baseId, title: row.documentTitle, sourceType: 'text', chunkCount: 1,
      charCount: row.text.length, createdAt: 4,
    })
    await store.putChunkBatch([{ id: row.chunkId, docId: row.docId, baseId: row.baseId, index: 0, text: row.text }])
  }
  const config = resolveConfig(Config({} as Config), {
    embeddingProvider: 'openai', embeddingBaseUrl: 'https://model.invalid', embeddingModel: 'unused',
    rerankBaseUrl: 'https://rerank.invalid', rerankModel: rerank ? 'scorer' : '', siblingChunks: 0,
  })
  const service = new KnowledgeSearch(() => store, () => config, () => {})
  const search = (changes: Partial<SearchRequest> = {}) => service.search({
    query: 'furnace retrofit', baseIds: scope, mode: 'lexical', topK: 2, threshold: 0,
    filter: { titleExcludes: ['withdrawn'], excludeDocIds: ['held'], sourceTypes: ['text'], updatedAfter: 3 },
    ...changes,
  }, { invocation: true })
  // Simulate a snapshot reader returning just after a live metadata change.
  const duringProbe = (update: () => Promise<void>) => {
    const lexical = vi.fn<RetrievalLane['lexical']>(async query => {
      const ids = query === 'ST-806' ? ['via', 'target'] : ['via', 'other']
      const hits = ids.map((id, i) => ({ ...store.getChunk(id)!, score: 1 - i / 10 }))
      if (query === 'ST-806') await update()
      return { hits, total: 5 }
    })
    Object.assign(store, { retrievalLane: { lexical, vector: vi.fn() } })
    return lexical
  }
  return { store, search, duringProbe }
}

describe('KnowledgeSearch second pass', () => {
  it('finds distant anchors through SQLite with the original quotation offsets and per-page evidence', async () => {
    const db = new ChunkDatabase(':memory:')
    onTestFinished(() => db.close())
    const { store, search } = await engineFixture()
    const filler = 'Old workshop minutes. '.repeat(220)
    const chunks = Array.from({ length: 65 }, (_, index) => {
      const line = index === 0 ? 'Masonry permit: BZ-627.' : 'BZ-627 expires on Thursday.'
      const text = index % 64 === 0 ? filler + line + ' ' + filler : 'Unrelated field notes.'
      return {
        id: 'block-' + index, baseId: 'allowed', docId: 'manual', index, text, processingRevision: 'r1',
        sourceSpans: [{
          pageIndex: index, blockType: 'text' as const, blockId: 'p' + index, revision: 'r1',
          chunkStart: 0, chunkEnd: text.length, blockStart: 0, blockEnd: text.length,
        }],
      }
    })
    await store.putDocument({
      id: 'manual', baseId: 'allowed', title: 'Procedures', sourceType: 'text',
      chunkCount: chunks.length, charCount: chunks.reduce((n, c) => n + c.text.length, 0), createdAt: 4,
    })
    await store.putChunks(chunks)
    db.putChunks(chunks)
    Object.assign(store, { retrievalLane: db })
    const query = 'masonry permit'
    expect((await search({ query })).hits.map(h => h.index)).toEqual([0])
    const expanded = await search({ query, multiHop: true })
    expect(expanded.hits.map(h => h.index)).toEqual([0, 64])
    for (const item of expanded.hits) {
      const excerpt = item.contextWindow!.anchor
      expect(excerpt.textStart).toBeGreaterThan(0)
      expect(excerpt.text).toContain('BZ-627')
      expect(item.text.slice(excerpt.textStart, excerpt.textEnd)).toBe(excerpt.text)
      expect(excerpt.sourceSpans?.[0]).toMatchObject({ pageIndex: item.index, blockStart: excerpt.textStart })
    }
    expect(expanded.hits[1].contextWindow!.anchor.text).toContain('expires on Thursday')
    expect((await search({ query, multiHop: true, groupByDocument: true })).hits).toHaveLength(1)
  })

  it('only follows local links on opt-in, reuses the scoped filters and never reranks a probe', async () => {
    const { search } = await engineFixture(true)
    const remote = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
      const { top_n } = JSON.parse(String(init?.body))
      return Response.json({ results: Array.from({ length: top_n }, (_, index) => ({ index, relevance_score: 1 - index / 10 })) })
    })
    const ordinary = await search()
    expect(ordinary.hits.map(h => h.chunkId)).toEqual(['via', 'other'])
    remote.mockClear()
    const expanded = await search({ multiHop: true })
    expect(remote).toHaveBeenCalledOnce()
    expect(expanded.scoreKind).toBe('rerank')
    expect(expanded.hits[0]).toEqual(ordinary.hits[0])
    expect(expanded.hits[1]).toMatchObject({
      chunkId: 'target', baseId: 'allowed', hop: { viaChunkId: 'via', scoreKind: 'lexical_relevance' },
      contextWindow: { anchor: { chunkId: 'target', text: target.text } },
    })
    expect(expanded.hits[1].score).toBe(expanded.hits[1].lexicalScore)
  })

  it('intersects the original scope and reuses the resolved document allow-list after variant fusion', async () => {
    const { search, duringProbe } = await engineFixture()
    const lexical = duringProbe(async () => {})
    const answer = await search({ multiHop: true, queries: ['retrofit files'] })
    expect(lexical).toHaveBeenCalledTimes(3)
    const [probe, bases, , filter] = lexical.mock.calls[2]
    expect([probe, bases]).toEqual(['ST-806', ['allowed']])
    expect(filter?.docIds).toEqual(lexical.mock.calls[0][3]?.docIds)
    expect(filter?.docIds).toContain('target')
    expect(filter?.docIds).not.toContain('withdrawn')
    expect(filter?.docIds).not.toContain('held')
    expect(answer.hits.map(h => h.chunkId)).toEqual(['via', 'target'])
  })

  it.each(['withdraw', 'rename', 'rebuild', 'target'])('drops stale or unreachable evidence on %s', async change => {
    const { search, store, duringProbe } = await engineFixture()
    duringProbe(async () => {
      if (change === 'rename') await store.putDocument({ ...store.getDocument('via')!, title: 'withdrawn' })
      if (change === 'rebuild') await store.putChunks([{ ...store.getChunk('via')!, text: 'Changed record.' }])
      if (change === 'withdraw') await store.deleteDocument('via')
      if (change === 'target') await store.deleteDocument('target')
    })
    const result = await search({ multiHop: true })
    expect(result.hits.map(h => h.chunkId)).toEqual(change === 'target' ? ['via', 'other'] : ['other'])
  })

  it('fails closed when invocation access is revoked during a probe', async () => {
    const { search, store, duringProbe } = await engineFixture()
    duringProbe(() => store.setInvocationSettings({ enabledBaseIds: ['second'] }))
    await expect(search({ multiHop: true })).rejects.toThrow(/scope changed/)
  })
})
