import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatPresence } from '../src/knowledge/chat-presence.js'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'

const session = 'session-123'
const page = 'browser-page'
const rpcId = 'request-456'
const submit = { action: 'submit', page, sequence: 1, session, rpcId }
const signal = new AbortController().signal

function fixture() {
  vi.useFakeTimers()
  const registry = new ChatPresence()
  const stop = vi.fn()
  const begin = (rpc: string | undefined) => registry.begin(session, 'message', rpc, stop)
  const watch = (id = page, sequence = 1, userId: string | null = 'alice') => {
    const controller = new AbortController()
    const done = registry.observe({ action: 'watch', session, page: id, sequence }, userId, controller.signal)
    return { close: () => controller.abort(), done }
  }
  return { registry, begin, stop, watch }
}
afterEach(() => { vi.useRealTimers() })

describe('chat page lifetime', () => {
  it('allows a delegated viewer to reconnect after a slow status poll', () => {
    const { registry, watch, stop } = fixture()
    const first = watch()
    registry.observe(submit, 'alice', signal)
    registry.begin(session, 'message', rpcId, stop, 'alice')
    first.close()
    vi.advanceTimersByTime(12_000)
    const next = watch(page, 2)
    vi.advanceTimersByTime(5000)
    expect(stop).not.toHaveBeenCalled()
    next.close()
    vi.advanceTimersByTime(15_000)
    expect(stop).toHaveBeenCalledOnce()
    registry.dispose()
  })
  it('matches delegated chat presence only for the verified reader', () => {
    const { registry, stop, watch } = fixture()
    const unrelated = watch(page, 1, 'bob')
    registry.begin(session, 'message', rpcId, stop, 'alice')
    registry.observe(submit, 'bob', signal)
    unrelated.close()
    vi.advanceTimersByTime(3000)
    expect(stop).not.toHaveBeenCalled()
    const owner = watch('owned-page')
    registry.observe({ ...submit, page: 'owned-page' }, 'alice', signal)
    expect(registry.research(session, 1)?.userId()).toBe('alice')
    owner.close()
    registry.dispose()
  })

  it('waits for the last page, allows a refresh and ignores delayed connections', () => {
    const { registry, begin, stop, watch } = fixture()
    const tab = watch()
    registry.observe(submit, 'alice', signal)
    begin(rpcId)
    const auxiliary = registry.auxiliarySignal(session)!
    tab.close()
    vi.advanceTimersByTime(2000)
    const replacement = watch('replacement', 3)
    vi.advanceTimersByTime(2000)
    expect(stop).not.toHaveBeenCalled()
    replacement.close()
    watch('replacement', 2)
    vi.advanceTimersByTime(3100)
    expect(stop).toHaveBeenCalledOnce()
    expect(auxiliary.aborted).toBe(true)
  })

  it('waits for another tab belonging to the submitting user, including after renewal', async () => {
    const { registry, begin, stop, watch } = fixture()
    const first = watch()
    const second = watch('second-page')
    begin(rpcId)
    registry.observe(submit, 'alice', signal)
    first.close()
    vi.advanceTimersByTime(30_000)
    await second.done
    const renewal = watch('second-page', 2)
    vi.advanceTimersByTime(5000)
    expect(stop).not.toHaveBeenCalled()
    watch('third-page', 1, 'bob')
    renewal.close()
    vi.advanceTimersByTime(3000)
    expect(stop).toHaveBeenCalledOnce()
    registry.dispose()
  })

  it('keeps deep research and synthesis alive across page closure and counts only the original submitter', () => {
    const { registry, begin, stop, watch } = fixture()
    const tab = watch()
    begin(rpcId)
    const run = registry.research(session)!
    registry.observe({ ...submit, userId: 'forged' }, 'alice', signal)
    tab.close()
    watch('other-page', 1, 'bob')
    vi.advanceTimersByTime(200_000)
    expect(stop).not.toHaveBeenCalled()
    expect(run.userId()).toBe('alice')
    registry.end(session)
    begin(rpcId)
    expect(registry.research(session)?.runId).toBe(run.runId)
    begin('new-request')
    expect(registry.research(session)?.runId).not.toBe(run.runId)
    expect(registry.research(session)?.userId()).toBeNull()
  })

  it('claims once and resumes only the interrupted Harness decision after the last viewer reconnects', async () => {
    const { registry, begin, stop, watch } = fixture()
    const tab = watch()
    registry.observe(submit, 'alice', signal)
    begin(rpcId)
    expect(registry.claim(session)).toBe(true)
    begin(rpcId)
    expect(registry.claim(session)).toBe(false)
    const run = registry.research(session, 8)!
    const work = vi.fn().mockImplementationOnce(() => new Promise(() => {})).mockResolvedValue('ready')
    const result = run.decide(signal, work)
    tab.close()
    await vi.advanceTimersByTimeAsync(7999)
    expect(work.mock.calls[0][0].aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    expect(work.mock.calls[0][0].aborted).toBe(true)
    watch('other-page', 2, 'bob')
    await vi.advanceTimersByTimeAsync(100)
    expect(work).toHaveBeenCalledTimes(1)
    watch('new-page', 2)
    expect(await result).toBe('ready')
    expect(work).toHaveBeenCalledTimes(2)
    expect(stop).not.toHaveBeenCalled()
    registry.dispose()
  })

  it('does not interrupt zero-grace research during a normal long-poll renewal', async () => {
    const { registry, begin, watch } = fixture()
    const tab = watch()
    registry.observe(submit, 'alice', signal)
    begin(rpcId)
    const run = registry.research(session, 0)!
    const call = vi.fn(async (active: AbortSignal) => {
      await new Promise<void>(resolve => setTimeout(resolve, 31_000))
      active.throwIfAborted()
      return 'ok'
    })
    const pending = run.decide(signal, call)
    await vi.advanceTimersByTimeAsync(30_000)
    await tab.done
    await vi.advanceTimersByTimeAsync(350)
    watch(page, 2)
    await vi.advanceTimersByTimeAsync(650)
    expect(call).toHaveBeenCalledOnce()
    await expect(pending).resolves.toBe('ok')
    registry.dispose()
  })

  it('honours Stop while Harness decisions are suspended', async () => {
    const { registry, begin, watch } = fixture()
    const tab = watch()
    registry.observe(submit, 'alice', signal)
    begin(rpcId)
    const run = registry.research(session, 0)!
    tab.close()
    await vi.advanceTimersByTimeAsync(1)
    const work = vi.fn()
    const controller = new AbortController()
    const pending = run.decide(controller.signal, work)
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    expect(work).not.toHaveBeenCalled()
    registry.dispose()
  })

  it('never cancels a CLI turn, unrelated prompt or later turn on the same agent', () => {
    const { registry, begin, stop } = fixture()
    registry.observe(submit, null, signal)
    begin(rpcId)
    begin('another-request')
    vi.advanceTimersByTime(4000)
    begin(undefined)
    vi.advanceTimersByTime(200_000)
    expect(stop).not.toHaveBeenCalled()
  })

  it('releases in-flight requests and timers on disposal', async () => {
    const { registry, begin, stop, watch } = fixture()
    const tab = watch()
    registry.observe(submit, 'alice', signal)
    begin(rpcId)
    registry.dispose()
    await tab.done
    vi.advanceTimersByTime(200_000)
    expect(stop).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })
})

it('attributes eight minutes across restart, separates uncredited time and excludes missing usage from ratios', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-minutes-'))
  const path = join(dir, 'chunks.db')
  let db = new ChunkDatabase(path)
  try {
    const job = { id: 'first', owner: 'a', fingerprint: 'fp', deadline: 0 }
    expect(db.admitResearchJob(job, '{}', 100, 'confirm')).toBe(true)
    db.recordResearchCall(job.id, { queueMs: 20_000, inferenceMs: 150_000, inputTokens: 600, outputTokens: 200 })
    db.close()
    db = new ChunkDatabase(path)
    expect(db.admitResearchJob(job, '{}', 5000, 'confirm')).toBe(false)
    expect(db.saveResearchJob(job.id, '{}', 480_100, 'complete')).toBe(true)
    expect(db.saveResearchJob(job.id, '{}', 500_100, 'complete')).toBe(false)
    expect(db.researchTotals()[0]).toMatchObject({ elapsedMs: 480000, minutesPerCredit: 8, minutesPerToken: 0.01 })
    db.admitResearchJob({ ...job, id: 'second' }, '{}', 100, 'confirm')
    db.recordResearchCall('second', { queueMs: 5000, inferenceMs: 3000 })
    db.saveResearchJob('second', '{}', 60100, 'partial')
    db.admitResearchJob({ ...job, id: 'third', owner: 'b' }, '{}', 300, 'confirm')
    db.saveResearchJob('third', '{}', 500, 'cancelled')
    db.admitResearchJob({ ...job, id: 'declined', owner: 'c' }, '{}', 800, 'decline')
    db.recordResearch('old-credit', 'a', 10)
    db.pruneResearchJobs(100_000_000)
    expect(db.researchTotals()).toMatchObject([
      { userId: 'a', elapsedMs: 540000, minutesPerCredit: 8, minutesPerToken: 0.01,
        completed: 1, partial: 1, queueMs: 25000, inferenceMs: 153000, meteredCalls: 1, calls: 2 },
      { userId: 'b', elapsedMs: 200, cancelled: 1, minutesPerCredit: null, minutesPerToken: null, inputTokens: null },
    ])
  } finally {
    db.close()
    await rm(dir, { recursive: true, force: true })
  }
})

it('persists one completion per run without billing a replay or creating an account for anonymous chat', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'kb-runs-'))
  const path = join(directory, 'chunks.db')
  let db = new ChunkDatabase(path)
  try {
    db.recordResearch('run1', 'alice', 100)
    db.recordResearch('run2', 'alice', 200)
    db.recordResearch('run3', 'bob', 300)
    db.close()
    db = new ChunkDatabase(path)
    db.recordResearch('run1', 'bob', 400)
    db.recordResearch('run4', null, 500)
    expect(db.researchUsage()).toEqual([
      { userId: null, runs: 1, lastAt: 500 },
      { userId: 'bob', runs: 1, lastAt: 300 },
      { userId: 'alice', runs: 2, lastAt: 200 },
    ])
    expect(db.usageSummary()).toEqual([])
  } finally {
    db.close()
    await rm(directory, { recursive: true, force: true })
  }
})
