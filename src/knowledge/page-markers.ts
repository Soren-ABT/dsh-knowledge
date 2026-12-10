/**
 * Page boundaries for text produced by an OCR engine that recognizes a PDF
 * page by page. The marker is an HTML comment so it survives a plain-text
 * hand-off without being rendered, but it is always removed before the text is
 * indexed or shown: the ingestion layer turns it into ParsedBlock.pageIndex
 * and DocumentSourceSpan.pageIndex instead.
 *
 * `N` is a one-based document page number. `pageIndex` in parsed blocks and
 * source spans is zero-based, so page 2 becomes index 1.
 * @module dsh-knowledge/knowledge/page-markers
 */

export interface MarkedPage {
  /** Zero-based page index; undefined for text before the first marker. */
  readonly pageIndex?: number
  readonly text: string
}

const MARKER_SOURCE = '<!--\\s*page:\\s*(\\d+)\\s*-->'

/** Serialize one page boundary. `page` is a one-based document page number. */
export function pageMarker(page: number): string {
  if (!Number.isSafeInteger(page) || page < 1) throw new Error('page marker requires a one-based page number')
  return `<!-- page: ${page} -->`
}

/** Remove every page marker from display text. */
export function stripPageMarkers(text: string): string {
  return text.replace(new RegExp(MARKER_SOURCE, 'g'), '')
}

/**
 * Split marked text into non-empty pages. Returns undefined when the text has
 * no marker at all, which lets plain text keep its old single-block path.
 */
export function splitMarkedPages(text: string): MarkedPage[] | undefined {
  const pattern = new RegExp(MARKER_SOURCE, 'g')
  const pages: MarkedPage[] = []
  let found = false
  let cursor = 0
  let pageIndex: number | undefined
  const push = (raw: string): void => {
    const value = raw.trim()
    if (value.length === 0) return
    pages.push({ ...(pageIndex !== undefined ? { pageIndex } : {}), text: value })
  }
  for (const match of text.matchAll(pattern)) {
    found = true
    push(text.slice(cursor, match.index))
    const page = Number(match[1])
    if (Number.isSafeInteger(page) && page >= 1) pageIndex = page - 1
    cursor = (match.index ?? 0) + match[0].length
  }
  if (!found) return undefined
  push(text.slice(cursor))
  return pages
}
