import { realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { readingHtml } from './reading-html.js'

let cachedDomino: { createDocument(html: string): Document } | undefined

// Turndown's inert DOM parser handles comments, quoted attributes and nested
// elements without executing scripts or fetching linked resources. Canonicalize
// `turndown`'s realpath before resolving `@mixmark-io/domino` so strict pnpm
// layouts and `node --preserve-symlinks` both work without hoisting.
function loadDomino(): { createDocument(html: string): Document } {
  if (cachedDomino !== undefined) return cachedDomino
  try {
    const turndownPath = realpathSync(fileURLToPath(import.meta.resolve('turndown')))
    cachedDomino = createRequire(turndownPath)('@mixmark-io/domino') as { createDocument(html: string): Document }
    return cachedDomino
  } catch {
    try {
      const turndownPath = realpathSync(createRequire(import.meta.url).resolve('turndown'))
      cachedDomino = createRequire(turndownPath)('@mixmark-io/domino') as { createDocument(html: string): Document }
      return cachedDomino
    } catch {
      cachedDomino = createRequire(import.meta.url)('@mixmark-io/domino') as { createDocument(html: string): Document }
      return cachedDomino
    }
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
