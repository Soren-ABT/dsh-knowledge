import { join } from 'node:path'
import { norm, citationSpan } from './reference.mjs'

// Viewer checks operate independently of scoring the search results.
// The page number is used for grading only unless the caller requests a hint.
export function viewerChecks({ service, docs, root, home, pageHints = false }) {
  const docMap = new Map(docs.map(doc => [doc.sourcePath, doc]))
  const cache = new Map()
  const rendered = new Set()
  const evidence = async ({ file, locator, page }) => {
    const path = join(file.startsWith('drive/') ? home : root, file)
    const doc = docMap.get(path)
    if (!doc) throw Error('Missing reference document for ' + file)
    const key = JSON.stringify([file, page, locator])
    if (cache.has(key)) return cache.get(key)
    const entry = { file, page, locator, internal: false, original: null }
    const passage = service.listChunks(doc.id).find(c => norm(c.text).includes(norm(locator)))
    if (passage) {
      const literal = citationSpan(passage.text, locator)
      if (!literal) return entry
      entry.literal = literal
      const opts = { chunkId: passage.id, quote: literal, quoteOnly: true }
      const text = await service.getCitationText(doc.id, opts)
      if (text.focus) {
        const match = text.text.slice(text.focus.start - text.start, text.focus.end - text.start)
        entry.internal = norm(match) === norm(literal)
      }
      if (page) {
        const view = await service.getCitationView(doc.id, passage.id, undefined, literal, AbortSignal.timeout(15000), pageHints ? page - 1 : undefined)
        const pageKey = file + '|' + page
        if (view.page + 1 === page && view.revision && !rendered.has(pageKey)) {
          const image = await service.getDocumentPageImage(doc.id, view.page, view.revision, AbortSignal.timeout(15000))
          if (image?.png?.length && image.width > 0 && image.height > 0) rendered.add(pageKey)
        }
        entry.original = rendered.has(pageKey) && (view.kind === 'pdf' || view.kind === 'scan') &&
          view.page + 1 === page && view.boxes.length > 0
        entry.rects = view.boxes
        entry.location = { page: view.page + 1, boxes: view.boxes.length, kind: view.kind, reason: view.reason }
      }
    }
    cache.set(key, entry)
    return entry
  }
  return { evidence, docMap }
}
