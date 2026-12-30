import { describe, expect, it } from 'vitest'
import { screenEvidence } from '../src/knowledge/evidence-support.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'

function note(chunkId: string, text: string, viaChunkId?: string): SearchHit {
  return {
    chunkId, docId: chunkId, baseId: 'shelf', index: 0, documentTitle: 'Guide', text, score: 1,
    ...(viaChunkId ? { hop: { viaChunkId, focus: 'reference', kind: 'identifier', scoreKind: 'lexical_relevance' } } : {}),
  }
}

const root = note('root', 'The delivery fee for AB-51 is listed in code PL-62.')
const bridge = note('bridge', 'PL-62 follows tariff VF-73.', 'root')
const leaf = note('leaf', 'VF-73 costs $17.', 'bridge')
const result = (...hits: SearchHit[]): SearchResult => ({
  query: 'What is the delivery fee for AB-51?', mode: 'lexical', hits, total: hits.length,
  elapsedMs: 1, reranked: false,
})

describe('evidence across linked sources', () => {
  it('can verify a measurement in a second-hop source while retaining both ancestors', () => {
    expect(screenEvidence(result(root, bridge, leaf))).toEqual({ status: 'candidate', hits: [root, bridge, leaf] })
    const sibling = note('sibling', 'PL-62 costs $17.', 'root')
    expect(screenEvidence(result(root, bridge, sibling)).hits).toEqual([root, bridge, sibling])
  })

  it('does not borrow a value through an orphan, a different library or an ambiguous parent', () => {
    for (const list of [
      [root, leaf], [bridge, leaf], [root, bridge, { ...leaf, baseId: 'other' }],
      [root, { ...bridge, baseId: 'other' }, leaf], [root, bridge, { ...bridge, docId: 'other' }, leaf],
      [root, bridge, { ...leaf, chunkId: 'root' }], [root, note('bridge', bridge.text, 'leaf'), leaf],
      [root, bridge, note('third', 'VF-73 refers to the latest tariff.', 'bridge'), note('last', '$17', 'third')],
    ]) {
      expect(screenEvidence(result(...list))).toEqual({ status: 'insufficient', hits: [] })
    }
  })

  it('still checks the original request and the retrieval state', () => {
    const page = result(root, bridge, leaf)
    expect(screenEvidence({ ...page, query: page.query.replace('AB-51', 'AB-52') }).status).toBe('insufficient')
    expect(screenEvidence({ ...page, retrieval: {
      requestedMode: 'lexical', effectiveMode: 'lexical',
      lexical: { attempted: true, succeeded: false, returnedCount: 0 },
      vector: { attempted: false, succeeded: false, returnedCount: 0 },
    } }).status).toBe('unavailable')
  })
})
