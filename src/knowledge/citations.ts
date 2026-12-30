/**
 * Model-visible citations to a document's ORIGINAL uploaded bytes.
 *
 * Search results carry a Markdown link to `/knowledge/documents/<id>/raw`
 * served by the same HTTP listener as the panel. PDF citations append the
 * browser-native `#page=N` fragment when the hit still has current page
 * metadata, so the click lands on the cited page of the original scan rather
 * than on a reconstructed Markdown artefact.
 *
 * Pure functions only: the browser panel imports the URL builder too, so this
 * module must never pull in Node APIs or the document parsers.
 * @module dsh-knowledge/knowledge/citations
 */

import { snapSliceEnd } from './text-safety.js'
import type { DocumentProcessingInfo, DocumentSourceSpan } from './processing-types.js'
import type { SearchHit } from './types.js'

/** A same-origin, browser-openable reference to an original uploaded file. */
export interface OriginalSourceCitation {
  /** Absolute http(s) URL on the DSH origin (never a relative/local path). */
  readonly href: string
  /** Short Markdown-safe label, e.g. `scan.pdf, p. 3`. */
  readonly label: string
  /** One-based PDF page when page targeting is available. */
  readonly page?: number
}

/** The only fields the citation builder reads from a stored document. */
export interface CitationDocument {
  readonly id: string
  readonly title: string
  readonly sourceType: string
  readonly fileName?: string
  readonly mimeType?: string
  readonly rawFilePath?: string
  readonly processing?: Pick<DocumentProcessingInfo, 'revision'>
}

/** Document ids are generated UUIDs (and legacy artifact components share the
 *  same alphabet). Anything else must never become a filesystem/store key. */
const DOCUMENT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,159}$/

/** Path of the original-bytes route, with an optional one-based page fragment. */
export const ORIGINAL_SOURCE_ROUTE = '/knowledge/documents'

export const MAX_CITATION_PAGE_INDEX = 100_000

// The API keeps its readable reason strings. The viewer uses the same
// dictionary to translate known reasons and preserves unfamiliar messages.
export const citationReasons = {
  citationCount: 'Could not count the PDF pages. Retry the original or use the extracted text.',
  citationUnsupported: 'The original could not be opened in the PDF viewer. Use the extracted text or download the original file.',
  citationLimit: `The PDF exceeds the viewer limit of ${MAX_CITATION_PAGE_INDEX + 1} pages. Use extracted text or open the original file.`,
  citationRender: 'The PDF page could not be rendered.',
  citationEarlier: 'The passage belongs to an earlier revision. Search the current document again.',
  citationVerify: 'The quoted passage could not be verified in the cited chunk.',
  citationBounds: 'The stored citation points outside this PDF.',
  citationDifferent: 'The cited passage belongs to a different page.',
  citationUnique: 'The passage could not be verified uniquely across the document.',
  citationOcr: 'Highlighted from OCR word boxes; recognized text and bounds can differ from the scan.',
  citationOcrLimit: 'This page exceeds the OCR word limit. Verify the passage in the original.',
  citationMultiple: 'The passage occurs more than once here. Its exact location could not be verified.',
  citationOcrPaused: 'OCR is paused. Resume processing and reopen the citation to locate the passage.',
  citationScroll: 'The cited passage could not be located on this page. Scroll the document or use the extracted text.',
  citationScan: 'This page has no text layer. Use the extracted text for a transcript.',
  citationChunk: 'No cited chunk was supplied.',
  citationRegion: 'No native match in the cited region.',
  citationCheck: 'The cited passage could not be located on this page. Use the extracted text to inspect it.',
} as const

/** Browser fragments are one-based. The viewer API uses zero-based indices. */
export function citationFragmentIndex(hash: string): number | undefined {
  const match = /^#page=([1-9][0-9]{0,5})$/.exec(hash)
  if (!match) return undefined
  const page = Number(match[1]) - 1
  return page <= MAX_CITATION_PAGE_INDEX ? page : undefined
}

/** True when `value` is safe to use as a document id in a URL or store lookup. */
export function isValidDocumentId(value: string): boolean {
  return DOCUMENT_ID_PATTERN.test(value)
}

/** Sanitize untrusted document metadata for one bounded Markdown link label. */
export function citationLabel(title: string, page?: number): string {
  const normalized = title
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[[\]]/g, ' ')
    .replace(/`/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  const bounded = normalized.length > 160 ? `${normalized.slice(0, snapSliceEnd(normalized, 157))}...` : normalized
  return page === undefined ? bounded : `${bounded}, p. ${String(page)}`
}

/**
 * Relative path of the raw route. Returns `undefined` for an invalid id so a
 * caller can never assemble a traversal-shaped URL.
 */
export function originalSourcePath(documentId: string, pageIndex?: number, chunkId?: string, processingRevision?: string): string | undefined {
  if (!isValidDocumentId(documentId)) return undefined
  const page = pageIndex !== undefined && Number.isSafeInteger(pageIndex) && pageIndex >= 0 && pageIndex <= MAX_CITATION_PAGE_INDEX
    ? `#page=${String(pageIndex + 1)}`
    : ''
  const chunk = chunkId !== undefined && /^[A-Za-z0-9_-]{1,160}$/.test(chunkId)
    ? `&chunk=${encodeURIComponent(chunkId)}`
    : ''
  if (processingRevision !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(processingRevision)) return undefined
  const revision = processingRevision === undefined ? '' : `&processingRevision=${processingRevision}`
  return `${ORIGINAL_SOURCE_ROUTE}/${encodeURIComponent(documentId)}/raw?inline=1${chunk}${revision}${page}`
}

