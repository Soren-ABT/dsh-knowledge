import type { ArtifactRepository } from './artifacts.js'
import { pruneBoundedCache } from './bounded-cache.js'
import { CitationBackfill } from './citation-backfill.js'
import { citationReasons, MAX_CITATION_PAGE_INDEX } from './citations.js'
import { documentHeaderById, type DocumentHeader } from './document-header.js'
import { webReadingCopy } from './html-dom.js'
import { extensionOf } from './parse.js'
import type { PassageText } from './passage-text.js'
import { PdfViewBusyError, PdfViewWorkers, sharePdfBytes } from './pdf-view-workers.js'
import { documentRevision, samePublication, sha256 } from './publication.js'
import { ConflictError, NotFoundError } from './service-errors.js'
import { Capacity, SharedResources } from './shared-work.js'
import type { Store } from './store.js'
import type { KnowledgeChunk, KnowledgeDocument } from './types.js'
import { fetchUrlSource } from './url-document.js'
import { locateTextTarget } from './citation-position.js'
import { CitationLineIndex, citationCells, citationQuote, citationSliceEnd, citationFormat, citationTextWindow, locateCitationText, type CitationOriginal, type CitationTextWindow } from './citation-text.js'
import type { CitationEvidence } from './citation-occurrence.js'
import { CitationOcrRuntime, matchOcrCitation, OcrCapacityError, ocrPageWords, selectedTesseractLanguages, type OcrPage } from './citation-ocr.js'
import {
  isPdfBytes,
  legacyCitationPage, matchCitation,
  pdfPageCount,
  readPdfPagesText,
  renderPdfPage,
  validPageIndex,
  type CitationRect,
  type PdfPageImage,
  type PdfPageText,
} from './citation-pdf.js'

interface CitationViewerHost {
  readonly shutdown: AbortSignal
  readonly processing: { readonly paused: boolean; readonly signal: AbortSignal }
  readonly downloadSlots: Pick<Capacity, 'acquire'>
  readonly readBytes: Pick<Capacity, 'acquire' | 'limit'>
  store(): Store
  storedText(doc: KnowledgeDocument, signal?: AbortSignal): Promise<PassageText>
  loadProjection: ArtifactRepository['load']
  chunkSeparator(baseId: string): string
  readRaw(id: string, signal: AbortSignal, size: number): Promise<{ readonly bytes: Uint8Array } | undefined>
  warn(message: string): void
}

type PageText = PdfPageText & { pageCount: number }

export interface CitationTextOptions {
  page?: number
  chunkId?: string
  quote?: string
  quoteHint?: string
  excerpt?: string
  quoteOnly?: boolean
  before?: number
  after?: number
  revision?: string
}

export interface CitationView {
  kind: 'pdf' | 'scan' | 'no-match' | 'unsupported'
  page: number
  pageCount: number
  width: number
  height: number
  boxes: readonly CitationRect[]
  reason?: string
  imageUrl?: string
  revision?: string
  publication?: string
  source?: 'text' | 'ocr'
  retryable?: boolean
}

// The raw URL (including its query) stays on the indexer. Do not
// manufacture a different live destination by dropping required parameters.
function publicWebLink(doc: DocumentHeader): string | undefined {
  if (doc.sourceType !== 'url' || !doc.url) return undefined
  try {
    const url = new URL(doc.url)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined
    if (url.username || url.password || url.search) return undefined
    return url.origin + url.pathname
  } catch { return undefined }
}

function matchesCitationRevision(doc: DocumentHeader, chunk: KnowledgeChunk): boolean {
  const revision = doc.processing?.revision
  return (chunk.processingRevision === undefined || chunk.processingRevision === revision)
    && !chunk.sourceSpans?.some(span => span.revision !== revision)
}

/**
 * One instance per Knowledge service. Every subscriber shares expensive work
 * for a single publication, but resolves its own quote and cancellation.
 */
