import { describe, expect, it, vi } from 'vitest'
import { graphSpan, type GraphNetwork } from '../src/knowledge/graph-inference.js'
import { GraphPassages } from '../src/knowledge/graph-passages.js'
import { readGraph } from '../src/knowledge/graph-reader.js'

describe('bounded host-local graph reader', () => {
  it('backs off after an unavailable pack and can retry after disposal', async () => {
    const { graphNetwork, disposeGraphProcess } = await import('../src/knowledge/graph-inference.js')
    await disposeGraphProcess()
    try {
      await expect(graphNetwork(process.cwd(), 'cpu')).rejects.toThrow()
      expect(() => graphNetwork(process.cwd(), 'cpu')).toThrow('cooling down')
      await expect(graphNetwork(process.cwd(), 'cpu', 'contextual')).rejects.toThrow()
      await disposeGraphProcess()
      await expect(graphNetwork(process.cwd(), 'cpu', 'contextual')).rejects.toThrow()
    } finally {
      await disposeGraphProcess()
    }
  })
  it('selects source spans only and does not return control symbols', () => {
    const source = [1234, 5000, 5123, 0, 102]
    const start = Float32Array.from([2, 100, 120, 1, 15, 1, 200, 300, 230])
    const end = Float32Array.from([4, 110, 230, 10, 2, 20, 200, 300, 230])
    expect(graphSpan(source, start, end, 3)).toEqual({ offset: 1, term: [5000, 5123], margin: 29 })
    expect(graphSpan([101, 102], start, end, 3)).toBeUndefined()
    expect(graphSpan([], start, end, 3)).toBeUndefined()
  })
  it('requires a real entity posting and prefers a source covering a remaining term', () => {
    const bank = new GraphPassages()
    bank.add('source', [2501, 1012, 8200, 4402])
    bank.add('distractor', [5100, 1012, 4402, 9500])
    bank.add('resolution', [5500, 1012, 4402, 7650])
    for (let i = 0; i < 10; i++) bank.add('x' + i, [11000 + i])
    expect(bank.retrieve([2501, 7650], [4402], 'source', 10).map((v) => v.id)).toEqual([
      'resolution',
      'distractor',
    ])
    expect(bank.retrieve([2501, 7650], [102, 1029], 'source', 10)).toEqual([])
    expect(bank.retrieve([2501, 7650], [], 'source', 10)).toEqual([])
    expect(bank.retrieve([2501, 7650], [4402], 'source', 1)).toHaveLength(1)
    expect(() => bank.body('missing')).toThrow()
  })
  it('scores the newly discovered passage separately before selecting it', async () => {
    const bank = new GraphPassages()
    bank.add('lead', [9010, 1012, 5200])
    bank.add('other', [9020, 1012, 7200])
    bank.add('new', [9030, 1012, 5200, 6300])
    for (let i = 0; i < 10; i++) bank.add('x' + i, [10000 + i])
    const calls: number[][] = []
    const net: GraphNetwork = {
      tokens: () => [9010, 6300],
      score: async (jobs) => {
        calls.push(jobs.map((j) => j.body[0]))
        return jobs.map((j) => (j.body[0] === 9020 ? -3 : 4))
      },
      read: async (jobs) =>
        jobs.map(({ body }) =>
          body[0] === 9010
            ? { bridge: 5, final: -4, relevance: 5, span: { term: [5200], margin: 8, offset: 2 } }
            : { bridge: -5, final: body[0] === 9030 ? 4 : -4, relevance: body[0] === 9030 ? 4 : -4 },
        ),
    }
    const hits = await readGraph(
      net,
      bank,
      'user query',
      [
        { id: 'lead', raw: 4 },
        { id: 'other', raw: -4 },
      ],
      () => {},
    )
    expect(hits.map((h) => h.id)).toEqual(['lead', 'new', 'other'])
    expect(calls).toContainEqual([9030])
    expect(hits.every((h) => Number.isFinite(h.raw))).toBe(true)
  })
  it('honours revocation after a model call', async () => {
    const bank = new GraphPassages()
    bank.add('a', [2304])
    bank.add('b', [2305])
    const score = vi.fn(async () => [1, 2])
    let live = true
    const net: GraphNetwork = {
      tokens: () => [1100, 1200],
      score,
      read: async (jobs) => {
        live = false
        return jobs.map(() => ({ bridge: 1, final: 0, relevance: 1.3 }))
      },
    }
    await expect(
      readGraph(
        net,
        bank,
        'user query',
        [
          { id: 'a', raw: 1 },
          { id: 'b', raw: 1 },
        ],
        () => {
          if (!live) throw new Error('Revoked')
        },
      ),
    ).rejects.toThrow('Revoked')
    expect(score).not.toHaveBeenCalled()
  })
})
