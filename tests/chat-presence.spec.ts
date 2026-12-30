import { EventEmitter } from 'node:events'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ChatPresence } from '../src/knowledge/chat-presence.js'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import type { KnowledgeService } from '../src/knowledge/index.js'
import { untilAbort } from '../src/knowledge/shared-work.js'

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

  it('claims once, allows explicit release, and resumes only the interrupted Harness decision after reconnect', async () => {
    const { registry, begin, stop, watch } = fixture()
    const tab = watch()
    registry.observe(submit, 'alice', signal)
    begin(rpcId)
    expect(registry.claim(session)).toBe(true)
    expect(registry.claim(session)).toBe(false)
    registry.release(session)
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
    expect(db.saveResearchJob(job.id, '{}', 480_100, 'complete', 1)).toBe(true)
    expect(db.saveResearchJob(job.id, '{}', 500_100, 'complete')).toBe(false)
    expect(db.researchTotals()[0]).toMatchObject({ elapsedMs: 480000, minutesPerCredit: 8, minutesPerToken: 0.01,
      totalTokens: 800, reservedSteps: 1 })
    db.admitResearchJob({ ...job, id: 'second' }, '{}', 100, 'confirm')
    db.recordResearchCall('second', { queueMs: 5000, inferenceMs: 3000 })
    db.saveResearchJob('second', '{}', 60100, 'partial', 1)
    db.admitResearchJob({ ...job, id: 'third', owner: 'b' }, '{}', 300, 'confirm')
    db.saveResearchJob('third', '{}', 500, 'cancelled')
    db.admitResearchJob({ ...job, id: 'declined', owner: 'c' }, '{}', 800, 'decline')
    db.recordResearch('old-credit', 'a', 10)
    db.pruneResearchJobs(100_000_000)
    expect(db.researchRuns('a').items).toMatchObject([
      { id: 'first', outcome: 'complete', elapsedMs: 480000, minutesPerToken: 0.01, totalTokens: 800,
        reservedSteps: 1, inferenceMs: 150000, queueMs: 20000 },
      { id: 'second', outcome: 'partial', elapsedMs: 60000, minutesPerToken: null, totalTokens: null, reservedSteps: 1 },
    ])
    expect(db.researchRuns('c').items).toEqual([])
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

it('persists one completion per run without billing a replay', async () => {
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
  } finally {
    db.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('pages only the selected reader’s terminal jobs through tied timestamps and newer arrivals', () => {
  const db = new ChunkDatabase(':memory:')
  try {
    const admit = (id: string, owner: string) => {
      db.admitResearchJob({ id, owner, fingerprint: 'fp', deadline: 0 }, '{"private":"draft"}', 100, 'confirm')
    }
    for (let i = 0; i < 27; i++) {
      const id = String(i).padStart(64, '0')
      admit(id, 'a')
      db.recordResearchCall(id, { queueMs: 100, inferenceMs: 2000, inputTokens: 30, outputTokens: 20 })
      db.saveResearchJob(id, '{"private":"report"}', 9000, 'complete', 1)
    }
    admit('pending', 'a')
    admit('other', 'b')
    db.saveResearchJob('other', '{}', 9000, 'partial', 1)
    const first = db.researchRuns('a')
    expect(first.items).toHaveLength(25)
    expect(first.next).toBe(first.items.at(-1)!.id)
    expect(JSON.stringify(first)).not.toContain('private')
    expect(first.items[0]).toMatchObject({ inputTokens: 30, outputTokens: 20, totalTokens: 50, tokensPerSecond: 10 })
    expect(db.researchRuns('b', first.next).items).toEqual([])
    db.recordResearchCall('pending', { queueMs: 0, inferenceMs: 1000, inputTokens: 10, outputTokens: 20 })
    db.saveResearchJob('pending', '{}', 9500, 'cancelled', 2)
    const second = db.researchRuns('a', first.next)
    expect(second.items).toHaveLength(2)
    expect(second.next).toBeUndefined()
    expect(new Set([...first.items, ...second.items].map(row => row.id)).size).toBe(27)
    expect(db.researchRuns('a').items[0]).toMatchObject({ outcome: 'cancelled', reservedSteps: 2, calls: 1,
      minutesPerToken: null, tokensPerSecond: null })
    expect(db.researchTotals()[0]).toMatchObject({ completed: 27, cancelled: 1, tokensPerSecond: 10, reservedSteps: 29 })
  } finally { db.close() }
})

it('upgrades an older ledger once without guessing prior steps or losing saved charges', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'kb-history-'))
  const path = join(dir, 'chunks.db')
  try {
    const original = new ChunkDatabase(path)
    try {
      original.admitResearchJob({ id: 'old', owner: 'a', fingerprint: 'fp', deadline: 0 }, '{}', 0, 'confirm')
      original.recordResearchCall('old', { queueMs: 3, inferenceMs: 100, inputTokens: 10, outputTokens: 8 })
      original.saveResearchJob('old', '{}', 480000, 'complete')
    } finally { original.close() }
    const legacy = new DatabaseSync(path)
    try {
      legacy.exec(`
        DROP TRIGGER research_work_admitted;
        ALTER TABLE research_work DROP COLUMN reserved_steps;
        CREATE TRIGGER research_work_admitted AFTER INSERT ON research_job WHEN NEW.finished = 0 BEGIN
          INSERT INTO research_work(run_id,user_id,started_at) VALUES(NEW.id,NEW.owner,NEW.updated_at);
        END;
      `)
    } finally { legacy.close() }
    for (let i = 0; i < 2; i++) {
      const current = new ChunkDatabase(path)
      try {
        expect(current.researchRuns('a').items).toMatchObject([
          { outcome: 'complete', elapsedMs: 480000, reservedSteps: null, totalTokens: 18 },
        ])
        expect(current.researchUsage()).toMatchObject([{ userId: 'a', runs: 1 }])
        const id = 'stopped-' + i
        current.admitResearchJob({ id, owner: 'b', fingerprint: 'fp', deadline: 0 }, '{}', 1, 'confirm')
        current.saveResearchJob(id, '{}', 100, 'cancelled')
        expect(current.researchRuns('b').items[0].reservedSteps).toBe(0)
      } finally { current.close() }
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
})

it('keeps zero-step cancellations in totals and pairs output tokens with positive inference time', () => {
  const db = new ChunkDatabase(':memory:')
  try {
    for (const [id, inferenceMs] of [['timed', 1000], ['instant', 0]] as const) {
      db.admitResearchJob({ id, owner: 'a', fingerprint: 'fp', deadline: 0 }, '{}', 100, 'confirm')
      db.recordResearchCall(id, { queueMs: 0, inferenceMs, inputTokens: 5, outputTokens: 10 })
      db.saveResearchJob(id, '{}', 1200, 'complete', 1)
    }
    db.admitResearchJob({ id: 'stop', owner: 'a', fingerprint: 'fp', deadline: 0 }, '{}', 100, 'confirm')
    db.saveResearchJob('stop', '{}', 2000, 'cancelled')
    expect(db.researchRuns('a').items[0]).toMatchObject({ reservedSteps: 0, calls: 0 })
    expect(db.researchTotals()[0]).toMatchObject({ completed: 2, cancelled: 1, reservedSteps: 2,
      tokensPerSecond: 10, totalTokens: 30 })
  } finally { db.close() }
})

describe('HTTP chat-view disconnect and untilAbort safety', () => {
  it('aborts observe immediately when the HTTP response closes on POST /knowledge/chat-view', async () => {
    vi.useFakeTimers()
    const registry = new ChatPresence()
    const stop = vi.fn()
    let observedSignal: AbortSignal | undefined
    let watchPromise: Promise<void> | undefined
    let resolveWatchStarted!: () => void
    const watchStarted = new Promise<void>(resolve => { resolveWatchStarted = resolve })
    const observeSpy = vi.spyOn(registry, 'observe').mockImplementation((body, userId, connection) => {
      const result = ChatPresence.prototype.observe.call(registry, body, userId, connection)
      if (body.action === 'watch') {
        observedSignal = connection
        watchPromise = result
        resolveWatchStarted()
      }
      return result
    })
    const route = knowledgeRoute({
      whenReady: async () => {},
      chatPresence: registry,
    } as unknown as KnowledgeService)

    const req = Object.assign(
      Readable.from([Buffer.from(JSON.stringify({ action: 'watch', session, page, sequence: 1 }))]),
      { method: 'POST', url: '/knowledge/chat-view', headers: { 'content-type': 'application/json' } },
    ) as unknown as IncomingMessage
    const res = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableEnded: false,
      headersSent: false,
      writeHead: vi.fn(),
      end: vi.fn(),
    }) as unknown as ServerResponse

    route.handler(req, res)
    await watchStarted
    expect(watchPromise).toBeDefined()
    expect(observedSignal?.aborted).toBe(false)

    // Bind a turn to this watched page so disconnect triggers cancellation after grace.
    registry.observe(submit, null, new AbortController().signal)
    registry.begin(session, 'message', rpcId, stop)

    let settled = false
    void watchPromise!.then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)

    // Simulate the HTTP client disconnecting before the long-poll returns.
    ;(res as unknown as { destroyed: boolean }).destroyed = true
    res.emit('close')
    expect(observedSignal?.aborted).toBe(true)
    await watchPromise
    expect(settled).toBe(true)

    // Disconnect reconciliation should cancel the turn after the 3s local grace period.
    vi.advanceTimersByTime(2999)
    expect(stop).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(stop).toHaveBeenCalledOnce()

    observeSpy.mockRestore()
    registry.dispose()
  })

  it('prevents UnhandledPromiseRejection in untilAbort when signal is already aborted', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const controller = new AbortController()
      controller.abort(new Error('already cancelled'))
      let rejectDeferred!: (error: Error) => void
      const deferred = new Promise<string>((_resolve, reject) => { rejectDeferred = reject })
      await expect(untilAbort(deferred, controller.signal)).rejects.toThrow('already cancelled')
      rejectDeferred(new Error('late background failure'))
      await new Promise(resolve => setImmediate(resolve))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})
