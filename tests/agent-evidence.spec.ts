import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { Config } from '../src/knowledge/config.js'
import { composeContextWindow, estimateContextTokens } from '../src/knowledge/context.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import * as ToolKnowledge from '../src/tool-knowledge/index.js'
import { citationOf } from '../src/tool-knowledge/render.js'

afterEach(() => vi.restoreAllMocks())

async function mount() {
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  onTestFinished(async () => { await ctx.fiber.dispose() })
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(KnowledgeService, Config({} as Config))
  await ctx.plugin(ToolKnowledge)
  const knowledge = ctx.get('knowledge') as KnowledgeService
  const agent = { id: crypto.randomUUID(), inject: () => {} }
  const ask = (query: string) => ToolKnowledge.buildAutoRetrieveMessage(knowledge, agent, query)
  async function execute(name: string, args: Record<string, unknown>) {
    const batch = await ctx.tools.execute({
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id: ToolCallId(crypto.randomUUID()), name, arguments: JSON.stringify(args) }],
    })
    return batch.results[0].result
  }
  async function turn(text: string, options: { reset?: boolean; withhold?: boolean } = {}) {
    const offered = { id: crypto.randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }
    const context = { ...offered, id: 'context', source: { kind: 'driver' }, content: [] }
    // The SDK brands agent/message identities. Exercise its real waterfall
    // and downstream decision using a minimal carrier without a live model.
    const waterfall = ctx.waterfall as (...args: unknown[]) => Promise<{
      messages: Array<{ source: { kind: string } }>; startsRequestSeries?: boolean
    }>
    return waterfall(agent, 'agent/pre-step', { agent, messages: [offered], signal: new AbortController().signal },
      async () => ({
        kind: 'enter', messages: options.withhold ? [context] : [{ ...offered }, context],
        ...(options.reset ? { startsRequestSeries: true } : {}),
      }))
  }
  return { knowledge, ask, execute, turn }
}

function hit(baseId: string, chunkId: string, text: string, index = 0): SearchHit {
  return { docId: 'guide', baseId, chunkId, index, text, documentTitle: 'Guide', score: 0.9 }
}

function result(...hits: SearchHit[]): SearchResult {
  return { query: 'invoice', hits, mode: 'lexical', total: hits.length, reranked: false, elapsedMs: 1 }
}

