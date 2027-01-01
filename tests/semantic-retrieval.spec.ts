import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import { composeContextWindow } from '../src/knowledge/context.js'
import * as embedding from '../src/knowledge/embed.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import { questionClause, semanticOffsets, semanticQuery, semanticSpans, semanticWeight } from '../src/knowledge/semantic-query.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import { renderAutoRetrieveBackground, renderAutoRetrieveHit, renderKnowledgeSearchResult } from '../src/tool-knowledge/render.js'
import { configuredCounter, displayTokens } from '../src/tool-knowledge/token-budget.js'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

function hit(id: string, text: string, extra: Partial<SearchHit> = {}): SearchHit {
  return { chunkId: id, docId: id, baseId: 'b', documentTitle: 'Guide', index: 0, score: 0.45, text, ...extra }
}
function result(...hits: SearchHit[]): SearchResult {
  return { hits, query: 'Where are the tools?', reranked: false, elapsedMs: 0, mode: 'hybrid', total: hits.length }
}
function linked(key: string) {
  return hit(key, key + ' is in the red shed.', {
    hop: { viaChunkId: 'via', kind: 'identifier', focus: key, scoreKind: 'lexical_relevance' },
  })
}

// A tiny offline tokenizer with one token per Unicode scalar, including whitespace.
async function characterCounter() {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-count-'))
  onTestFinished(() => rm(dir, { recursive: true, force: true }))
  const definition = {
    added_tokens: [], decoder: null, normalizer: null, post_processor: null,
    model: { type: 'WordLevel', vocab: { '[UNK]': 0, A: 1 }, unk_token: '[UNK]' },
    pre_tokenizer: { type: 'Split', pattern: { Regex: '[\\s\\S]' }, behavior: 'Isolated', invert: false },
  }
  await writeFile(join(dir, 'tokenizer.json'), JSON.stringify(definition))
  await writeFile(join(dir, 'tokenizer_config.json'), '{}')
  vi.stubEnv('DSH_KNOWLEDGE_TOKENIZER_DIR', dir)
}

