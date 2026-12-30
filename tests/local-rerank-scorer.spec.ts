import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { LocalRerankScorer } from '../src/knowledge/local-rerank-scorer.js'
import { CrossEncoderResponseError, scoreCrossEncoder, type CrossEncoderModel } from '../src/knowledge/rerank-adapter.js'

const official = 'Xenova/bge-reranker-base'
const candidates = (n: number) => Array.from({ length: n }, (_, i) => 'text ' + i)
const tokenize = async (queries: string[], { text_pair }: { text_pair: string[] }) => ({ queries, texts: text_pair })

function fixture(modelId = official) {
  const calls: string[][] = []
  let cap = Infinity
  let invalid = false
  const model: CrossEncoderModel = async input => {
    const texts = input.texts as string[]
    calls.push(texts)
    if (texts.length > cap) throw new Error('out of memory')
    // Each logit depends on its neighbours and position. Pair-level reuse
    // would silently change scores when another candidate is edited.
    const shared = texts.join().length / 100
    const data = texts.map((text, index) => shared + index / 10 + text.length / 10)
    if (invalid && texts.includes('bad')) data[0] = NaN
    return { logits: { data, dims: [texts.length, 1] } }
  }
  const scorer = new LocalRerankScorer(modelId, tokenize, model)
  onTestFinished(() => scorer.dispose())
  return {
    calls, model, scorer,
    score: (texts: string[], query = 'q') => scorer.score(query, texts, 'rerank'),
    cap: (value: number) => { cap = value },
    invalidate: () => { invalid = true },
  }
}

afterEach(() => vi.restoreAllMocks())

describe('isolated local rerank scorer', () => {
  it('reuses only identical ordered batches, returning independent result arrays', async () => {
    const { score, calls } = fixture()
    const texts = candidates(20)
    const first = await score(texts)
    const expected = [...first]
    first[0] = -100
    expect(await score(texts)).toEqual(expected)
    expect(calls.map(batch => batch.length)).toEqual([16, 4])
    const edited = [...texts.slice(0, -1), 'an edited final document']
    const next = await score(edited)
    expect(next.slice(0, 16)).toEqual(expected.slice(0, 16))
    expect(next[16]).not.toBe(expected[16])
    expect(calls[2]).toEqual(edited.slice(16))
    await score([texts[1], texts[0], ...texts.slice(2)])
    await score(texts, 'q2')
    expect(calls.map(batch => batch.length)).toEqual([16, 4, 4, 16, 16, 4])
  })

  it('does not share results between runners, custom models, oversized keys or self-tests', async () => {
    const a = fixture(), b = fixture(), custom = fixture('custom/other')
    for (let i = 0; i < 2; i++) {
      await a.score(['x'])
      await b.score(['x'])
      await custom.score(['x'])
    }
    expect([a.calls.length, b.calls.length, custom.calls.length]).toEqual([1, 1, 2])
    await a.scorer.score('q', ['x'], 'self_test')
    await a.scorer.score('q', ['x'], 'self_test')
    await a.score(['x'])
    expect(a.calls).toHaveLength(4)
    for (let i = 0; i < 2; i++) await a.score(['x'.repeat(65537)])
    expect(a.calls).toHaveLength(6)
  })

  it('distinguishes separators, NULs, duplicates and lone surrogates', async () => {
    const { score, calls } = fixture()
    for (const texts of [['a,b', 'c'], ['a', 'b,c'], ['a', 'a'], ['a'], ['\u0000'], ['\ud800'], ['\ufffd']]) {
      await score(texts)
      await score(texts)
    }
    expect(calls).toHaveLength(7)
  })

  it('expires entries without extending their lifetime on hits and evicts the least recently used batch', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(0)
    const { score, calls } = fixture()
    for (let i = 0; i < 64; i++) await score([String(i)])
    now.mockReturnValue(29999)
    await score(['0'])
    await score(['64'])
    await score(['0'])
    expect(calls).toHaveLength(65)
    await score(['1'])
    expect(calls).toHaveLength(66)
    now.mockReturnValue(30000)
    await score(['0'])
    expect(calls).toHaveLength(67)
  })

  it('publishes no partial success on invalid logits and rechecks previously successful batches', async () => {
    const { score, invalidate, calls } = fixture()
    await score(['ok'])
    invalidate()
    const first = candidates(16)
    await expect(score([...first, 'bad'])).rejects.toBeInstanceOf(CrossEncoderResponseError)
    await score(first)
    await score(['ok'])
    expect(calls.map(batch => batch.length)).toEqual([1, 16, 1, 16, 1])
  })

  it('drops idle entries, timer and pending results on expiry or disposal', async () => {
    vi.useFakeTimers()
    try {
      const { score, scorer } = fixture()
      await score(candidates(20))
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(30000)
      expect(vi.getTimerCount()).toBe(0)
      await score(['a'])
      const pending = score(['b'])
      scorer.dispose()
      await expect(pending).rejects.toThrow('disposed')
      await expect(score(['a'])).rejects.toThrow('disposed')
      expect(vi.getTimerCount()).toBe(0)
    } finally { vi.useRealTimers() }
  })

  it.each([8, 4, 1])('preserves adapter batch boundaries and scores after an OOM reduction to %i', async cap => {
    const cached = fixture(), reference = fixture()
    cached.cap(cap)
    reference.cap(cap)
    const texts = candidates(37)
    const expected = await scoreCrossEncoder(tokenize, reference.model, 'q', texts)
    expect(await cached.score(texts)).toEqual(expected.scores)
    expect(cached.scorer.batchSize).toBe(expected.batchSize)
    expect(cached.calls).toEqual(reference.calls)
    expect(await cached.score(texts)).toEqual(expected.scores)
    const prior = cached.calls.length
    expect(await cached.score(texts)).toEqual(expected.scores)
    expect(cached.calls).toHaveLength(prior)
  })
})
