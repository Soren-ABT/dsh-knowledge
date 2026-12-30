import { describe, expect, it, vi } from 'vitest'
import { fuseHybrid, reciprocalRankFusion } from '../src/knowledge/retrieval.js'
import { hybridRerankPool, SearchReranker } from '../src/knowledge/search-rerank.js'
import type { Store } from '../src/knowledge/store.js'
import type { KnowledgeConfig } from '../src/knowledge/types.js'
import * as rerank from '../src/knowledge/rerank.js'

const lane = (ids: string[]) => ids.map((id, i) => ({ id, score: 1 - i / 10 }))
const rows = Array.from({ length: 56 }, (_, i) => ({
  chunkId: String(i), baseId: 'b', docId: String(i), text: String(i), index: i, score: 1 / (i + 1),
  vectorScore: i === 53 ? 1 : 0.2, lexicalScore: i === 54 ? 1 : 0.5,
}))

describe('hybrid shortlists', () => {
  it('keeps strong single-lane leaders ahead of weak overlaps without reweighting query variants', () => {
    const v = lane(['v', 'a', 'b', 'both'])
    const l = lane(['l', 'c', 'd', 'both'])
    const fused = fuseHybrid(v, l, 1).sort((a, b) => b.score - a.score)
    expect(fused.slice(0, 2).map(h => h.id)).toEqual(['v', 'l'])
    expect(fused.find(h => h.id === 'both')).toMatchObject({ lexicalScore: 0.7, vectorScore: 0.7 })
    expect(reciprocalRankFusion([['a'], ['b', 'a']]).get('a')).toBeCloseTo(1 / 61 + 1 / 62)
  })

  it('preserves raw scores and relative weighting across missing and overlapping lanes', () => {
    expect(fuseHybrid(lane(['v']), [], 3)).toEqual([{ id: 'v', vectorScore: 1, score: 0.75 }])
    expect(fuseHybrid([], lane(['l']), 3)).toEqual([{ id: 'l', lexicalScore: 1, score: 0.25 }])
    expect(fuseHybrid(lane(['x']), lane(['x']), 3)).toEqual([{ id: 'x', vectorScore: 1, lexicalScore: 1, score: 1 }])
  })

  it('bounds local work without dropping either lane leader or mutating the original ranking', () => {
    const pool = hybridRerankPool(rows, 5)
    expect(pool).toEqual([...rows.slice(0, 10), rows[53], rows[54]])
    expect(rows).toHaveLength(56)
    expect(hybridRerankPool(rows, 12)).toHaveLength(24)
    expect(hybridRerankPool(rows, 30)).toBe(rows)
  })

  it('replenishes the shortlist after an edit and retains all reserves on a local failure', async () => {
    const store = {
      listChunksByIndexRanges: () => rows.slice(10).map(row => ({ ...row, id: row.chunkId })),
      getDocument: (id: string) => ({ id, baseId: 'b', title: 'doc ' + id }),
      getBase: () => ({ id: 'b' }),
    } as unknown as Store
    const config = { rerankModel: 'local:Xenova/bge-reranker-base', siblingChunks: 0,
      localRerankTimeoutMs: 5000 } as KnowledgeConfig
    const spy = vi.spyOn(rerank, 'rerankCandidates')
    try {
      spy.mockImplementationOnce(async (_url, _model, _key, _q, pairs) =>
        new Map(pairs.slice(0, 5).map(pair => [pair.id, 1])))
      const search = new SearchReranker(() => {})
      const run = () => search.apply(store, config, 'refill', rows, 5, { allowed: () => true, hybrid: true })
      const result = await run()
      expect(result.rerank?.candidateCount).toBe(12)
      expect(result.hits.map(r => r.chunkId)).toEqual(['10', '11', '12', '13', '14'])
      spy.mockRejectedValueOnce(new Error('unavailable'))
      const fallback = await run()
      expect(fallback.reranked).toBe(false)
      expect(fallback.hits).toEqual(rows)
    } finally {
      spy.mockRestore()
    }
  })
})
