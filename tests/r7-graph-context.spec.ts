import { describe, expect, it, vi } from 'vitest'
import { graphNetwork, type GraphNetwork, type Pieces } from '../src/knowledge/graph-inference.js'
import { graphFeatures } from '../src/knowledge/graph-features.js'
import { graphFocus, focusReading } from '../src/knowledge/graph-focus.js'
import { GraphPassages } from '../src/knowledge/graph-passages.js'
import { traceContext } from '../src/knowledge/graph-context.js'
import { rankContext } from '../src/knowledge/graph-order.js'

function vector(x: number, y = 0) {
  const v = new Float32Array(384)
  v[0] = x
  v[1] = y
  return v
}
const guard = () => {}
const embed = async (rows: readonly Pieces[]) => rows.map((row) => vector(row[0]))
const bankOf = (n: number) => {
  const bank = new GraphPassages()
  for (let i = 0; i < n; i++) bank.add('p' + i, [5100 + i, 1012, 6170, 7123, ...Array(i % 4).fill(8019)])
  return bank
}

describe('contextual retrieval over the current source snapshot', () => {
  it('sorts variable length batches without losing source identity and caps exact lookup at sixty', async () => {
    const bank = bankOf(142)
    await bank.encode(embed, guard)
    const direct = [...bank.nearest(vector(1))]
    expect(direct).toHaveLength(60)
    expect(direct[0]).toEqual(['p141', { cosine: 5241, denseRank: 0 }])
    expect(direct.at(-1)).toEqual(['p82', { cosine: 5182, denseRank: 59 }])
    expect(Array.from(bank.nearest(vector(0, 1)).keys())).toEqual(Array.from({ length: 60 }, (_, i) => 'p' + i))
    expect(() => bank.add('new', [10])).toThrow()
    expect(() => bank.nearest(vector(NaN))).toThrow()
    expect(() => bank.nearest(new Float32Array(5))).toThrow()
  })
  it('cannot expose a partially built or revoked matrix', async () => {
    const bank = bankOf(99)
    let active = true
    const verify = () => {
      if (!active) throw new Error('revoked')
    }
    const interrupted = vi.fn(async (rows: readonly Pieces[]) => {
      if (rows.length < 96) active = false
      return embed(rows)
    })
    await expect(bank.encode(interrupted, verify)).rejects.toThrow('revoked')
    expect(interrupted).toHaveBeenCalledTimes(2)
    expect(() => bank.nearest(vector(1))).toThrow()
    await expect(bank.encode(async () => [], guard)).rejects.toThrow('Incomplete')
    await expect(bank.encode(async (rows) => rows.map(() => vector(Infinity)), guard)).rejects.toThrow('Invalid')
    await bank.encode(embed, guard)
    expect(bank.nearest(vector(1)).get('p98')?.denseRank).toEqual(0)
  })
  it('discovers a previously unseen source through a predicted entity and checks it independently', async () => {
    const bank = bankOf(72)
    const base = [
      { id: 'p0', raw: 8 },
      { id: 'p1', raw: -2 },
    ]
    const checks: string[] = []
    const net: GraphNetwork = {
      tokens: () => [4141],
      embed: async (rows) =>
        rows.map((row) => {
          if (row[0] === 4141) return row.length > 1 ? vector(0, 1) : vector(1, 0)
          return vector(1 - (row[0] - 5100) / 90, row[0] === 5168 ? 1 : 0)
        }),
      read: async (jobs) =>
        jobs.map(({ prefix, body }) => {
          if (body[0] === 5100)
            return { bridge: 8, final: -6, relevance: 8, span: { offset: 2, term: [6170], margin: 12 } }
          if (body[0] === 5168) {
            checks.push(prefix.length > 1 ? 'follow' : 'direct')
            return { bridge: -4, final: 6, relevance: 6, span: { offset: 3, term: [7123], margin: 6 } }
          }
          return { bridge: -8, final: -7, relevance: -6.7 }
        }),
      score: async (jobs) => jobs.map(({ body }) => (body[0] === 5100 ? 7 : body[0] === 5168 ? 4 : -6)),
    }
    await bank.encode(net.embed!, guard)
    const { pages, routes, lead, length } = await traceContext(net, bank, 'sample', base, guard)
    expect(lead).toEqual('p0')
    expect(routes[0].parent.id).toEqual(lead)
    expect(routes[0].targets.get('p68')?.denseRank).toEqual(0)
    expect(pages.find((p) => p.id === 'p68')?.discovered).toEqual(0)
    expect(checks.slice(0, 2)).toEqual(['follow', 'direct'])
    expect(new Set(routes.map((r) => r.parent.id)).size).toBe(routes.length)
    const features = graphFeatures(pages, routes, lead, length)
    expect(features.every((row) => row.length === 218 && row.every(Number.isFinite))).toBe(true)
    const order = await rankContext(net, bank, 'sample', base, guard)
    expect(order).toHaveLength(pages.length)
    expect(order.every((x, i) => Number.isFinite(x.raw) && (!i || order[i - 1].raw >= x.raw))).toBe(true)
  })
  it('checks revocation before reading any passage after query encoding', async () => {
    const bank = bankOf(10)
    await bank.encode(embed, guard)
    let active = true
    const read = vi.fn(async () => [])
    const net: GraphNetwork = {
      tokens: () => [1234],
      embed: async () => {
        active = false
        return [vector(1)]
      },
      score: async () => [],
      read,
    }
    await expect(
      traceContext(
        net,
        bank,
        'sample',
        [
          { id: 'p0', raw: 3 },
          { id: 'p1', raw: 2 },
        ],
        () => {
          if (!active) throw new Error('revoked')
        },
      ),
    ).rejects.toThrow('revoked')
    expect(read).not.toHaveBeenCalled()
    expect(() => graphNetwork(process.cwd(), 'cpu', 'external')).toThrow('Invalid local')
  })
})