describe('whole visible text budgets', () => {
  it('rejects ambiguous configuration and does not silently downgrade', () => {
    vi.stubEnv('DSH_KNOWLEDGE_TOKENIZER_DIR', './remote')
    expect(configuredCounter).toThrow('absolute')
  })
  it('includes IDs, warnings, ellipses, newlines and the final continuation in every budget', async () => {
    await characterCounter()
    expect(displayTokens('中😇\n')).toBe(3)
    const long = '交接 🧭 abc-98. '.repeat(130)
    const found = result(hit('a', long), hit('b', long, { documentTitle: long }))
    for (const maxTokens of [128, 155, 256, 640, 1280]) {
      for (const fullContext of [true, false]) {
        const text = renderKnowledgeSearchResult(found, () => long, { maxTokens, fullContext })
        expect([...text].length).toBeLessThanOrEqual(maxTokens)
        expect(text).toContain('docId=a')
        expect(text).not.toContain('�')
      }
      const none = renderKnowledgeSearchResult({ ...result(), query: long }, undefined, { maxTokens })
      expect([...none].length).toBeLessThanOrEqual(maxTokens)
    }
  })
  it('never credits an absent parent or a title hidden by truncation', async () => {
    await characterCounter()
    const via = hit('via', 'Tools see XT-912.')
    const secondary = linked('XT-912')
    const hidden = linked('BK-416')
    const found = result(via, secondary, hidden)
    expect(renderKnowledgeSearchResult(found, undefined, { maxTokens: 128 })).toContain('XT-912')
    const text = renderKnowledgeSearchResult(found, undefined, { maxTokens: 640 })
    expect(text).toContain('2 via 1')
    expect(text).not.toContain('BK-416')
    const title = result(via, { ...secondary, text: 'Check the office.', documentTitle: 'Memo '.repeat(80) + 'XT-912' })
    const body = renderKnowledgeSearchResult(title, undefined, { maxTokens: 640 })
    expect(body.slice(body.indexOf('via 1'))).toContain('XT-912')
    expect(renderKnowledgeSearchResult(result(secondary))).not.toContain('via 1')
  })
  it('credits a compact title only when the entire label and unchanged body fit', async () => {
    await characterCounter()
    const entry = hit('c'.repeat(36), 'The key is in bay six.', {
      docId: 'd'.repeat(36), processingRevision: 'r7', documentTitle: 'Quarry tools',
    })
    const line = `[source: docId=${entry.docId}; chunkId=${entry.chunkId}; chunkIndex=0; revision=r7; title=Quarry tools] ${entry.text}`
    const budget = displayTokens(line)
    const full = renderAutoRetrieveHit(entry, 'Shelf', entry.documentTitle, budget)
    expect(full.evidence).toBe(line)
    expect(full.matchText).toContain(entry.documentTitle)
    const tight = renderAutoRetrieveHit(entry, 'Shelf', entry.documentTitle, budget - 1)
    expect(tight.evidence).toBe(line.replace('; title=Quarry tools', ''))
    expect(tight.matchText).not.toContain(entry.documentTitle)
    for (const result of [full, tight]) {
      expect(result.bodyText).toBe(entry.text)
      expect(result.evidenceKeys).toEqual([entry.chunkId])
    }
  })
  it('recounts the auto message and records only delivered chunks', async () => {
    await characterCounter()
    const choices = Array.from({ length: 8 }, (_, i) => {
      const item = hit(String(i), 'Tool location 😇. '.repeat(50))
      return { hit: item, score: 1, ...renderAutoRetrieveHit(item, 'Shelf', 'tool') }
    })
    const value = renderAutoRetrieveBackground(choices, () => 'Shelf', 'tool', [])
    expect(value).toBeDefined()
    expect([...value!.text].length).toBeLessThanOrEqual(640)
    expect(value!.deliveredKeys.length).toBeLessThan(choices.length)
    for (const key of value!.deliveredKeys) {
      const id = key.startsWith('[') ? JSON.parse(key)[0] : key
      expect(value!.text).toContain('chunkId=' + id)
    }
  })
})

