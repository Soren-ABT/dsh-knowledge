import { readingHtml } from './reading-html.js'
import { createRequire } from 'node:module'

// Turndown's inert DOM parser handles comments, quoted attributes and nested
// elements without executing scripts or fetching linked resources. Resolve
// through `turndown` so strict pnpm layouts without hoisted transitive deps work.
function loadDomino(): { createDocument(html: string): Document } {
  try {
    return createRequire(import.meta.resolve('turndown'))('@mixmark-io/domino') as { createDocument(html: string): Document }
  } catch {
    return createRequire(import.meta.url)('@mixmark-io/domino') as { createDocument(html: string): Document }
  }
}

export function parseHtml(html: string): Document {
  return loadDomino().createDocument(html)
}

/** A static reading copy of the live page. Keep its document structure, never
 * send scripts, hidden form values or third-party resource URLs to the panel. */
export function webReadingCopy(html: string): string {
  const doc = parseHtml(html)
  const body = doc.body ?? doc.documentElement
  return readingHtml(body)
}
