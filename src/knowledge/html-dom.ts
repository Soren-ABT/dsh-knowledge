import { readingHtml } from './reading-html.js'
import { createRequire } from 'node:module'

// Turndown's inert DOM parser handles comments, quoted attributes and nested
// elements without executing scripts or fetching linked resources. Resolve
// directly when installed at top level, or via turndown's dependency graph
// under strict pnpm isolation.
const rootRequire = createRequire(import.meta.url)
let createDocumentFn: ((html: string) => Document) | undefined

function loadDominoCreateDocument(): (html: string) => Document {
  if (createDocumentFn !== undefined) return createDocumentFn
  let mod: { createDocument(html: string): Document }
  try {
    mod = rootRequire('@mixmark-io/domino') as { createDocument(html: string): Document }
  } catch {
    const turndownRequire = createRequire(rootRequire.resolve('turndown'))
    mod = turndownRequire('@mixmark-io/domino') as { createDocument(html: string): Document }
  }
  createDocumentFn = mod.createDocument
  return createDocumentFn
}

export function parseHtml(html: string): Document {
  return loadDominoCreateDocument()(html)
}

/** A static reading copy of the live page. Keep its document structure, never
 * send scripts, hidden form values or third-party resource URLs to the panel. */
export function webReadingCopy(html: string): string {
  const doc = parseHtml(html)
  const body = doc.body ?? doc.documentElement
  return readingHtml(body)
}
