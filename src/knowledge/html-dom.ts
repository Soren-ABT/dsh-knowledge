import domino from '@mixmark-io/domino'
import { readingHtml } from './reading-html.js'

// Turndown's inert DOM parser handles comments, quoted attributes and nested
// elements without executing scripts or fetching linked resources.
export function parseHtml(html: string): Document {
  return domino.createDocument(html)
}

/** A static reading copy of the live page. Keep its document structure, never
 * send scripts, hidden form values or third-party resource URLs to the panel. */
export function webReadingCopy(html: string): string {
  const doc = parseHtml(html)
  const body = doc.body ?? doc.documentElement
  return readingHtml(body)
}
