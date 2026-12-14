import { apply as installNativeExecutor } from '@deepseek-ai/dsh-tool-executor-native'
import { KNOWLEDGE_CITATION_REMINDER } from '../src/shared/citations.js'
import { beforeAll, beforeEach, describe, expect, it, onTestFinished } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import ToolRuntime, { type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
// Use the published DSH service so the fork builds without a sibling checkout.
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { estimateContextTokens, KnowledgeService } from '../src/knowledge/index.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeBase, KnowledgeDocument } from '../src/knowledge/types.js'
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

async function mountHarness(): Promise<Harness> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  installNativeExecutor(ctx)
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
  callSequence += 1
  const batch = await ctx.tools.execute({
    signal,
    calls: [{ type: 'tool-call', id: `knowledge-contract-${callSequence}` as never, name, arguments: JSON.stringify(args) }],
  })
  return batch.results[0].result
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

  beforeEach(async () => {
    await harness.knowledge.setEnabled(true)
    await harness.knowledge.setEnabledBaseIds([])
    await harness.knowledge.setConfig({ injectUsagePrompt: true })
  })

  it('reserves citation reminders for evidence and omits them on empty searches', async () => {
    const {ctx, primaryDoc, grepDoc} = harness
    const empty = ToolKnowledge.renderKnowledgeSearchResult({
      query: 'unmatched', mode: 'lexical', total: 0, reranked: false, elapsedMs: 1, hits: [],
    })
    expect(empty).toContain('no matches')
    expect(empty).not.toMatch(/citation|hooks|\[\[cite:/i)
    for (const [name, args] of [
      ['knowledge_search', {query:'invoice'}],
      ['knowledge_get_document', {documentId:primaryDoc.id}],
      ['knowledge_get_document', {documentId:primaryDoc.id, anchorIndex:1}],
      ['knowledge_read_document', {documentId:grepDoc.id}],
      ['knowledge_read_document', {documentId:grepDoc.id, pattern:'CODE-42'}],
      ['knowledge_read_evidence', {documentId:primaryDoc.id}],
    ] as const) {
      const result = await execute(ctx, name, args)
      valueOf(result)
      expect(resultText(result), name).toContain(KNOWLEDGE_CITATION_REMINDER)
      if (name === 'knowledge_get_document') expect(resultText(result)).toContain('/passage/')
    }
  })

  it('lists base names once and leaves behavioral guidance in the search tool (#36)', async () => {
    const assembly = await harness.ctx.systemPrompt.assemble()
    const usage = assembly.sections.find(section => section.name === 'knowledge:usage')
    expect(usage?.text).toBe('Available knowledge bases: primary, foreign.')
    expect(assembly.sections.filter(section => section.name === 'knowledge:citations')).toHaveLength(1)
    expect(assembly.sections.find(section => section.name === 'knowledge:citations')?.text).toContain('Never ask the user for markers')
    expect(usage?.text).not.toContain('extraQueries')
    expect(usage?.text).not.toContain('proactively')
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
        query: 'needle', topK: 10, ...exclusions,
      }))
      expect(result.hits.map(hit => hit.docId)).toEqual([harness.grepDoc.id])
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
})

it('registers an optional scheduler memory guard and removes it on service detach', async () => {
  const { ctx, knowledge } = await mountHarness()
  let guard: (() => Promise<() => void>) | undefined, releases = 0, detached = false
  const original = knowledge.enterEmbeddingForeground.bind(knowledge)
  knowledge.enterEmbeddingForeground = async () => () => { releases++ }
  try {
    const remove = ctx.provide('modelScheduler' as never, { registerResourceGuard: (id: string, enter: () => Promise<() => void>) => {
      expect(id).toBe('dsh-knowledge'); guard = enter; return () => { detached = true }
    } } as never)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(guard).toBeTypeOf('function')
    const release = await guard!(); release(); expect(releases).toBe(1)
    await remove(); expect(detached).toBe(true)
  } finally { knowledge.enterEmbeddingForeground = original; await ctx.fiber.dispose() }
})
