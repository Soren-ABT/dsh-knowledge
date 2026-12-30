import type { Store } from './store.js'
import { documentHeaderById, documentHeaders, type DocumentHeader } from './document-header.js'
import { documentRevision } from './publication.js'

function eligible(doc: DocumentHeader) {
  return doc.chunkCount > 0 && !!doc.rawFilePath &&
    (doc.mimeType?.split(';')[0]?.trim().toLowerCase() === 'application/pdf' || /\.pdf$/i.test(doc.fileName ?? ''))
}

/** Inspect a bounded header batch or work through one PDF, a page at a time.
 * The page cursor lives in SQLite, so shutdown never loses a completed page.
 * Unavailable originals and missing OCR engines wait for the next sweep. */
export class CitationBackfill {
  private cursor = ''
  private pending?: string
  private active?: AbortController
  private task?: Promise<void>
  private after = Date.now() + 30_000

  foreground(): void {
    this.after = Date.now() + 30_000
    this.active?.abort()
  }

  stop(): Promise<void> | undefined {
    this.foreground()
    return this.task
  }

  tick(store: Store, isIdle: () => boolean, enabled: (base: string) => boolean,
    process: (doc: DocumentHeader, page: number, signal: AbortSignal, advance: (pages: number, failed?: boolean) => boolean) => Promise<void>,
    lifetime: AbortSignal, now = Date.now()): Promise<void> | undefined {
    const words = store.citationWords
    if (!words || this.task || now < this.after || lifetime.aborted || !isIdle()) return
    if (!this.pending) {
      const batch = documentHeaders(store)
        .filter(doc => doc.id > this.cursor)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, 64)
      for (const doc of batch) {
        this.cursor = doc.id
        if (!eligible(doc) || !enabled(doc.baseId)) continue
        const state = words.generation(doc.id, documentRevision(doc))
        if (state && (state.nextPage >= 0 || words.due(doc.id, state.token, now) !== undefined)) {
          this.pending = doc.id
          break
        }
      }
      if (!batch.length) { this.cursor = ''; this.after = now + 300_000 }
    }
    if (!this.pending) return
    const id = this.pending
    const doc = documentHeaderById(store, id)
    const generation = doc && words.generation(id, documentRevision(doc))
    const first = generation && (generation.nextPage >= 0 ? generation.nextPage : words.due(id, generation.token, now))
    if (!doc || !eligible(doc) || !generation || first === undefined || !enabled(doc.baseId)) {
      this.pending = undefined
      return
    }
    const controller = this.active = new AbortController()
    const signal = AbortSignal.any([controller.signal, lifetime, AbortSignal.timeout(90_000)])
    this.task = Promise.resolve().then(async () => {
      if (signal.aborted || !isIdle()) return
      let nextPage = first
      await process(doc, nextPage, signal, (count, failed) => {
        if (signal.aborted || !isIdle() || !enabled(doc.baseId)) return false
        const retryAt = failed ? now + 300_000 : undefined
        if (generation.nextPage < 0) {
          // A retry owns a single page. Its neighbours may be complete.
          words.finishRetry(id, generation.token, first, retryAt)
          this.pending = undefined
          return false
        }
        if (!words.advance(id, { token: generation.token, nextPage }, count, retryAt)) return false
        if (++nextPage < count) return true
        this.pending = undefined
        return false
      })
      if (nextPage === first && !signal.aborted && isIdle()) this.pending = undefined
    }).finally(() => {
      if (signal.aborted && !controller.signal.aborted) this.pending = undefined
      this.task = undefined
      this.active = undefined
    }).catch(() => { if (!controller.signal.aborted) this.pending = undefined })
    return this.task
  }
}
