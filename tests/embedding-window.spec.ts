import { describe, expect, it } from 'vitest'
import { runEmbeddingWindow } from '../src/knowledge/embedding-window.js'

describe('bounded multi-lane dispatch', () => {
  it('keeps feeding faster workers, even when the first call stalls', async () => {
    let release!: () => void
    const first = new Promise<void>(resolve => { release = resolve })
    const done: number[] = []
    let active = 0
    let peak = 0
    await runEmbeddingWindow(160, 32, 2, async start => {
      peak = Math.max(peak, ++active)
      if (start === 0) await first
      if (start === 128) release()
      done.push(start)
      active--
    }, error => { throw error })
    expect(done).toEqual([32, 64, 96, 128, 0])
    expect(peak).toBe(2)
  })

  it('splits oversized slices without dropping or repeating successful rows', async () => {
    const rows: number[] = []
    await runEmbeddingWindow(157, 32, 4, async (start, end) => {
      if (end - start > 7) throw new Error('limit')
      for (let i = start; i < end; i++) rows.push(i)
    }, (_, size) => Math.floor(size / 2))
    expect(rows.sort((a, b) => a - b)).toEqual(Array.from({ length: 157 }, (_, i) => i))
  })

  it('drains work in flight and stops claims after failure', async () => {
    const done: number[] = []
    await expect(runEmbeddingWindow(100, 10, 2, async start => {
      if (start === 0) throw new Error('disk unavailable')
      await new Promise(resolve => setImmediate(resolve))
      done.push(start)
    }, error => { throw error })).rejects.toThrow('disk unavailable')
    expect(done).toEqual([10])
  })
})
