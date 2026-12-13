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
  const store = { chunkIndexBounds: () => ({ first: 0, last: chunks.length - 1 }), listChunksByIndexRange: (_, from, to) => chunks.slice(from, to + 1) }
  const doc = { id: 'notice', chunkCount: chunks.length, processing: { revision: 'r' } }
  const start = blocks[300].textStart + 4
  const refs = readReferences(store, doc, text, start, start + 6, { blocks, text })
  expect(refs).toHaveLength(1)
  expect(refs[0]).toMatchObject({ index: 300, readRange: { start: 0, end: 6, offset: 4 },
    sourceSpans: [{ pageIndex: 300, blockStart: 4, blockEnd: 10 }] })
  expect(readReferences(store, doc, text, start, start + 6)).toEqual([])
})

it('maps repeated table headers separately from the next visible row', () => {
  const text = 'Header\nRow one\nRow two'
  const chunk = { index: 1, text: 'Header\nRow two',
    sourceSpans: [0, 7].map(offset => ({ revision: 'r', blockId: 'table', blockType: 'table', pageIndex: 0,
      chunkStart: offset, chunkEnd: offset ? 14 : 6, blockStart: offset ? 15 : 0, blockEnd: offset ? 22 : 6 })) }
  const refs = readReferences({ chunkIndexBounds: () => ({ first: 0, last: 0 }), listChunksByIndexRange: () => [chunk] }, { chunkCount: 1, processing: { revision: 'r' } },
    text, 0, text.length, { text, blocks: [{ id: 'table', textStart: 0, textEnd: text.length }] })
  expect(refs.map(r => r.readRange)).toEqual([{ start: 0, end: 6, offset: 0 }, { start: 15, end: 22, offset: 7 }])
})

it('includes both sides of a partial legacy read without guessing duplicate locations', () => {
  const chunks = ['early note', 'late note'].map(text => ({ text }))
  const store = { chunkIndexBounds: () => ({ first: 0, last: chunks.length - 1 }), listChunksByIndexRange: () => chunks }
  const text = chunks.map(c => c.text).join('\n')
  const ranges = body => readReferences(store, { chunkCount: 2 }, body, 6, 15).map(r => r.readRange)
  expect(ranges(text)).toEqual([{ start: 0, end: 4, offset: 6 }, { start: 5, end: 9, offset: 0 }])
  expect(ranges(text + '\nearly note')).toEqual([{ start: 5, end: 9, offset: 0 }])
})

it('maps both sides of a divider even on a partial read of merged Markdown', () => {
  const text = 'Alpha.\n\n---\n\nBeta.'
  const chunk = { index: 0, text: 'Alpha.\n\nBeta.' }
  const ranges = (start, end) => readReferences({ chunkIndexBounds: () => ({ first: 0, last: 0 }), listChunksByIndexRange: () => [chunk] },
    { chunkCount: 1 }, text, start, end).map(r => r.readRange)
  expect(ranges(0, text.length)).toEqual([{ start: 0, end: 6, offset: 0 }, { start: 13, end: 18, offset: 8 }])
  expect(ranges(0, 6)).toEqual([{ start: 0, end: 6, offset: 0 }])
  expect(ranges(14, 17)).toEqual([{ start: 0, end: 3, offset: 9 }])
  expect(ranges(8, 11)).toEqual([])
})

it('cites the last surviving passage when its index exceeds the repaired count', () => {
  const chunks = [{ index: 0, text: 'First' }, { index: 2, text: 'Last' }]
  const store = {
    chunkIndexBounds: () => ({ first: 0, last: 2 }),
    listChunksByIndexRange: (_, lo, hi) => chunks.filter(c => c.index >= lo && c.index <= hi),
    listChunksByDoc: (_, limit, offset) => chunks.slice(offset, offset + limit),
  }
  expect(readReferences(store, { chunkCount: 2 }, 'First gap Last', 10, 14)).toMatchObject([{ index: 2 }])
})
