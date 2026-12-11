import { describe, expect, it } from 'vitest'
import { BestScores, hamming, signBits, VectorCache } from '../src/knowledge/vector-cache.js'

describe('bounded vector ranking', () => {
  it('agrees with stable sorting across negative scores, ties and multiple trims', () => {
    const rows = Array.from({ length: 8_100 }, (_, i) => ({ id: String(i), score: -((i * 37 + i % 17) % 149) }))
    for (const k of [0, 1, 6, 80, 512, 10_000]) {
      const scores = new BestScores(k)
      for (const row of rows) scores.offer(row.id, row.score)
      expect(scores.winners()).toEqual([...rows].sort((a, b) => b.score - a.score).slice(0, k))
    }
  })

  it('retains correct signs after growing an odd-width document segment', () => {
    const cache = new VectorCache(1, true)
    const query = signBits(new Float32Array(13).fill(1))
    for (let i = 0; i < 14; i++) cache.append('doc', String(i), new Float32Array(13).fill(1).fill(-1, 0, i))
    const signs = cache.documents.get('doc')!.widths.get(13)!.signs!
    for (let i = 0; i < 14; i++) expect(hamming(query, signs, i)).toBe(i)
    cache.remove('doc')
    expect(cache.count).toBe(0)
  })
})
