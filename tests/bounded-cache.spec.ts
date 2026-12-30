import { describe, expect, it } from 'vitest'
import { pruneBoundedCache } from '../src/knowledge/bounded-cache.js'

describe('pruneBoundedCache', () => {
  it('keeps the newest entries under both count and byte budgets', () => {
    const cache = new Map<string, { at: number; bytes: number }>()
    for (let index = 0; index < 8; index++) cache.set(`p${index}`, { at: index, bytes: 10 })
    pruneBoundedCache(cache, value => value.bytes, { maxEntries: 3, maxBytes: 1000, ttlMs: 1000, now: 100 })
    expect([...cache.keys()]).toEqual(['p5', 'p6', 'p7'])
    cache.set('big', { at: 50, bytes: 100 })
    pruneBoundedCache(cache, value => value.bytes, { maxEntries: 2, maxBytes: 110, ttlMs: 1000, now: 100 })
    expect([...cache.keys()]).toEqual(['p7', 'big'])
  })

  it('drops expired entries before applying the byte budget', () => {
    const cache = new Map<string, { at: number; bytes: number }>()
    cache.set('old', { at: 0, bytes: 1 })
    cache.set('fresh', { at: 950, bytes: 1 })
    pruneBoundedCache(cache, value => value.bytes, { maxEntries: 10, maxBytes: 10, ttlMs: 100, now: 1000 })
    expect([...cache.keys()]).toEqual(['fresh'])
  })
})