/** Parse an origin, rejecting credentials, non-http(s) schemes, and path parts. */
function sameOrigin(origin: string): URL | undefined {
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  if (url.pathname !== '/' && url.pathname !== '') return undefined
  if (url.search !== '' || url.hash !== '') return undefined
  return url
}

/**
 * Build the absolute original-file URL for the current DSH listener.
 * `pageIndex` and metadata are zero-based, matching {@link DocumentSourceSpan};
 * the emitted fragment is the browser's one-based `#page`.
 */
export function originalSourceUrl(
  origin: string | undefined,
  documentId: string,
  pageIndex?: number,
  chunkId?: string,
  processingRevision?: string,
): string | undefined {
  if (origin === undefined) return undefined
  const base = sameOrigin(origin)
  const path = originalSourcePath(documentId, pageIndex, chunkId, processingRevision)
  if (base === undefined || path === undefined) return undefined
  return new URL(path, base).href
}

// A short, verified quotation can travel as offsets without putting document
// contents in a URL. The viewer resolves them within the cited chunk only.
export function excerptRange(value: string): { start: number; end: number } | undefined {
  const match = /^(0|[1-9]\d{0,8})-([1-9]\d{0,8})$/.exec(value)
  if (!match) return
  const start = Number(match[1]), end = Number(match[2])
  if (end > start && end - start <= 600) return { start, end }
}

export function withExcerpt(href: string, range: { start: number; end: number }): string {
  const value = `${range.start}-${range.end}`
  if (!excerptRange(value)) return href
  const url = new URL(href, 'http://dsh.internal')
  if (!url.searchParams.has('chunk') || !url.searchParams.has('processingRevision')) return href
  url.searchParams.set('excerpt', value)
  return href.startsWith('/') ? url.pathname + url.search + url.hash : url.href
}

export interface ParsedOriginalSourceUrl {
  readonly excerpt?: string
  readonly documentId: string
  /** Chunk id carried by `?chunk=` (the sidebar's highlighted passage). */
  readonly chunkId?: string
  readonly processingRevision?: string
  /** Zero-based page index recovered from the one-based `#page` fragment. */
  readonly pageIndex?: number
}

/**
 * Validate a citation href. Absolute URLs must match the expected origin;
 * without an expected origin only a same-origin (root-relative) path is
 * accepted. The route, query, and fragment must be exactly what
 * {@link originalSourcePath} emits.
 */
