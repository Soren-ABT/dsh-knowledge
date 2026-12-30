import { describe, it, expect, vi } from 'vitest'
import { reuseGraphRanking } from '../src/knowledge/graph-reuse.js'
import { GraphPassages } from '../src/knowledge/graph-passages.js'
import type { GraphNetwork } from '../src/knowledge/graph-inference.js'
import type { SourceScore } from '../src/knowledge/graph-reader.js'

const network = (): GraphNetwork => ({ tokens: () => [], score: async () => [], read: async () => [] })
const guard = () => {}
const input = [
  { id: 'a', raw: 0.53 },
  { id: 'b', raw: -2 },
]
const result = (): SourceScore[] => [
  { id: 'b', raw: 7, hint: { term: [1234, 5678], margin: 4, offset: 5 } },
  { id: 'a', raw: 0.2 },
]
function setup() {
  const bank = new GraphPassages(),
    net = network()
  const compute = vi.fn(async () => result())
  const run = (q = 'why', seed = input, b = bank, n = net, mode = 'reader', check = guard) =>
    reuseGraphRanking(b, n, mode, q, seed, check, compute)
  return { run, compute }
}
describe('revision-bound neural ordering reuse', () => {
  it('does not share mutable scores or hints with the caller', async () => {
    const { run, compute } = setup()
    const first = await run()
    first[0].hint!.term[0] = 0
    first[1].raw = 45
    expect(await run()).toEqual(result())
    const replay = await run()
    replay[0].hint!.offset = 0
    replay.pop()
    expect(await run()).toEqual(result())
    expect(compute).toHaveBeenCalledTimes(1)
  })
  it('requires the same bank, network, mode, question and ordered seeds including margins', async () => {
    const { run, compute } = setup()
    await run()
    await run('why', input, new GraphPassages())
    await run('why', input, undefined, network())
    await run('why', input, undefined, undefined, 'contextual')
    await run('Why')
    await run('why', input.slice().reverse())
    await run('why', [input[0], { id: 'b', raw: -2.0001 }])
    await run('why', [input[0], { id: 'c', raw: -2 }])
    await run(
      'why',
      input.map((s) => ({ ...s })),
    )
    expect(compute).toHaveBeenCalledTimes(8)
    await expect(run('why', [{ id: 'c', raw: NaN }])).rejects.toThrow('Invalid graph seed')
  })
  it('coalesces concurrent matching work and rechecks each waiting reader', async () => {
    const { run, compute } = setup()
    let revoked = false
    const check = () => {
      if (revoked) throw new Error('scope changed')
    }
    const owner = run()
    const next = run()
    const other = run('why', input, undefined, undefined, 'reader', check)
    revoked = true
    await expect(other).rejects.toThrow('scope changed')
    expect(await next).toEqual(await owner)
    expect(compute).toHaveBeenCalledTimes(1)
    await expect(run('why', input, undefined, undefined, 'reader', check)).rejects.toThrow('scope changed')
  })
  it('a cancelled owner cannot cache its result or cancel a second reader', async () => {
    const { run, compute } = setup()
    let ok = true
    const owner = run('why', input, undefined, undefined, 'reader', () => {
      if (!ok) throw new Error('cancelled')
    })
    const next = run()
    ok = false
    await expect(owner).rejects.toThrow('cancelled')
    expect(await next).toEqual(result())
    expect(await run()).toEqual(result())
    expect(compute).toHaveBeenCalledTimes(2)
  })
  it('never stores errors, incomplete results or invalid scores', async () => {
    const { run, compute } = setup()
    compute
      .mockRejectedValueOnce(new Error('failed'))
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ id: 'a', raw: NaN }, input[1]])
    await expect(run()).rejects.toThrow('failed')
    expect(await run()).toEqual([])
    expect((await run())[0].raw).toBeNaN()
    expect(await run()).toEqual(result())
    expect(compute).toHaveBeenCalledTimes(4)
  })
  it('bounds the result count and evicts a least recently used answer', async () => {
    const { run, compute } = setup()
    for (let i = 0; i < 16; i++) await run(String(i))
    await run('0')
    await run('16')
    await run('0')
    await run('1')
    expect(compute).toHaveBeenCalledTimes(18)
  })
  it('continues serving requests if all slots are pending', async () => {
    const { run, compute } = setup()
    const queries = Array.from({ length: 20 }, (_, i) => run(String(i)))
    expect((await Promise.all(queries)).every((r) => r.length === 2)).toBe(true)
    await run('19')
    expect(compute).toHaveBeenCalledTimes(21)
  })
})
