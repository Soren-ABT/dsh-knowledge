import { afterEach, expect, it, vi } from 'vitest'
import { scoreResidentEvidence } from '../src/knowledge/auto-evidence.js'
import type { Store } from '../src/knowledge/store.js'

const mocks = vi.hoisted(() => ({
  warm: vi.fn(() => true), ready: vi.fn(async () => {}), infer: vi.fn(async () => [0.78]),
  dir: vi.fn(() => 'one'),
}))
vi.mock('../src/knowledge/local-rerank.js', () => ({ localRerankChildIsWarm: mocks.warm, rerankWarmLocal: mocks.infer }))
vi.mock('../src/knowledge/localModels.js', () => ({ assertLocalRerankerReady: mocks.ready }))
vi.mock('../src/knowledge/embed.js', () => ({ localModelCacheDir: mocks.dir }))

function example() {
  const base = { baseId: 'b', docId: 'a' }
  const anchor = { ...base, id: 'c', index: 0, text: 'evidence' }
  const next = { ...base, id: 'd', index: 1, text: 'caveat.' }
  const part = (row: typeof anchor) => ({
    chunkId: row.id, index: row.index, text: row.text.slice(0, 6), textStart: 0, textEnd: 6,
    truncatedStart: false, truncatedEnd: true,
  })
  const hit = { ...anchor, chunkId: 'c', score: 0.7, documentTitle: 'Guide', contextWindow: {
    before: [], anchor: part(anchor), after: [part(next)], anchorChunkId: 'c', anchorIndex: 0,
    estimatedTokens: 5, hasMoreBefore: false, hasMoreAfter: false,
  } }
  const store = {
    listChunksByIndexRanges: () => [anchor, next], getDocument: () => ({ baseId: 'b', title: 'Guide' }),
  } as unknown as Store
  const controller = new AbortController()
  const run = () => scoreResidentEvidence(store, 'question', [{ hit, text: 'evidence' }],
    () => true, Date.now() + 5000, controller.signal)
  return { run, next, controller }
}

afterEach(() => vi.clearAllMocks())

it('does not probe disk or start inference when cold', async () => {
  mocks.warm.mockReturnValueOnce(false)
  expect(await example().run()).toBeUndefined()
  expect(mocks.ready).not.toHaveBeenCalled()
  expect(mocks.infer).not.toHaveBeenCalled()
})

it('withdraws the evidence when a neighbour changed during scoring', async () => {
  const { next, run } = example()
  mocks.infer.mockImplementationOnce(async () => { next.text = 'revised'; return [0.9] })
  expect(await run()).toBeNull()
  expect(mocks.infer).toHaveBeenCalledTimes(1)
})

it('rechecks the root and cancellation after the asynchronous readiness check', async () => {
  const { controller, run } = example()
  mocks.ready.mockImplementationOnce(async () => { mocks.dir.mockReturnValueOnce('two') })
  expect(await run()).toBeNull()
  mocks.ready.mockImplementationOnce(async () => { controller.abort() })
  expect(await run()).toBeNull()
  expect(mocks.infer).not.toHaveBeenCalled()
  expect(await example().run()).toEqual([0.78])
})
