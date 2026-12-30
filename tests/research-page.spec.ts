import { expect, it, vi } from 'vitest'
import type { KnowledgeService } from '../src/knowledge/index.js'
import { passageOnPage } from '../src/tool-knowledge/research-read.js'

function documentIndex(pageFor: (index: number) => number | undefined, revision = 'current') {
  const read = vi.fn((docId: string, index: number) => ({
    docId, index, processingRevision: 'current',
    sourceSpans: [{ revision, pageIndex: pageFor(index) }],
  }))
  const service = {
    getDocumentHeader: () => ({ chunkCount: 8192, processing: { revision: 'current' } }),
    chunkAtIndex: read,
  } as unknown as Pick<KnowledgeService, 'getDocumentHeader' | 'chunkAtIndex'>
  return { service, read }
}

it('finds the first passage spanning a late page in a long document with bounded reads', () => {
  const { service, read } = documentIndex(i => Math.floor(i / 4))
  expect(passageOnPage(service, 'doc', 2001)?.index).toBe(8000)
  expect(read.mock.calls.length).toBeLessThanOrEqual(14)
  expect(passageOnPage(service, 'doc', 1)?.index).toBe(0)
  expect(passageOnPage(service, 'doc', -1)?.index).toBe(8191)
  expect(read.mock.calls.every(([id]) => id === 'doc')).toBe(true)
})

it('never substitutes the nearest passage for a missing, unmapped or stale page', () => {
  const { service } = documentIndex(i => i * 2)
  for (const page of [0, -2, 1.5, 2, 90000, Infinity]) expect(passageOnPage(service, 'doc', page)).toBeUndefined()
  expect(passageOnPage(documentIndex(() => undefined).service, 'doc', 1)).toBeUndefined()
  expect(passageOnPage(documentIndex(i => i, 'old').service, 'doc', 1)).toBeUndefined()
})
