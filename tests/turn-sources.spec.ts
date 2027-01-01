import { describe, expect, it, vi } from 'vitest'
import { KnowledgeApi } from '../src/ui/client/api.js'
import { MAX_SOURCE_REFS, isSourceReference } from '../src/knowledge/source-reference.js'
import { passageFingerprint } from '../src/knowledge/source-digest.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import { VisibleSources } from '../src/tool-knowledge/visible-sources.js'
import { renderKnowledgeSearchResult, renderSearchProjection } from '../src/tool-knowledge/render.js'
import { literalMatches, turnSources, readerItems } from '../src/ui/client/source-records.js'

function hit(i: number, text = 'Only the approved inlet is rated for -0.62 kPa.'): SearchHit {
  return { docId: 'doc-' + i, baseId: 'b', documentTitle: 'Device\n' + i, text, score: .9,
    chunkId: 'chunk-' + i, index: i, processingRevision: 'v' + i }
}
function ref(i: number) {
  const h = hit(i)
  const sources = new VisibleSources()
  sources.delivered([h], [h.chunkId], h.text)
  return sources.items[0]!
}

describe('changes to the scope of an open source', () => {
  it('clears only the excluded reader, using the saved scope, with no extra fetches', async () => {
    const api = new KnowledgeApi()
    const first = vi.fn(), second = vi.fn(), closed = vi.fn()
    const stop = api.watchSource('a', first)
    api.watchSource('b', second)
    api.watchSource('a', closed)()
    const fetch = vi.fn()
    const reply = (enabled: boolean, enabledBaseIds: string[] | null) =>
      Response.json({ ok: true, value: { enabled, enabledBaseIds } })
    vi.stubGlobal('fetch', fetch)
    try {
      fetch.mockResolvedValueOnce(reply(true, []))
      await api.setKnowledgeToggle({ enabled: true })
      expect(first).not.toHaveBeenCalled()
      fetch.mockResolvedValueOnce(reply(true, ['b']))
      await api.setKnowledgeToggle({ enabled: true })
      expect(first).toHaveBeenCalledOnce()
      expect(second).not.toHaveBeenCalled()
      stop()
      fetch.mockResolvedValueOnce(reply(false, []))
      await api.setKnowledgeToggle({ enabled: false })
      expect(second).toHaveBeenCalledOnce()
      expect(first).toHaveBeenCalledOnce()
      expect(closed).not.toHaveBeenCalled()
      expect(fetch).toHaveBeenCalledTimes(3)
    } finally { vi.unstubAllGlobals() }
  })

  it('clears every mounted reader when the saved scope is explicitly empty, even with the master switch on', async () => {
    const api = new KnowledgeApi()
    const clear = vi.fn()
    api.watchSource('a', clear)
    api.watchSource('b', clear)
    const respond = (enabledBaseIds: string[] | null) => Response.json({ ok: true, value: { enabled: true, enabledBaseIds } })
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(respond(['a', 'b'])).mockResolvedValueOnce(respond([]))
      .mockResolvedValueOnce(respond(null)))
    try {
      await api.setKnowledgeToggle({ enabledBaseIds: ['a', 'b'] })
      await api.setKnowledgeToggle({ enabledBaseIds: [] })
      expect(clear).not.toHaveBeenCalled()
      await api.setKnowledgeToggle({ enabledBaseIds: null })
      expect(clear).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals() }
  })

  it('preserves the reader after a failed change or unrelated deletion and clears a deleted base only once', async () => {
    const api = new KnowledgeApi()
    const clear = vi.fn()
    api.watchSource('a', clear)
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ok: false }, { status: 500 }))
      .mockImplementation(async () => Response.json({ ok: true, value: { deleted: true } }))
    vi.stubGlobal('fetch', fetch)
    try {
      await expect(api.setKnowledgeToggle({ enabled: false })).rejects.toThrow()
      await api.deleteBase('b')
      expect(clear).not.toHaveBeenCalled()
      await api.deleteBase('a')
      await api.deleteBase('a')
      expect(clear).toHaveBeenCalledOnce()
    } finally { vi.unstubAllGlobals() }
  })
})

