/**
 * Page boundaries for text produced by an OCR engine or native PDF parser that
 * recognizes a document page by page. Markers are HTML comments so they survive
 * a plain-text hand-off without being rendered, and are always removed before
 * the text is indexed or shown.
 *
 * A marker is only honored when its per-parse token is trusted (registered in
 * the bounded live-token table or passed explicitly by the caller). Ordinary
 * document text containing `<!-- dsh-page:... -->` with an unknown token is
 * preserved as content instead of being consumed as metadata, so a source file
 * cannot spoof citation pages or hide text from its own index.
 *
 * Tokens do not expire mid-processing on a wall-clock timeout: long-running
 * OCR jobs (e.g. >10 minutes on CPU) keep their token valid until explicitly
 * released or displaced past the bounded LRU cap, preventing raw markers from
 * leaking into indexed chunks.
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

/** Upper bound on retained live tokens to prevent unbounded memory growth. */
export const MAX_LIVE_TOKENS = 4096
const STALE_EVICTION_MS = 10 * 60_000

// Map preserves insertion order; touching moves a token to the MRU tail.
// Entries are never time-expired while under MAX_LIVE_TOKENS so a slow OCR or
// parse pass (>10 min) cannot lose its token mid-flight and leak raw markers.
const liveTokens = new Map<string, number>()

function touchToken(token: string): void {
  if (!liveTokens.has(token)) return
  liveTokens.delete(token)
  liveTokens.set(token, Date.now())
}

function evictOverflow(now: number): void {
  if (liveTokens.size < MAX_LIVE_TOKENS) return
  // Prefer reclaiming tokens idle longer than STALE_EVICTION_MS first.
  for (const [token, lastTouched] of liveTokens) {
    if (now - lastTouched >= STALE_EVICTION_MS) liveTokens.delete(token)
  }
  while (liveTokens.size >= MAX_LIVE_TOKENS) {
    const oldest = liveTokens.keys().next().value
    if (oldest === undefined) break
    liveTokens.delete(oldest)
  }
}

/** Register a marker token for one OCR or PDF parse result. */
export function createPageToken(): string {
  const token = randomUUID()
  const now = Date.now()
  evictOverflow(now)
  liveTokens.set(token, now)
  return token
}

/** Refresh a live token's recency timestamp during long-running multi-page work. */
export function refreshPageToken(token: string): boolean {
  if (!liveTokens.has(token)) return false
  touchToken(token)
  return true
}

/** Release a marker token once its marked text has been consumed. */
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
  touchToken(token)
  return `<!-- dsh-page:${token}:${String(page)} -->`
}

// A fixed pattern keeps scanning linear even during a large batch.
const MARKER = /<!--\s*dsh-page:([a-f0-9-]{36}):(\d+)\s*-->/g

function isTrustedToken(token: string, expectedToken?: string): boolean {
  if (expectedToken !== undefined && token === expectedToken) return true
  if (!liveTokens.has(token)) return false
  touchToken(token)
  return true
}

export function stripPageMarkers(text: string, expectedToken?: string): string {
  if ((expectedToken === undefined && liveTokens.size === 0) || !text.includes('dsh-page:')) return text
  return text.replace(MARKER, (match, token: string) => isTrustedToken(token, expectedToken) ? '' : match)
}

/**
 * Split marked text into non-empty pages. Returns undefined when the text has
 * no trusted marker at all, which lets plain text keep its old single-block path.
 */
export function splitMarkedPages(text: string, expectedToken?: string): MarkedPage[] | undefined {
  if ((expectedToken === undefined && liveTokens.size === 0) || !text.includes('dsh-page:')) return undefined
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
    if (!isTrustedToken(match[1]!, expectedToken)) continue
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
