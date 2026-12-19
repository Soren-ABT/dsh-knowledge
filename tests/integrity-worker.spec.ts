import { afterEach, expect, it, vi } from 'vitest'
import { IntegrityWorker } from '../src/knowledge/integrity-worker.js'

afterEach(() => { vi.useRealTimers() })

it('starts once per interval after settlement and cancels a pending timer on disposal', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  let release!: () => void
  const barrier = new Promise<void>(resolve => { release = resolve })
  const check = vi.fn(async () => { await barrier; return 'verified' as const })
  const worker = new IntegrityWorker(1, {
    signal: new AbortController().signal, ready: async () => {}, bases: () => [{ id: 'base' }],
    files: () => ['doc'], check, sync: async () => true, report: vi.fn(),
  })
  const runs: Promise<void>[] = []
  const stop = worker.start(task => runs.push(task))
  await vi.advanceTimersByTimeAsync(59_999)
  expect(runs).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(1)
  expect(runs).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(180_000)
  expect(runs).toHaveLength(1)
  release()
  await runs[0]
  expect(check).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(runs).toHaveLength(2)
  await runs[1]
  stop()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(worker.status()).toMatchObject({ running: false, verified: 1 })
  expect(runs).toHaveLength(2)
})

it('does not admit another file or drive after shutdown', async () => {
  const ctl = new AbortController()
  const check = vi.fn(async () => { ctl.abort(); return 'verified' as const })
  const sync = vi.fn(async () => true)
  const worker = new IntegrityWorker(60, {
    signal: ctl.signal, ready: async () => ctl.signal.throwIfAborted(),
    bases: () => [{ id: 'b', drive: 'd' }], files: () => ['first', 'second'], check, sync, report: vi.fn(),
  })
  await expect(worker.run()).rejects.toMatchObject({ name: 'AbortError' })
  expect(check).toHaveBeenCalledOnce()
  expect(sync).not.toHaveBeenCalled()
  expect(worker.status().running).toBe(false)
})