describe('turn source metadata', () => {
  const sentence = 'The inlet limit is −0.62 kPa.'
  const other = '雪松许可自 2026 年 5 月 16 日起生效。'
  function record(i: number, excerpt: string) {
    const h = hit(i, 'Heading ' + excerpt + ' Read on.')
    const text = '[' + (i + 1) + '] ' + h.text
    const sources = new VisibleSources()
    sources.delivered([h], [h.chunkId], h.text)
    sources.align(text)
    const meta = { knowledgeSources: sources.items }
    const content = [{ type: 'text', text }]
    return {
      tool: { root: { kind: 'tool-result', call: { name: 'knowledge_search' }, meta, content } },
      bg: { source: { kind: 'dsh-knowledge', ...meta }, content },
    }
  }
  function reply(text: string, status = 'settled') {
    return [{ closing: { status, blocks: [{ kind: 'text', text }] } }]
  }
  it('uses the first verified literal per retrieved locator without duplicating or editing turn records', () => {
    const r = record(1, sentence + ' ' + other)
    const unrelated = record(2, 'Chapter four')
    const sources = turnSources([unrelated.tool, r.tool], [])
    expect(readerItems(sources, [])).toBe(sources)
    const literals = literalMatches([r.tool], [], reply('“' + other + '” and “' + sentence + '”'))
    expect(literals).toHaveLength(2)
    const selection = readerItems(sources, literals)
    expect(selection).toHaveLength(2)
    expect(selection[0]).toBe(sources[0])
    expect(selection[1]).toBe(literals[0].source)
    expect(selection[1].focus?.start).toBeGreaterThan(literals[1].source.focus!.start)
    expect(sources.every(s => s.focus === undefined)).toBe(true)
  })

  it('opens the ranked hit before a leading neighbour without moving its displayed text', () => {
    const anchor = hit(2, 'PAPAYA72 batch holds 618 violet stamps.')
    const part = (chunkId: string, index: number, text: string) => ({
      chunkId, index, text, textStart: 0, textEnd: text.length, truncatedStart: false, truncatedEnd: false,
    })
    const previous = part('prev', 1, 'General shop notes for the winter stocktake.')
    const current = part(anchor.chunkId, 2, anchor.text)
    const parts = [previous, current]
    const text = previous.text + '\n\n>>> ' + current.text
    const sources = new VisibleSources()
    // Automatic excerpts can deliver their keys separately.
    for (const p of parts) sources.add(anchor, 1, [p], text)
    const other = hit(3, 'A different inventory item.')
    sources.add(other, 2, [part(other.chunkId, 3, other.text)], other.text)
    sources.align(text + '\n' + other.text)
    expect(sources.items.map(x => x.chunkId)).toEqual([anchor.chunkId, 'prev', other.chunkId])
    expect(sources.items.map(x => x.rank)).toEqual([1, 1, 2])
    expect(sources.items.map(x => x.displayStart)).toEqual([text.indexOf(current.text), 0, text.length + 1])
    expect(parts[0]).toBe(previous)
    const clipped = new VisibleSources()
    clipped.add(anchor, 1, parts, previous.text)
    expect(clipped.items.map(x => x.chunkId)).toEqual(['prev'])
  })

  it('links exact unique quotations in reply order without reading model-generated locators', () => {
    const a = record(0, sentence), b = record(1, other)
    const out = literalMatches([a.tool], [b.bg], reply('“' + other + '” [8] and "' + sentence + '" [99]'))
    expect(out.map(q => q.source.docId)).toEqual(['doc-1', 'doc-0'])
    expect(out.map(q => q.text)).toEqual([other, sentence])
    expect(out[1].source.focus).toEqual({ start: 8, end: 8 + sentence.length })
    expect(JSON.stringify(out[1].source)).not.toContain(sentence)
    expect(literalMatches([a.tool], [a.bg], reply('「' + sentence + '」'))).toHaveLength(1)
  })
  it('avoids duplicate passages, headers, guesses, reasoning, interrupted replies and code', () => {
    const a = record(0, sentence), b = record(1, sentence)
    const exact = '"' + sentence + '"'
    expect(literalMatches([a.tool, b.tool], [], reply(exact))).toEqual([])
    expect(literalMatches([], [record(2, sentence + sentence).bg], reply(exact))).toEqual([])
    for (const text of [exact.replace('−', ''), exact.replace('62', '63'), '[1]', '```\n' + exact + '\n```', '`' + exact + '`']) {
      expect(literalMatches([a.tool], [], reply(text))).toEqual([])
    }
    expect(literalMatches([a.tool], [], reply(exact, 'interrupted'))).toEqual([])
    expect(literalMatches([a.tool], [], reply('"0.62 kPa."'))).toEqual([])
    expect(literalMatches([record(1, 'ineligible to enter').tool], [], reply('"eligible to enter"'))).toEqual([])
    expect(literalMatches([record(2, 'Rates are 14.12% today.').tool], [], reply('"Rates are 14"'))).toEqual([])
    expect(literalMatches([a.tool], [], [{ closing: { status: 'settled', blocks: [{ kind: 'reasoning', text: exact }] } }])).toEqual([])
    a.tool.root.meta.knowledgeSources[0].displayStart = 999
    expect(literalMatches([a.tool], [], reply(exact))).toEqual([])
  })
  it('avoids severing an immediate negation, a spaced sign or a percent mark', () => {
    for (const [body, quote] of [
      ['The valve is not permitted to open today.', 'permitted to open today.'],
      ['主仓不得接收外来车辆申请。', '接收外来车辆申请。'],
      ['偏差为 − 4.25 毫伏，不适用。', '4.25 毫伏，不适用。'],
      ['The rate is 12.50 %', 'The rate is 12.50'],
    ]) {
      expect(literalMatches([record(0, body).tool], [], reply('“' + quote + '”'))).toEqual([])
      expect(literalMatches([record(0, body).tool], [], reply('“' + body + '”'))).toHaveLength(1)
    }
  })

  it('accepts only successful knowledge_search results and injected plugin sources, deduplicated per turn', () => {
    const root = { kind: 'tool-result', call: { name: 'knowledge_search' }, meta: { knowledgeSources: [ref(0), null, 'https://example.test'] } }
    const source = { kind: 'dsh-knowledge', knowledgeSources: [ref(0), ref(1)] }
    expect(turnSources([{ root }], [{ source }])).toEqual([ref(0), ref(1)])
    expect(turnSources([{ root: { ...root, isError: true } }, { root: { ...root, kind: 'tool-call' } },
      { root: { ...root, call: { name: 'other' } } }], [{ source: { ...source, kind: 'other' } }])).toEqual([])
    expect(turnSources([], [])).toEqual([])
  })

  it('caps data, strips controls, and never serializes the source body or a raw path', () => {
    const list = Array.from({ length: 30 }, (_, i) => ref(i))
    const refs = turnSources([], [{ source: { kind: 'dsh-knowledge', knowledgeSources: list } }])
    expect(refs).toHaveLength(MAX_SOURCE_REFS)
    expect(refs[0].title).toBe('Device 0')
    expect(JSON.stringify(refs)).not.toMatch(/kPa|file:|rawFilePath|embedding/)
    expect(refs.every(isSourceReference)).toBe(true)
  })

  it('binds clipped, repeated text by its original offset and refuses missing or invisible text', () => {
    const h = hit(0, 'right left right')
    const sources = new VisibleSources()
    sources.delivered([h], [JSON.stringify([h.chunkId, 11, 16])], 'right')
    sources.delivered([h], [JSON.stringify([h.chunkId, 0, 5])], 'right')
    sources.delivered([h], ['missing', h.chunkId, '[', JSON.stringify([h.chunkId, 6, 10])], 'right')
    expect(sources.items.map(x => x.start)).toEqual([11, 0])
    expect(sources.items[0].fingerprint).not.toBe(sources.items[1].fingerprint)
  })

  it.each([128, 256, 384, 640, 1024, 8192])('keeps model output identical at %i tokens and binds only committed passages', maxTokens => {
    const hits = Array.from({ length: 5 }, (_, i) => hit(i, 'Model ' + i + ' accepted ' + (25 + i) + ' tests.'))
    const result: SearchResult = { query: 'model', mode: 'lexical', hits, total: hits.length, reranked: false, elapsedMs: 1 }
    const sources = new VisibleSources()
    const render = renderSearchProjection(result, () => 'Lab', { maxTokens }, sources)
    expect(render).toBe(renderKnowledgeSearchResult(result, () => 'Lab', { maxTokens }))
    expect(render).not.toMatch(/fingerprint|knowledgeSources|dsh-resource/)
    if (maxTokens >= 640) expect(sources.items.length).toBeGreaterThan(0)
    for (const item of sources.items) {
      const h = hits[item.rank - 1]
      expect(h.chunkId).toEqual(item.chunkId)
      const text = h.text.slice(item.start, item.end)
      expect(render).toContain(text)
      expect(item.fingerprint).toBe(passageFingerprint(item, text))
    }
  })
})
