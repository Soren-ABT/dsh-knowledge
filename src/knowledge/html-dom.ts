import { createRequire } from 'node:module'

// Turndown's inert DOM parser handles comments, quoted attributes and nested
// elements without executing scripts or fetching linked resources.
const loadHtml = createRequire(import.meta.url)
export function parseHtml(html: string): Document {
  const { createDocument } = loadHtml('@mixmark-io/domino') as { createDocument(html: string): Document }
  return createDocument(html)
}