describe('semantic query and sentence selection', () => {
  it('respects model families, literal codes and unknown encoders', () => {
    const q = '雨具应该放在哪儿'
    const bge = 'Xenova/bge-small-zh-v1.5'
    expect(semanticQuery(q, 'custom')).toBe(q)
    expect(semanticQuery(q, bge)).toMatch(/^为这个句子/)
    expect(semanticQuery(semanticQuery(q, bge), bge)).toBe(semanticQuery(q, bge))
    expect(semanticQuery(q, 'Qwen/Qwen3-Embedding-0.6B')).toContain('\nQuery: ' + q)
    expect(semanticWeight('XT-912', 1, bge)).toBe(1)
    expect(semanticWeight(q, 1, bge)).toBeGreaterThan(1)
    const background = 'Our maintenance team used the old loading platform before renovation. '
    expect(questionClause(background + 'Where is the new entrance?')).toBe('Where is the new entrance?')
    expect(questionClause(background + 'Why?')).toBeUndefined()
    expect(questionClause(background + 'The work is now finished.')).toBeUndefined()
  })
  it('can reach a distant continuation while honouring explicit isolation and source offsets', async () => {
    const store = new MemoryStore()
    await store.putBase({ id: 'b', name: 'b', description: '', createdAt: 0, updatedAt: 0 })
    const chunks = ['Exhibit restoration project.', 'History of this collection.', 'Transport arrangements.',
      'A decision was deferred until winter.'].map((text, index) => ({
      text, id: 'chunk' + index, index, docId: 'd', baseId: 'b',
    }))
    await store.putDocument({ id: 'd', title: 'Log', baseId: 'b', charCount: 150, chunkCount: 4, createdAt: 0, sourceType: 'text' })
    await store.putChunks(chunks)
    const cfg = (siblingChunks: number) => resolveConfig(Config({} as Config), { siblingChunks })
    let config = cfg(1)
    const service = new KnowledgeSearch(() => store, () => config, () => {})
    const q = { query: 'Exhibit restoration', mode: 'lexical' as const, groupByDocument: true, topK: 1 }
    const base = await service.search(q)
    const more = await service.search({ ...q, multiHop: true })
    expect(base.hits[0].contextWindow?.after).toHaveLength(1)
    expect(more.hits[0].contextWindow?.after.at(-1)?.chunkId).toBe('chunk3')
    const spans = semanticSpans(more.hits)
    const best = semanticOffsets(spans, [[1, 0], ...spans.map(s => s.chunkId === 'chunk3' ? [1, 0] : [0, 1])])
    expect(best.get('chunk0')).toMatchObject({ chunkId: 'chunk3', start: 0 })
    config = cfg(0)
    expect((await service.search({ ...q, multiHop: true })).hits[0].contextWindow?.after).toHaveLength(0)
  })
  it('selects a real first sentence at offset zero, sampling both ends of long paragraphs', () => {
    const text = 'Shelves are inside the garage. ' + 'Some other details. '.repeat(25) + 'Bring a spare.'
    const item = hit('doc', text, { vectorScore: 0.7, semanticFocus: 0 })
    const chunk = { ...item, id: item.chunkId }
    const focused = { ...item, contextWindow: composeContextWindow([chunk], chunk, { before: 0, after: 0, maxTokens: 768 }) }
    const candidates = semanticSpans([focused])
    expect(candidates).toHaveLength(6)
    expect(candidates.at(-1)?.text).toBe('Bring a spare.')
    expect(semanticOffsets(candidates, [[1, 0], ...candidates.map((_, i) => i === 0 ? [1, 0] : [0, 1])]).get('doc')?.start).toBe(0)
    expect(semanticOffsets(candidates, []).size).toBe(0)
    expect(renderKnowledgeSearchResult(result(focused), undefined, { maxTokens: 160 })).toContain('Shelves')
  })
  it('never submits evidence to a remote encoder, preserves the lexical query and limits local batches', async () => {
    const store = new MemoryStore()
    await store.putBase({ id: 'b', name: 'b', description: '', createdAt: 0, updatedAt: 0 })
    const query = '借出的东西要放在哪里'
    const text = '结案记录。寄存服务请前往服务台。'.repeat(15)
    await store.putDocument({ id: 'd', title: '归还', baseId: 'b', charCount: text.length, chunkCount: 1, createdAt: 0, sourceType: 'text' })
    await store.putChunkBatch([{ id: 'c', docId: 'd', baseId: 'b', text, index: 0, embedding: [1, 0] }])
    const cfg = (provider: 'openai' | 'local') => resolveConfig(Config({} as Config), {
      embeddingProvider: provider, embeddingModel: 'Xenova/bge-small-zh-v1.5', embeddingBatchSize: 2,
      embeddingBaseUrl: 'https://example.invalid', similarityThreshold: 0,
    })
    let config = cfg('openai')
    const calls = vi.spyOn(embedding, 'embedTexts').mockResolvedValue([[1, 0]])
    const warm = vi.spyOn(embedding, 'embedWarmLocal').mockImplementation(async (_, batch) => batch.map(() => [1, 0]))
    const service = new KnowledgeSearch(() => store, () => config, () => {})
    const request = { query, mode: 'hybrid' as const, semantic: true, baseId: 'b' }
    expect((await service.search(request)).query).toBe(query)
    expect(calls).toHaveBeenCalledTimes(1)
    expect(calls.mock.calls[0][4]).toEqual([semanticQuery(query, config.embeddingModel)])
    expect(warm).not.toHaveBeenCalled()
    config = cfg('local')
    const local = await service.search(request)
    expect(local.hits[0].semanticFocus).toBeDefined()
    expect(warm.mock.calls.length).toBeGreaterThan(0)
    expect(warm.mock.calls.every(([, texts]) => texts.length <= 2)).toBe(true)
    warm.mockImplementationOnce(async () => { await store.deleteDocument('d'); return undefined })
    expect((await service.search(request)).hits).toHaveLength(0)
  })
})
