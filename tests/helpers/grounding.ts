import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { expect, onTestFinished, vi } from 'vitest'
import { Config } from '../../src/knowledge/config.js'
import { KnowledgeService } from '../../src/knowledge/index.js'
import type { SearchResult } from '../../src/knowledge/types.js'
import * as ToolKnowledge from '../../src/tool-knowledge/index.js'
import { literalMatches, turnSources } from '../../src/ui/client/source-records.js'
import { FakeTable } from './memory-kv-table.js'
import { mountNativeTools } from './native-tools.js'

// #128: keep grading references out of retrieval, quote selection and page navigation.
// Only host metadata is in memory. The plugin imports, indexes and reads its own files.
export async function mountGrounding() {
  const home = await mkdtemp(join(tmpdir(), 'knowledge-grounding-'))
  vi.stubEnv('DSH_HOME', home)
  const ctx = new Context()
  onTestFinished(async () => {
    try { await ctx.fiber.dispose() }
    finally { await rm(home, { force: true, recursive: true }) }
  })
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let settings: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  ctx.provide('storageDomain', { open: async () => ({
    name: 'knowledge', global: { get: () => settings, set: async (value: unknown) => { settings = value } },
    table: (name: keyof typeof tables) => tables[name], close: async () => {},
  }) })
  ctx.provide('webServer', { register: () => () => {} })
  await mountNativeTools(ctx)
  await ctx.plugin(KnowledgeService, {
    ...Config(), chunkStorePath: join(home, 'chunks.sqlite'), embeddingProvider: 'none',
    documentProcessorProvider: 'builtin', urlRefreshHours: 0,
  })
  await ctx.plugin(ToolKnowledge)
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  const base = await service.createBase({ name: 'Grounding' })

  async function search(query: string, maxTokens: number, multiHop = false) {
    await service.waitForIdle()
    const name = 'knowledge_search'
    const args = {
      query, baseIds: [base.id], mode: 'lexical', topK: 8, maxTokens,
      ...(multiHop ? { multiHop: true, adaptive: true, groupByDocument: true } : {}),
    }
    const batch = await ctx.tools.execute({
      signal: AbortSignal.timeout(10_000),
      calls: [{ type: 'tool-call', id: ToolCallId(crypto.randomUUID()), name, arguments: JSON.stringify(args) }],
    })
    const { result } = batch.results[0]
    const [block] = result.content
    if (result.isError || block?.type !== 'text') throw Error(JSON.stringify(result.content))
    const meta = result.meta as { knowledgeSources?: unknown }
    const calls = [{ root: { kind: 'tool-result', call: { name }, content: result.content, meta } }]
    const refs = turnSources(calls, [])
    expect(meta.knowledgeSources).toEqual(refs)
    for (const ref of refs) {
      const view = service.getSourceWindow(ref)
      const first = block.text.indexOf(view.passage)
      expect(first).toBeGreaterThanOrEqual(0)
      // DSH must not promise a unique offset for an excerpt repeated in its final text.
      expect(ref.displayStart).toBe(first === block.text.lastIndexOf(view.passage) ? first : undefined)
      expect(ref.end - ref.start).toBe(view.passage.length)
    }
    const cite = (quote: string) => literalMatches(calls, [], [{
      closing: { status: 'settled', blocks: [{ kind: 'text', text: '“' + quote + '”' }] },
    }])
    return { text: block.text, refs, cite, hits: (result.value as unknown as SearchResult).hits }
  }
  return { home, service, baseId: base.id, search, ctx }
}
