import { localModelCacheDir } from './embed.js'
import { localRerankChildIsWarm, rerankWarmLocal } from './local-rerank.js'
import { assertLocalRerankerReady } from './localModels.js'
import type { Store } from './store.js'
import { ensureWellFormed } from './text-safety.js'
import type { SearchHit } from './types.js'

export const AUTO_RERANKER = 'Xenova/bge-reranker-base'
export interface AutoEvidenceInput {
  readonly hit: SearchHit
  readonly text: string
}

// A local pass can outlive an edit just like a remote one. Compare every
// excerpt (including clipped neighbours), not just the winning chunk ID.
export function currentEvidence(store: Store, inputs: readonly AutoEvidenceInput[]): boolean {
  const excerpts = inputs.flatMap(({ hit }) => {
    const window = hit.contextWindow
    return (window ? [...window.before, window.anchor, ...window.after] : [{
      chunkId: hit.chunkId, index: hit.index, text: hit.text, textStart: 0, textEnd: hit.text.length, heading: hit.heading,
    }]).map(part => ({ hit, part }))
  })
  const chunks = store.listChunksByIndexRanges(excerpts.map(({ hit, part }) => ({
    docId: hit.docId, fromIdx: part.index, toIdx: part.index,
  })), false)
  const byId = new Map(chunks.map(chunk => [chunk.id, chunk]))
  return inputs.every(({ hit }) => {
    const doc = store.getDocument(hit.docId)
    return doc?.baseId === hit.baseId && doc.title === hit.documentTitle
      && (!doc.processing || doc.processing.revision === hit.processingRevision)
      && byId.get(hit.chunkId)?.text === hit.text
  }) && excerpts.every(({ hit, part }) => {
    const chunk = byId.get(part.chunkId)
    return chunk?.baseId === hit.baseId && chunk.docId === hit.docId && chunk.index === part.index
      && chunk.heading === part.heading && chunk.processingRevision === hit.processingRevision
      && chunk.text.slice(part.textStart, part.textEnd) === part.text
  })
}

/** Reside in the engine bundle, which owns the model child. Undefined
 * preserves the previous gate on a cold/busy worker. Null withdraws stale
 * evidence. No model load, provider selection or HTTP fallback is allowed. */
export async function scoreResidentEvidence(
  store: Store, query: string, inputs: readonly AutoEvidenceInput[], allowed: () => boolean,
  deadlineAt: number, signal: AbortSignal,
): Promise<number[] | null | undefined> {
  const dir = localModelCacheDir()
  if (!inputs.length || inputs.length > 12 || !localRerankChildIsWarm(AUTO_RERANKER, dir)) return
  const current = () => !signal.aborted && Date.now() < deadlineAt && localModelCacheDir() === dir && allowed()
  let scores: number[] | undefined
  try {
    if (!current()) return null
    await assertLocalRerankerReady(AUTO_RERANKER)
    if (!current() || !currentEvidence(store, inputs)) return null
    const remaining = deadlineAt - Date.now()
    if (remaining <= 0) return null
    scores = await rerankWarmLocal(AUTO_RERANKER, dir, ensureWellFormed(query),
      inputs.map(input => ensureWellFormed(input.text)), remaining, signal)
  } catch {
    // Readiness or inference failed. Only current evidence can fall back.
  }
  if (!current() || !currentEvidence(store, inputs)) return null
  if (scores?.length === inputs.length && scores.every(x => Number.isFinite(x) && x >= 0 && x <= 1)) return scores
  return undefined
}
