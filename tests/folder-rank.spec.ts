import { expect, it } from 'vitest'
import { folderAffinity, preferNeighbors } from '../src/knowledge/folder-rank.js'

const file = (sourcePath: string) => ({ baseId: 'library', sourcePath })
it('uses bounded directory distance with decreasing influence toward parent folders', () => {
  const anchor = file('/docs/local/blue/first.pdf')
  const rank = (path: string) => folderAffinity(anchor, file(path))
  expect(rank('/docs/local/blue/second.pdf')).toBe(1)
  expect(rank('/docs/local/blue/sub/second.pdf')).toBeGreaterThan(rank('/docs/local/second.pdf'))
  expect(rank('/docs/local/second.pdf')).toBeGreaterThan(rank('/docs/second.pdf'))
  expect(rank('/docs/local/bluebird/second.pdf')).toBeLessThan(1)
  expect(rank('/other/local/blue/second.pdf')).toBe(0)
  expect(folderAffinity(anchor, { ...anchor, baseId: 'different' })).toBe(0)
  const drive = { baseId: 'x', sharePointDriveId: '1', sharePointPath: 'sets/red/item' }
  expect(folderAffinity(drive, { ...drive, sharePointDriveId: '2' })).toBe(0)
  expect(folderAffinity(file('C:\\A\\first.txt'), file('C:\\A\\second.txt'))).toBe(1)
})

it('breaks a close tie without promoting distant weak results or changing raw scores', () => {
  const hits = [0.95, 0.9, 0.89, 0.2].map((score, i) => ({
    score, lexicalScore: score, docId: String(i), chunkId: String(i), baseId: 'library',
    text: 'receipt', index: 0, documentTitle: 'receipt',
  }))
  expect(preferNeighbors(hits, id => file(id === '1' ? '/other/file' : '/docs/blue/' + id))
    .map(hit => hit.score)).toEqual([0.95, 0.89, 0.9, 0.2])
  const diverse = [hits[0]!, hits[3]!, hits[1]!]
  expect(preferNeighbors(diverse, () => file('/docs/blue/book'))).toEqual(diverse)
})

it('uses the shared import root for nested folders and skips unresolved or separate roots', () => {
  const docs: Record<string, ReturnType<typeof file> & { parentDirectoryId?: string }> = {
    root: file('/docs'), other: file('/docs/blue/separate'),
    blue: { ...file('/docs/blue'), parentDirectoryId: 'root' },
    child: { ...file('/docs/blue/sub'), parentDirectoryId: 'blue' },
    a: { ...file('/docs/blue/a'), parentDirectoryId: 'blue' },
    b: { ...file('/docs/blue/separate/b'), parentDirectoryId: 'other' },
    c: { ...file('/docs/blue/sub/c'), parentDirectoryId: 'child' },
  }
  const hits = ['a','b','c'].map((docId, i) => ({
    score: 0.9 - i * 0.01, lexicalScore: 1, docId, chunkId: docId,
    baseId: 'library', text: 'receipt', index: 0, documentTitle: 'receipt',
  }))
  expect(preferNeighbors(hits, id => docs[id]).map(h => h.docId)).toEqual(['a','c','b'])
  docs.child!.parentDirectoryId = 'child'
  expect(preferNeighbors(hits, id => docs[id])).toEqual(hits)
})
