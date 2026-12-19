import { readingHtml } from './reading-html.js'
import { createRequire } from 'node:module'

// Turndown's inert DOM parser handles comments, quoted attributes and nested
// elements without executing scripts or fetching linked resources.
const loadHtml = createRequire(import.meta.url)
export function parseHtml(html: string): Document {
  const { createDocument } = loadHtml('@mixmark-io/domino') as { createDocument(html: string): Document }
  return createDocument(html)
}

/** A static reading copy of the live page. Keep its document structure, never
 * send scripts, hidden form values or third-party resource URLs to the panel. */
export function webReadingCopy(html: string): string {
  const doc = parseHtml(html)
  const body = doc.body ?? doc.documentElement
  return readingHtml(body)
}
