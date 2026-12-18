import { untilAbort } from '../knowledge/shared-work.js'
import type { KnowledgeService } from '../knowledge/index.js'
import type { KnowledgeChunk } from '../knowledge/types.js'

// Look up one page in a document already identified by a live source handle.
// A PDF may span thousands of passages. Use the ordered index, then verify
// the exact source spans. Missing metadata must not select a nearby page.
export function passageOnPage(service: Pick<KnowledgeService, 'getDocumentHeader' | 'chunkAtIndex'>,
  docId: string, page: number): KnowledgeChunk | undefined {
  if (!Number.isSafeInteger(page) || (page !== -1 && page < 1)) return
  const doc = service.getDocumentHeader(docId)
  if (!Number.isSafeInteger(doc.chunkCount) || doc.chunkCount < 1) return
  if (page === -1) {
    const last = service.chunkAtIndex(docId, doc.chunkCount - 1)
    return last?.docId === docId && last.index === doc.chunkCount - 1 ? last : undefined
  }
  const target = page - 1
  let low = 0, high = doc.chunkCount - 1
  let found: KnowledgeChunk | undefined
  while (low <= high) {
    const mid = low + Math.floor((high - low) / 2)
    const chunk = service.chunkAtIndex(docId, mid)
    if (!chunk || chunk.index !== mid || chunk.docId !== docId || !chunk.sourceSpans?.length ||
        !doc.processing || doc.processing.revision !== chunk.processingRevision) return
    const spans = chunk.sourceSpans
    const end = spans.at(-1)?.pageIndex
    if (end === undefined || spans.some(span => span.revision !== chunk.processingRevision || span.pageIndex === undefined)) return
    if (spans.some(span => span.pageIndex === target)) found = chunk
    if (end < target) low = mid + 1
    else high = mid - 1
  }
  return found
}

export class ResearchReadTimeout extends Error {
  constructor() { super('The indexing server timed out while checking library evidence.') }
}

// Queueing for inference has its own rules. A library operation already
// dispatched to the indexer must eventually release its investigation slot.
export async function researchRead<T>(parent: AbortSignal, read: (signal: AbortSignal, deadlineAt: number) => Promise<T>) {
  parent.throwIfAborted()
  const timeout = new AbortController()
  const signal = AbortSignal.any([parent, timeout.signal])
  const limit = 300_000
  const timer = setTimeout(() => timeout.abort(new ResearchReadTimeout()), limit)
  timer.unref()
  try {
    return await untilAbort(read(signal, Date.now() + limit), signal)
  } finally {
    clearTimeout(timer)
  }
}
