import { expect, it, vi } from 'vitest'
import { registerResearchMode } from '../src/tool-knowledge/research-mode.js'
import { renderKnowledgeSearchResult } from '../src/tool-knowledge/render.js'

it('advertises disabled research mode without installing tool restrictions', async () => {
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '0')
  const on = vi.fn()
  registerResearchMode({ on } as never)
  expect(on).toHaveBeenCalledTimes(1)
  const handler = on.mock.calls[0]![1]
  const end = vi.fn(), next = vi.fn()
  await handler({ method: 'GET', url: '/api/knowledge/research-mode' }, { writeHead: vi.fn(), end }, next)
  expect(JSON.parse(end.mock.calls[0]![0])).toEqual({ researchOnly: false })
  await handler({ method: 'POST', url: '/api/session/uploadFile' }, {}, next)
  expect(next).toHaveBeenCalledOnce()
})

it('restricts tools and blocks session uploads when research-only mode is enabled', async () => {
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '1')
  const handlers = new Map<string, ((...args: never[]) => unknown)[]>()
  const ctx = {
    on: vi.fn((name: string, handler: (...args: never[]) => unknown) => {
      handlers.set(name, [...(handlers.get(name) ?? []), handler])
    }),
    systemPrompt: { section: vi.fn() },
    tools: { get: vi.fn(() => ({})), guard: vi.fn(), register: vi.fn() },
  }
  registerResearchMode(ctx as never)
  const restrict = vi.fn()
  for (const handler of handlers.get('agent/created') ?? []) {
    await handler({ agent: { ctx: { tools: { restrict } } } } as never)
  }
  const allow = restrict.mock.calls[0]?.[0] as { allow: string[] }
  expect(allow.allow).toContain('knowledge_search')
  expect(allow.allow).toContain('knowledge_read_document')
  expect(allow.allow).toContain('knowledge_research')
  expect(allow.allow).toContain('knowledge_read_evidence')
  expect(allow.allow).toContain('knowledge_math')

  const reqHandler = handlers.get('webserver/request')![0]!
  const writeHead = vi.fn(), end = vi.fn(), next = vi.fn()
  await reqHandler({ method: 'POST', url: '/api/session/uploadFile' } as never, { writeHead, end } as never, next as never)
  expect(writeHead).toHaveBeenCalledWith(403, expect.any(Object))
  expect(next).not.toHaveBeenCalled()
})

it('recommends only available continuation tools and supported arguments', () => {
  const render = () => renderKnowledgeSearchResult({ query: 'lease', mode: 'lexical', hits: [
    { chunkId: 'c', docId: 'd', baseId: 'b', documentTitle: 'terms', index: 0, text: 'lease', score: 1 },
  ] } as never)
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '1')
  expect(render()).toContain('knowledge_read_document with documentId="d"')
  expect(render()).not.toMatch(/knowledge_get_document|anchorChunkId|knowledge_read_evidence/)
  vi.stubEnv('DSH_KNOWLEDGE_RESEARCH_ONLY', '')
  expect(render()).toContain('knowledge_get_document')
})