export class CitationViewer {
  /** Per-publication text, image and OCR caches shared by active readers. */
  private readonly citationTextSources = new Map<string, { at: number; header: DocumentHeader; text: string; approximate?: true; revision: string }>()
  private readonly citationLines = new Map<string, CitationLineIndex>()
  private readonly citationPageTexts = new Map<string, { at: number; page: PageText }>()
  private readonly citationPageImages = new Map<string, { at: number; image: PdfPageImage }>()
  private readonly pdfViewWorkers = new PdfViewWorkers()
  private readonly citationTextBatches = new SharedResources<Array<PageText | undefined>>()
  private readonly citationImagePending = new SharedResources<PdfPageImage | undefined>()
  // Cache the recognized page, not a chunk-specific highlight: two chunks on
  // the same scanned page must not inherit each other's boxes.
  private readonly citationOcr = new Map<string, { at: number; page: OcrPage }>()
  private readonly citationRuntime = new CitationOcrRuntime()
  private readonly citationOcrPending = new SharedResources<OcrPage | undefined>()
  private readonly citationBackfill = new CitationBackfill()
  private readonly citationScans = new Capacity(2, 8, () => new PdfViewBusyError())
  private readonly rawReadSlots = new Capacity(2, 32)
  private readonly citationSources = new SharedResources<{ bytes: Uint8Array; pageCount: number } | 'count_failed' | undefined>()
  private readonly recentCitationSources = new Map<string, { at: number; bytes: Uint8Array; pageCount: number }>()

  constructor(private readonly host: CitationViewerHost) {}

  /** Foreground readers and writers preempt only the idle worker.
   * Pausing OCR must leave the native PDF viewer available. */
  foreground(): void { this.citationBackfill.foreground() }
  stopBackfill() { return this.citationBackfill.stop() }
  drainRecognition() { return this.citationRuntime.drain() }
  closeRenderers() { return this.pdfViewWorkers.close() }

  /** Share bytes and the page count through the last render using them.
   * Keep up to two small recent PDFs for the next viewport request. */
  private withCitationPdf<R>(id: string, revision: string, signal: AbortSignal | undefined,
    use: (source: { bytes: Uint8Array; pageCount: number } | 'count_failed' | undefined) => R | Promise<R>): Promise<R> {
    const key = id + ':' + revision
    const prune = () => pruneBoundedCache(this.recentCitationSources, entry => entry.bytes.byteLength,
      { maxEntries: 2, maxBytes: 32 * 1024 * 1024, ttlMs: 20_000 })
    return this.citationSources.with(key, signal, async owner => {
      const releaseSlot = await this.rawReadSlots.acquire(1, owner)
      let releaseBytes: (() => void) | undefined
      const release = () => { releaseBytes?.(); releaseSlot() }
      try {
        owner.throwIfAborted()
        this.assertCitationRevision(id, revision)
        prune()
        const store = this.host.store(), header = documentHeaderById(store, id)
        const cached = this.recentCitationSources.get(key)
        if (cached) { cached.at = Date.now(); return { value: cached, release } }
        let rawBytes: Uint8Array | undefined
        if (header?.rawFilePath && store.raw?.prefix) {
          const prefix = await store.raw.prefix(header.rawFilePath, owner)
          const size = prefix && isPdfBytes(prefix.bytes) ? prefix.size : undefined
          if (!size || size > this.host.readBytes.limit) return { value: undefined, release }
          releaseBytes = await this.host.readBytes.acquire(size, owner)
          this.assertCitationRevision(id, revision)
          const raw = await this.host.readRaw(id, owner, size)
          rawBytes = raw?.bytes
        } else {
          const raw = await this.host.readRaw(id, owner, this.host.readBytes.limit)
          if (raw && isPdfBytes(raw.bytes)) {
            if (raw.bytes.byteLength > this.host.readBytes.limit) return { value: undefined, release }
            releaseBytes = await this.host.readBytes.acquire(Math.max(1, raw.bytes.byteLength), owner)
            rawBytes = raw.bytes
          }
        }
        owner.throwIfAborted()
        if (!rawBytes || !isPdfBytes(rawBytes)) return { value: undefined, release }
        let pageCount: number
        const bytes = sharePdfBytes(rawBytes)
        try {
          pageCount = await pdfPageCount(bytes, owner, this.pdfViewWorkers)
        } catch {
          owner.throwIfAborted()
          return { value: 'count_failed' as const, release }
        }
        owner.throwIfAborted()
        this.assertCitationRevision(id, revision)
        const source = { at: Date.now(), bytes, pageCount }
        if (source.bytes.byteLength <= 32 * 1024 * 1024) { this.recentCitationSources.set(key, source); prune() }
        return { value: source, release }
      } catch (error) { release(); throw error }
    }, use)
  }

