import type { SourceReference, SourceTextRequest, SourceTextSlice, SourceWindow } from './source-reference.js'
import type { KnowledgeChunk, KnowledgeDocument } from './types.js'
import type { Store } from './store.js'
import { ConflictError } from './service-errors.js'
import { snapSliceStart, snapSliceEnd } from './text-safety.js'

const SIZE = 16_384

// Escape every metacharacter. Count without storing a list of every match.
function locate(text: string, query: string, occurrence: number) {
  const pattern = new RegExp(query.replace(/[.*+?^{}$()|[\]\\]/gu, '\\$&'), 'giu')
  let matches = 0, start = -1, first = -1, last = -1
  for (let hit = pattern.exec(text); hit; hit = pattern.exec(text)) {
    last = hit.index
    if (matches === 0) first = last
    if (matches === occurrence) start = last
    matches++
  }
  if (occurrence < 0) return { matches, occurrence: matches - 1, start: last }
  return { matches, occurrence: start < 0 ? 0 : occurrence, start: start < 0 ? first : start }
}

function unique(text: string, piece: string) {
  const i = text.indexOf(piece)
  return piece && i >= 0 && text.indexOf(piece, i + 1) === -1 ? i : -1
}

/** The caller has already checked the active scope, revision, and excerpt. */
export function sourceTextSlice(store: Store, doc: KnowledgeDocument, chunk: KnowledgeChunk,
  ref: SourceReference, view: SourceWindow, options: SourceTextRequest): SourceTextSlice {
  let text = doc.rawText
  const reconstructed = !text
  let origin = -1
  if (!text) {
    const chunks = store.listChunksByDoc(doc.id, undefined, undefined, false).slice().sort((a, b) => a.index - b.index)
    let cursor = 0
    for (const row of chunks) {
      if (row.docId !== doc.id || row.baseId !== doc.baseId ||
        (row.processingRevision ?? row.sourceSpans?.[0]?.revision) !== ref.revision ||
        row.sourceSpans?.some(span => span.revision !== ref.revision)) throw new ConflictError('Document changed')
      if (row.id === chunk.id) origin = cursor
      cursor += row.text.length + 2
    }
    text = chunks.map(row => row.text).join('\n\n')
  }
  const { query, from, before } = options
  let target = -1, width = view.passage.length
  const answer: SourceTextSlice = { text: '', start: 0, total: text.length, partial: view.partial, reconstructed }
  if (query) {
    const hit = locate(text, query, options.occurrence ?? 0)
    target = hit.start
    width = query.length
    answer.matches = hit.matches
    answer.occurrence = Math.max(0, hit.occurrence)
  }
  if (target < 0 && before === undefined && from === undefined) {
    if (origin < 0) origin = unique(text, chunk.text)
    target = origin < 0 ? unique(text, view.passage) : origin + (ref.focus ?? ref).start
    width = view.passage.length
    if (target >= 0 && text.slice(target, target + width) !== view.passage) target = -1
  }
  let start: number, end: number
  if (before !== undefined) {
    end = snapSliceEnd(text, Math.min(before, text.length))
    start = snapSliceStart(text, Math.max(0, end - SIZE))
  } else {
    const center = Math.max(0, Math.min(target - 4096, text.length - SIZE))
    start = snapSliceStart(text, Math.min(text.length, from ?? center))
    end = snapSliceEnd(text, Math.min(text.length, start + SIZE))
  }
  // Prefer paragraph boundaries while keeping adjacent half-open ranges contiguous.
  if (start > 0 && from === undefined) {
    const after = text.slice(start, Math.min(start + 1600, end)).indexOf('\n\n')
    if (after >= 0 && start + after + 2 < end) start += after + 2
  }
  if (end < text.length && before === undefined) {
    const floor = Math.max(start, end - 1600)
    const prior = text.slice(floor, end).lastIndexOf('\n\n')
    if (prior >= 0) end = floor + prior + 2
  }
  answer.start = start
  answer.text = text.slice(start, end)
  if (answer.matches !== 0 && target >= start && target + width <= end) {
    answer.highlight = [target - start, target - start + width]
  }
  return answer
}
