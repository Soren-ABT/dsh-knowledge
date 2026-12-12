import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import * as NativeToolExecutor from '@deepseek-ai/dsh-tool-executor-native'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { estimateContextTokens, KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'
import type { DirectorySyncResult, KnowledgeBase, KnowledgeDocument } from '../src/knowledge/types.js'
import * as ToolKnowledge from '../src/tool-knowledge/index.js'

const DEFAULT_CONFIG: Config = {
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

interface Harness {
  ctx: Context
  knowledge: KnowledgeService
  primaryBase: KnowledgeBase
  foreignBase: KnowledgeBase
  primaryDoc: KnowledgeDocument
  foreignDoc: KnowledgeDocument
  grepDoc: KnowledgeDocument
}

function fakeWebServer() {
  return { register: () => () => {} }
}

async function mountHarness(config: Partial<Config> = {}): Promise<Harness> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, ...config })
  await ctx.plugin(ToolKnowledge)
  const knowledge = ctx.get('knowledge') as unknown as KnowledgeService
  const primaryBase = await knowledge.createBase({
    name: 'primary',
    config: { smartChunk: false, chunkSeparator: '||', siblingChunks: 1 },
  })
  const foreignBase = await knowledge.createBase({
    name: 'foreign',
    config: { smartChunk: false, chunkSeparator: '||', siblingChunks: 1 },
  })
  const primaryDoc = await knowledge.addTextDocument({
    baseId: primaryBase.id,
    title: 'primary manual',
    content: 'alpha opening evidence||needle invoice policy||alpha continuation evidence||alpha final evidence',
  })
  const foreignDoc = await knowledge.addTextDocument({
    baseId: foreignBase.id,
    title: 'foreign manual',
    content: 'foreign opening||foreign needle evidence||foreign ending',
  })
  const grepDoc = await knowledge.addTextDocument({
    baseId: primaryBase.id,
    title: 'grep manual',
    content: 'first line\ninvoice CODE-42 amount is 120\nlast line',
  })
  await knowledge.waitForIdle()
  return { ctx, knowledge, primaryBase, foreignBase, primaryDoc, foreignDoc, grepDoc }
}

let callSequence = 0
const signal = new AbortController().signal

async function execute(ctx: Context, name: string, args: unknown): Promise<ToolExecutionResult> {
  const id = ToolCallId(`knowledge-contract-${++callSequence}`)
  const batch = await ctx.tools.execute({
    signal,
    calls: [{ type: 'tool-call', id, name, arguments: JSON.stringify(args) }],
  })
  const [outcome] = batch.results
  if (outcome?.callId !== id) throw new Error(`DSH returned no matching result for ${name}`)
  return outcome.result
}

function resultText(result: ToolExecutionResult): string {
  return result.content
    .filter((block): block is Extract<typeof block, { type: 'text' }> => block.type === 'text')
    .map(block => block.text)
    .join('\n')
}

function valueOf<T>(result: ToolExecutionResult): T {
  expect(result.isError, resultText(result)).toBe(false)
  if (result.isError) throw new Error(resultText(result))
  return result.value as unknown as T
}

function expectToolError(result: ToolExecutionResult, pattern: RegExp): void {
  expect(result.isError).toBe(true)
  expect(resultText(result)).toMatch(pattern)
}

