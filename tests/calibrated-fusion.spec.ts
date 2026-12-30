import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import * as embedding from '../src/knowledge/embed.js'
import { MemoryStore } from '../src/knowledge/memory-store.js'
import { fuseHybrid, rank } from '../src/knowledge/retrieval.js'
import { KnowledgeSearch } from '../src/knowledge/search.js'
import { semanticWeight } from '../src/knowledge/semantic-query.js'

afterEach(() => vi.restoreAllMocks())

function lane(prefix: string) {
  return Array.from({ length: 40 }, (_, i) => ({ id: prefix + i, score: 0.98 - i / 50 }))
}

describe('calibrated hybrid fusion', () => {
  const query = 'How can I return my parcel?'
  it('uses the other shortlist to break a symmetric disagreement without changing raw scores', () => {
    const v = lane('v'), l = lane('l')
    for (let i = 0; i < 5; i++) l[12 + i].id = v[i].id
    const inputs = structuredClone([v, l])
    const merged = fuseHybrid(v, l, 1, query)
    expect(merged.find(h => h.id === 'v0')).toMatchObject({ vectorScore: v[0].score, lexicalScore: l[12].score })
    expect(merged.find(h => h.id === 'v5')!.score).toBeGreaterThan(merged.find(h => h.id === 'l5')!.score)
    expect(merged).toHaveLength(75)
    expect(merged.every(h => h.score > 0 && h.score <= 1)).toBe(true)
    expect([v, l]).toEqual(inputs)
  })

  it('uses within-lane score gaps, handles ties and ignores scores beyond the calibration window', () => {
    const v = lane('v'), l = lane('l')
    const score = () => fuseHybrid(v, l, 1, query).find(h => h.id === 'v4')!.score
    const previous = score()
    v[4].score = v[3].score
    expect(score()).toBeGreaterThan(previous)
    const tied = v.map(h => ({ ...h, score: 0.7 }))
    const result = fuseHybrid(tied, tied, 1, query)
    expect(result[0].score).toBeCloseTo(1)
    expect(result.every(h => Number.isFinite(h.score))).toBe(true)
    const before = score()
    v.push({ id: 'extra', score: 0 })
    expect(score()).toBe(before)
  })

  it('retains fixed RRF for explicit weights, cross-language penalties and malformed shortlists', () => {
    const v = lane('v'), l = lane('l')
    for (const w of [0.1, 0.55, 1, 1.65, 5]) {
      expect(fuseHybrid(v, l, w, query, false)).toEqual(fuseHybrid(v, l, w))
      if (w !== 1) expect(fuseHybrid(v, l, w, query)).toEqual(fuseHybrid(v, l, w))
    }
    expect(fuseHybrid(v, l, 0.55, query, true)).toEqual(fuseHybrid(v, l, 0.55))
    expect(fuseHybrid(v, l, 1.65, query, true)).not.toEqual(fuseHybrid(v, l, 1.65))
    for (const bad of [Infinity, NaN, 1]) {
      v[18].score = bad
      expect(fuseHybrid(v, l, 1, query)).toEqual(fuseHybrid(v, l, 1))
    }
  })

  it('keeps the literal and comparison prior even on deep lists', () => {
    const v = lane('v'), l = lane('l')
    for (const literal of ['ABC-42', '"refund"', '比较退款和退货']) {
      expect(fuseHybrid(v, l, 1, literal)).toEqual(fuseHybrid(v, l, 0.85))
    }
  })
})

describe.each([false, true])('hybrid routing with SQLite=%s', sqlite => {
  it('distinguishes semantic routing from a manual setting of the same value', async () => {
    const store = new MemoryStore()
    await store.putBase({ id: 'base', name: 'example', createdAt: 1, updatedAt: 1, description: '' })
    const chunks = Array.from({ length: 24 }, (_, i) => {
      const x = 0.5 + i / 48
      return { id: 'c' + i, index: 0, docId: 'd' + i, baseId: 'base',
        text: 'Parcel returns. ' + 'Additional details. '.repeat(i + 1),
        embedding: [x, Math.sqrt(1 - x * x)] }
    })
    for (const c of chunks) await store.putDocument({
      id: c.docId, baseId: 'base', title: c.docId, sourceType: 'text', createdAt: 1, updatedAt: 1,
      chunkCount: 1, charCount: c.text.length,
    })
    await store.putChunkBatch(chunks)
    const db = sqlite ? new ChunkDatabase(':memory:') : undefined
    if (db) {
      onTestFinished(() => db.close())
      db.putChunkBatch(chunks)
      Object.assign(store, { retrievalLane: db })
    }
    const model = 'Xenova/bge-small-en-v1.5'
    const query = 'parcel returns', vector = [1, 0]
    vi.spyOn(embedding, 'embedTexts').mockResolvedValue([vector])
    const expected = async (w: number, automatic: boolean) => {
      if (!db) return rank(query, chunks, { mode: 'hybrid', topK: 24, queryVector: vector, mmr: false, mmrLambda: 0,
        threshold: 0, rrfVectorWeight: w, automaticFusion: automatic })
      const v = await db.vector(vector, ['base'], 40)
      const l = await db.lexical(query, ['base'], 40)
      expect(l.hits.length).toBeGreaterThanOrEqual(10)
      return fuseHybrid(v.hits, l.hits, w, query, automatic).sort((a, b) => b.score - a.score)
    }
    const scores: number[][] = []
    for (const [weight, semantic] of [[1, true], [1.65, false], [1.5, true], [1, false]] as const) {
      const config = resolveConfig(Config({} as Config), { embeddingProvider: 'openai', embeddingModel: model,
        embeddingBaseUrl: 'https://example.invalid', rrfVectorWeight: weight, siblingChunks: 0, mmrDiversity: 0 })
      const service = new KnowledgeSearch(() => store, () => config, () => {})
      const result = await service.search({ query, mode: 'hybrid', topK: 10, threshold: 0, semantic })
      const rows = await expected(semantic ? semanticWeight(query, weight, model) : weight, weight === 1)
      expect(result.hits.map(h => h.chunkId)).toEqual(rows.slice(0, 10).map(h => h.id))
      const values = result.hits.map(h => h.score)
      expect(values).toEqual(rows.slice(0, 10).map(h => h.score))
      scores.push(values)
    }
    expect(scores[0]).not.toEqual(scores[1])
  })
})
