import { expect, it } from 'vitest'
import { BackgroundWork, IngestQueue, KeyedSerial } from '../src/knowledge/work-queue.js'

it('caps total and per-library work, rotates ready libraries and releases failed jobs', async () => {
  const order: string[] = [], failures: unknown[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let total = 0, peak = 0, peakA = 0, activeA = 0
  const queue = new IngestQueue(error => failures.push(error), 2, 3)
  for (const [key, n] of [['a', 1024], ['b', 15], ['c', 5]] as const) {
    for (let i = 0; i < n; i++) queue.enqueue(key, async () => {
      order.push(key + i)
      peak = Math.max(peak, ++total)
      if (key === 'a') peakA = Math.max(peakA, ++activeA)
      await gate
      if (key === 'a') activeA--
      total--
      if (i === 1) throw new Error('isolated')
    })
  }
  await Promise.resolve()
  expect(order).toEqual(['a0', 'a1', 'b0'])
  release()
  await queue.drain()
  expect(order.slice(0, 6)).toContain('c0')
  expect(order.filter(v => v.startsWith('a'))).toEqual(Array.from({ length: 1024 }, (_, i) => 'a' + i))
  expect(peak).toBe(3)
  expect(peakA).toBe(2)
  expect(failures).toHaveLength(3)
  expect(queue.busy).toBe(false)
  queue.enqueue('new', () => { throw new Error('sync throw') })
  await queue.drain()
  expect(failures).toHaveLength(4)
})

it('isolates serial write failures, stops new work on abort and drains nested background tasks', async () => {
  const abort = new AbortController()
  const queue = new KeyedSerial(abort.signal)
  const order: string[] = []
  const first = queue.run('one', async () => { order.push('one'); throw new Error('write') })
  const second = queue.run('one', async () => { order.push('two') })
  await expect(first).rejects.toThrow('write')
  await second
  abort.abort()
  await expect(queue.run('one', async () => { order.push('late') })).rejects.toThrow()
  await queue.rollback('one', async () => { order.push('rollback') })
  await queue.drain()
  const jobs = new BackgroundWork(label => order.push(label))
  jobs.run('parent', Promise.resolve().then(() => jobs.run('child', Promise.reject(new Error('child')))))
  await jobs.drain()
  expect(order).toEqual(['one','two','rollback','child'])
  expect(jobs.busy).toBe(false)
})