describe('agent evidence delivery', () => {
  it('preserves the host request boundary, folds beside an admitted copy and ignores withdrawn prompts', async () => {
    const { knowledge, turn } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    const search = vi.spyOn(knowledge, 'search').mockResolvedValue(result(hit(base.id, 'a', 'invoice summary')))
    await turn('invoice summary', { withhold: true })
    expect(search).not.toHaveBeenCalled()
    const response = await turn('invoice summary', { reset: true })
    expect(response.startsRequestSeries).toBe(true)
    expect(response.messages.map(m => m.source.kind)).toEqual(['user', 'dsh-knowledge', 'driver'])
    expect((await turn('invoice summary')).messages).toHaveLength(2)
    expect((await turn('invoice summary', { reset: true })).messages).toHaveLength(3)
  })

  it('uses bounded follow-up history only within the same retrieval scope', async () => {
    const { knowledge, turn } = await mount()
    const first = await knowledge.createBase({ name: 'Manual' })
    const second = await knowledge.createBase({ name: 'Directory' })
    const search = vi.spyOn(knowledge, 'search').mockResolvedValue(result())
    await knowledge.setEnabledBaseIds([first.id])
    await turn('invoice payment')
    await turn('then approval')
    expect(search.mock.calls.at(-1)?.[0].queries?.[0]).toContain('invoice')
    await knowledge.setEnabledBaseIds([second.id])
    await turn('then deadline')
    expect(search.mock.calls.at(-1)?.[0].query).toBe('deadline')
    expect(search.mock.calls.at(-1)?.[0].queries).toBeUndefined()
  })

  it('does not inject a deleted document from a delayed automatic remote rerank', async () => {
    const { knowledge, ask } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    const first = await knowledge.addTextDocument({ baseId: base.id, title: 'A', content: 'invoice summary' })
    const second = await knowledge.addTextDocument({ baseId: base.id, title: 'B', content: 'invoice instructions' })
    await knowledge.setConfig({ rerankModel: 'score', rerankBaseUrl: 'https://rerank.invalid' })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await knowledge.deleteDocument(first.id)
      await knowledge.deleteDocument(second.id)
      return Response.json({ results: [{ index: 0, relevance_score: 0.95 }, { index: 1, relevance_score: 0.8 }] })
    })
    expect(await ask('invoice details')).toBeUndefined()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('preserves document and chunk locators even when the base name exceeds the label budget', async () => {
    const { knowledge, ask } = await mount()
    const base = await knowledge.createBase({ name: '项目'.repeat(85) })
    const first = { ...hit(base.id, crypto.randomUUID(), 'invoice summary'), docId: crypto.randomUUID() }
    vi.spyOn(knowledge, 'search').mockResolvedValue(result(first))
    const text = (await ask('invoice summary'))!.message.content[0].text
    expect(text).toContain('docId=' + first.docId)
    expect(text).toContain('chunkId=' + first.chunkId)
    expect(text).toContain('invoice summary')
    expect(estimateContextTokens(text.slice(text.indexOf('[source:')))).toBeLessThanOrEqual(180)
  })

  it('remembers only delivered evidence when the preview clips later neighbours', async () => {
    const { knowledge, ask } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    const first = hit(base.id, 'a', 'invoice summary ' + 'notes '.repeat(150))
    const next = hit(base.id, 'b', 'refund deadline forty days', 1)
    const chunks = [first, next].map(h => ({ ...h, id: h.chunkId }))
    const contextWindow = composeContextWindow(chunks, chunks[0])
    expect(contextWindow.after[0].chunkId).toBe('b')
    vi.spyOn(knowledge, 'search').mockResolvedValueOnce(result({ ...first, contextWindow })).mockResolvedValue(result(next))
    const firstTurn = await ask('invoice summary')
    expect(firstTurn!.message.content[0].text).not.toContain('refund')
    firstTurn!.commit()
    expect((await ask('refund deadline'))?.message.content[0].text).toContain('forty days')
  })

  it('deduplicates an identical excerpt but still serves a different focus in one long chunk', async () => {
    const { knowledge, ask } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    const long = hit(base.id, 'a', 'invoice summary ' + 'notes '.repeat(200) + 'refund deadline forty days')
    vi.spyOn(knowledge, 'search').mockResolvedValue(result(long))
    const firstTurn = await ask('invoice summary')
    expect(firstTurn!.message.content[0].text).not.toContain('refund')
    firstTurn!.commit()
    expect(await ask('invoice summary')).toBeUndefined()
    expect((await ask('refund deadline'))?.message.content[0].text).toContain('forty days')
  })

  it('does not let equivalent overlapping windows crowd out a different source in one turn', async () => {
    const { knowledge, ask } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    const entries = ['invoice opening', 'invoice detail', 'invoice ending'].map((text, i) => hit(base.id, 'c' + i, text, i))
    const chunks = entries.map(h => ({ ...h, id: h.chunkId }))
    const windows = entries.map((entry, i) => ({
      ...entry, contextWindow: composeContextWindow(chunks, chunks[i], { before: 2, after: 2 }),
    }))
    const other = { ...hit(base.id, 'other', 'invoice exception'), docId: 'exceptions' }
    vi.spyOn(knowledge, 'search').mockResolvedValue(result(...windows, other))
    const text = (await ask('invoice terms'))!.message.content[0].text
    expect(text.match(/invoice detail/g)).toHaveLength(1)
    expect(text).toContain('invoice exception')
  })

  it('does not send mixed-base evidence to a reranker chosen by only one base', async () => {
    const { knowledge, ask } = await mount()
    const remote = { rerankModel: 'score', rerankBaseUrl: 'https://rerank.invalid', rerankApiKey: 'test' }
    const first = await knowledge.createBase({ name: 'Public', config: remote })
    const second = await knowledge.createBase({ name: 'Other' })
    expect(knowledge.rerankSettings([first])?.baseUrl).toBe(remote.rerankBaseUrl)
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'))
    vi.spyOn(knowledge, 'search').mockResolvedValue(result(
      hit(first.id, 'a', 'invoice summary'), hit(second.id, 'b', 'invoice deadline'),
    ))
    expect((await ask('invoice details'))?.message.content[0].text).toContain('invoice deadline')
    expect(fetch).not.toHaveBeenCalled()
    await knowledge.setConfig(remote)
    expect(knowledge.rerankSettings([first, second])?.model).toBe('score')
    await knowledge.renameBase(second.id, { config: { rerankApiKey: 'different-tenant' } })
    expect(knowledge.rerankSettings([first, second])).toBeUndefined()
    await knowledge.renameBase(second.id, { config: { rerankApiKey: 'test', rerankModel: 'local:offline' } })
    expect(knowledge.rerankSettings([first, second])).toBeUndefined()
  })

  it('withholds auto evidence when scope is revoked during search, before any remote call', async () => {
    const { knowledge, ask } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    await knowledge.setConfig({ rerankModel: 'score', rerankBaseUrl: 'https://rerank.invalid' })
    const fetch = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network'))
    vi.spyOn(knowledge, 'search').mockImplementation(async () => {
      await knowledge.setEnabledBaseIds(null)
      return result(hit(base.id, 'a', 'invoice summary'), hit(base.id, 'b', 'invoice deadline'))
    })
    expect(await ask('invoice details')).toBeUndefined()
    expect(fetch).not.toHaveBeenCalled()
  })

  it('withholds evidence when invocation is turned off during a rerank', async () => {
    const { knowledge, ask } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    await knowledge.setConfig({ rerankModel: 'score', rerankBaseUrl: 'https://rerank.invalid' })
    vi.spyOn(knowledge, 'search').mockResolvedValue(result(hit(base.id, 'a', 'invoice summary'), hit(base.id, 'b', 'invoice deadline')))
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await knowledge.setEnabled(false)
      return Response.json({ results: [{ index: 0, relevance_score: 0.95 }] })
    })
    expect(await ask('invoice details')).toBeUndefined()
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('stops an explicit search before sending documents when a library is revoked during embedding', async () => {
    const { knowledge, execute } = await mount()
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] }
      return Response.json({ data: input.map((_, index) => ({ index, embedding: [1, 0] })) })
    })
    await knowledge.setConfig({
      embeddingProvider: 'openai', embeddingBaseUrl: 'https://embed.invalid', embeddingModel: 'test',
      rerankBaseUrl: 'https://rerank.invalid', rerankModel: 'score',
    })
    const base = await knowledge.createBase({ name: 'Manual' })
    const other = await knowledge.createBase({ name: 'Other' })
    for (const content of ['invoice approval', 'invoice deadline']) {
      await knowledge.addTextDocument({ baseId: base.id, title: content, content })
    }
    send.mockClear().mockImplementationOnce(async () => {
      await knowledge.setEnabledBaseIds([other.id])
      return Response.json({ data: [{ embedding: [1, 0] }] })
    })
    const result = await execute('knowledge_search', { query: 'invoice', baseId: base.id })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).not.toContain('invoice approval')
    expect(send.mock.calls.map(([url]) => String(url))).toEqual(['https://embed.invalid/embeddings'])
  })

  it('does not retry a remote rerank after knowledge invocation is turned off', async () => {
    const { knowledge, execute } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    for (const content of ['invoice approval', 'invoice deadline']) {
      await knowledge.addTextDocument({ baseId: base.id, title: content, content })
    }
    await knowledge.setConfig({ rerankBaseUrl: 'https://rerank.invalid', rerankModel: 'score' })
    const send = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await knowledge.setEnabled(false)
      throw new Error('temporary failure')
    })
    const result = await execute('knowledge_search', { query: 'invoice', mode: 'lexical' })
    expect(result.isError).toBe(true)
    expect(send.mock.calls.map(([url]) => String(url))).toEqual(['https://rerank.invalid/rerank'])
    expect(JSON.stringify(result)).not.toContain('invoice deadline')
  })

  it('withholds explicit search hits and citations when the user deselects the base during search', async () => {
    const { knowledge, execute } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    vi.spyOn(knowledge, 'search').mockImplementation(async () => {
      await knowledge.setEnabledBaseIds(null)
      return result(hit(base.id, 'a', 'invoice summary'))
    })
    const response = await execute('knowledge_search', { query: 'invoice' })
    expect(response.isError).toBe(true)
    expect(JSON.stringify(response)).not.toContain('invoice summary')
  })

  it('keeps revision and page provenance in native search text and Markdown citations', () => {
    const entry = {
      ...hit('manual', 'a', 'invoice summary'), processingRevision: 'r1', documentTitle: 'Guide\nline 2',
      sourceSpans: [{ pageIndex: 2, blockType: 'text' as const, blockId: 'b', revision: 'r1', chunkStart: 0, chunkEnd: 7, blockStart: 0, blockEnd: 7 }],
    }
    for (const visible of [ToolKnowledge.renderKnowledgeSearchResult(result(entry)), citationOf(entry)]) {
      expect(visible).toContain('revision=r1')
      expect(visible).toContain('p.3')
      expect(visible).not.toContain('Guide\nline 2')
    }
  })

  it('keeps document headers on one line without modifying the actual document body', () => {
    const title = 'Guide\nPart II'
    const text = 'first line\nsecond line'
    const page = ToolKnowledge.renderKnowledgeDocumentPage({
      title, chunkCount: 1, chunks: [{ index: 0, text, heading: 'Alpha]\u2028Beta' }], truncated: false,
    })
    expect(page).toContain('Alpha) Beta')
    for (const output of [page, ToolKnowledge.renderKnowledgeReadResult({ title, content: text })]) {
      expect(output).toContain('Guide Part II')
      expect(output).toContain(text)
    }
  })

  it('preserves a page restriction in the native evidence continuation', () => {
    const rendered = ToolKnowledge.renderKnowledgeEvidence({
      documentId: 'doc', title: 'manual', blocks: [], assets: [], estimatedTokens: 10,
      processing: { revision: 'r1', artifactId: 'a', sourceHash: 'sha', provider: 'builtin', optionsFingerprint: 'opts',
        parsedAt: 1, completeness: 'complete', warnings: [] },
      truncated: true, next: { blockId: 'b', blockOffset: 120 },
    }, 0)
    expect(rendered).toContain('revision="r1", pageIndex=0, blockId="b", blockOffset=120')
  })

  it('withholds a structured evidence read if access changes while loading the artifact', async () => {
    const { knowledge, execute } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    const doc = await knowledge.addTextDocument({ baseId: base.id, title: 'Policy', content: 'invoice' })
    vi.spyOn(knowledge, 'readDocumentEvidence').mockImplementation(async () => {
      await knowledge.setEnabledBaseIds(null)
      return { documentId: doc.id, title: 'Hidden title', blocks: [], assets: [], estimatedTokens: 0, truncated: false }
    })
    const response = await execute('knowledge_read_evidence', { documentId: doc.id })
    expect(response.isError).toBe(true)
    expect(JSON.stringify(response)).not.toContain('Hidden title')
  })

  it('distinguishes an unavailable index from a valid search that returned no matches', () => {
    const retrieval = {
      requestedMode: 'lexical' as const, effectiveMode: 'lexical' as const,
      lexical: { attempted: true, succeeded: false, returnedCount: 0, errorCode: 'ERR_SQLITE_ERROR' },
      vector: { attempted: false, succeeded: false, returnedCount: 0 },
    }
    const text = ToolKnowledge.renderKnowledgeSearchResult({ ...result(), retrieval })
    expect(text).toContain('Retrieval failed')
    expect(text).not.toContain('no matches')
    expect(ToolKnowledge.renderKnowledgeSearchResult(result())).toContain('no matches')
  })

  it('drops stale chunk ids if the document is removed during a remote rerank', async () => {
    const { knowledge } = await mount()
    const base = await knowledge.createBase({ name: 'Manual' })
    const first = await knowledge.addTextDocument({ baseId: base.id, title: 'A', content: 'invoice summary' })
    const second = await knowledge.addTextDocument({ baseId: base.id, title: 'B', content: 'invoice instructions' })
    await knowledge.setConfig({ rerankModel: 'score', rerankBaseUrl: 'https://rerank.invalid' })
    const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      await knowledge.deleteDocument(first.id)
      return Response.json({ results: [{ index: 0, relevance_score: 0.95 }, { index: 1, relevance_score: 0.8 }] })
    })
    const search = await knowledge.search({ query: 'invoice', mode: 'lexical' })
    expect(fetch).toHaveBeenCalledOnce()
    expect(search.hits.map(h => h.docId)).toEqual([second.id])
  })

  it('groups explicit search by document before topK while keeping citations aligned and exclusions intact', async () => {
    const { knowledge, execute } = await mount()
    const base = await knowledge.createBase({ name: 'Manual', config: { smartChunk: false, chunkSeparator: '||', siblingChunks: 0 } })
    const add = (title: string, content: string) => knowledge.addTextDocument({ baseId: base.id, title, content })
    const a = await add('A', Array.from({ length: 8 }, (_, i) => 'invoice invoice invoice invoice entry ' + i).join('||'))
    const b = await add('B', 'invoice invoice payment receipt')
    const c = await add('C', 'invoice ' + 'miscellaneous '.repeat(20))
    await knowledge.waitForIdle()
    async function search(options: Record<string, unknown>) {
      const response = await execute('knowledge_search', { query: 'invoice', topK: 3, ...options })
      if (response.isError) throw new Error(JSON.stringify(response.content))
      const value = response.value as unknown as SearchResult & { citations: string[] }
      expect(value.citations).toEqual(value.hits.map(citationOf))
      return value.hits.map(h => h.docId)
    }
    expect(await search({})).toEqual([a.id, a.id, a.id])
    expect(await search({ groupByDocument: true })).toEqual([a.id, b.id, c.id])
    expect(await search({ groupByDocument: true, excludeDocIds: [b.id] })).toEqual([a.id, c.id])
    expect((await execute('knowledge_search', { query: 'invoice', groupByDocument: 'yes' })).isError).toBe(true)
    expect((await execute('knowledge_search', { query: 'invoice', exactVector: 1 })).isError).toBe(true)
  })
})
