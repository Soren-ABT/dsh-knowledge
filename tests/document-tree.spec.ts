import { expect, it } from 'vitest'
import { MAX_BULK_ROOTS, collectSubtreeIds, displayParents, hasScheduledUpdates } from '../src/ui/client/document-tree.js'

it('leaves enough space for all revisions in the largest supported confirmed delete', () => {
  const ids = Array.from({ length: MAX_BULK_ROOTS }, (_, i) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0'))
  const revisions = Object.fromEntries(ids.map(id => [id, 'f'.repeat(64)]))
  expect(Buffer.byteLength(JSON.stringify({ ids, recursive: true, revisions }))).toBeLessThan(2 * 1024 * 1024)
})

it('shows authorized notes and folders at the root when a parent is unavailable', () => {
  const rows = [
    { id: 'note', parentDirectoryId: 'hidden', sourceType: 'text' },
    { id: 'folder', parentDirectoryId: 'hidden', sourceType: 'directory' },
    { id: 'child', parentDirectoryId: 'folder', sourceType: 'file' },
  ]
  const parents = displayParents(rows)
  expect([...parents]).toEqual([['note', null], ['folder', null], ['child', 'folder']])
  expect(rows[0]!.parentDirectoryId).toBe('hidden')
  expect(displayParents([...rows, { id: 'hidden', sourceType: 'directory' }]).get('note')).toBe('hidden')
})

it('watches scheduled URL updates and directory sources while idle', () => {
  const url = [{ sourceType: 'url' }]
  expect(hasScheduledUpdates(url, 1)).toBe(true)
  expect(hasScheduledUpdates(url)).toBe(true)
  expect(hasScheduledUpdates(url, 0)).toBe(false)
  expect(hasScheduledUpdates([{ sourceType: 'text' }], 1)).toBe(false)
  expect(hasScheduledUpdates([{ sourceType: 'directory', syncIntervalMinutes: 15 }], 0)).toBe(true)
})

it('reads each parent once for a 60,000-file folder with overlapping selections', () => {
  let reads = 0
  const documents = Array.from({ length: 60_000 }, (_, i) => ({
    id: String(i),
    get parentDirectoryId() { reads++; return 'root' },
  }))
  const ids = collectSubtreeIds(documents, ['root', '100', '200', 'root'])
  expect(reads).toBe(documents.length)
  expect(ids.size).toBe(documents.length + 1)
  expect(ids.has('59999')).toBe(true)
})

it('walks deep or cyclic metadata without recursion or duplicated IDs', () => {
  const documents = Array.from({ length: 20_000 }, (_, i) => ({
    id: String(i), parentDirectoryId: String(i ? i - 1 : 19_999),
  }))
  expect(collectSubtreeIds(documents, ['0']).size).toBe(documents.length)
})