export function parseOriginalSourceUrl(href: string, expectedOrigin?: string): ParsedOriginalSourceUrl | undefined {
  // Reject leading/trailing whitespace, control characters, and backslashes:
  // WHATWG URL strips leading/trailing ASCII whitespace and converts `\` to `/`
  // in special schemes, which could otherwise turn `" https://evil.com/..."`,
  // `"\t//evil.com/..."`, or `"/\\evil.com/..."` into a cross-origin URL.
  if (href !== href.trim() || /[\u0000-\u001f\u007f\\]/.test(href)) return undefined
  let url: URL
  const absolute = /^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith('//')
  try {
    url = expectedOrigin === undefined && !absolute
      ? new URL(href, 'http://dsh.internal')
      : new URL(href, expectedOrigin ?? 'http://dsh.internal')
  } catch {
    return undefined
  }
  if (expectedOrigin !== undefined) {
    const expected = sameOrigin(expectedOrigin)
    if (expected === undefined || url.origin !== expected.origin) return undefined
  } else if (absolute || url.origin !== 'http://dsh.internal') {
    // An absolute URL cannot be proven same-origin without a listener origin.
    return undefined
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  if (url.username !== '' || url.password !== '') return undefined
  // `originalSourcePath` emits `inline=1` plus optional chunk, excerpt and revision fields, reject
  // every other parameter so the parser and builder stay exact inverses.
  if (url.searchParams.getAll('inline').length !== 1 || url.searchParams.get('inline') !== '1') return undefined
  for (const key of url.searchParams.keys()) {
    if (key !== 'inline' && key !== 'chunk' && key !== 'processingRevision' && key !== 'excerpt') return undefined
  }
  const chunkParam = url.searchParams.get('chunk')
  if (chunkParam !== null && !/^[A-Za-z0-9_-]{1,160}$/.test(chunkParam)) return undefined
  if (url.searchParams.getAll('chunk').length > 1) return undefined

  const revisions = url.searchParams.getAll('processingRevision')
  if (revisions.length > 1 || (revisions[0] !== undefined && !/^[A-Za-z0-9_-]{1,160}$/.test(revisions[0]))) return undefined

  const [excerpt, extra] = url.searchParams.getAll('excerpt')
  if (excerpt !== undefined && (!excerptRange(excerpt) || !chunkParam || !revisions.length || extra !== undefined)) return undefined
  const segments = url.pathname.split('/')
  if (segments.length !== 5 || segments[0] !== '' || segments[1] !== 'knowledge'
    || segments[2] !== 'documents' || segments[4] !== 'raw') return undefined
  const rawId = segments[3]!
  let documentId: string
  try {
    documentId = decodeURIComponent(rawId)
  } catch {
    return undefined
  }
  // A decoded separator would let one segment address a nested path.
  if (documentId.includes('/') || documentId.includes('\\') || documentId.includes('\0')) return undefined
  if (!isValidDocumentId(documentId)) return undefined

  const target = {
    documentId,
    ...(excerpt !== undefined ? { excerpt } : {}),
    ...(chunkParam !== null ? { chunkId: chunkParam } : {}),
    ...(revisions[0] !== undefined ? { processingRevision: revisions[0] } : {}),
  }
  if (url.hash === '') return target
  const pageIndex = citationFragmentIndex(url.hash)
  if (pageIndex === undefined) {
    // A positive page past the supported range is only a hint when
    // the chunk still identifies the passage. Reject malformed fragments.
    return chunkParam && /^#page=[1-9][0-9]*$/.test(url.hash) ? target : undefined
  }
  return { ...target, pageIndex }
}

type CitationHit = Pick<SearchHit, 'docId' | 'chunkId' | 'sourceSpans' | 'processingRevision' | 'contextWindow'>

/** Prefer the matched passage. A neighboring page is not evidence for an unmapped caption. */
function visibleSpans(hit: CitationHit): DocumentSourceSpan[] {
  const spans: DocumentSourceSpan[] = [...(hit.sourceSpans ?? [])]
  const window = hit.contextWindow
  if (window !== undefined) {
    spans.push(...(window.anchor.sourceSpans ?? []))
    if (!spans.some(span => span.blockType === 'caption')) {
      for (const part of [...window.before, ...window.after]) spans.push(...(part.sourceSpans ?? []))
    }
  }
  return spans
}

/**
 * Zero-based page of the first cited span, but only while the hit and the
 * stored document agree on the processing revision. A stale OCR/page mapping
 * must fall back to opening the original file without a fragment.
 */
export function citationPageIndex(hit: CitationHit, currentRevision: string | undefined): number | undefined {
  if (currentRevision === undefined) return undefined
  if (hit.processingRevision !== undefined && hit.processingRevision !== currentRevision) return undefined
  for (const span of visibleSpans(hit)) {
    if (span.revision !== currentRevision) continue
    if (span.pageIndex !== undefined && Number.isSafeInteger(span.pageIndex) && span.pageIndex >= 0 && span.pageIndex <= MAX_CITATION_PAGE_INDEX) return span.pageIndex
  }
  return undefined
}

/** PDFs are the only format whose browser viewer understands `#page=N`. */
function isPdf(document: CitationDocument): boolean {
  const mime = (document.mimeType ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mime === 'application/pdf') return true
  return /\.pdf$/i.test(document.fileName ?? document.title)
}

/**
 * Resolve the original uploaded file for one hit. Only `sourceType: 'file'`
 * documents with a persisted raw copy can be cited; a text/URL document has
 * no original upload to open.
 */
export function originalCitationPathFor(
  hit: CitationHit,
  document: CitationDocument | undefined,
): OriginalSourceCitation | undefined {
  if (document === undefined) return undefined
  if (document.sourceType !== 'file' || document.rawFilePath === undefined) return undefined
  const revision = document.processing?.revision
  if (hit.docId !== document.id || (hit.processingRevision !== undefined && hit.processingRevision !== revision)) return undefined
  const pageIndex = isPdf(document) ? citationPageIndex(hit, revision) : undefined
  const href = originalSourcePath(document.id, pageIndex, hit.chunkId, revision)
  if (href === undefined) return undefined
  const title = document.fileName ?? document.title
  if (isPdf(document)) {
    const page = pageIndex === undefined ? undefined : pageIndex + 1
    return { href, label: citationLabel(title, page), ...(page !== undefined ? { page } : {}) }
  }
  return { href, label: citationLabel(title) }
}

/** Model output needs an absolute URL. The panel uses its own listener. */
export function originalCitationFor(
  hit: CitationHit,
  document: CitationDocument | undefined,
  origin: string | undefined,
): OriginalSourceCitation | undefined {
  const base = origin === undefined ? undefined : sameOrigin(origin)
  if (!base) return undefined
  const citation = originalCitationPathFor(hit, document)
  return citation && { ...citation, href: new URL(citation.href, base).href }
}
