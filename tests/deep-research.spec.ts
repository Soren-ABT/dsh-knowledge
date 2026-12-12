import { expect, it } from 'vitest'
import { deepResearchQueries, followUpQueries, mergeDeepHits } from '../src/knowledge/deep-research.js'
import type { SearchHit } from '../src/knowledge/types.js'

function hit(chunkId: string, score: number): SearchHit {
  return { chunkId, score, docId: chunkId, baseId: 'a', index: 0, text: 'body', documentTitle: 'a'.repeat(1999) + '🌍' }
}

it('counts each chunk once per round regardless of raw score scale', () => {
  const hits = mergeDeepHits([[hit('a', 100), hit('a', 100), hit('b', 1)], [hit('b', 0.1)]], 2)
  expect(hits.map(h => h.chunkId)).toEqual(['b', 'a'])
  expect(hits[1]!.score).toBeCloseTo(0.5)
})

it('fits generated follow-ups and background queries within the search limit', () => {
  const query = 'x'.repeat(1998)
  expect(deepResearchQueries(query).every(q => q.length <= 2000)).toBe(true)
  expect(followUpQueries(query, [hit('a', 1)])[0]!.query).toBe('a'.repeat(1999))
})
