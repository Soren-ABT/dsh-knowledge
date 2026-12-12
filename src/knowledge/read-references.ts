import type { KnowledgeChunk, KnowledgeDocument } from './types.js'
import type { ParsedDocument } from './processing-types.js'
import type { Store } from './store.js'
import { sliceSourceSpans } from './source-spans.js'

/** start/end address the returned string. offset addresses the stored chunk. */
export interface ReadReference extends KnowledgeChunk {
  readRange: { start: number; end: number; offset: number }
}

export function readReferences(store: Store, doc: KnowledgeDocument, text: string,
  start: number, end: number, parsed?: ParsedDocument): ReadReference[] {
  const result: ReadReference[] = []
  if (end <= start) return result
  const blocks = new Map((parsed?.text === text ? parsed.blocks : []).map(block => [block.id, block]))
  const excerpt = text.slice(start, end)
  const add = (chunk: KnowledgeChunk, at: number, from: number, to: number) => {
    const lo = Math.max(start, at + from), hi = Math.min(end, at + to)
    if (lo >= hi || lo < at || hi > at + chunk.text.length) return
    const visible = chunk.text.slice(lo - at, hi - at)
    if (!visible.trim() || text.slice(lo, hi) !== visible) return
    result.push({ ...chunk, sourceSpans: sliceSourceSpans(chunk.sourceSpans, lo - at, hi - at),
      readRange: { start: lo - start, end: hi - start, offset: lo - at } })
  }

  // Use the immutable block coordinates even when two pages have identical
  // text. Limit the returned links, not the searchable document prefix.
  // Structured chunks follow block order. Skip whole earlier blocks on
  // long documents. A repeated table header can recur within one block,
  // so only use block boundaries here, never a row or text occurrence.
  let fromIndex = 0
  let toIndex = doc.chunkCount
  while (blocks.size && toIndex - fromIndex > 128) {
    const middle = Math.floor((toIndex + fromIndex) / 2)
    const spans = store.listChunksByIndexRange(doc.id, middle, middle, false)[0]?.sourceSpans
    if (!spans?.length || spans.some(span => span.revision !== doc.processing?.revision)) break
    const first = blocks.get(spans[0]!.blockId), last = blocks.get(spans[spans.length - 1]!.blockId)
    if (!first || !last) break
    if (last.textEnd <= start) fromIndex = middle + 1
    else if (first.textStart >= end) toIndex = middle
    else break
  }
  for (let i = fromIndex; i < toIndex; i += 128) {
    for (const chunk of store.listChunksByIndexRange(doc.id, i, Math.min(i + 127, toIndex - 1), false)) {
      if (chunk.sourceSpans?.length && blocks.size) {
        let first: { at: number; from: number; to: number; page?: number } | undefined
        for (const span of chunk.sourceSpans) {
          const block = blocks.get(span.blockId)
          if (!block || span.revision !== doc.processing?.revision) continue
          const at = block.textStart + span.blockStart - span.chunkStart
          if (at + span.chunkEnd <= start || at + span.chunkStart >= end) continue
          if (!first) first = { at, from: span.chunkStart, to: span.chunkEnd, page: span.pageIndex }
          else if (first.at === at && first.page === span.pageIndex) first.to = span.chunkEnd
          else break
        }
        if (first) add(chunk, first.at, first.from, first.to)
      } else if (chunk.text && (excerpt.includes(chunk.text) || chunk.text.includes(excerpt))) {
        // Legacy files have no block map. Only bind an unambiguous occurrence.
        const at = text.indexOf(chunk.text)
        if (at >= 0 && text.indexOf(chunk.text, at + 1) < 0) add(chunk, at, 0, chunk.text.length)
      }
      if (result.length >= 50) return result
    }
  }
  return result
}
