import { MAX_SOURCE_CHARS, MAX_SOURCE_REFS, MAX_SOURCE_TITLE, isSourceReference, type SourceReference } from '../knowledge/source-reference.js'
import { passageFingerprint } from '../knowledge/source-digest.js'
import { snapSliceEnd } from '../knowledge/text-safety.js'
import type { ContextChunkExcerpt, SearchHit } from '../knowledge/types.js'
import { evidenceParts } from './evidence-passages.js'

/** Collect only pieces committed by the final budget pass. Never parse model Markdown as a locator. */
export class VisibleSources {
  readonly items: SourceReference[] = []
  private readonly passages = new WeakMap<SourceReference, string>()

  /** Persist only a unique offset in the final tool/context text. Do not copy the passage into meta. */
  align(text: string): void {
    for (const ref of this.items) {
      const passage = this.passages.get(ref)
      this.passages.delete(ref)
      if (!passage) continue
      const index = text.indexOf(passage)
      if (index >= 0 && index === text.lastIndexOf(passage)) ref.displayStart = index
    }
  }

  add(hit: SearchHit, rank: number, parts: readonly ContextChunkExcerpt[], body: string): void {
    for (const part of parts) {
      if (this.items.length >= MAX_SOURCE_REFS) return
      const passage = part.text.trim()
      if (!passage || !body.includes(passage) || part.textEnd - part.textStart !== part.text.length) continue
      const start = part.textStart + part.text.indexOf(passage)
      const excerpt = passage.slice(0, snapSliceEnd(passage, Math.min(passage.length, MAX_SOURCE_CHARS)))
      const revision = hit.processingRevision ?? hit.sourceSpans?.[0]?.revision ?? part.sourceSpans?.[0]?.revision
      if (part.sourceSpans?.some(span => span.revision !== revision)) continue
      const name = hit.documentTitle.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ').trim()
      const title = name.slice(0, snapSliceEnd(name, Math.min(name.length, MAX_SOURCE_TITLE)))
      const ref = {
        docId: hit.docId, baseId: hit.baseId, chunkId: part.chunkId, index: part.index, title, rank,
        start, end: start + excerpt.length, ...(revision ? { revision } : {}),
      }
      const fingerprint = passageFingerprint(ref, excerpt)
      const source = { ...ref, fingerprint }
      if (isSourceReference(source) && !this.items.some(item => item.fingerprint === fingerprint)) {
        // Keep document order in the model text. The first button for a
        // rank should open its visible hit before the preceding neighbour.
        const before = part.chunkId === hit.chunkId && this.items.length
          ? this.items.findIndex(item => item.rank === rank && item.chunkId !== hit.chunkId) : -1
        if (before < 0) this.items.push(source)
        else this.items.splice(before, 0, source)
        this.passages.set(source, excerpt)
      }
    }
  }

  /** Keys come from automaticExcerpt/formatProof, never from document text. */
  delivered(hits: readonly SearchHit[], keys: readonly string[], body: string, firstRank = 1): void {
    for (const key of keys) {
      if (this.items.length >= MAX_SOURCE_REFS) return
      let id = key, from: number | undefined, to: number | undefined
      if (key.startsWith('[')) {
        try { [id, from, to] = JSON.parse(key) } catch { continue }
      }
      for (const [i, hit] of hits.entries()) {
        const parts = evidenceParts(hit)
        // Verified backgrounds can select the entire anchor even when the surrounding window is clipped.
        if (id === hit.chunkId) parts.unshift({
          chunkId: hit.chunkId, index: hit.index, text: hit.text, textStart: 0, textEnd: hit.text.length,
          truncatedStart: false, truncatedEnd: false, sourceSpans: hit.sourceSpans,
        })
        const part = parts.find(p => p.chunkId === id && (from === undefined
          ? !p.truncatedStart && !p.truncatedEnd : to !== undefined && p.textStart <= from! && to <= p.textEnd))
        if (!part) continue
        const start = from ?? part.textStart, end = to ?? part.textEnd
        const text = part.text.slice(start - part.textStart, end - part.textStart)
        this.add(hit, i + firstRank, [{ ...part, text, textStart: start, textEnd: end }], body)
        break
      }
    }
  }
}
