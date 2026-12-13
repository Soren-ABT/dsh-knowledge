import type { KnowledgeChunk, KnowledgeDocument } from './types.js'
import type { ParsedDocument } from './processing-types.js'
import type { Store } from './store.js'
import { locateCitationText } from './citation-text.js'
import { sliceSourceSpans } from './source-spans.js'

/** start/end address the returned string. offset addresses the stored chunk. */
export interface ReadReference extends KnowledgeChunk {
  readRange: { start: number; end: number; offset: number }
}

export function readReferences(store: Store, doc: KnowledgeDocument, text: string,
  start: number, end: number, parsed?: ParsedDocument, separator?: string): ReadReference[] {
  const result: ReadReference[] = []
  if (end <= start) return result
  const blocks = new Map((parsed?.text === text ? parsed.blocks : []).map(block => [block.id, block]))
  const add = (chunk: KnowledgeChunk, at: number, from: number, to: number) => {
    const lo = Math.max(start, at + from), hi = Math.min(end, at + to)
    if (result.length >= 50 || lo >= hi || lo < at || hi > at + chunk.text.length) return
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
  // Reconciliation counts surviving rows without renumbering them. Only
  // use index ranges as row offsets when those coordinates still agree.
  const bounds = store.chunkIndexBounds(doc.id)
  const sparse = bounds?.first !== 0 || bounds.last !== doc.chunkCount - 1
  const page = (offset: number, count: number) => sparse
    ? store.listChunksByDoc(doc.id, count, offset, false)
    : store.listChunksByIndexRange(doc.id, offset, offset + count - 1, false)
  let fromIndex = 0
  let toIndex = doc.chunkCount
  while (blocks.size && toIndex - fromIndex > 128) {
    const middle = Math.floor((toIndex + fromIndex) / 2)
    const spans = page(middle, 1)[0]?.sourceSpans
    if (!spans?.length || spans.some(span => span.revision !== doc.processing?.revision)) break
    const first = blocks.get(spans[0]!.blockId), last = blocks.get(spans[spans.length - 1]!.blockId)
    if (!first || !last) break
    if (last.textEnd <= start) fromIndex = middle + 1
    else if (first.textStart >= end) toIndex = middle
    else break
  }
  for (let i = fromIndex; i < toIndex; i += 128) {
    for (const chunk of page(i, Math.min(128, toIndex - i))) {
      if (chunk.sourceSpans?.length && blocks.size) {
        let first: { at: number; from: number; to: number; page?: number } | undefined
        for (const span of chunk.sourceSpans) {
          const block = blocks.get(span.blockId)
          if (!block || span.revision !== doc.processing?.revision) continue
          const at = block.textStart + span.blockStart - span.chunkStart
          if (at + span.chunkEnd <= start || at + span.chunkStart >= end) continue
          // A repeated table header and the rows below it may map to
          // disjoint parts of the same block, even on the same page.
          if (first && first.at === at && first.page === span.pageIndex &&
              chunk.text.slice(first.to, span.chunkStart) === text.slice(at + first.to, at + span.chunkStart)) {
            first.to = span.chunkEnd
          } else {
            if (first) add(chunk, first.at, first.from, first.to)
            first = { at, from: span.chunkStart, to: span.chunkEnd, page: span.pageIndex }
          }
        }
        if (first) add(chunk, first.at, first.from, first.to)
      } else if (chunk.text) {
        // A legacy read may begin and end inside different chunks. Check
        // the overlap window before testing uniqueness in the entire file.
        const margin = chunk.text.length - 1
        const nearby = text.slice(Math.max(0, start - margin), end + margin)
        if (nearby.includes(chunk.text)) {
          const at = text.indexOf(chunk.text)
          if (at >= 0 && text.indexOf(chunk.text, at + 1) < 0 && (!chunk.heading || !chunk.text.includes('\n'))) {
            add(chunk, at, 0, chunk.text.length)
            if (result.length >= 50) return result
            continue
          }
        }
        if (!chunk.heading && !chunk.text.includes('\n')) continue
        // Smart Markdown can omit a divider between two paragraphs.
        // Require one located passage and emit only its literal source runs.
        const lines = [...chunk.text.matchAll(/[^\n]+/g)]
        if (!lines.some(line => nearby.includes(line[0]))) continue
        const passage = locateCitationText(text, chunk.text, () => [], undefined, chunk.heading, chunk.headingSeparator ?? separator)
        if (!passage || passage.end <= start || passage.start >= end) continue
        const body = text.slice(passage.start, passage.end)
        if (body === chunk.text) {
          add(chunk, passage.start, 0, chunk.text.length)
          continue
        }
        let cursor = 0
        for (const line of lines) {
          const pos = body.indexOf(line[0], cursor)
          if (pos < 0) break
          const from = line.index!
          add(chunk, passage.start + pos - from, from, from + line[0].length)
          cursor = pos + line[0].length
        }
      }
      if (result.length >= 50) return result
    }
  }
  return result
}
