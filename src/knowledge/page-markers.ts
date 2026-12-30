/**
 * Page boundaries for text produced by a PDF parser or OCR engine that extracts
 * a document page by page. Markers are HTML comments so they survive a
 * plain-text hand-off without being rendered, and are always stripped before
 * the text is indexed or shown.
 *
 * A marker is only honored while its per-parse token is live. Ordinary document
 * text containing `<!-- dsh-page:... -->` is preserved as content instead of
 * being consumed as metadata, so a source file cannot spoof citation pages or
 * hide text from its own index.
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

function touchToken(token: string): void {
  liveTokens.delete(token)
  liveTokens.add(token)
}

function isLiveToken(token: string, expectedToken?: string): boolean {
  if (expectedToken !== undefined && token !== expectedToken) return false
  return liveTokens.has(token)
}

/** Register a marker token for one parse result using bounded LRU retention. */
export function createPageToken(): string {
  const token = randomUUID()
  while (liveTokens.size >= MAX_LIVE_TOKENS) {
    const oldest = liveTokens.values().next().value
    if (oldest === undefined) break
    liveTokens.delete(oldest)
  }
  liveTokens.add(token)
  return token
}

/** Release a parse token once its marked pages have been consumed. */
export function releasePageToken(token: string): void {
  liveTokens.delete(token)
}

/** Release every live parse token embedded in `text`. */
export function releaseMarkedPageTokens(text: string): void {
  if (!liveTokens.size || !text.includes('dsh-page:')) return
  for (const match of text.matchAll(MARKER)) {
    const token = match[1]
    if (token !== undefined) liveTokens.delete(token)
  }
}

/** Test/cleanup hook: forget every live token. */
export function clearPageTokens(): void {
  liveTokens.clear()
}

/** Serialize one page boundary. `page` is a one-based document page number. */
export function pageMarker(page: number, token: string): string {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('page marker requires a one-based page number')
  if (!liveTokens.has(token)) throw new Error('page marker token is not live')
  touchToken(token)
  return `<!-- dsh-page:${token}:${String(page)} -->`
}

// A fixed pattern keeps scanning linear even during a large batch.
const MARKER = /<!--\s*dsh-page:([a-f0-9-]{36}):(\d+)\s*-->/g

export function stripPageMarkers(text: string, expectedToken?: string): string {
  if (!liveTokens.size || !text.includes('dsh-page:')) return text
  return text.replace(MARKER, (match, token: string) => isLiveToken(token, expectedToken) ? '' : match)
}

/**
 * Split marked text into non-empty pages. Returns undefined when the text has
 * no live marker at all, which lets plain text keep its old single-block path.
 */
export function splitMarkedPages(text: string, expectedToken?: string): MarkedPage[] | undefined {
  if (!liveTokens.size || !text.includes('dsh-page:')) return undefined
  if (expectedToken !== undefined && !liveTokens.has(expectedToken)) return undefined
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
    const token = match[1]!
    if (!isLiveToken(token, expectedToken)) continue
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
