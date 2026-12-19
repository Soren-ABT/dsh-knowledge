import { documentHeaderById, type DocumentHeader } from './document-header.js'
import { clampInt } from './bounds.js'
import { composeContextWindow } from './context.js'
import type { RankedHit } from './retrieval.js'
import type { Store } from './store.js'
import type { KnowledgeChunk, SearchHit } from './types.js'

/** Make one cheap generation check per synchronous batch. When a write
 * overlapped retrieval, check just the bounded candidate IDs, without vectors.
 * A new generation normally has fresh chunk IDs. A retitle retains IDs. */
export function publishedHits(store: Store, started?: string): (hit: SearchHit) => boolean {
  if (started !== undefined && store.headerGeneration?.() === started) return () => true
  return hit => {
    const live = store.getChunk(hit.chunkId, false)
    return !!live && sameAnchor(live, hit) && sameDocument(store, documentHeaderById(store, hit.docId), hit)
  }
}

function sameAnchor(live: KnowledgeChunk, hit: SearchHit): boolean {
  return live.docId === hit.docId && live.baseId === hit.baseId && live.index === hit.index
    && live.processingRevision === hit.processingRevision && live.text === hit.text
    && live.heading === hit.heading
}

function sameDocument(store: Store, doc: DocumentHeader | undefined, hit: SearchHit): boolean {
  return doc?.baseId === hit.baseId && doc.title === hit.documentTitle && !!store.getBase(hit.baseId)
    && (!doc.processing || doc.processing.revision === hit.processingRevision)
}

export function searchHitOf(store: Store, chunk: KnowledgeChunk | undefined, hit: RankedHit): SearchHit | undefined {
  if (chunk === undefined) return undefined
  return {
    chunkId: chunk.id,
    docId: chunk.docId,
    baseId: chunk.baseId,
    documentTitle: documentHeaderById(store, chunk.docId)?.title ?? chunk.docId,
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
 * document ranges through one storage operation. */
export function attachContextWindows(
  store: Store,
  hits: readonly SearchHit[],
  focus: string,
  radius: number | ((hit: SearchHit) => number),
  maxTokens: number,
  reserveTokens?: (hit: SearchHit) => number,
  omitted?: ReadonlySet<string>,
): SearchHit[] {
  if (hits.length === 0) return []
  const radiusFor = (hit: SearchHit) => clampInt(typeof radius === 'number' ? radius : radius(hit), 0, 10, 0)
  const ranges = mergeChunkRanges(hits.map(hit => ({
    docId: hit.docId,
    fromIdx: Math.max(0, hit.index - radiusFor(hit)),
    toIdx: hit.index + radiusFor(hit),
  })))
  const loaded = store.listChunksByIndexRanges(ranges)
  const byDoc = new Map<string, KnowledgeChunk[]>()
  const anchors = new Map<string, KnowledgeChunk>()
  for (const chunk of loaded) {
    if (omitted?.has(chunk.id)) continue
    anchors.set(chunk.id, chunk)
    const list = byDoc.get(chunk.docId) ?? []
    list.push(chunk)
    byDoc.set(chunk.docId, list)
  }
  const documents = new Map([...byDoc.keys()].map(id => [id, documentHeaderById(store, id)]))
  const bounds = new Map([...byDoc.keys()].map(id => [id, store.chunkIndexBounds(id)]))
  for (const chunks of byDoc.values()) chunks.sort((a, b) => a.index - b.index)
  return hits.flatMap(hit => {
    // Reranking and the SQLite reader can yield during publication. Only
    // expose evidence for a live anchor in the original library and revision.
    const anchor = anchors.get(hit.chunkId)
    if (!anchor || !sameAnchor(anchor, hit) || !sameDocument(store, documents.get(hit.docId), hit)) return []
    const safeRadius = radiusFor(hit)
    const neighbours = nearbyChunks(byDoc.get(hit.docId)!, anchor.index, safeRadius)
    const contextWindow = composeContextWindow(neighbours, anchor, {
      before: safeRadius,
      after: safeRadius,
      maxTokens: Math.max(1, maxTokens - (reserveTokens?.(hit) ?? 0)),
      focus,
      indexBounds: bounds.get(hit.docId),
    })
    const legacy = safeRadius > 0
      ? neighbours
        .filter(chunk => chunk.baseId === anchor.baseId && chunk.processingRevision === anchor.processingRevision
          && chunk.id !== anchor.id && chunk.index >= anchor.index - safeRadius && chunk.index <= anchor.index + safeRadius)
        .map(chunk => `${chunk.heading !== undefined ? `[${chunk.heading}] ` : ''}${chunk.text}`)
        .join('\n\n')
      : ''
    const { siblingContext: _oldSibling, contextWindow: _oldWindow, sourceSpans: _oldSpans, ...base } = hit
    return {
      ...base,
      ...(anchor.sourceSpans !== undefined ? { sourceSpans: anchor.sourceSpans } : {}),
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
