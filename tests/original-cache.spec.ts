import { createHash } from 'node:crypto'
import { mkdtemp, rm, readdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect, onTestFinished } from 'vitest'
import { OriginalCache } from '../src/knowledge/original-cache.js'

async function example() {
  const root = await mkdtemp(join(tmpdir(), 'kb-cache-'))
  onTestFinished(() => rm(root, { recursive: true, force: true }))
  const cache = new OriginalCache(root)
  const events: string[] = []
  const load = (item: string, base = 'one', denied = false, cap = 6) => {
    const bytes = Buffer.from(item)
    return cache.load({ base, item, revision: 'one', bytes: bytes.length,
      digest: createHash('sha256').update(bytes).digest('hex') }, cap, new AbortController().signal,
    async () => { if (denied) throw new Error('withheld') },
    async () => { events.push(item); return bytes })
  }
  return { cache, load, events }
}

it('coalesces fetches and checks access even when the file is present', async () => {
  const { load, events } = await example()
  await Promise.all([load('aaa'), load('aaa')])
  await expect(load('aaa', 'one', true)).rejects.toThrow('withheld')
  expect(events).toEqual(['aaa'])
})

it('evicts oldest insertion independently per base and preserves open byte buffers', async () => {
  const { cache, load, events } = await example()
  const open = await load('aaa')
  await load('bbb')
  await load('aaa')
  await load('ccc')
  await load('bbb')
  await load('aaa')
  await load('aaa', 'two')
  expect(events).toEqual(['aaa', 'bbb', 'ccc', 'aaa', 'aaa'])
  expect(open.toString()).toBe('aaa')
  await cache.purge('one')
  await load('aaa', 'two')
  await load('aaa')
  expect(events.length).toBe(6)
})

it('trims on a smaller startup budget or hit and discounts the file being replaced', async () => {
  const { cache, load, events } = await example()
  const dir = join(cache.root, createHash('sha256').update('one').digest('hex'))
  await load('aaa')
  await load('bbb')
  const latest = (await readdir(dir)).sort().at(-1)!
  await writeFile(join(dir, latest), 'bad')
  await load('bbb')
  await load('aaa')
  expect(events).toEqual(['aaa', 'bbb', 'bbb'])
  await load('bbb', 'one', false, 3)
  expect(await readdir(dir)).toHaveLength(1)
  await load('aaa')
  await new OriginalCache(cache.root).reconcile(3)
  expect(await readdir(dir)).toHaveLength(1)
  await cache.reconcile(0)
  expect(await readdir(cache.root)).toEqual([])
})
