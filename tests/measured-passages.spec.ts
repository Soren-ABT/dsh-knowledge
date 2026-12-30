import { describe, expect, it, vi } from 'vitest'
import { composeContextWindow } from '../src/knowledge/context.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import { renderKnowledgeSearchResult } from '../src/tool-knowledge/render.js'

// Deterministic stress case for the exact path. Every space, bracket and
// Unicode scalar costs a token. The real encoder is covered separately.
vi.mock('../src/tool-knowledge/token-budget.js', () => {
  const count = (value: string) => [...value].length
  return { configuredCounter: () => count, displayTokens: count }
})

function hit(docId: string, text: string, extra: Partial<SearchHit> = {}): SearchHit {
  return {
    docId, chunkId: 'chunk-' + docId, baseId: 'base', index: 0, text, documentTitle: 'Register',
    score: 0.6, lexicalScore: 0.6, ...extra,
  }
}

function hop(parent: SearchHit, focus: string): SearchHit['hop'] {
  return { viaChunkId: parent.chunkId, focus, kind: 'identifier', scoreKind: 'lexical_relevance' }
}

function render(maxTokens: number, hits: SearchHit[], query = 'Where is the bicycle?', changes: Partial<SearchResult> = {}) {
  const found: SearchResult = { hits, query, total: hits.length, elapsedMs: 1, reranked: false, mode: 'lexical', ...changes }
  const snapshot = structuredClone(found)
  const text = renderKnowledgeSearchResult(found, () => 'A long library name'.repeat(5), { maxTokens })
  expect(found).toEqual(snapshot)
  expect(text).not.toMatch(/[\ud800-\udfff]/u)
  expect([...text].length).toBeLessThanOrEqual(maxTokens)
  return text
}

