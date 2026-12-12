import { it, expect } from 'vitest'
import { readReferences } from '../src/knowledge/read-references.ts'

it('links only the visible range of a repeated sentence hundreds of pages into a document', () => {
  const sentence = 'The record was signed at noon.'
  const blocks = Array.from({ length: 320 }, (_, i) => ({ id: String(i), textStart: (sentence.length + 1) * i, textEnd: (sentence.length + 1) * (i + 1) - 1 }))
  const text = blocks.map(() => sentence).join('\n')
  const chunks = blocks.map((block, index) => ({
    index, text: sentence, sourceSpans: [{ revision: 'r', blockId: block.id, blockType: 'text', pageIndex: index,
      chunkStart: 0, chunkEnd: sentence.length, blockStart: 0, blockEnd: sentence.length }],
  }))
  const store = { listChunksByIndexRange: (_, from, to) => chunks.slice(from, to + 1) }
  const doc = { id: 'notice', chunkCount: chunks.length, processing: { revision: 'r' } }
  const start = blocks[300].textStart + 4
  const refs = readReferences(store, doc, text, start, start + 6, { blocks, text })
  expect(refs).toHaveLength(1)
  expect(refs[0]).toMatchObject({ index: 300, readRange: { start: 0, end: 6, offset: 4 },
    sourceSpans: [{ pageIndex: 300, blockStart: 4, blockEnd: 10 }] })
  expect(readReferences(store, doc, text, start, start + 6)).toEqual([])
})