  /** The viewer walks neighboring windows of one immutable publication.
   * Limit the combined source strings independently of the document-row LRU. */
  private async citationTextSource(header: DocumentHeader, signal?: AbortSignal): Promise<PassageText & { revision: string }> {
    const store = this.host.store()
    const prune = () => pruneBoundedCache(this.citationTextSources, entry => entry.text.length * 2 + 256,
      { maxEntries: 8, maxBytes: 256 * 1024 * 1024, ttlMs: 120_000 })
    prune()
    const prior = this.citationTextSources.get(header.id)
    if (prior && (prior.header === header || (header.contentHash && samePublication(prior.header, header)))) {
      prior.at = Date.now()
      return prior
    }
    const doc = store.getDocument(header.id)
    if (!doc) throw new NotFoundError('document not found')
    const source = await this.host.storedText(doc, signal)
    signal?.throwIfAborted()
    const current = documentHeaderById(store, doc.id)
    if (!current || !samePublication(doc, current)) throw new ConflictError('This source changed. Reload the citation.')
    const published = documentRevision(doc)
    const revision = doc.rawText === undefined
      ? sha256(JSON.stringify([published, source.approximate === true, sha256(source.text)])) : published
    const entry = { at: Date.now(), header: current, ...source, revision }
    this.citationTextSources.set(doc.id, entry)
    prune()
    return entry
  }

  headerRevision(header: DocumentHeader): string {
    if (!header.contentHash && header.hasRawText) {
      const prior = this.citationTextSources.get(header.id)
      if (prior?.header === header) return prior.revision
      return documentRevision(this.host.store().getDocument(header.id) ?? header)
    }
    return documentRevision(header)
  }

  async getCitationText(documentId: string, options: CitationTextOptions, signal?: AbortSignal): Promise<CitationTextWindow> {
    signal?.throwIfAborted()
    this.citationBackfill.foreground()
    const store = this.host.store()
    const doc = documentHeaderById(store, documentId)
    if (!doc) throw new NotFoundError('document not found')
    const { text: source, revision, approximate } = await this.citationTextSource(doc, signal)
    signal?.throwIfAborted()
    const { before, after, chunkId } = options
    const adjacent = before !== undefined || after !== undefined
    const offset = before ?? after
    // An initial switch from the original PDF carries its publication token.
    // Subsequent offsets belong exclusively to the returned text projection.
    if (options.revision !== revision && (adjacent || (options.revision !== undefined
      && options.revision !== this.headerRevision(doc)))) {
      throw new ConflictError('This source changed. Reload the citation.')
    }
    if (offset !== undefined && (offset > source.length || offset !== citationSliceEnd(source, offset))) {
      throw new ConflictError('This text window is no longer available. Reload the citation.')
    }
    const chunk = !adjacent && chunkId ? store.getChunk(chunkId, false) : undefined
    const loadProjection = async () => {
      if (!doc.processing) return undefined
      const parsed = await this.host.loadProjection(doc.baseId, doc.id, doc.processing).catch(() => undefined)
      signal?.throwIfAborted()
      const current = documentHeaderById(store, documentId)
      if (!current || !samePublication(doc, current)) throw new ConflictError('This source changed. Reload the citation.')
      return parsed
    }
    let projection: ReturnType<typeof loadProjection> | undefined
    const getProjection = () => projection ??= loadProjection()
    const currentPassage = chunk?.docId === doc.id && matchesCitationRevision(doc, chunk)
    const { focus, pageOffset: targetOffset } = locateTextTarget({
      source, fileName: doc.fileName, options,
      chunk: currentPassage ? chunk : undefined,
      allowUnanchored: !adjacent && chunkId === undefined,
      preceding: index => store.precedingChunkTexts
        ? store.precedingChunkTexts(documentId, index)
        : (index > 0 ? store.listChunksByIndexRange(documentId, 0, index - 1, false).map(c => c.text) : []),
      separator: () => this.host.chunkSeparator(doc.baseId),
      projection: currentPassage && chunk.sourceSpans?.length && doc.processing && chunk.processingRevision === doc.processing.revision
        ? { parsed: await getProjection(), revision: doc.processing.revision } : undefined,
    })
    let pageOffset = targetOffset
    // An ambiguous quote still has a usable page. Navigate without marking
    // text, but never treat a missing or superseded chunk as a page citation.
    if (!focus && pageOffset === undefined && !adjacent && (chunkId === undefined || currentPassage) && options.page !== undefined) {
      const parsed = await getProjection()
      if (parsed?.text === source) {
        const block = parsed.blocks.find(item => item.pageIndex === options.page && item.text.trim())
        if (block && block.textStart >= 0 && source.slice(block.textStart, block.textEnd) === block.text
          && citationSliceEnd(source, block.textStart) === block.textStart) pageOffset = block.textStart
      }
    }
    const key = documentId + ':' + revision
    const index = this.citationLines.get(key) ?? new CitationLineIndex()
    this.citationLines.delete(key)
    this.citationLines.set(key, index)
    if (this.citationLines.size > 64) this.citationLines.delete(this.citationLines.keys().next().value!)
    const title = doc.fileName ?? doc.title
    return {
      ...citationTextWindow(source, revision, title, { before, after: after ?? pageOffset, focus }, index),
      ...(pageOffset !== undefined && { pageOffset }),
      publication: documentRevision(doc),
      ...(doc.sourceType === 'url' && { isWeb: true, webUrl: publicWebLink(doc) }),
      format: doc.sourceType === 'url' ? 'markdown' : citationFormat(title, doc.processing?.provider, doc.mimeType),
      ...(approximate && { approximate }),
    }
  }

