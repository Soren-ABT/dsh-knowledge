import { expect, it } from 'vitest'
import { collectSubtreeIds } from '../src/ui/client/document-tree.js'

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
