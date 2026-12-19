import { afterEach, describe, expect, it } from 'vitest'
import { withQuotaLock } from '../src/knowledge/http.js'

const unhandled: unknown[] = []
const onUnhandled = (reason: unknown): void => { unhandled.push(reason) }

afterEach(() => {
  process.off('unhandledRejection', onUnhandled)
  unhandled.length = 0
})

describe('withQuotaLock', () => {
  it('serializes work for one user', async () => {
    const order: string[] = []
    const first = withQuotaLock('serial-user', async () => {
      order.push('first-start')
      await new Promise(resolve => setTimeout(resolve, 20))
      order.push('first-end')
      return 1
    })
    const second = withQuotaLock('serial-user', async () => {
      order.push('second-start')
      order.push('second-end')
      return 2
    })
    await expect(Promise.all([first, second])).resolves.toEqual([1, 2])
    expect(order).toEqual(['first-start', 'first-end', 'second-start', 'second-end'])
  })

  it('leaves no unhandled rejection when the locked work rejects', async () => {
    process.on('unhandledRejection', onUnhandled)
    const rejection = withQuotaLock('failing-user', async () => {
      throw new Error('storage_quota_exceeded')
    })
    await expect(rejection).rejects.toThrow('storage_quota_exceeded')
    // Give the microtask queue and one macrotask a chance to surface a stray
    // rejection from the promise stored in the lock map.
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(unhandled).toEqual([])
    // The lock must be released so the next request for the same user runs.
    await expect(withQuotaLock('failing-user', async () => 'next')).resolves.toBe('next')
  })
})