  private assertCitationRevision(documentId: string, revision: string): void {
    const current = documentHeaderById(this.host.store(), documentId)
    if (current === undefined) throw new NotFoundError('document not found')
    if (this.headerRevision(current) !== revision) throw new ConflictError('This source changed. Reload the citation.')
  }

  async getDocumentPageImage(documentId: string, pageIndex: number, expectedRevision?: string, signal?: AbortSignal): Promise<PdfPageImage | undefined> {
    this.citationBackfill.foreground()
    return this.renderCitationPage(documentId, pageIndex, expectedRevision, signal)
  }

  private async renderCitationPage(documentId: string, pageIndex: number, expectedRevision?: string, signal?: AbortSignal): Promise<PdfPageImage | undefined> {
    const document = documentHeaderById(this.host.store(), documentId)
    if (document === undefined) return undefined
    const revision = this.headerRevision(document)
    if (expectedRevision !== undefined && expectedRevision !== revision) throw new ConflictError('This source changed. Reload the citation.')
    // Revisiting a page must not read or parse the PDF again. The requested
    // index is safe to use as a fast key; an out-of-range page simply misses.
    const earlyKey = `${documentId}:${revision}:${pageIndex}`
    signal?.throwIfAborted()
    this.pruneCitationImages()
    const early = this.citationPageImages.get(earlyKey)
    if (early !== undefined) { early.at = Date.now(); return early.image }
    const image = await this.citationImagePending.run(earlyKey, signal, async owner =>
      this.withCitationPdf(documentId, revision, owner, async source => {
        if (source === 'count_failed') throw new PdfViewBusyError()
        if (!source || source.pageCount > MAX_CITATION_PAGE_INDEX + 1 || !validPageIndex(pageIndex, source.pageCount)) return undefined
        let page: PdfPageImage
        try { page = await renderPdfPage(source.bytes, pageIndex, owner, this.pdfViewWorkers) } catch (error) {
          owner.throwIfAborted()
          if (error instanceof PdfViewBusyError || (error instanceof Error && error.name === 'TimeoutError')) throw error
          this.host.warn(`knowledge: page render failed for ${documentId} page ${pageIndex}: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        }
        owner.throwIfAborted()
        this.assertCitationRevision(documentId, revision)
        this.citationPageImages.set(earlyKey, { at: Date.now(), image: page })
        this.pruneCitationImages()
        return page
      }))
    this.assertCitationRevision(documentId, revision)
    return image
  }

  /** Opt-in HTML and URL views. A normal citation lookup never refreshes a URL. */
  async getCitationOriginal(documentId: string, signal?: AbortSignal) {
    const document = documentHeaderById(this.host.store(), documentId)
    if (!document) throw new NotFoundError(`document not found: ${documentId}`)
    if (document.sourceType !== 'url' && !/\.html?$/i.test(document.fileName ?? '')) return undefined
    const revision = this.headerRevision(document)
    const base = { kind: 'original' as const, page: 0, pageCount: 0, width: 0, height: 0, boxes: [],
      revision, publication: documentRevision(document) }
    if (document.sourceType !== 'url') return { ...base, original: { kind: 'html-file' } satisfies CitationOriginal }
    const webUrl = publicWebLink(document)
    const active = signal ? AbortSignal.any([this.host.shutdown, signal]) : this.host.shutdown
    const release = await this.host.downloadSlots.acquire(1, active)
    try {
      const source = document.url ? await fetchUrlSource(document.url, active)
        .then(page => page.format === 'html' ? { ...page, text: webReadingCopy(page.text) } : page)
        .catch(() => undefined) : undefined
      active.throwIfAborted()
      this.assertCitationRevision(documentId, revision)
      return { ...base, original: { kind: 'web', webUrl, ...source } satisfies CitationOriginal }
    } finally { release() }
  }

  private async loadPageTexts(documentId: string, revision: string, bytes: Uint8Array,
    pages: readonly number[], subscriber?: AbortSignal): Promise<Array<PageText | undefined>> {
    subscriber?.throwIfAborted()
    const keyOf = (page: number): string => `${documentId}:${revision}:${page}`
    const results = new Array<PageText | undefined>(pages.length)
    this.pruneCitationTexts()
    // Loading misses can evict hits, including pages in this batch.
    const missing = new Set<number>()
    for (const [i, page] of pages.entries()) {
      const cached = this.citationPageTexts.get(keyOf(page))
      if (cached) { cached.at = Date.now(); results[i] = cached.page }
      else missing.add(page)
    }
    const unique = [...missing].sort((a, b) => a - b)
    const loaded = unique.length ? await this.citationTextBatches.run(keyOf(unique[0]!) + '/' + unique.join(','), subscriber, async owner => {
      try {
        const values = await readPdfPagesText(bytes, unique, owner, this.pdfViewWorkers)
        owner.throwIfAborted()
        this.assertCitationRevision(documentId, revision)
        unique.forEach((page, i) => {
          const text = values[i]
          if (text) this.citationPageTexts.set(keyOf(page), { at: Date.now(), page: text })
        })
        this.pruneCitationTexts()
        return values
      } catch (error) {
        owner.throwIfAborted()
        if (error instanceof ConflictError || error instanceof NotFoundError) throw error
        this.host.warn('knowledge: PDF page text unavailable')
        return unique.map(() => undefined)
      }
    }) : []
    subscriber?.throwIfAborted()
    for (const [i, page] of pages.entries()) {
      if (missing.has(page)) results[i] = loaded[unique.indexOf(page)]
    }
    return results
  }

  /** Match one passage against its original publication and return normalized overlay boxes. */
  async getCitationView(documentId: string, chunkId?: string, pageIndex?: number, exactQuote?: string, signal?: AbortSignal,
    pageHint?: number, quoteHint?: string, excerpt?: string, quoteOnly = false): Promise<CitationView> {
    this.citationBackfill.foreground()
    const document = documentHeaderById(this.host.store(), documentId)
    if (document === undefined) throw new NotFoundError(`document not found: ${documentId}`)
    const chunk = chunkId === undefined ? undefined : this.host.store().getChunk(chunkId, false)
    const chunkText = chunk !== undefined && chunk.docId === documentId ? chunk.text : undefined
    // Normalize tabs identically to citation-position.ts so a tab-separated
    // PDF/Office chunk still matches space-folded quotes from chat.
    const cells = (text: string) => citationCells(text, document.fileName)
    const chunkCells = chunkText !== undefined ? cells(chunkText) : undefined
    const quote = citationQuote(
      chunkCells,
      exactQuote !== undefined ? cells(exactQuote) : undefined,
      quoteHint !== undefined ? cells(quoteHint) : undefined,
      excerpt,
    )
    const explicit = !!quote?.trim()
    const wanted = explicit ? quote!.trim() : chunkCells
    const staleMapping = chunk?.docId === documentId && !matchesCitationRevision(document, chunk)
    const spans = chunk?.docId === documentId && !staleMapping ? chunk.sourceSpans ?? [] : []
    const range = explicit && wanted && chunkCells ? locateCitationText(chunkCells, chunkCells, () => [], wanted) : undefined
    const relevant = range ? spans.filter(span => span.chunkStart < range.end && span.chunkEnd > range.start) : []
    const anchored = explicit ? relevant : spans
    const spanPage = anchored.find(span => span.pageIndex !== undefined)?.pageIndex
    const evidence = (page: number): CitationEvidence => ({
      explicit, context: chunkCells, regions: anchored.flatMap(span => span.pageIndex === page && span.bbox ? [span.bbox] : []),
    })
    const initialPage = pageIndex ?? spanPage ?? pageHint ?? 0
    const revision = this.headerRevision(document)
    return this.withCitationPdf<CitationView>(documentId, revision, signal, async raw => {
      if (raw === 'count_failed') {
        return { kind: 'unsupported', page: 0, pageCount: 0, width: 0, height: 0, boxes: [], retryable: true,
          reason: citationReasons.citationCount }
      }
      if (!raw) {
        return {
          kind: 'unsupported', page: 0, pageCount: 0, width: 0, height: 0, boxes: [],
          ...(extensionOf(document.fileName ?? '') === 'pdf' || document.mimeType?.split(';')[0]?.trim().toLowerCase() === 'application/pdf'
            ? { reason: citationReasons.citationUnsupported }
            : {}),
        }
      }
      this.assertCitationRevision(documentId, revision)
      if (raw.pageCount > MAX_CITATION_PAGE_INDEX + 1) {
        return {
          kind: 'unsupported', page: 0, pageCount: 0, width: 0, height: 0, boxes: [],
          reason: citationReasons.citationLimit,
        }
      }
      const loadMany = (pages: readonly number[], subscriber = signal) =>
        this.loadPageTexts(documentId, revision, raw.bytes, pages, subscriber)
      if (pageIndex !== undefined && !validPageIndex(pageIndex, raw.pageCount)) {
        throw new NotFoundError('The requested page is outside this PDF.')
      }
      const page = validPageIndex(initialPage, raw.pageCount) ? initialPage : 0
      const first = (await loadMany([page]))[0]
      if (first === undefined) {
        return { kind: 'unsupported', page: 0, pageCount: 0, width: 0, height: 0, boxes: [], retryable: true, reason: citationReasons.citationRender }
      }
      if (!validPageIndex(page, first.pageCount)) throw new NotFoundError('The requested page is outside this PDF.')
      const show = (index: number, text: PdfPageText, boxes: readonly CitationRect[], reason?: string) => {
        this.assertCitationRevision(documentId, revision)
        return { kind: boxes.length ? 'pdf' as const : 'no-match' as const, page: index,
          pageCount: first.pageCount, width: text.width, height: text.height, boxes, reason, revision, publication: documentRevision(document),
          ...(boxes.length ? { source: 'text' as const } : {}),
          imageUrl: `/knowledge/documents/${encodeURIComponent(documentId)}/page-image?page=${index}&revision=${revision}` }
      }
      if (staleMapping) return show(page, first, [], citationReasons.citationEarlier)
      if (chunkId !== undefined && exactQuote !== undefined && !exactQuote.trim()) return show(page, first, [], citationReasons.citationVerify)
      const navigate = quoteOnly && chunkText && !explicit && !excerpt && !exactQuote?.trim()
      if (chunkId !== undefined && (!chunkText || (quoteOnly && !explicit && !navigate) || (explicit && !range))) {
        return show(page, first, [], citationReasons.citationVerify)
      }
      if (spanPage !== undefined && !validPageIndex(spanPage, raw.pageCount) && pageIndex === undefined) {
        return show(page, first, [], citationReasons.citationBounds)
      }
      if (pageIndex !== undefined && spanPage !== undefined && !anchored.some(span => span.pageIndex === pageIndex)) {
        return show(page, first, [], citationReasons.citationDifferent)
      }
      // A legacy citation without page coordinates still needs the unique
      // page lookup. Navigation alone must not mark the whole passage.
      if (navigate && (pageIndex !== undefined || pageHint !== undefined || spanPage !== undefined || first.pageCount === 1)) {
        return show(page, first, [])
      }
      if (wanted && (chunkCells || pageIndex === undefined) && spanPage === undefined && first.pageCount > 1) {
        const release = await this.citationScans.acquire(1, signal)
        let found
        try { found = await legacyCitationPage(first, page, wanted, chunkCells ?? wanted, explicit, loadMany, signal) }
        finally { release() }
        return found && (pageIndex === undefined || found.page === pageIndex)
          ? show(found.page, found.text, navigate ? [] : found.boxes)
          : show(page, first, [], citationReasons.citationUnique)
      }
      const match = matchCitation(first, wanted, evidence(page))
      let boxes = match.boxes
      let reason = match.reason
      let source: 'text' | 'ocr' | undefined = match.kind === 'match' ? 'text' : undefined
      // The cross-page case above requires conclusive evidence. A known
      // page can use OCR when the native text is only a header or footer.
      if (!match.ambiguous && match.kind !== 'match' && wanted?.trim()) {
        const ocr = this.host.processing.paused ? undefined : await this.ocrCitationBoxes(documentId, page, revision, wanted, signal, evidence(page))
        if (ocr !== undefined && ocr.boxes.length > 0) {
          boxes = ocr.boxes
          source = 'ocr'
          reason = citationReasons.citationOcr
        } else {
          reason = ocr?.truncated ? citationReasons.citationOcrLimit : ocr?.ambiguous ? citationReasons.citationMultiple : this.host.processing.paused
            ? citationReasons.citationOcrPaused
            : citationReasons.citationScroll
        }
      }
      const result = {
        kind: source === 'ocr' || match.kind === 'scan' ? 'scan' as const : match.kind === 'match' ? 'pdf' as const : 'no-match' as const,
        page,
        pageCount: first.pageCount,
        width: first.width,
        height: first.height,
        boxes,
        ...(reason === undefined ? {} : { reason }),
        ...(source === undefined ? {} : { source }),
        revision, publication: documentRevision(document),
        imageUrl: `/knowledge/documents/${encodeURIComponent(documentId)}/page-image?page=${String(page)}&revision=${revision}`,
      }
      this.assertCitationRevision(documentId, revision)
      return result
    })
  }

  /** Yield to chat and indexing. Native text pages usually need no word OCR.
   * A failed background page is retried on the next sweep or citation click. */
  backfill(store: Store, idle: () => boolean, enabled: (baseId: string) => boolean, visible: (documentId: string) => boolean) {
    return this.citationBackfill.tick(store, idle, enabled,
      async (doc, firstPage, signal, advance) => {
        if (!visible(doc.id)) return
        const revision = this.headerRevision(doc)
        return this.withCitationPdf(doc.id, revision, signal, async raw => {
          if (!raw || raw === 'count_failed' || raw.pageCount > MAX_CITATION_PAGE_INDEX + 1 ||
              !validPageIndex(firstPage, raw.pageCount)) return
          const until = performance.now() + 10_000
          const end = Math.min(raw.pageCount, firstPage + 8)
          for (let page = firstPage; page < end; page++) {
            signal.throwIfAborted()
            if (!idle() || !visible(doc.id)) return
            // A corrupt page must not prevent later pages from being prepared.
            const [native] = await readPdfPagesText(raw.bytes, [page], signal, this.pdfViewWorkers).catch(() => [])
            signal.throwIfAborted()
            this.assertCitationRevision(doc.id, revision)
            if (!idle()) return
            const plain = native?.text.replace(/\s+/gu, ' ').trim() ?? ''
            const nativeText = plain.length >= 80
            const failed = !nativeText && !await this.ocrCitationBoxes(doc.id, page, revision, doc.title, signal)
            // Avoid scheduling every scan for retry when the engine is offline.
            if (failed && !await this.citationRuntime.available(signal)) return
            if (!advance(raw.pageCount, failed) || performance.now() >= until) return
          }
        })
      }, this.host.processing.signal)
  }

  /** Persist raw word positions, never a reader's quote or their selection. */
  private async ocrCitationBoxes(
    documentId: string,
    page: number,
    revision: string,
    chunkText: string,
    signal?: AbortSignal,
    evidence: CitationEvidence = {},
  ): Promise<{ boxes: readonly CitationRect[]; ambiguous?: boolean; truncated?: boolean; width: number; height: number } | undefined> {
    const epoch = AbortSignal.any([this.host.processing.signal, this.host.shutdown])
    const demand = signal ? AbortSignal.any([epoch, signal]) : epoch
    let languages: string[]
    try {
      languages = await selectedTesseractLanguages(chunkText, demand, this.citationRuntime)
    } catch (error) {
      if (epoch.aborted) return undefined
      throw error
    }
    signal?.throwIfAborted()
    if (epoch.aborted) return undefined
    this.assertCitationRevision(documentId, revision)
    const store = this.host.store().citationWords
    const token = store?.generation(documentId, revision)?.token
    const language = languages.join('+')
    const key = `${documentId}:${revision}:${page}:${language}:${token ?? ''}`
    const locate = (words: OcrPage) => {
      let ambiguous = false
      const boxes = matchOcrCitation(words, chunkText, evidence, () => { ambiguous = true })
      return { boxes, ambiguous, truncated: words.truncated, width: words.width, height: words.height }
    }
    this.pruneCitationOcr()
    const cached = this.citationOcr.get(key)
    if (cached !== undefined) {
      cached.at = Date.now()
      return locate(cached.page)
    }
    const saved = token && store?.read(documentId, token, page, language)
    if (saved) {
      this.citationOcr.set(key, { at: Date.now(), page: saved })
      this.pruneCitationOcr()
      return locate(saved)
    }
    const pageResult = await this.citationOcrPending.run(key, signal, async owner => {
      const combined = AbortSignal.any([epoch, owner])
      try {
        if (combined.aborted || !await this.citationRuntime.available(combined)) return undefined
        const image = await this.renderCitationPage(documentId, page, revision, combined)
        if (!image || combined.aborted) return undefined
        const ocr = await ocrPageWords(image.png, chunkText, languages, combined, this.citationRuntime)
        if (!ocr || combined.aborted) return undefined
        this.assertCitationRevision(documentId, revision)
        if (token && store && !store.save(documentId, token, page, language, ocr)) return undefined
        this.citationOcr.set(key, { at: Date.now(), page: ocr })
        this.pruneCitationOcr()
        return ocr
      } catch (error) {
        owner.throwIfAborted()
        if (epoch.aborted) return undefined
        if (error instanceof OcrCapacityError || error instanceof ConflictError || error instanceof NotFoundError) throw error
        this.host.warn(`knowledge: OCR citation boxes failed for ${documentId} page ${page}: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    })
    return !pageResult ? undefined : locate(pageResult)
  }

  private pruneCitationOcr(): void {
    pruneBoundedCache(this.citationOcr, value => value.page.words.length * 96 + 128, {
      maxEntries: 40,
      maxBytes: 8 * 1024 * 1024,
      ttlMs: 10 * 60_000,
    })
  }

  private pruneCitationTexts(): void {
    pruneBoundedCache(this.citationPageTexts, value => value.page.text.length * 2 +
      value.page.lines.reduce((bytes, line) => bytes + 48 + (line.glyphs?.byteLength ?? 0), 0), {
      maxEntries: 60,
      maxBytes: 32 * 1024 * 1024,
      ttlMs: 10 * 60_000,
    })
  }

  private pruneCitationImages(): void {
    pruneBoundedCache(this.citationPageImages, value => value.image.png.byteLength, {
      maxEntries: 24,
      maxBytes: 64 * 1024 * 1024,
      ttlMs: 10 * 60_000,
    })
  }

  /** Drop every cached view of a document (delete or a new revision). */
  evict(documentId: string): void {
    this.citationTextSources.delete(documentId)
    const prefix = `${documentId}:`
    for (const map of [this.recentCitationSources, this.citationLines, this.citationPageTexts, this.citationPageImages, this.citationOcr]) {
      for (const key of map.keys()) {
        if (key.startsWith(prefix)) map.delete(key)
      }
    }
  }
}
