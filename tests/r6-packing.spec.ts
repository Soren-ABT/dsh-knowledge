import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { Config } from '../src/knowledge/config.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Store } from '../src/knowledge/store.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import * as ToolKnowledge from '../src/tool-knowledge/index.js'
import { citationChunkId, shortCitation } from '../src/tool-knowledge/short-citation.js'
import { pairPassageFeatures, sentenceEnds } from '../src/tool-knowledge/passage-features.js'
import { pairPassages } from '../src/tool-knowledge/pair-passages.js'
import { displayTokens } from '../src/tool-knowledge/token-budget.js'

// The benchmark deliberately has an independent, plain Node decoder.
const { sourceBlocks } = createRequire(import.meta.url)('../scripts/benchmark-source-references.mjs')

// Keep punctuation and spaces expensive, but count digits in threes.
// The independent development replay also uses the real model tokenizer.
vi.mock('../src/tool-knowledge/token-budget.js', () => {
  const count = (text: string) => (text.replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gu, '#'.repeat(40))
    .match(/\d{1,3}|[a-zA-Z]{1,4}|[^]/gu) ?? []).length
  return { configuredCounter: () => count, displayTokens: count }
})

function hit(text: string, changes: Partial<SearchHit> = {}): SearchHit {
  return { text, baseId: 'base', chunkId: crypto.randomUUID(), docId: crypto.randomUUID(),
    documentTitle: 'A source', index: 0, score: 1, ...changes }
}

function hop(parent: SearchHit, focus: string): SearchHit['hop'] {
  return { viaChunkId: parent.chunkId, focus, kind: 'identifier', scoreKind: 'lexical_relevance' }
}

function render(hits: SearchHit[], maxTokens: number, options: Partial<SearchResult> = {}) {
  const result: SearchResult = { hits, mode: 'lexical', query: 'Where are the spare coils?',
    total: hits.length, elapsedMs: 0, reranked: false, ...options }
  const before = structuredClone(result)
  const text = ToolKnowledge.renderKnowledgeSearchResult(result, undefined, { maxTokens })
  expect(result).toEqual(before)
  expect(displayTokens(text)).toBeLessThanOrEqual(maxTokens)
  return text
}

describe('compact citations', () => {
  it('round-trips all UUID bits, ignores opaque IDs and rejects overflows', () => {
    for (const id of ['00000000-0000-0000-0000-000000000000', 'ffffffff-ffff-ffff-ffff-ffffffffffff',
      ...Array.from({ length: 20 }, () => crypto.randomUUID())]) {
      const ref = shortCitation(id)!
      expect(ref).toMatch(/^@\d{39}$/u)
      expect(citationChunkId(ref)).toBe(id)
      expect(citationChunkId(ref.slice(0, -1))).toBeUndefined()
    }
    expect(shortCitation('deadbeef')).toBeUndefined()
    expect(shortCitation('DEADBEEF-FFFF-FFFF-FFFF-FFFFFFFFFFFF')).toBeUndefined()
    expect(() => citationChunkId('@' + '9'.repeat(39))).toThrow('Invalid citation')
  })

  it('allows an agent to reopen both quoted chunks using visible text alone, with live scope and generation checks', async () => {
    const ctx = new Context()
    ctx.provide('webServer', { register: () => () => {} })
    onTestFinished(async () => { await ctx.fiber.dispose() })
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolExecutor)
    await ctx.plugin(KnowledgeService, { ...Config({} as Config), embeddingProvider: 'none' })
    await ctx.plugin(ToolKnowledge)
    const knowledge = ctx.get('knowledge') as KnowledgeService
    const base = await knowledge.createBase({ name: 'Tools' })
    const other = await knowledge.createBase({ name: 'Other' })
    for (const [title, content] of [['Copper', 'Spare coils cost five.'], ['Iron', 'Spare coils cost nine.']]) {
      await knowledge.addTextDocument({ baseId: base.id, title, content })
    }
    const call = async (name: string, args: object) => (await ctx.tools.execute({
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: ToolCallId(crypto.randomUUID()), name, arguments: JSON.stringify(args) }],
    })).results[0].result
    const search = await call('knowledge_search', { query: 'Compare spare coils', mode: 'lexical', maxTokens: 128, topK: 2 })
    expect(search.isError).toBe(false)
    if (search.isError) return
    const text = search.content.map(b => b.type === 'text' ? b.text : '').join('\n')
    const refs = [...text.matchAll(/^\[(\d+) (@\d{39})\] /gmu)]
    expect(refs, text).toHaveLength(2)
    expect(text).toContain('knowledge_get_document')
    const { hits } = search.value as unknown as SearchResult
    const blocks = sourceBlocks(text, hits, { service: knowledge })
    expect(blocks).toHaveLength(2)
    for (const [, rank, documentId] of refs) {
      const read = await call('knowledge_get_document', { documentId })
      expect(read.isError).toBe(false)
      if (read.isError) continue
      const expected = hits[Number(rank) - 1]
      expect(read.value).toMatchObject({ id: expected.docId, readMode: 'context',
        contextWindow: { anchor: { chunkId: expected.chunkId, text: expected.text } } })
      expect(text).toContain(expected.text)
    }
    const documentId = refs[0][2]
    for (const arg of [{ anchorIndex: 0 }, { anchorChunkId: hits[0].chunkId }, { chunkOffset: 0 }]) {
      expect((await call('knowledge_get_document', { documentId, ...arg })).isError).toBe(true)
    }
    await knowledge.setEnabledBaseIds([other.id])
    const denied = await call('knowledge_get_document', { documentId })
    expect(denied.isError).toBe(true)
    expect(JSON.stringify(denied.content)).not.toContain(hits[0].docId)
    await knowledge.setEnabledBaseIds([base.id])
    await knowledge.setEnabled(false)
    expect(knowledge.resolveChunkDocumentId(hits[0].chunkId)).toBeUndefined()
    await knowledge.setEnabled(true)
    await knowledge.reindexDocument(hits[0].docId)
    expect((await call('knowledge_get_document', { documentId })).isError).toBe(true)
    expect(() => sourceBlocks(text, hits, { service: knowledge })).toThrow('Citation did not resolve')
    const store = (knowledge as unknown as { store: Store }).store
    const otherRef = refs[1][2]
    const doc = store.getDocument(hits[1].docId)!
    await store.putDocument({ ...doc, id: otherRef, chunkCount: 0 })
    expect((await call('knowledge_get_document', { documentId: otherRef })).isError).toBe(true)
  })

  it('preserves legacy block boundaries and rejects ambiguous, stale or misattributed short labels', () => {
    const a = hit('Coils SX-11.')
    const b = hit('SX-11 in attic.', { hop: hop(a, 'SX-11') })
    const old = 'docId=' + a.docId + ' body\nDocID=' + b.docId + ' other'
    expect(sourceBlocks(old)).toMatchObject([
      { docId: a.docId, text: 'docId=' + a.docId + ' body\n' },
      { docId: b.docId, text: 'DocID=' + b.docId + ' other' },
    ])
    const first = '[1 ' + shortCitation(a.chunkId) + '] ' + a.text
    const second = '[2 via 1 ' + shortCitation(b.chunkId) + '] ' + b.text
    const joined = first + '\n' + second
    const full = joined + '\nknowledge_get_document'
    expect(sourceBlocks(full, [a, b])).toMatchObject([
      { docId: a.docId, rank: 1, short: true }, { docId: b.docId, rank: 2, parent: 1, short: true },
    ])
    expect(sourceBlocks(joined, [a, b], { prefix: true })).toHaveLength(2)
    expect(() => sourceBlocks(joined, [a, b])).toThrow('continuation')
    expect(() => sourceBlocks(full, [b, a])).toThrow('ranked chunk')
    expect(() => sourceBlocks(full, [a, b, a])).toThrow('Ambiguous')
    expect(() => sourceBlocks(full, [a, { ...b, baseId: 'other' }])).toThrow('matching previous parent')
    expect(() => sourceBlocks(full.replace(' via 1', ''), [a, b])).toThrow('matching previous parent')
    expect(() => sourceBlocks(full.replace(shortCitation(a.chunkId)!, '@' + '9'.repeat(39)), [a, b])).toThrow('UUID range')
    expect(render([a, b, a], 128)).not.toMatch(/@\d{39}/u)
  })
})