describe('whole-source packing under a measured search budget', () => {
  it('retains both verbatim links, complete document IDs and reversible anchors with revisions at 128', () => {
    const via = hit('a', '甲Q-2。', { processingRevision: '7', chunkId: 'old-rack'.repeat(5) })
    const end = hit('b', 'Q-2绿。', { processingRevision: '8', chunkId: 'new-rack'.repeat(5), index: 4, hop: hop(via, 'Q-2') })
    const text = render(128, [via, end])
    expect(text).toContain('[1 docId=a anchorIndex=0 revision=7]')
    expect(text).toContain('[2 via 1 docId=b anchorIndex=4 revision=8]')
    expect(text).toContain('knowledge_get_document')
    const rows = [via, end].map(h => ({ ...h, id: h.chunkId }))
    const matches = [...text.matchAll(/docId=(\S+) anchorIndex=(\d+) revision=(\d+)/g)]
    expect(matches).toHaveLength(2)
    for (const [, docId, index, revision] of matches) {
      const doc = rows.filter(r => r.docId === docId && r.processingRevision === revision)
      const original = doc.find(r => r.index === Number(index))!
      expect(composeContextWindow(doc, original).anchor.chunkId).toEqual(original.chunkId)
      expect(text).toContain(original.text)
    }
  })

  it('restores both chunk IDs when they fit, and keeps a verified bridge ahead of irrelevant semantic focus', () => {
    const noise = 'Bicycle workshop notes. '.repeat(50)
    const via = hit('first', noise + 'Bicycle reference: LK-42.', { semanticFocus: 0 })
    const end = hit('last', noise + 'LK-42 stays in the attic.', { hop: hop(via, 'LK-42') })
    const text = render(256, [via, end])
    for (const h of [via, end]) expect(text).toContain('chunkId=' + h.chunkId + '; chunkIndex=0')
    expect(text).toContain('Bicycle reference: LK-42.')
    expect(text).toContain('LK-42 stays in the attic.')
  })

  it('can delimit a second citation with a newline when the full pair barely exceeds the cap', () => {
    const via = hit('a', 'Bicycle entry: LK-42.', { index: 2 })
    const end = hit('b', 'LK-42 stays in the shed.', { index: 7, hop: hop(via, 'LK-42') })
    const text = render(128, [via, end])
    expect(text).toContain('1 docId=a anchorIndex=2\nBicycle entry: LK-42.')
    expect(text).toContain('2 via 1 docId=b anchorIndex=7\nLK-42 stays in the shed.')
    expect(text).toContain('knowledge_get_document')
  })

  it('keeps a unique named source in view without assigning a hop and never credits a partial name', () => {
    const first = hit('a', 'Bicycle repairs take a day.')
    const other = hit('b', 'Bicycle repairs at Quartz Banks take a week.')
    const named = hit('c', 'Bicycle repairs at Quartz Bank take an hour.')
    const text = render(256, [first, other, named], 'How long do bicycle repairs at Quartz Bank take?')
    expect(text).toContain('1 docId=a')
    expect(text).toContain('3 docId=c')
    expect(text).toContain(named.text)
    expect(text).not.toContain('docId=b')
    expect(text).not.toContain('via ')
  })

  it('keeps a direct anchor ahead of a semantic neighbour in a short focused response', () => {
    const a = hit('a', 'Bicycle repairs take two days.')
    const b = hit('a', 'A dusty box of tools. ' + 'Other. '.repeat(25), { chunkId: 'next', index: 1 })
    const chunks = [a, b].map(h => ({ ...h, id: h.chunkId }))
    const item = { ...a, semanticFocus: 0, semanticChunkId: 'next', contextWindow: composeContextWindow(chunks, chunks[0]) }
    expect(render(128, [item], 'Bicycle', { semanticRoute: 'focus' })).toContain(a.text)
  })

  it('can support two child citations using separate visible sentences in the same anchor', () => {
    const via = hit('a', 'Box PE-50. ' + 'Background. '.repeat(70) + 'Bag PE-71.')
    const b = hit('b', 'PE-50 entry.', { hop: hop(via, 'PE-50') })
    const c = hit('c', 'PE-71 exit.', { hop: hop(via, 'PE-71') })
    const text = render(256, [via, b, c])
    expect(text).toContain('Box PE-50.')
    expect(text).toContain('Bag PE-71.')
    expect(text).toContain('2 via 1')
    expect(text).toContain('3 via 1')
    expect(text).toContain('PE-50 entry.')
    expect(text).toContain('PE-71 exit.')
  })

  it.each([128, 256, 640])('rejects generated, cross-library and clipped links at %i', cap => {
    const via = hit('LK-42', 'Bicycle rack.', { documentTitle: 'LK-42', heading: 'LK-42' })
    const end = hit('secret', 'LK-42 stays in the shed.', { hop: hop(via, 'LK-42') })
    const full = { ...via, text: 'Bicycle LK-420.' }
    const clipped = composeContextWindow([{ ...full, id: full.chunkId }], { ...full, id: full.chunkId })
    const fragment = full.text.slice(0, -2)
    const cropped = { ...full, contextWindow: { ...clipped, anchor: {
      ...clipped.anchor, text: fragment, textEnd: fragment.length, truncatedEnd: true,
    } } }
    for (const h of [via, cropped, { ...via, baseId: 'other', text: 'Bicycle LK-42.' }]) {
      const text = render(cap, [h, end])
      expect(text).not.toContain('via 1')
      expect(text).not.toContain('shed')
      expect(text).not.toContain('secret')
    }
  })

  it('marks a title-only or heading-only match as metadata and never invents a match in the body', () => {
    const via = hit('a', 'Bicycle entry: LK-42.')
    const end = hit('b', 'Keep in the shed.', { heading: 'Appendix '.repeat(40) + 'lk-42', hop: hop(via, 'LK-42') })
    const text = render(256, [via, end])
    expect(text).toContain('2 via 1')
    expect(text).toContain('heading match=lk-42')
    expect(text).toContain('Keep in the shed.')
    expect(render(256, [via, { ...end, heading: 'LK-420' }])).not.toContain('shed')
  })

  it('prioritizes an unambiguous ranked code match without creating a new hop or using a substring', () => {
    const via = hit('a', 'Bicycle: LK-42.')
    const other = hit('b', 'Bicycle LK-420 in the garden.')
    const end = hit('c', 'LK-42 in shed.')
    const text = render(128, [via, other, end])
    expect(text).toContain('docId=c')
    expect(text).toContain('LK-42 in shed.')
    expect(text).not.toContain('garden')
    expect(text).not.toContain('via ')
    expect(render(128, [via, other, { ...end, baseId: 'other' }])).not.toContain('shed')
  })

  it('keeps selected table rows with their headings and omits rows too large to cite intact', () => {
    const prefix = '| Code | EUR |\n| --- | --- |\n| RK-42 | '
    const table = hit('stock', prefix + '39 |\n' + '| RK-420 | 52 |\n'.repeat(20))
    const text = render(256, [table], 'RK-42')
    expect(text).toContain('Code | EUR')
    expect(text).toContain('RK-42 | 39')
    expect(text).not.toContain('RK-420')
    const large = hit('stock', prefix + '39 '.repeat(200) + '|')
    expect(render(128, [large], 'RK-42')).not.toContain('RK-42 | 39')
  })

  it('keeps lane warnings distinct from an abstention and does not shorten an opaque ID into a different ID', () => {
    const item = hit('a', 'Bicycle entry: LT-16.')
    const text = render(128, [item], 'Bicycle', { retrieval: {
      requestedMode: 'hybrid', effectiveMode: 'lexical',
      lexical: { attempted: true, succeeded: true, returnedCount: 1 },
      vector: { attempted: true, succeeded: false, returnedCount: 0 },
    } })
    expect(text).toContain('vector unavailable')
    expect(text).toContain('Bicycle entry: LT-16.')
    expect(render(256, [{ ...item, docId: 'a'.repeat(250) }])).not.toContain('LT-16')
    const insufficient = render(128, [], 'Bicycle', { evidenceStatus: 'insufficient' })
    expect(insufficient).toContain('Insufficient evidence in the selected sources')
    expect(insufficient).not.toContain('no matches')
  })
})
