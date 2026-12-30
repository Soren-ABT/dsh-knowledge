/**
 * Page boundaries for text produced by an OCR engine that recognizes a PDF
 * page by page. Markers are HTML comments so they survive a plain-text hand-off
 * without being rendered, but they are always removed before the text is
 * indexed or shown.
 *
 * A marker is only honored while its per-OCR token is live. Ordinary document
 * text containing `<!-- page: 7 -->` is preserved as content instead of being
 * consumed as metadata, so a source file cannot spoof citation pages or hide
 * text from its own index.
 *
 * `N` is a one-based document page number. `pageIndex` in parsed blocks and
 * source spans is zero-based, so page 2 becomes index 1.
 * @module dsh-knowledge/knowledge/page-markers
 */
import { randomUUID } from 'node:crypto'

export interface MarkedPage {
  /** Zero-based page index; undefined for text before the first marker. */
  readonly pageIndex?: number
  readonly text: string
}

export const MAX_LIVE_TOKENS = 4096
const liveTokens = new Set<string>()

/** Register a marker token for one OCR result (bounded LRU; never time-expires mid-job). */
export function createPageToken(): string {
  const token = randomUUID()
  liveTokens.add(token)
  while (liveTokens.size > MAX_LIVE_TOKENS) {
    const oldest = liveTokens.values().next().value
    if (oldest === undefined) break
    liveTokens.delete(oldest)
  }
  return token
}

/** Release a marker token once its caller has consumed or discarded the OCR output. */
export function releasePageToken(token: string): void {
  liveTokens.delete(token)
}

/** Test/cleanup hook: forget every live token. */
export function clearPageTokens(): void {
  liveTokens.clear()
}

/** Serialize one page boundary. `page` is a one-based document page number. */
export function pageMarker(page: number, token: string): string {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('page marker requires a one-based page number')
  if (!liveTokens.has(token)) throw new Error('page marker token is not live')
  return `<!-- dsh-page:${token}:${String(page)} -->`
}

// A fixed pattern keeps scanning linear even during a large batch.
const MARKER = /<!--\s*dsh-page:([a-f0-9-]{36}):(\d+)\s*-->/g

function acceptsToken(token: string, expectedToken?: string): boolean {
  if (expectedToken !== undefined) return token === expectedToken && liveTokens.has(token)
  return liveTokens.has(token)
}

export function stripPageMarkers(text: string, expectedToken?: string): string {
  return text.replace(MARKER, (match, token) => acceptsToken(token, expectedToken) ? '' : match)
}

/**
 * Split marked text into non-empty pages. Returns undefined when the text has
 * no live marker at all, which lets plain text keep its old single-block path.
 */
export function splitMarkedPages(text: string, expectedToken?: string): MarkedPage[] | undefined {
  if (!liveTokens.size || !text.includes(`dsh-page:`)) return undefined
  const pages: MarkedPage[] = []
  let found = false
  let cursor = 0
  let pageIndex: number | undefined
  const push = (raw: string): void => {
    const value = raw.trim()
    if (value.length === 0) return
    pages.push({ ...(pageIndex !== undefined ? { pageIndex } : {}), text: value })
  }
  for (const match of text.matchAll(MARKER)) {
    if (!acceptsToken(match[1]!, expectedToken)) continue
    found = true
    push(text.slice(cursor, match.index))
    const page = Number(match[2])
    if (Number.isSafeInteger(page) && page >= 1) pageIndex = page - 1
    cursor = (match.index ?? 0) + match[0].length
  }
  if (!found) return undefined
  push(text.slice(cursor))
  return pages
}
