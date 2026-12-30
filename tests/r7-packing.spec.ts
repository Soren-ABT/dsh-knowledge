import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import { allocatePassages } from '../src/tool-knowledge/passage-allocation.js'
import { renderKnowledgeSearchResult } from '../src/tool-knowledge/render.js'
import { displayTokens } from '../src/tool-knowledge/token-budget.js'

const { sourceBlocks } = createRequire(import.meta.url)('../scripts/benchmark-source-references.mjs')

// Keep the suite self-contained. In the offline validation run both this suite
// and the independent display replay use the configured model tokenizer.
vi.mock('../src/tool-knowledge/token-budget.js', async importOriginal => {
  const real = await importOriginal<typeof import('../src/tool-knowledge/token-budget.js')>()
  const count = real.configuredCounter() ?? ((s: string) => (s.replace(/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/gu, '#'.repeat(28))
    .match(/\d{1,3}|[a-zA-Z]+|[^\s]|\n/gu) ?? []).length)
  return { displayTokens: count, configuredCounter: () => count }
})

function hit(documentTitle: string, text: string): SearchHit {
  return { text, documentTitle, baseId: 'base', docId: crypto.randomUUID(), chunkId: crypto.randomUUID(), score: 1, index: 0 }
}

function display(query: string, hits: SearchHit[], maxTokens: number, extra: Partial<SearchResult>) {
  const result: SearchResult = { query, hits, total: hits.length, elapsedMs: 0, reranked: false, mode: 'lexical', ...extra }
  const before = structuredClone(result)
  const text = renderKnowledgeSearchResult(result, undefined, { maxTokens })
  expect(result).toEqual(before)
  expect(displayTokens(text)).toBeLessThanOrEqual(maxTokens)
  expect(text).toContain('knowledge_get_document')
  expect(text).not.toMatch(/\bvia \d/u)
  return { text, blocks: sourceBlocks(text, hits) as { hit: SearchHit; text: string; short: boolean }[] }
}

const question = 'Which author of the two books Hollow Creek or Winter Sun was born first?'
const articles = () => [
  hit('Hollow Creek', 'Hollow Creek was written by Lucy Day.'),
  hit('Winter Sun', 'Winter Sun was written by Vera King.'),
  hit('Lucy Day', 'Lucy Day was born in 1934.'),
  hit('Vera King', 'Vera King was born in 1956.'),
  hit('Spare Notes', 'An unrelated side note.'),
]

describe.each([{ pairRanked: true }, { graphRanked: true }])('ranked prose selection %o', flags => {
  it.each([128, 256, 640])('quotes four complete sentences with their own references at %i', cap => {
    const hits = articles()
    const { blocks } = display(question, hits, cap, flags)
    for (const h of hits.slice(0, 4)) {
      const linked = blocks.find(b => b.hit === h)
      expect(linked?.text).toContain(h.text)
      if (cap === 128) expect(linked?.short).toBe(true)
    }
  })

  it.each([128, 256, 640])('continues an implicit three-document chain at %i without asserting hops', cap => {
    const hits = [
      hit('North Harbor', 'North Harbor uses charts from Blue Atlas.'),
      hit('Blue Atlas', 'Blue Atlas is produced by Pine Press.'),
      hit('Pine Press', 'Pine Press prints in Kelso.'),
      hit('Stone Creek', 'Ship repair is seasonal.'),
    ]
    const { blocks } = display('Where are the charts used by the North Harbor team printed?', hits, cap, flags)
    for (const h of hits.slice(0, 3)) expect(blocks.find(b => b.hit === h)?.text).toContain(h.text)
  })

  it('reserves both direct sentences before unrelated ranked prose', () => {
    const hits = [
      hit('Ridge Lodge', 'Visitors at Ridge Lodge can order afternoon tea from the Morning Service team.'),
      hit('Morning Service', 'Morning Service is a local catering team directed by Ritu Das.'),
      hit('Geography', 'The valley receives visitors in winter.'),
      hit('Spare Notes', 'An unrelated side note.'),
    ]
    const { blocks } = display('Who directs the team serving tea at Ridge Lodge?', hits, 128, flags)
    for (const h of hits.slice(0, 2)) expect(blocks.find(b => b.hit === h)?.text).toContain(h.text)
  })
})

