import { documentHeaderById } from './document-header.js'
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
    return !!live && live.docId === hit.docId && live.baseId === hit.baseId && live.index === hit.index
      && live.processingRevision === hit.processingRevision && live.text === hit.text
      && live.heading === hit.heading && documentHeaderById(store, hit.docId)?.title === hit.documentTitle
  }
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
  for (const chunk of loaded) {
    if (omitted?.has(chunk.id)) continue
    const list = byDoc.get(chunk.docId) ?? []
    list.push(chunk)
    byDoc.set(chunk.docId, list)
  }
  const bounds = new Map([...byDoc.keys()].map(id => [id, store.chunkIndexBounds(id)]))
  return hits.map(hit => {
    const safeRadius = radiusFor(hit)
    const anchor: KnowledgeChunk = {
      id: hit.chunkId,
      docId: hit.docId,
      baseId: hit.baseId,
      index: hit.index,
      text: hit.text,
      ...(hit.sourceSpans !== undefined ? { sourceSpans: hit.sourceSpans } : {}),
      ...(hit.processingRevision !== undefined ? { processingRevision: hit.processingRevision } : {}),
      ...(hit.heading !== undefined ? { heading: hit.heading } : {}),
    }
    const neighbours = byDoc.get(hit.docId) ?? [anchor]
    const contextWindow = composeContextWindow(neighbours, anchor, {
      before: safeRadius,
      after: safeRadius,
      maxTokens: Math.max(1, maxTokens - (reserveTokens?.(hit) ?? 0)),
      focus,
      indexBounds: bounds.get(hit.docId),
    })
    const legacy = safeRadius > 0
      ? neighbours
        .filter(chunk => chunk.id !== anchor.id && chunk.index >= anchor.index - safeRadius && chunk.index <= anchor.index + safeRadius)
        .sort((a, b) => a.index - b.index)
        .map(chunk => `${chunk.heading !== undefined ? `[${chunk.heading}] ` : ''}${chunk.text}`)
        .join('\n\n')
      : ''
    const { siblingContext: _oldSibling, contextWindow: _oldWindow, ...base } = hit
    return {
      ...base,
      contextWindow,
      ...(legacy.length > 0 ? { siblingContext: legacy } : {}),
    }
  })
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
