/**
 * Admin usage timeseries: the SQL groups `usage_event` by UTC calendar day,
 * sums tokens/ms for search events, fills days with no traffic, and ignores
 * events outside the requested window. Exercised through the durable store
 * (DomainStore → ChunkDatabase) so the wiring is covered, not just the query.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { openStore } from '../src/knowledge/store.js'
import type { StorageDomainFacility } from '../src/knowledge/store.js'
import { FakeTable } from './helpers/memory-kv-table.js'

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

async function durableStore(dir: string) {
  return openStore({ open: async () => fakeDomain() } as unknown as StorageDomainFacility, {
    chunkStorePath: join(dir, 'chunks.sqlite'),
    legacyJsonPath: join(dir, 'missing.json'),
  })
}

afterEach(() => {
  vi.useRealTimers()
})

describe('usage timeseries SQL grouping', () => {
  it('groups search events by UTC day, sums tokens/ms, and zero-fills the window', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-usage-timeseries-'))
    const store = await durableStore(dir)
    try {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-03-10T18:30:00.000Z'))

      // Outside the 4-day window (2026-03-07..10) must be excluded.
      vi.setSystemTime(new Date('2026-03-06T12:00:00.000Z'))
      store.recordUsage('old-user', 'search', 999, 999)

      vi.setSystemTime(new Date('2026-03-08T01:00:00.000Z'))
      store.recordUsage('alice', 'search', 10, 100)
      vi.setSystemTime(new Date('2026-03-08T23:30:00.000Z'))
      store.recordUsage('bob', 'search', 20, 200)
      vi.setSystemTime(new Date('2026-03-09T12:00:00.000Z'))
      store.recordUsage('alice', 'search', 5, 50)
      // Only search events feed the dashboard; another kind on the same day
      // must not change its bucket.
      store.recordUsage('alice', 'import', 1_000, 1_000)

      vi.setSystemTime(new Date('2026-03-10T18:30:00.000Z'))
      expect(store.usageTimeseries(4)).toEqual([
        { date: '2026-03-07', searches: 0, tokens: 0, totalMs: 0 },
        { date: '2026-03-08', searches: 2, tokens: 30, totalMs: 300 },
        { date: '2026-03-09', searches: 1, tokens: 5, totalMs: 50 },
        { date: '2026-03-10', searches: 0, tokens: 0, totalMs: 0 },
      ])
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('clamps the day span and roots the cutoff at UTC midnight', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-usage-timeseries-span-'))
    const store = await durableStore(dir)
    try {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-03-10T00:00:00.000Z'))
      const oneDay = store.usageTimeseries(0)
      expect(oneDay).toHaveLength(1)
      expect(oneDay[0].date).toBe('2026-03-10')
      // 366 buckets is the hard cap (one leap year), independent of input.
      expect(store.usageTimeseries(10_000)).toHaveLength(366)
    } finally {
      await store.close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
