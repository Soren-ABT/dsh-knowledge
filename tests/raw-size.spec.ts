import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { RawFileStorage } from '../src/knowledge/store.js'

describe('RawFileStorage.size', () => {
  it('reports the stored byte count and null for a missing file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-raw-size-'))
    try {
      const store = new RawFileStorage(dir)
      const bytes = new Uint8Array(4096)
      const path = await store.write('b1', 'd1', '.pdf', bytes)
      expect(await store.size(path)).toBe(4096)
      expect(await store.size('b1/missing.pdf')).toBeNull()
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})