describe('ranked prose fallback and offsets', () => {
  it('reserves both ranked sources for strict identifiers outside the prose allocator', () => {
    const hits = [
      hit('Blue Workshop', 'Spare coils use SX-11.'),
      hit('Green Shop', 'SX-11 costs nine.'),
    ]
    const { blocks } = display('What is the current price of SX-11?', hits, 128, { graphRanked: true })
    for (const h of hits) expect(blocks.find(b => b.hit === h)?.text).toContain(h.text)
  })

  it('never treats a title as an excerpt or a question as a source', () => {
    const hits = articles()
    hits[2] = hit('Only the title mentions Melbourne', 'This article discusses the River Park.')
    const used = allocatePassages(question, hits, true, 640, items => {
      for (const item of items) {
        expect(item.body).not.toContain('Melbourne')
        for (const e of item.excerpts) {
          expect(e.text.trim()).not.toBe('')
          expect(e.text).toBe(hits[item.rank - 1].text.slice(e.textStart, e.textEnd))
          expect(item.body).toContain(e.text.trim())
        }
      }
      return 0
    }, line => displayTokens(line.body), 0)
    expect(used).toBe(true)
  })

  it('declines ineligible sources without committing any display', () => {
    const [a, b, c] = articles()
    const attempt = vi.fn(() => 0)
    const tryPack = (query: string, hits: SearchHit[]) => allocatePassages(query, hits, true, 256, attempt, () => 1, 0)
    for (const other of [
      { ...c, baseId: 'different' }, { ...c, docId: a.docId }, { ...c, text: '| a | b |' },
      { ...c, text: '~~~\nreturn a\n~~~' }, { ...c, text: '   ' },
      { ...c, hop: { kind: 'name' as const, viaChunkId: a.chunkId, focus: 'Lucy Day', scoreKind: 'lexical_relevance' as const } },
    ]) expect(tryPack(question, [a, b, other])).toBe(false)
    for (const q of ['谁创作了这两本书？', 'Which document contains rack ZT-91?']) expect(tryPack(q, [a, b])).toBe(false)
    expect(attempt).not.toHaveBeenCalled()
  })

  it('does not read outside a partial or misbound anchor', () => {
    const hits = articles()
    const h = hits[1]
    const anchor = { index: h.index, chunkId: h.chunkId, text: h.text, textStart: 0, textEnd: h.text.length,
      truncatedStart: false, truncatedEnd: false }
    for (const change of [
      { text: 'Altered material' }, { index: 4 }, { chunkId: hits[2].chunkId },
      { truncatedEnd: true }, { textStart: 1 }, { textEnd: h.text.length - 1 },
    ]) {
      const other = { ...h, contextWindow: { anchorChunkId: h.chunkId, anchorIndex: 0, before: [], after: [],
        anchor: { ...anchor, ...change }, estimatedTokens: 50, hasMoreBefore: false, hasMoreAfter: false } }
      const commit = vi.fn(() => 0)
      expect(allocatePassages(question, [hits[0], other, hits[2]], true, 256, commit, () => 1, 0)).toBe(false)
      expect(commit).not.toHaveBeenCalled()
    }
  })

  it('keeps qualifiers and exact UTF-16 source offsets in a shortened quotation', () => {
    const a = hit('Harbor', 'The charts in the harbor are printed by the talented permanent employees of the small print shop but not by the old station beside the town square.')
    const b = hit('Old station', 'The old station closed.')
    const length = (s: string) => s.trim().split(/\s+/u).length
    const seen: string[] = []
    const used = allocatePassages('Where are the harbor charts printed?', [a, b], true, 128, items => {
      let count = 0
      for (const { hit: h, body, excerpts } of items) {
        count += length(body)
        const [p] = excerpts
        expect(h.text.slice(p.textStart, p.textEnd)).toBe(p.text)
        if (h === a) {
          expect(body).toContain('not')
          expect(body).toContain('…')
          expect(body.replace(/^…|…$/gu, '')).toBe(p.text.trim())
        }
        seen.push(body)
      }
      return 24 - count
    }, line => length(line.body), 104)
    expect(used).toBe(true)
    expect(seen).toHaveLength(2)
  })

  it('rejects a joined display reported over budget despite cheap individual lines', () => {
    const rejected = vi.fn(() => -1)
    expect(allocatePassages(question, articles(), true, 256, rejected, () => 1, 0)).toBe(false)
    expect(rejected).toHaveBeenCalled()
  })

  it('charges the degraded retrieval warning, all anchors and the final continuation', () => {
    const { text } = display(question, articles(), 128, { graphRanked: true, rerank: {
      configured: true, provider: 'local', model: 'offline', status: 'degraded', attempted: true,
      applied: false, candidateCount: 5, error: { code: 'timeout', message: 'Lookup stalled. '.repeat(50), retryable: true },
    } })
    expect(text).toContain('Rerank')
  })
})
