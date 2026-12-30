import { clampInt } from './bounds.js'
import { composeContextWindow } from './context.js'
import type { RankedHit } from './retrieval.js'
import type { Store } from './store.js'
import type { KnowledgeChunk, KnowledgeDocument, SearchHit } from './types.js'

/** A candidate carries the canonical text that was ranked. Only attach the
 * current title once the live document and chunk are verified together. */
export type SearchCandidate = Omit<SearchHit, 'documentTitle'>
export type DocumentCheck = (document: KnowledgeDocument) => boolean
export type SearchFocus = string | ((hit: SearchCandidate) => string)

export function searchHitOf(chunk: KnowledgeChunk | undefined, hit: RankedHit): SearchCandidate | undefined {
  if (chunk === undefined) return undefined
  return {
    chunkId: chunk.id,
    docId: chunk.docId,
    baseId: chunk.baseId,
    ...(chunk.heading !== undefined ? { heading: chunk.heading } : {}),
    index: chunk.index,
    text: chunk.text,
    ...(chunk.sourceSpans !== undefined ? { sourceSpans: chunk.sourceSpans } : {}),
    ...(chunk.processingRevision !== undefined ? { processingRevision: chunk.processingRevision } : {}),
    score: hit.score,
    ...(hit.vectorScore !== undefined ? { vectorScore: hit.vectorScore } : {}),
    ...(hit.lexicalScore !== undefined ? { lexicalScore: hit.lexicalScore } : {}),
  }
}

/** Attach token-bounded ordered context to all hits while loading all merged
 * document ranges through one storage operation. A null focus means a
 * pre-fusion pass: validate live anchors but never read or compose siblings. */
export function attachContextWindows(
  store: Store,
  hits: readonly SearchCandidate[],
  focus: SearchFocus | null,
  radius: number,
  maxTokens: number,
  matchesDocument?: DocumentCheck,
  reserveTokens?: (title: string) => number,
): SearchHit[] {
  if (hits.length === 0) return []
  const safeRadius = focus === null ? 0 : clampInt(radius, 0, 10, 0)
  const ranges = mergeChunkRanges(hits.map(hit => ({
    docId: hit.docId,
    fromIdx: Math.max(0, hit.index - safeRadius),
    toIdx: hit.index + safeRadius,
  })))
  const loaded = store.listChunksByIndexRanges(ranges, false)
  const byDoc = new Map<string, KnowledgeChunk[]>()
  const anchors = new Map<string, KnowledgeChunk>()
  for (const chunk of loaded) {
    anchors.set(chunk.id, chunk)
    const list = byDoc.get(chunk.docId) ?? []
    list.push(chunk)
    byDoc.set(chunk.docId, list)
  }
  const documents = new Map<string, KnowledgeDocument>()
  for (const [docId, chunks] of byDoc) {
    const document = store.getDocument(docId)
    if (document && store.getBase(document.baseId) && (!matchesDocument || matchesDocument(document))) {
      documents.set(docId, document)
      if (chunks.length > 1) chunks.sort((a, b) => a.index - b.index)
    }
  }
  return hits.flatMap(hit => {
    // A scan or reranker may have yielded. Check the live anchor against
    // full hit.text, never a cropped contextWindow excerpt. Also cover
    // legacy rows without a processing revision and in-place replacements.
    const document = documents.get(hit.docId)
    const anchor = anchors.get(hit.chunkId)
    if (!anchor || document?.baseId !== hit.baseId || anchor.docId !== hit.docId
      || anchor.baseId !== hit.baseId || anchor.index !== hit.index || anchor.text !== hit.text
      || anchor.heading !== hit.heading || anchor.processingRevision !== hit.processingRevision
      || (document.processing && document.processing.revision !== hit.processingRevision)) return []
    const { siblingContext: _oldSibling, contextWindow: _oldWindow, sourceSpans: _oldSpans, ...base } = hit
    const verified = {
      ...base,
      ...(anchor.sourceSpans !== undefined ? { sourceSpans: anchor.sourceSpans } : {}),
      documentTitle: document.title,
    }
    if (focus === null) return verified
    const neighbours = nearbyChunks(byDoc.get(hit.docId)!, anchor.index, safeRadius)
    const contextWindow = composeContextWindow(neighbours, anchor, {
      before: safeRadius,
      after: safeRadius,
      maxTokens: Math.max(1, maxTokens - (reserveTokens?.(document.title) ?? 0)),
      focus: typeof focus === 'string' ? focus : focus(hit),
      documentChunkCount: document.chunkCount,
    })
    const legacy = safeRadius > 0
      ? neighbours
        .filter(chunk => chunk.baseId === anchor.baseId && chunk.processingRevision === anchor.processingRevision
          && chunk.id !== anchor.id && chunk.index >= anchor.index - safeRadius && chunk.index <= anchor.index + safeRadius)
        .map(chunk => `${chunk.heading !== undefined ? `[${chunk.heading}] ` : ''}${chunk.text}`)
        .join('\n\n')
      : ''
    return {
      ...verified,
      contextWindow,
      ...(legacy.length > 0 ? { siblingContext: legacy } : {}),
    }
  })
}

/** A single long source can supply hundreds of candidate anchors. Avoid
 * scanning all the merged ranges again for every hit in that document. */
function nearbyChunks(chunks: KnowledgeChunk[], index: number, radius: number): KnowledgeChunk[] {
  if (chunks.length <= radius * 2 + 1) return chunks
  let start = 0
  let end = chunks.length
  while (start < end) {
    const mid = (start + end) >>> 1
    if (chunks[mid].index < index - radius) start = mid + 1
    else end = mid
  }
  while (end < chunks.length && chunks[end].index <= index + radius) end++
  return chunks.slice(start, end)
}

function mergeChunkRanges(
  ranges: readonly { docId: string; fromIdx: number; toIdx: number }[],
): Array<{ docId: string; fromIdx: number; toIdx: number }> {
  const ordered = [...ranges].sort((a, b) => a.docId.localeCompare(b.docId) || a.fromIdx - b.fromIdx || a.toIdx - b.toIdx)
  const merged: Array<{ docId: string; fromIdx: number; toIdx: number }> = []
  for (const range of ordered) {
    const previous = merged[merged.length - 1]
    if (previous !== undefined && previous.docId === range.docId && range.fromIdx <= previous.toIdx + 1) {
      previous.toIdx = Math.max(previous.toIdx, range.toIdx)
    } else {
      merged.push({ ...range })
    }
  }
  return merged
}