describe('multi-source quotations', () => {
  it.each([128, 256, 640])('verifies both links in a chain at %i tokens', cap => {
    const a = hit('Coils SX-11.')
    const b = hit('SX-11 is KQ-22.', { hop: hop(a, 'SX-11') })
    const c = hit('KQ-22 in attic.', { hop: hop(b, 'KQ-22') })
    const text = render([a, b, c], cap)
    for (const h of [a, b, c]) expect(text).toContain(h.text)
    expect(text).toContain('2 via 1')
    expect(text).toContain('3 via 2')
    for (const [first, next] of [
      [{ ...a, text: 'Coils SX-110.' }, b],
      [a, { ...b, text: 'SX-11 is KQ-220.' }],
      [a, { ...b, baseId: 'another' }],
    ]) {
      const bad = render([first, next, c], cap)
      expect(bad).not.toContain('3 via 2')
      expect(bad).not.toContain('attic')
    }
  })

  it('uses two separate sentences of a middle anchor for incoming and outgoing keys', () => {
    const a = hit('Spare coils use SX-11.')
    const b = hit('SX-11 is for copper. ' + 'Inventory. '.repeat(100) + 'Copper uses rack KQ-22.', { hop: hop(a, 'SX-11') })
    const c = hit('KQ-22 is in the attic.', { hop: hop(b, 'KQ-22') })
    const text = render([a, b, c], 256)
    expect(text).toContain('SX-11 is for copper.')
    expect(text).toContain('Copper uses rack KQ-22.')
    expect(text).toContain('3 via 2')
    expect(text).toContain('KQ-22 is in the attic.')
  })

  it('keeps pair scoring symmetric and returns source substrings in reading order', () => {
    const a = hit('Dr. L. Gray checks batteries. Spare coils are on the vendor list.', { documentTitle: 'Workshop' })
    const b = hit('A vendor list is in the attic. Units may be borrowed.', { documentTitle: 'Loan book' })
    const q = 'Where is the vendor list used for spare coils?'
    const docs = [a, b].map(h => ({ title: h.documentTitle, text: h.text }))
    expect(pairPassageFeatures(q, docs)).toEqual(pairPassageFeatures(q, [...docs].reverse()).reverse())
    expect([...sentenceEnds(a.text)][0]).toBe('Dr. L. Gray checks batteries.'.length)
    const pair = pairPassages(q, [a, b])!
    for (const [i, item] of pair.entries()) {
      const { excerpts, body } = item.quote([1, 0])
      expect(excerpts).toHaveLength(1)
      expect(body).toBe(docs[i].text)
    }
    expect(pairPassages(q, [a, { ...b, baseId: 'other' }])).toBeUndefined()
    expect(pairPassages(q, [a, { ...b, text: '| Name | Code |' }])).toBeUndefined()
    expect(pairPassages('Which rack has SX-11?', [a, b])).toBeUndefined()
  })
})