describe('reader hints into canonical source text', () => {
  const vocabulary: Record<string, number[]> = {
    Atlas: [2111],
    '港口图册.pdf': [6432, 2201, 3877, 7322, 1012, 11119],
    '.': [1012],
    '🖋️': [100],
    north: [2312],
    Newport: [2356, 6781],
    Harbor: [2920],
  }
  const tokenizer = {
    tokens: (s: string, n: number) =>
      s
        .trim()
        .split(/\s+/u)
        .flatMap((t) => vocabulary[t] ?? [100])
        .slice(0, n),
  }
  const text = '🖋️ north\t Newport Harbor'
  const hint = { offset: 5, margin: 2, term: [6781, 2920] }
  it('preserves complete words, tabs and UTF-16 offsets when a span starts inside a word', () => {
    const found = graphFocus(tokenizer, 'Atlas', text, hint)!
    expect(found.semanticFocus).toBe(text.indexOf('Newport'))
    expect(text.slice(found.semanticFocus, found.semanticFocusEnd)).toEqual('Newport Harbor')
  })
  it('maps offsets after an independently tokenized multilingual document title', () => {
    const range = graphFocus(tokenizer, '港口图册.pdf', text, { ...hint, offset: 10 })!
    expect(range).toEqual({ semanticFocus: text.indexOf('Newport'), semanticFocusEnd: text.length })
  })
  it('rejects control IDs, stale source text, title matches, invalid indices and null answers', () => {
    expect(graphFocus(tokenizer, 'Atlas', text.replace('Harbor', 'elsewhere'), hint)).toBeUndefined()
    for (const change of [
      { offset: 0, term: [2111] },
      { offset: 2, term: [100] },
      { term: [] },
      { offset: NaN },
      { margin: -1 },
      { margin: Infinity },
    ]) {
      expect(graphFocus(tokenizer, 'Atlas', text, { ...hint, ...change })).toBeUndefined()
    }
    const low = { relevance: -5, bridge: -8, final: -5, span: hint }
    expect(focusReading(low)).toBeUndefined()
    expect(focusReading(low, { ...low, relevance: 4 })).toBe(hint)
  })
})