describe('model-facing knowledge tool contracts', () => {
  let harness: Harness

  beforeAll(async () => {
    harness = await mountHarness()
  })

  afterAll(() => harness?.ctx.fiber.dispose())

  beforeEach(async () => {
    await harness.knowledge.setEnabled(true)
    await harness.knowledge.setEnabledBaseIds([])
    await harness.knowledge.setConfig({ injectUsagePrompt: true, acknowledgeFirst: true })
  })

  it('pages long inventories with bounded rows and stable continuation in both tool views', async () => {
    const { knowledge, ctx } = harness
    const base = await knowledge.createBase({ name: 'paged inventory' })
    onTestFinished(() => knowledge.deleteBase(base.id))
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    for (let i = 0; i < 110; i++) await store.putDocument({ id: 'item-' + i, baseId: base.id, title: 'An unusually long title '.repeat(100) + i,
      sourceType: 'text', charCount: 0, chunkCount: 0, createdAt: i })
    for (const tool of ['knowledge_list_bases', 'knowledge_list_documents']) {
      let offset = 0
      const seen = new Set<string>()
      for (;;) {
        const result = await execute(ctx, tool, { baseId: base.id, limit: 100, offset })
        const value = valueOf<{ nextOffset?: number; totalItems: number; nodes?: Array<{ docId: string }>; documents?: Array<{ id: string }> }>(result)
        expect(value.totalItems).toBe(110)
        expect(JSON.stringify(value).length).toBeLessThan(12500)
        for (const id of value.nodes?.map(n => n.docId) ?? value.documents!.map(n => n.id)) { expect(seen.has(id)).toBe(false); seen.add(id) }
        if (value.nextOffset === undefined) break
        expect(resultText(result)).toContain('offset ' + value.nextOffset)
        expect(value.nextOffset).toBeGreaterThan(offset)
        offset = value.nextOffset
      }
      expect(seen.size).toBe(110)
      expect(resultText(await execute(ctx, tool, { baseId: base.id, offset: 110 }))).toContain('End of results')
    }
  })

  it('reports a degraded single-document repair without passing provider details to the model', async () => {
    const { knowledge, primaryBase, primaryDoc, ctx } = harness
    const spy = vi.spyOn(knowledge, 'reindexDocument').mockResolvedValueOnce({ ...primaryDoc, embeddingError: 'provider details' })
    try {
      const result = await execute(ctx, 'knowledge_reindex_document', { baseId: primaryBase.id, documentId: primaryDoc.id })
      expect(valueOf(result)).toMatchObject({ lexicalOnlyAfterFailure: true })
      expect(resultText(result)).toContain('Only lexical search')
      expect(resultText(result)).not.toContain('provider details')
    } finally { spy.mockRestore() }
  })

  it('lets an agent discover a bound directory and observes partial sync failures', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-tool-sync-'))
    const base = await harness.knowledge.createBase({ name: 'agent wiki' })
    onTestFinished(async () => { await harness.knowledge.deleteBase(base.id); await rm(path, { recursive: true, force: true }) })
    const source = await harness.knowledge.importDirectoryTree(base.id, path)
    const listed = valueOf<{ documents: Array<{ id: string; sourceType: string; sourcePath?: string }> }>(await execute(harness.ctx, 'knowledge_list_documents', { baseId: base.id }))
    expect(listed.documents).toContainEqual(expect.objectContaining({ id: source.sourceId, sourceType: 'directory', sourcePath: expect.any(String) }))
    await writeFile(join(path, 'paper.md'), 'New research evidence with $E=mc^2$.')
    await writeFile(join(path, 'broken.pptx'), Buffer.from('invalid presentation'))
    const result = await execute(harness.ctx, 'knowledge_reindex_document', { baseId: base.id, documentId: source.sourceId })
    const value = valueOf<{ sync: DirectorySyncResult }>(result)
    expect(value.sync).toMatchObject({ status: 'partial', created: 1, failed: 1 })
    expect(value.sync.items).toContainEqual(expect.objectContaining({ relativePath: 'broken.pptx', action: 'failed', error: expect.objectContaining({ message: expect.any(String) }) }))
    expect(resultText(result)).toContain('failed=1')
    expect(resultText(result)).toContain('broken.pptx')
    const sweep = await execute(harness.ctx, 'knowledge_reindex_base', { baseId: base.id })
    const baseResult = valueOf<{ failed: number; items: unknown[] }>(sweep)
    expect(resultText(sweep)).toContain('Source roots reindexed=')
    expect(resultText(sweep)).toContain(`failed items=${baseResult.failed}`)
    expect(baseResult.failed).toBeGreaterThan(0)
    expect(baseResult.items.length).toBeGreaterThan(0)
  })

  it('returns a schema-valid lower bound when quota stops a directory rescan', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-tool-quota-'))
    const { knowledge, ctx } = harness
    const base = await knowledge.createBase({ name: 'quota tree' })
    onTestFinished(async () => { await knowledge.deleteBase(base.id); await rm(path, { recursive: true, force: true }) })
    const source = await knowledge.importDirectoryTree(base.id, path, undefined, 'tool-payer')
    knowledge.setUserControls('tool-payer', { storageLimitBytes: 1 })
    await writeFile(join(path, 'new.md'), 'New evidence')
    const result = await execute(ctx, 'knowledge_reindex_document', { baseId: base.id, documentId: source.sourceId })
    expect(valueOf<{ sync: DirectorySyncResult }>(result).sync).toMatchObject({ status: 'partial', failed: 1, unprocessed: 0 })
    expect(resultText(result)).toContain('other folders may remain unscanned')
  })

  it('lists base names once and leaves behavioral guidance in the search tool (#36)', async () => {
    const assembly = await harness.ctx.systemPrompt.assemble()
    const usage = assembly.sections.find(section => section.name === 'knowledge:usage')
    const text = usage?.text ?? ''
    // Names are paired with their ids so the model can target a base, and the
    // guidance lives here rather than being duplicated by every tool schema.
    expect(text).toContain(`Selected internal knowledge bases: primary (${harness.primaryBase.id}), foreign (${harness.foreignBase.id}).`)
    expect(text).toContain('Before searching or answering')
    expect(text).toContain('Use them for questions about policies, reports, contracts')
    expect(text).toContain('Otherwise cite the source label')
    expect(text).not.toContain('extraQueries')
    expect(text).not.toContain('proactively')
  })

  it('hides a reconciling shared drive item in model reads, outlines and counts', async () => {
    const { ctx, knowledge, primaryBase, primaryDoc, grepDoc } = await mountHarness({ authMode: 'ad' })
    onTestFinished(() => ctx.fiber.dispose())
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const managed = store.getDocument(primaryDoc.id)!
    await store.putDocument({ ...managed, sharePointDriveId: 'drive', sharePointItemId: 'item' })
    const base = store.getBase(primaryBase.id)!
    await store.putBase({ ...base, config: { ...base.config, shared: true, sharepoint: { driveId: 'drive', target: 'drive', reconciliation: 'pending' } } })
    for (const name of ['knowledge_get_document', 'knowledge_read_document', 'knowledge_read_evidence']) {
      expectToolError(await execute(ctx, name, { documentId: managed.id }), /not found/i)
    }
    const listing = valueOf<{ documents: Array<{ id: string }> }>(await execute(ctx, 'knowledge_list_documents', { baseId: base.id }))
    expect(listing.documents.map(doc => doc.id)).toEqual([grepDoc.id])
    const outline = valueOf<{ nodes: Array<{ docId: string }> }>(await execute(ctx, 'knowledge_list_bases', { baseId: base.id }))
    expect(outline.nodes.map(doc => doc.docId)).toEqual([grepDoc.id])
    const bases = valueOf<{ bases: Array<{ id: string; documentCount: number }> }>(await execute(ctx, 'knowledge_list_bases', {}))
    expect(bases.bases.find(row => row.id === base.id)?.documentCount).toBe(1)
    expect(valueOf(await execute(ctx, 'knowledge_stats', { baseId: base.id }))).toMatchObject({ documentCount: 1 })
    await store.putBase({ ...base, config: { ...base.config, shared: true, sharepoint: { driveId: 'drive', target: 'drive' } } })
    expect(valueOf(await execute(ctx, 'knowledge_stats', { baseId: base.id }))).toMatchObject({ documentCount: 2 })
  })

  it('accepts permission diagnostics in a light search without hits', async () => {
    const acl = { mode: 'postfilter' as const, checked: 1, hidden: 1, elapsedMs: 3 }
    const mock = vi.spyOn(harness.knowledge, 'search').mockResolvedValueOnce({
      query: 'probe', mode: 'lexical', total: 0, hits: [], reranked: false, elapsedMs: 4, acl,
    })
    try {
      expect(valueOf(await execute(harness.ctx, 'knowledge_search', { query: 'probe' }))).toMatchObject({ hits: [], acl })
    } finally { mock.mockRestore() }
  })

  it('reports the final rank fusion for deep research, including follow-ups', async () => {
    const { ctx, knowledge, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const result = await knowledge.deepResearch({ query: 'needle invoice policy', mode: 'lexical', baseId: primaryBase.id })
    expect(result.research.rounds).toBeGreaterThan(1)
    expect(result).toMatchObject({ scoreKind: 'rrf', reranked: false, mode: 'lexical' })
    expect(result).not.toHaveProperty('rerank')
    expect(result.hits.length).toBeGreaterThan(0)
  })

  it('reports reranking for each pass while keeping the final fusion score', async () => {
    const { ctx, knowledge, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const search = knowledge.searchAuthorized.bind(knowledge)
    let pass = 0
    vi.spyOn(knowledge, 'searchAuthorized').mockImplementation(async (...args) => {
      const result = await search(...args)
      const applied = ++pass === 1
      return { ...result, reranked: applied, rerank: {
        configured: true, provider: 'local', model: 'fixture', applied, status: applied ? 'applied' : 'skipped',
        attempted: applied, candidateCount: result.hits.length,
        ...(!applied && { error: { code: 'busy' as const, message: 'busy', retryable: true } }),
      } }
    })
    const result = await knowledge.deepResearch({ query: 'needle invoice policy', mode: 'lexical', baseId: primaryBase.id })
    expect(result).toMatchObject({ scoreKind: 'rrf', reranked: false })
    expect(result.research.reranks?.slice(0, 2)).toEqual([
      { round: 1, status: 'applied' }, { round: 2, status: 'skipped', errorCode: 'busy' },
    ])
    expect(ToolKnowledge.renderKnowledgeSearchResult(result)).toContain('Round 2 rerank skipped (busy)')
  })

  it('distinguishes unavailable retrieval from a completed search with no matches', () => {
    const idle = { attempted: false, succeeded: false, returnedCount: 0 }
    const failed = { ...idle, attempted: true, errorCode: 'embedding_unavailable' }
    const completed = { ...idle, attempted: true, succeeded: true }
    const render = (lexical = idle, vector = idle) => ToolKnowledge.renderKnowledgeSearchResult({
      query: 'probe', mode: 'hybrid', total: 0, hits: [], reranked: false, elapsedMs: 4,
      retrieval: { requestedMode: 'hybrid', effectiveMode: 'hybrid', lexical, vector },
    })
    expect(render()).toContain('search unavailable')
    expect(render(idle, failed)).toContain('vector (embedding_unavailable)')
    expect(render(idle, failed)).not.toContain('no matches')
    expect(render(completed, failed)).toContain('no matches')
    expect(render(completed, failed)).toContain('vector (embedding_unavailable)')
  })

  it('clamps deep-search limits before the first round and after fusion', async () => {
    const { ctx, knowledge, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    for (const title of ['one', 'two']) await knowledge.addTextDocument({
      baseId: primaryBase.id, title, content: 'needle invoice policy ' + title,
    })
    const spy = vi.spyOn(knowledge, 'searchAuthorized')
    const request = { query: 'needle invoice policy', mode: 'lexical' as const, baseId: primaryBase.id }
    const many = await knowledge.deepResearch({ ...request, topK: 100 })
    expect(many.hits.length).toBeGreaterThan(1)
    expect(spy.mock.calls[0]?.[1].topK).toBe(50)
    expect((await knowledge.deepResearch({ ...request, topK: 1.5 })).hits).toHaveLength(1)
    spy.mockClear()
    await knowledge.deepResearch(request)
    expect(spy.mock.calls[0]?.[1].topK).toBe(20)
  })

  it('drops first-round evidence and follow-up notes after its publication changes', async () => {
    const { ctx, knowledge, primaryDoc, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const search = knowledge.searchAuthorized.bind(knowledge)
    let rounds = 0
    vi.spyOn(knowledge, 'searchAuthorized').mockImplementation(async (...args) => {
      if (++rounds === 2) await knowledge.deleteDocument(primaryDoc.id)
      return search(...args)
    })
    const result = await knowledge.deepResearch({ query: 'needle invoice policy', mode: 'lexical', baseId: primaryBase.id })
    expect(rounds).toBeGreaterThan(1)
    expect(result.hits.some(hit => hit.docId === primaryDoc.id)).toBe(false)
    expect(result.research.notes.join(' ')).not.toContain(primaryDoc.title)
  })

  it('invalidates prepared auto-retrieve context before delivery when a source is replaced', async () => {
    const { ctx, knowledge, primaryDoc, primaryBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    await knowledge.setEnabledBaseIds([primaryBase.id])
    const background = await ToolKnowledge.buildAutoRetrieveMessage(knowledge, { id: 'guarded-context', inject() {} }, 'What is the needle invoice policy?')
    expect(background?.current()).toBe(true)
    await knowledge.deleteDocument(primaryDoc.id)
    expect(background?.current()).toBe(false)
  })

  it('drains active searches before closing storage and forwards the model invocation signal', async () => {
    const { ctx, knowledge } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const engine = (knowledge as unknown as { searchEngine: import('../src/knowledge/search.js').KnowledgeSearch }).searchEngine
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const events: string[] = []
    const close = store.close.bind(store)
    vi.spyOn(store, 'close').mockImplementation(async () => { events.push('close'); return close() })
    let arrived!: () => void
    let seen = new Promise<void>(resolve => { arrived = resolve })
    vi.spyOn(engine, 'search').mockImplementation(async (_request, options) => {
      const signal = options!.signal!
      arrived()
      await new Promise<void>(resolve => signal.addEventListener('abort', () => setTimeout(resolve, 8), { once: true }))
      events.push('settled')
      throw signal.reason
    })
    const abort = new AbortController()
    const call = ctx.tools.execute({ signal: abort.signal, calls: [{ type: 'tool-call', id: ToolCallId('cancel-search'), name: 'knowledge_search', arguments: JSON.stringify({ query: 'fixture' }) }] })
    await seen
    abort.abort()
    await call.catch(() => {})
    await vi.waitFor(() => expect(events).toEqual(['settled']))
    seen = new Promise<void>(resolve => { arrived = resolve })
    const inflight = knowledge.deepResearch({ query: 'fixture' }).catch(() => {})
    await seen
    await ctx.fiber.dispose()
    await inflight
    expect(events).toEqual(['settled', 'settled', 'close'])
  })

  it('never borrows one base’s remote reranker for an unrelated base', async () => {
    const { ctx, knowledge, primaryBase, foreignBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const settings = { autoRetrieve: true, rerankBaseUrl: 'https://one.invalid', rerankModel: 'ranker' }
    await knowledge.renameBase(primaryBase.id, { config: settings })
    expect(knowledge.rerankSettings([primaryBase])?.baseUrl).toBe(settings.rerankBaseUrl)
    expect(knowledge.rerankSettings([primaryBase, foreignBase])).toBeUndefined()
    await knowledge.renameBase(foreignBase.id, { config: settings })
    expect(knowledge.rerankSettings([primaryBase, foreignBase])?.baseUrl).toBe(settings.rerankBaseUrl)
  })

  it('omits the acknowledgement instruction when the operator turns it off', async () => {
    await harness.knowledge.setConfig({ acknowledgeFirst: false })
    const text = (await harness.ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'knowledge:usage')?.text ?? ''
    expect(text).toContain('Selected internal knowledge bases:')
    expect(text).not.toContain('Before searching or answering')
    await harness.knowledge.setConfig({ acknowledgeFirst: true })
  })

  it.each(['idle', 'disposed'])('ignores late provider selections after %s and permits agent ID reuse', async state => {
    const { knowledge, ctx } = harness
    const service = knowledge as unknown as {
      selectInteractiveProvider(id: string, next: () => Promise<{ provider: string }>): Promise<{ provider: string }>
    }
    const begin = vi.spyOn(knowledge, 'beginInteractiveEmbedding')
    const agent = { id: 'delayed-selection' }
    try {
      let resolve!: (value: { provider: string }) => void
      const old = service.selectInteractiveProvider(agent.id, () => new Promise(done => { resolve = done }))
      if (state === 'disposed') ctx.emit('agent/disposed', { agent } as never)
      else ctx.emit('agent/status', { agent, status: 'idle' } as never)
      const fresh = service.selectInteractiveProvider(agent.id, async () => ({ provider: 'local' }))
      resolve({ provider: 'local' })
      await Promise.all([old, fresh])
      expect(begin).toHaveBeenCalledExactlyOnceWith(agent.id)
    } finally {
      begin.mockRestore()
      knowledge.endInteractiveEmbedding(agent.id)
    }
  })

  it('forgets omissions and releases interactive work when an agent is disposed', () => {
    const { knowledge, ctx } = harness
    expect(() => knowledge.omitChunks(undefined, ['passage'])).toThrow('active conversation')
    knowledge.omitChunks('first-chat', ['passage'])
    knowledge.omitChunks('second-chat', ['other'])
    knowledge.beginInteractiveEmbedding('first-chat')
    const end = vi.spyOn(knowledge, 'endInteractiveEmbedding')
    try {
      ctx.emit('agent/disposed', { agent: { id: 'first-chat' } } as never)
      expect(end).toHaveBeenCalledWith('first-chat')
      expect(knowledge.omittedFor('first-chat').size).toBe(0)
      expect(knowledge.omittedFor('second-chat').has('other')).toBe(true)
      expect(knowledge.omitChunks('first-chat', ['passage'])).toBe(1)
    } finally {
      end.mockRestore()
      for (const id of ['first-chat', 'second-chat']) ctx.emit('agent/disposed', { agent: { id } } as never)
    }
  })

  it('updates manual guidance on a live profile without registering the tool again', async () => {
    const { ctx, knowledge } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const usage = async () => (await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'knowledge:usage')?.text ?? ''
    for (const autoRetrieveMode of ['manual', 'every', 'manual'] as const) {
      await knowledge.setConfig({ autoRetrieveMode, autoRetrieve: true, injectUsagePrompt: true })
      expect((await usage()).includes('Automatic retrieval is off')).toBe(autoRetrieveMode === 'manual')
    }
    await knowledge.setConfig({ injectUsagePrompt: false })
    expect(await usage()).toBe('')
  })

  it('honors acknowledgement overrides only for bases in the prompt', async () => {
    const { ctx, knowledge, primaryBase, foreignBase } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const usage = async () => (await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'knowledge:usage')?.text ?? ''
    await knowledge.setConfig({ acknowledgeFirst: false, injectUsagePrompt: true })
    await knowledge.renameBase(primaryBase.id, { config: { acknowledgeFirst: true } })
    const mixed = await usage()
    expect(mixed).toContain('Before searching a base marked [acknowledge first]')
    expect(mixed).toContain(`primary (${primaryBase.id}) [acknowledge first]`)
    expect(mixed).not.toContain(`foreign (${foreignBase.id}) [acknowledge first]`)
    await knowledge.renameBase(primaryBase.id, { config: { injectUsagePrompt: false } })
    const selected = await usage()
    expect(selected).not.toContain(primaryBase.id)
    expect(selected).toContain('knowledge_list_bases for the full current list')
    expect(knowledge.resolveInvocationScope().enabled.some(base => base.id === primaryBase.id)).toBe(true)
    await knowledge.renameBase(primaryBase.id, { config: { injectUsagePrompt: true } })
    await knowledge.setEnabledBaseIds([foreignBase.id])
    expect(await usage()).not.toContain('[acknowledge first]')
    await knowledge.setEnabledBaseIds([primaryBase.id])
    expect(await usage()).toContain('Before searching or answering')
    await knowledge.setConfig({ acknowledgeFirst: true })
    await knowledge.renameBase(primaryBase.id, { config: { acknowledgeFirst: false } })
    expect(await usage()).not.toContain('Before searching')
  })

  it('repairs malformed metadata in registered tool text and usage prompts (#51)', async () => {
    const { ctx, knowledge } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    const name = 'surrogate\uD83D\u{1F4DD}\uDCDD metadata'
    const safeName = 'surrogate\uFFFD\u{1F4DD}\uFFFD metadata'
    const assertSafeText = (result: ToolExecutionResult): void => {
      valueOf(result)
      const text = resultText(result)
      expect(text).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
      expect(text).toContain(safeName)
    }
    const created = await execute(ctx, 'knowledge_create_base', { name })
    const base = valueOf<{ id: string; name: string }>(created)
    expect(base.name).toBe(name)
    assertSafeText(created)
    const added = await execute(ctx, 'knowledge_add_document', {
      baseId: base.id, title: name, content: 'Unicode evidence for a local regression.',
    })
    const doc = valueOf<{ id: string; title: string }>(added)
    expect(doc.title).toBe(name)
    assertSafeText(added)
    await knowledge.waitForIdle()
    assertSafeText(await execute(ctx, 'knowledge_list_bases', {}))
    assertSafeText(await execute(ctx, 'knowledge_list_bases', { baseId: base.id }))
    assertSafeText(await execute(ctx, 'knowledge_list_documents', { baseId: base.id }))
    assertSafeText(await execute(ctx, 'knowledge_reindex_document', { baseId: base.id, documentId: doc.id }))
    const usage = (await ctx.systemPrompt.assemble()).sections.find(section => section.name === 'knowledge:usage')
    expect(usage?.text).toContain(safeName)
    expect(usage?.text).not.toContain(name)
    expect(knowledge.listBases().find(item => item.id === base.id)?.name).toBe(name)
  })

  it('can suppress the usage section while knowledge_search remains usable (#36)', async () => {
    await harness.knowledge.setConfig({ injectUsagePrompt: false })
    const assembly = await harness.ctx.systemPrompt.assemble()
    expect(assembly.sections.find(section => section.name === 'knowledge:usage')?.text ?? '').toBe('')
    expect(harness.knowledge.getConfig().autoRetrieve).toBe(true)
    const result = await execute(harness.ctx, 'knowledge_search', { query: 'needle invoice', mode: 'lexical' })
    expect(valueOf<{ hits: unknown[] }>(result).hits.length).toBeGreaterThan(0)
  })

  it('honors per-base prompt preferences independently of search scope (#36)', async () => {
    await harness.knowledge.renameBase(harness.foreignBase.id, { config: { ...harness.foreignBase.config, injectUsagePrompt: false } })
    const assembly = await harness.ctx.systemPrompt.assemble()
    const text = assembly.sections.find(section => section.name === 'knowledge:usage')?.text ?? ''
    expect(text).toContain(`primary (${harness.primaryBase.id})`)
    expect(text).not.toContain('foreign')
    expect(harness.knowledge.enabledBases().map(base => base.id)).toContain(harness.foreignBase.id)
    await harness.knowledge.renameBase(harness.foreignBase.id, { config: harness.foreignBase.config })
  })

  it('keeps legacy chunk pagination bounded and reports page continuation', async () => {
    const result = await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      chunkOffset: 1,
      chunkLimit: 2,
    })
    const value = valueOf<{
      readMode: 'page'
      chunks: Array<{ index: number; text: string }>
      nextChunkOffset?: number
      truncated: boolean
    }>(result)

    expect(value.readMode).toBe('page')
    expect(value.chunks.map(chunk => chunk.index)).toEqual([1, 2])
    expect(value.nextChunkOffset).toBe(3)
    expect(value.truncated).toBe(true)
    expect(resultText(result)).toContain('continue with chunkOffset=3')
  })

  it('reads an ordered context window through a stable chunk anchor', async () => {
    const chunks = harness.knowledge.listChunks(harness.primaryDoc.id)
    const result = await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      anchorChunkId: chunks[1].id,
      before: 1,
      after: 1,
      maxTokens: 128,
      focus: 'needle',
    })
    const value = valueOf<{
      readMode: 'context'
      contextWindow: {
        anchorChunkId: string
        anchorIndex: number
        before: Array<{ index: number }>
        anchor: { index: number; text: string }
        after: Array<{ index: number }>
      }
    }>(result)

    expect(value.readMode).toBe('context')
    expect(value.contextWindow.anchorChunkId).toBe(chunks[1].id)
    expect(value.contextWindow.anchorIndex).toBe(1)
    expect([
      ...value.contextWindow.before,
      value.contextWindow.anchor,
      ...value.contextWindow.after,
    ].map(chunk => chunk.index)).toEqual([0, 1, 2])
    expect(value.contextWindow.anchor.text).toContain('needle')
    expect(resultText(result)).toContain('>>>')
  })

  it('rejects pagination/anchor mixing and multiple anchor forms', async () => {
    const chunks = harness.knowledge.listChunks(harness.primaryDoc.id)
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      chunkOffset: 0,
      anchorChunkId: chunks[1].id,
    }), /pagination|chunkOffset|anchor/i)
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      anchorChunkId: chunks[1].id,
      anchorIndex: 1,
    }), /exactly one|anchorChunkId|anchorIndex/i)
  })

  it('rejects stale and mismatched anchors', async () => {
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      anchorChunkId: 'stale-chunk-id',
    }), /stale|no longer exists/i)

    const foreignAnchor = harness.knowledge.listChunks(harness.foreignDoc.id)[1]
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.primaryDoc.id,
      anchorChunkId: foreignAnchor.id,
    }), /does not belong/i)
  })

  it('enforces enabled-base scope for document reads and unscoped search', async () => {
    await harness.knowledge.setEnabledBaseIds([harness.primaryBase.id])
    expectToolError(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: harness.foreignDoc.id,
      chunkOffset: 0,
      chunkLimit: 1,
    }), /not enabled/i)

    const search = await execute(harness.ctx, 'knowledge_search', { query: 'needle', topK: 10 })
    const value = valueOf<{ hits: Array<{ baseId: string }> }>(search)
    expect(value.hits.length).toBeGreaterThan(0)
    expect(value.hits.every(hit => hit.baseId === harness.primaryBase.id)).toBe(true)
  })

  it.each([
    { query: '  needle  ', userMessage: 'unrelated fallback' },
    { query: '  ', userMessage: '  needle ' },
  ])('uses the first nonblank search input and returns documentTitle for $query', async args => {
    const result = await execute(harness.ctx, 'knowledge_search', args)
    const value = valueOf<{ query: string; hits: Array<{ documentTitle: string }> }>(result)
    expect(value.query).toBe('needle')
    expect(value.hits[0]?.documentTitle).toEqual(expect.any(String))
  })

  it('rejects stale single-base searches with either saved scope and depth', async () => {
    const { ctx, knowledge, primaryBase } = harness
    const stale = await knowledge.createBase({ name: 'temporary' })
    await knowledge.deleteBase(stale.id)
    for (const saved of [[], [primaryBase.id]]) {
      await knowledge.setEnabledBaseIds(saved)
      for (const depth of ['light', 'deep']) {
        expectToolError(await execute(ctx, 'knowledge_search', { query: 'needle', depth, baseId: stale.id }), /not enabled/i)
      }
    }
  })

  it('intersects a requested base list with the saved invocation scope', async () => {
    const { ctx, knowledge, primaryBase, foreignBase } = harness
    const search = async (baseIds: string[]) => valueOf<{ hits: { baseId: string }[] }>(
      await execute(ctx, 'knowledge_search', { query: 'needle', baseIds }),
    ).hits
    expect((await search([foreignBase.id])).map(hit => hit.baseId)).toContain(foreignBase.id)
    await knowledge.setEnabledBaseIds([primaryBase.id])
    const hits = await search([primaryBase.id, foreignBase.id])
    expect(hits.length).toBeGreaterThan(0)
    expect(hits.every(hit => hit.baseId === primaryBase.id)).toBe(true)
    expect(await search([foreignBase.id, 'missing'])).toEqual([])
    expect(await search([])).toEqual([])
    expectToolError(await execute(ctx, 'knowledge_search', { query: 'needle', baseId: foreignBase.id, baseIds: [] }), /either/)
  })

  it('treats empty document and source-type filters as match-nothing', async () => {
    const emptyDocuments = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle',
      docIds: [],
    }))
    expect(emptyDocuments.hits).toEqual([])

    const emptySourceTypes = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle',
      sourceTypes: [],
    }))
    expect(emptySourceTypes.hits).toEqual([])
  })

  it('forwards ID and title exclusions while retaining the enabled-base scope (#39)', async () => {
    await harness.knowledge.setEnabledBaseIds([harness.primaryBase.id])
    for (const exclusions of [
      { excludeDocIds: [harness.primaryDoc.id] },
      { titleExcludes: [' PRIMARY ', '', 'primary'] },
    ]) {
      const result = valueOf<{ hits: Array<{ docId: string; baseId: string }> }>(await execute(harness.ctx, 'knowledge_search', {
        query: 'invoice', topK: 10, ...exclusions,
      }))
      expect(result.hits.map(hit => hit.docId)).toEqual([harness.grepDoc.id])
      const absent = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
        query: 'needle', mode: 'lexical', ...exclusions,
      }))
      expect(absent.hits).toEqual([])
      expect(result.hits.every(hit => hit.baseId === harness.primaryBase.id)).toBe(true)
    }
    const overlapping = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle', docIds: [harness.primaryDoc.id], excludeDocIds: [harness.primaryDoc.id],
    }))
    expect(overlapping.hits).toEqual([])
    const baseline = valueOf<{ hits: Array<{ docId: string }> }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle', topK: 10,
    }))
    const noop = valueOf<{ hits: Array<{ docId: string }> }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'needle', topK: 10, excludeDocIds: ['unknown'], titleExcludes: ['  '],
    }))
    expect(noop.hits.map(hit => hit.docId)).toEqual(baseline.hits.map(hit => hit.docId))
    const combined = valueOf<{ hits: Array<{ docId: string }> }>(await execute(harness.ctx, 'knowledge_search', {
      query: 'invoice', extraQueries: ['needle'],
      docIds: [harness.primaryDoc.id, harness.grepDoc.id, harness.foreignDoc.id],
      excludeDocIds: [harness.primaryDoc.id], titleExcludes: ['foreign'],
    }))
    expect(combined.hits.map(hit => hit.docId)).toEqual([harness.grepDoc.id])
  })

  it.each(['extraQueries', 'keywords'])('keeps an exact alternate term from %s in deep lexical search', async field => {
    const result = valueOf<{ research: { queries: string[] }; hits: Array<{ docId: string }> }>(
      await execute(harness.ctx, 'knowledge_search', { depth: 'deep', mode: 'lexical', query: 'astronomyzzzz',
        [field]: ['invoice'], baseId: harness.primaryBase.id, docIds: [harness.grepDoc.id] }))
    expect(result.research.queries).toContain('invoice')
    expect(result.hits.map(hit => hit.docId)).toContain(harness.grepDoc.id)
    expect(result.hits.every(hit => hit.docId === harness.grepDoc.id)).toBe(true)
  })

  it('rejects exclusion values that do not match the tool array schemas (#39)', async () => {
    for (const exclusions of [
      { excludeDocIds: 'not-an-array' }, { excludeDocIds: [42] },
      { titleExcludes: 'not-an-array' }, { titleExcludes: [null] },
    ]) {
      expectToolError(await execute(harness.ctx, 'knowledge_search', { query: 'needle', ...exclusions }), /array|string|excludeDocIds|titleExcludes/i)
    }
  })

  it('renders chunkIndex in every source label and one continuation hint', async () => {
    const result = await execute(harness.ctx, 'knowledge_search', {
      query: 'alpha evidence',
      baseId: harness.primaryBase.id,
      topK: 3,
    })
    const value = valueOf<{ hits: Array<{ index: number }> }>(result)
    expect(value.hits.length).toBeGreaterThan(1)
    const rendered = resultText(result)
    for (const hit of value.hits) expect(rendered).toContain(`chunkIndex=${hit.index}`)
    expect(rendered.match(/Need more context\?/g)).toHaveLength(1)
    expect(rendered).toContain('anchorChunkId=')
  })

  it('keeps explicit search evidence on the linked page when a long neighbor fills the budget', () => {
    const part = (index: number, text: string) => ({ index, text, chunkId: 'p' + index, textStart: 0, textEnd: text.length,
      truncatedStart: false, truncatedEnd: false })
    const anchor = part(2, 'Refund policy on page two permits returns.')
    const rendered = ToolKnowledge.renderKnowledgeSearchResult({
      query: 'Refund policy', mode: 'lexical', total: 1, reranked: false, elapsedMs: 1,
      hits: [{ ...anchor, baseId: 'base', docId: 'doc', documentTitle: 'Policy', score: .9, contextWindow: {
        anchorChunkId: anchor.chunkId, anchorIndex: anchor.index, anchor, after: [],
        before: [part(1, 'Refund policy on page one ' + 'more '.repeat(9000))],
        estimatedTokens: 12000, hasMoreBefore: false, hasMoreAfter: false,
      } }],
    })
    expect(rendered).toContain('page two permits returns')
    expect(rendered).not.toContain('page one')
    expect(rendered).toContain('chunkId=p2')
  })

  it.each([false, true])('keeps explicit-search rendering inside its global token budget (deep=%s)', deep => {
    const longHits = Array.from({ length: 50 }, (_, index) => ({
      chunkId: `chunk-${index}`,
      docId: `doc-${index}`,
      baseId: harness.primaryBase.id,
      documentTitle: `manual ${index}`,
      index,
      text: `${'long visible evidence '.repeat(600)} TARGET-${index}`,
      score: 1 - index / 100,
    }))
    const rendered = ToolKnowledge.renderKnowledgeSearchResult({
      query: 'visible evidence',
      ...(deep ? { research: { rounds: 3, queries: Array(4).fill('語'.repeat(2000)) } } : {}),
      mode: 'lexical',
      total: longHits.length,
      reranked: false,
      elapsedMs: 1,
      hits: longHits,
    })

    expect(rendered.startsWith('Deep research:')).toBe(deep)
    expect(rendered).toContain('manual 0')
    expect(estimateContextTokens(rendered)).toBeLessThanOrEqual(ToolKnowledge.SEARCH_RENDER_MAX_TOKENS)
    expect(rendered.match(/Need more context\?/g)).toHaveLength(1)
  })

  it('renders grep character offsets and a direct continuation location', async () => {
    const result = await execute(harness.ctx, 'knowledge_read_document', {
      documentId: harness.grepDoc.id,
      pattern: 'CODE-42',
      maxMatches: 5,
    })
    const value = valueOf<{
      matches: Array<{ line: number; charStart: number; charEnd: number; snippet: string }>
    }>(result)
    expect(value.matches).toHaveLength(1)
    const match = value.matches[0]
    expect(match.charStart).toBeGreaterThanOrEqual(0)
    expect(match.charEnd).toBeGreaterThan(match.charStart)
    const rendered = resultText(result)
    expect(rendered).toContain(`[chars ${match.charStart}-${match.charEnd}]`)
    expect(rendered).toContain('knowledge_read_document')
    expect(rendered).toContain('charStart=')
    expect(rendered).toContain('charEnd=')
  })
})
