import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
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
import { toolOutput } from '../src/tool-knowledge/tool-schemas.js'

it('omits optional JSON keys while preserving aliases by value and rejecting lossy data', () => {
  const shared = { missing: undefined, value: 3 }
  const result = toolOutput({ a: shared, b: shared, ['__proto__']: shared })
  expect(Object.keys(result)).toEqual(['a', 'b', '__proto__'])
  expect(result.a).toEqual({ value: 3 })
  expect(result.a).not.toBe(shared)
  const cyclic: { self?: unknown } = {}
  cyclic.self = cyclic
  for (const value of [cyclic, [undefined], Array(1), new Date(0), new Map(), NaN, Infinity, 1n]) {
    expect(() => toolOutput(value)).toThrow()
  }
})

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

async function mountHarness(): Promise<Harness> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolExecutor)
  await ctx.plugin(KnowledgeService, DEFAULT_CONFIG)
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
    await harness.knowledge.setConfig({ injectUsagePrompt: true })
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
    const baseResult = valueOf<{ failed: number; items: unknown[] }>(await execute(harness.ctx, 'knowledge_reindex_base', { baseId: base.id }))
    expect(baseResult.failed).toBeGreaterThan(0)
    expect(baseResult.items.length).toBeGreaterThan(0)
  })

  it('lists base names once and leaves behavioral guidance in the search tool (#36)', async () => {
    const assembly = await harness.ctx.systemPrompt.assemble()
    const usage = assembly.sections.find(section => section.name === 'knowledge:usage')
    expect(usage?.text).toBe('Available knowledge bases: primary, foreign.')
    expect(usage?.text).not.toContain('extraQueries')
    expect(usage?.text).not.toContain('proactively')
  })

  it('bounds the usage prompt and offers the list tool without inventing partial base names', async () => {
    const { ctx, knowledge } = await mountHarness()
    onTestFinished(() => ctx.fiber.dispose())
    await knowledge.createBase({ name: 'suppressed-base', config: { injectUsagePrompt: false } })
    const oversized = await knowledge.createBase({ name: 'long-prefix-' + '资料📚'.repeat(500) })
    await knowledge.createBase({ name: 'first\nsecond' })
    for (let index = 0; index < 100; index++) await knowledge.createBase({ name: '工程技术资料第' + index + '卷' })
    const usage = async () => (await ctx.systemPrompt.assemble()).sections
      .find(section => section.name === 'knowledge:usage')?.text ?? ''
    const text = await usage()
    expect(estimateContextTokens(text)).toBeLessThanOrEqual(180)
    expect(text).toContain('knowledge_list_bases')
    expect(text).toContain('first second')
    expect(text).not.toMatch(/long-prefix|suppressed-base|[\r\n]|\p{Cs}/u)
    await knowledge.setEnabledBaseIds([oversized.id])
    const fallback = await usage()
    expect(fallback).toContain('knowledge_list_bases')
    expect(fallback).not.toMatch(/primary|foreign|long-prefix/)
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
    expect(assembly.sections.find(section => section.name === 'knowledge:usage')?.text).toBe('Available knowledge bases: primary.')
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

  it('keeps explicit none closed for known IDs, unscoped search and newly created bases', async () => {
    await harness.knowledge.setEnabledBaseIds(null)
    const added = await harness.knowledge.createBase({ name: 'after deselecting all' })
    try {
      expect(harness.knowledge.enabledBases()).toEqual([])
      for (const args of [{}, { baseIds: [harness.primaryBase.id, added.id] }]) {
        const search = await execute(harness.ctx, 'knowledge_search', { query: 'needle', ...args })
        expect(valueOf<{ hits: unknown[] }>(search).hits).toEqual([])
      }
      expectToolError(await execute(harness.ctx, 'knowledge_get_document', { documentId: harness.primaryDoc.id }), /not enabled/i)
    } finally { await harness.knowledge.deleteBase(added.id) }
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
        query: 'needle invoice', topK: 10, ...exclusions,
      }))
      expect(result.hits.map(hit => hit.docId)).toEqual([harness.grepDoc.id])
      expect(result.hits.every(hit => hit.baseId === harness.primaryBase.id)).toBe(true)
      const missing = valueOf<{ hits: unknown[] }>(await execute(harness.ctx, 'knowledge_search', {
        query: 'needle', topK: 10, ...exclusions,
      }))
      expect(missing.hits).toEqual([])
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

  it('rejects exclusion values that do not match the tool array schemas (#39)', async () => {
    for (const exclusions of [
      { excludeDocIds: 'not-an-array' }, { excludeDocIds: [42] },
      { titleExcludes: 'not-an-array' }, { titleExcludes: [null] },
    ]) {
      expectToolError(await execute(harness.ctx, 'knowledge_search', { query: 'needle', ...exclusions }), /array|string|excludeDocIds|titleExcludes/i)
    }
  })

  it('rejects invalid native search display controls', async () => {
    for (const maxTokens of [127, 8193, 256.5, '128']) {
      expectToolError(await execute(harness.ctx, 'knowledge_search', { query: 'needle', maxTokens }), /maxTokens|number/i)
    }
    for (const fullContext of ['true', 1, null]) {
      expectToolError(await execute(harness.ctx, 'knowledge_search', { query: 'needle', fullContext }), /fullContext|boolean/i)
    }
  })

  it('applies native display budgets without clipping structured hits or Markdown citations', async () => {
    const { ctx, knowledge, primaryBase } = harness
    const answer = 'ZE-831 维修期为七天。'
    const content = '文档开头。' + '旧记录已存档。'.repeat(35) + answer + '操作流程未变。'.repeat(35) + '文档结尾。'
    const doc = await knowledge.addTextDocument({ baseId: primaryBase.id, title: '维修流程', content })
    onTestFinished(async () => { await knowledge.deleteDocument(doc.id) })
    await knowledge.waitForIdle()
    const args = { query: 'ZE-831', mode: 'lexical', baseId: primaryBase.id, docIds: [doc.id] }
    const search = async (controls: { maxTokens?: number; fullContext?: boolean }) => {
      const result = await execute(ctx, 'knowledge_search', { ...args, ...controls })
      const value = valueOf<{
        hits: Array<{ text: string; chunkId: string; contextWindow: { anchor: { text: string } } }>
        citations: string[]
      }>(result)
      const text = resultText(result)
      expect(estimateContextTokens(text)).toBeLessThanOrEqual(controls.maxTokens ?? 8192)
      expect(value.hits).toHaveLength(1)
      expect(text).toContain('docId=' + doc.id)
      expect(text).toContain('chunkId=' + value.hits[0].chunkId)
      expect(text).toContain(answer)
      return { text, hits: value.hits, citations: value.citations }
    }
    const full = await search({ maxTokens: 8192, fullContext: true })
    expect(full.text).toContain(content)
    expect(full.hits[0].text).toBe(content)
    expect(full.hits[0].contextWindow.anchor.text).toBe(content)
    expect(full.citations).toHaveLength(1)
    expect(full.citations[0]).toContain(content)
    expect(full.citations[0]).toContain('docId=' + doc.id)
    for (const controls of [{}, { maxTokens: 128 }, { maxTokens: 128, fullContext: true },
      { maxTokens: 8192, fullContext: false }]) {
      const compact = await search(controls)
      expect(compact.text).not.toContain('文档开头。')
      expect(compact.text).not.toContain('文档结尾。')
      expect(compact.hits).toEqual(full.hits)
      expect(compact.citations).toEqual(full.citations)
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

  it('keeps the exact explicit-search rendering inside its global token budget', () => {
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
      mode: 'lexical',
      total: longHits.length,
      reranked: false,
      elapsedMs: 1,
      hits: longHits,
    })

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

  it('returns lossless JSON from knowledge_get_document and knowledge_read_evidence after builtin file import and reindex', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-tool-lossless-'))
    const filePath = join(dir, 'lossless-json-regression.md')
    await writeFile(filePath, 'alpha section||needle lossless evidence||omega section', 'utf8')
    await harness.knowledge.importFileFromPath(harness.primaryBase.id, filePath)
    await harness.knowledge.waitForIdle()
    const fileDoc = harness.knowledge.listDocuments(harness.primaryBase.id).find(doc => doc.title === 'lossless-json-regression.md')
    expect(fileDoc).toBeDefined()
    onTestFinished(async () => {
      if (fileDoc) await harness.knowledge.deleteDocument(fileDoc.id).catch(() => {})
      await rm(dir, { recursive: true, force: true }).catch(() => {})
    })

    const chunks = harness.knowledge.listChunks(fileDoc!.id)
    expect(chunks.length).toBeGreaterThanOrEqual(2)

    const page = valueOf<{ processing?: Record<string, unknown> }>(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: fileDoc!.id,
      chunkOffset: 0,
      chunkLimit: 2,
    }))
    expect(page.processing?.provider).toBe('builtin')
    expect(Object.values(page.processing ?? {})).not.toContain(undefined)

    const context = valueOf<{ processing?: Record<string, unknown> }>(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: fileDoc!.id,
      anchorChunkId: chunks[1].id,
      before: 1,
      after: 1,
    }))
    expect(context.processing?.provider).toBe('builtin')
    expect(Object.values(context.processing ?? {})).not.toContain(undefined)

    const evidence = valueOf<{ processing?: Record<string, unknown>; blocks: unknown[] }>(await execute(harness.ctx, 'knowledge_read_evidence', {
      documentId: fileDoc!.id,
      maxTokens: 256,
    }))
    expect(evidence.processing?.provider).toBe('builtin')
    expect(evidence.blocks.length).toBeGreaterThan(0)

    await writeFile(filePath, 'alpha updated||needle lossless evidence v2||omega updated', 'utf8')
    valueOf(await execute(harness.ctx, 'knowledge_reindex_document', {
      baseId: harness.primaryBase.id,
      documentId: fileDoc!.id,
      mode: 'reparse',
    }))
    const afterReindexChunks = harness.knowledge.listChunks(fileDoc!.id)
    const afterReindexContext = valueOf<{ processing?: Record<string, unknown> }>(await execute(harness.ctx, 'knowledge_get_document', {
      documentId: fileDoc!.id,
      anchorChunkId: afterReindexChunks[1].id,
      before: 1,
      after: 1,
    }))
    expect(afterReindexContext.processing?.revision).not.toBe(page.processing?.revision)
    expect(Object.values(afterReindexContext.processing ?? {})).not.toContain(undefined)
    const afterReindexEvidence = valueOf<{ processing?: Record<string, unknown> }>(await execute(harness.ctx, 'knowledge_read_evidence', {
      documentId: fileDoc!.id,
      maxTokens: 256,
    }))
    expect(afterReindexEvidence.processing?.revision).toBe(afterReindexContext.processing?.revision)
  })
})
