import { afterEach, expect, it, vi } from 'vitest'
import { ResearchScheduler } from '../src/tool-knowledge/research-scheduler.js'
import { researchCheckpoint } from '../src/tool-knowledge/research-checkpoint.js'
import { activityFor } from '../src/tool-knowledge/research-activity.js'
import { render } from '../src/tool-knowledge/research-tool.js'
import type { InferenceUsage } from '../src/knowledge/research-journal.js'

afterEach(() => vi.useRealTimers())

it('can checkpoint four full search batches followed by eleven new adjacent reads', () => {
  const sources = Array.from({ length: 83 }, (_, i) => ({
    id: 'S' + (i + 1), documentId: 'report', chunkId: 'chunk' + i, index: i, stamp: 'a'.repeat(64),
    excerpt: 'value', ranges: [{ start: 0, end: 5 }],
  }))
  const last = { step: 16, plan: ['Compare'], seen: Array.from({ length: 12 }, (_, i) => String(i)),
    sources, steps: [], retrievalGap: false, invalidDecisions: 0, retriedLimit: false }
  expect(researchCheckpoint.parse(last).sources.at(-1)?.id).toBe('S83')
  expect(researchCheckpoint.safeParse({ ...last, sources: [...sources, sources[0]] }).success).toBe(false)
})

it('waits through a long router queue and times out a stalled generation separately', async () => {
  vi.useFakeTimers()
  const scheduler = new ResearchScheduler(1)
  let pulse!: (value: InferenceUsage) => void
  const record = vi.fn()
  const task = scheduler.request(new AbortController().signal, async (signal, report) => {
    pulse = report
    return new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
  }, record)
  const rejected = expect(task).rejects.toMatchObject({ name: 'TimeoutError' })
  await vi.advanceTimersByTimeAsync(250000)
  pulse({ queued: true, queueMs: 250000 })
  await vi.advanceTimersByTimeAsync(200000)
  expect(record).not.toHaveBeenCalled()
  pulse({ queued: true, queueMs: 450000 })
  await vi.advanceTimersByTimeAsync(300001)
  await rejected
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ queueMs: 450000, inferenceMs: null }))
})

it('meters canceled local waits without counting an engine call or blocking the next investigation', async () => {
  vi.useFakeTimers()
  const scheduler = new ResearchScheduler(1)
  const controller = new AbortController()
  const record = vi.fn()
  const first = scheduler.request(new AbortController().signal, async () => {
    await new Promise(resolve => setTimeout(resolve, 12000))
    return 'done'
  }, record)
  const queued = vi.fn()
  const second = scheduler.request(controller.signal, queued, record)
  const third = scheduler.request(new AbortController().signal, async () => 'next', record)
  await vi.advanceTimersByTimeAsync(6000)
  controller.abort()
  await expect(second).rejects.toMatchObject({ name: 'AbortError' })
  expect(queued).not.toHaveBeenCalled()
  expect(record).toHaveBeenCalledWith({ dispatched: false, queueMs: 6000, inferenceMs: null })
  await vi.advanceTimersByTimeAsync(6000)
  expect(await first).toBe('done')
  expect(await third).toBe('next')
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps the original eight minutes and credit disposition when replay cannot deliver the evidence', () => {
  const report = activityFor(undefined, 'call').result({ status: 'unavailable', elapsedMs: 480000,
    usageRecorded: true, plan: [], findings: [], steps: [], gaps: ['Saved research source access changed.'] })
  expect(report.elapsedMs).toBe(480000)
  expect(render(report)).toContain('One research credit recorded.')
  expect(render(report)).not.toContain('No research credit was used.')
})
