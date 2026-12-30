import { afterEach, expect, it, vi } from 'vitest'
import { ResearchScheduler } from '../src/tool-knowledge/research-scheduler.js'
import { researchCheckpoint } from '../src/tool-knowledge/research-checkpoint.js'
import { activityFor } from '../src/tool-knowledge/research-activity.js'
import { render } from '../src/tool-knowledge/research-tool.js'
import { ResearchOutputLimit } from '../src/tool-knowledge/research.js'
import { ResearchContextLimit } from '../src/tool-knowledge/research-context.js'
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

it.each(['stale', 'after admission'])('ignores %s queue notices when bounding a stalled generation', async scenario => {
  vi.useFakeTimers()
  const scheduler = new ResearchScheduler(1)
  const record = vi.fn()
  let pulse!: (value: InferenceUsage) => void
  const task = scheduler.request(new AbortController().signal, async (_signal, report) => {
    pulse = report
    return new Promise(() => {})
  }, record)
  const rejected = expect(task).rejects.toMatchObject({ name: 'TimeoutError' })
  await vi.advanceTimersByTimeAsync(100_000)
  pulse({ queued: true, queueMs: 100_000 })
  if (scenario === 'after admission') pulse({ queueMs: 100_000 })
  await vi.advanceTimersByTimeAsync(250_000)
  pulse({ queued: true, queueMs: scenario === 'stale' ? 100_000 : 350_000 })
  await vi.advanceTimersByTimeAsync(50_001)
  expect(record).toHaveBeenCalledWith(expect.objectContaining({ queueMs: 100_000, inferenceMs: null }))
  await rejected
  expect(vi.getTimerCount()).toBe(0)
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

it('counts only the local wait when a reserved step exceeds context before dispatch', async () => {
  vi.useFakeTimers()
  const scheduler = new ResearchScheduler(1)
  const signal = new AbortController().signal
  const record = vi.fn()
  const first = scheduler.request(signal, () => new Promise(resolve => setTimeout(resolve, 5000)), () => {})
  const limit = new ResearchContextLimit()
  const rejected = expect(scheduler.request(signal, async () => { throw limit }, record)).rejects.toBe(limit)
  const next = scheduler.request(signal, async () => 'next', () => {})
  await vi.advanceTimersByTimeAsync(5000)
  await Promise.all([first, rejected])
  expect(record).toHaveBeenCalledWith({ dispatched: false, queueMs: 5000, inferenceMs: null })
  expect(await next).toBe('next')
  expect(vi.getTimerCount()).toBe(0)
})

it('keeps generation time for a metered truncated step as well as its retry', async () => {
  vi.useFakeTimers()
  const scheduler = new ResearchScheduler(1)
  const signal = new AbortController().signal
  const record = vi.fn()
  const attempt = scheduler.request(signal, async (_signal, report) => {
    await new Promise(resolve => setTimeout(resolve, 12000))
    report({ queueMs: 2000, inputTokens: 100, outputTokens: 200 })
    throw new ResearchOutputLimit()
  }, record)
  const rejected = expect(attempt).rejects.toBeInstanceOf(ResearchOutputLimit)
  await vi.advanceTimersByTimeAsync(12000)
  await rejected
  const retry = scheduler.request(signal, async (_signal, report) => {
    await new Promise(resolve => setTimeout(resolve, 5000))
    report({ inputTokens: 150, outputTokens: 100 })
    return 'complete'
  }, record)
  await vi.advanceTimersByTimeAsync(5000)
  expect(await retry).toBe('complete')
  expect(record.mock.calls.flat()).toEqual([
    { queueMs: 2000, inferenceMs: 10000, inputTokens: 100, outputTokens: 200 },
    { queueMs: 0, inferenceMs: 5000, inputTokens: 150, outputTokens: 100 },
  ])
})

it('excludes fresh access checks from inference and records no dispatch after a denial', async () => {
  vi.useFakeTimers()
  const scheduler = new ResearchScheduler(1)
  const signal = new AbortController().signal
  const record = vi.fn()
  const decide = vi.fn(async () => new Promise<void>(resolve => setTimeout(resolve, 3000)))
  const denied = scheduler.request(signal, decide, record, async () => { throw Error('access changed') })
  await expect(denied).rejects.toThrow('access changed')
  expect(decide).not.toHaveBeenCalled()
  const served = scheduler.request(signal, decide, record,
    async () => new Promise<void>(resolve => setTimeout(resolve, 11000)))
  await vi.advanceTimersByTimeAsync(14000)
  await served
  expect(record.mock.calls.flat()).toEqual([
    { dispatched: false, queueMs: 0, inferenceMs: null },
    { queueMs: 0, inferenceMs: 3000 },
  ])
})

it('bounds a stalled access check before the planner watchdog starts', async () => {
  vi.useFakeTimers()
  const scheduler = new ResearchScheduler(1)
  const signal = new AbortController().signal
  const record = vi.fn()
  const decide = vi.fn(async () => 'completed')
  const timed = scheduler.request(signal, decide, record, () => new Promise(() => {}))
  const rejected = expect(timed).rejects.toThrow('checking library evidence')
  const next = scheduler.request(signal, decide, record)
  await vi.advanceTimersByTimeAsync(300001)
  await rejected
  expect(await next).toBe('completed')
  expect(decide).toHaveBeenCalledTimes(1)
  expect(record.mock.calls[0][0]).toEqual({ dispatched: false, queueMs: 0, inferenceMs: null })
})

it.each(['Saved research source access changed.', 'Research was cancelled. No credit was used.'])(
  'keeps the reason when replay of an uncredited investigation is withheld (%s)', reason => {
    const report = activityFor(undefined, 'call').result({ status: 'unavailable', elapsedMs: 100,
      usageRecorded: false, plan: [], findings: [], steps: [], gaps: [reason] })
    expect(report.timeline.map(item => item.response)).toEqual([reason])
    expect(render(report)).toContain('No research credit was used.')
  })
