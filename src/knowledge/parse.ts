/**
 * Document parsing. Text-like formats decode directly; HTML is stripped to
 * text; PDF and DOCX use optional parsers; PPTX / XLSX / EPUB are extracted
 * from their zip container with jszip. Every parser loads lazily so a missing
 * dependency degrades to a clear error instead of breaking plugin load.
 * @module dsh-knowledge/knowledge/parse
 */

import { createPageToken, pageMarker } from './page-markers.js'
import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { ocrError } from './ocr-protocol.js'

/**
 * The formats a knowledge import accepts (Cherry's `knowledgeSupportedFileExts`
 * plus json/log, which we decode as plain text). Anything else — binaries,
 * images, archives — is rejected at add time instead of being decoded into
 * garbage text (Cherry's directory scan skips unsupported extensions silently).
 */
export const SUPPORTED_DOCUMENT_EXTENSIONS = [
  'txt', 'md', 'markdown', 'mdx', 'csv', 'html', 'htm', 'json', 'log',
  'pdf', 'docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'epub',
] as const

/** Lowercased extension of a file name ('' when none). */
export function extensionOf(fileName: string): string {
  const idx = fileName.lastIndexOf('.')
  return idx >= 0 ? fileName.slice(idx + 1).toLowerCase() : ''
}

/** Content-Type by file name. Directory imports historically omitted the
 *  document MIME, so both the raw-file route and the service derive it here
 *  instead of serving every PDF as application/octet-stream. */
const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  pdf: 'application/pdf',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  doc: 'application/msword',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  ppt: 'application/vnd.ms-powerpoint',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  xls: 'application/vnd.ms-excel',
  epub: 'application/epub+zip',
  html: 'text/html',
  htm: 'text/html',
  csv: 'text/csv',
  json: 'application/json',
  txt: 'text/plain',
  log: 'text/plain',
  md: 'text/markdown',
  markdown: 'text/markdown',
  mdx: 'text/markdown',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
}

/** Keep a specific declared type. Browsers also send octet-stream for files whose type they cannot determine. */
export function mimeTypeForFileName(fileName: string, declared?: string): string | undefined {
  const type = declared?.split(';', 1)[0]?.trim().toLowerCase()
  if (type && type !== 'application/octet-stream') return declared
  const extension = extensionOf(fileName)
  return Object.hasOwn(MIME_BY_EXTENSION, extension) ? MIME_BY_EXTENSION[extension] : type || undefined
}

/** Return the parsed text of a document buffer, dispatching on extension. */
export async function parseDocumentBuffer(
  buffer: Uint8Array,
  fileName: string,
  mimeType?: string,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  const ext = extensionOf(fileName)
  if (mimeType === 'application/pdf' || ext === 'pdf') return parsePdf(buffer, signal)
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || ext === 'docx') {
    return parseDocx(buffer, signal)
  }
  if (ext === 'html' || ext === 'htm') return extractHtmlToMarkdown(decodeText(buffer))
  if (ext === 'pptx') return parsePptx(buffer, signal)
  if (ext === 'xlsx') return parseXlsx(buffer, signal)
  if (ext === 'epub') return parseEpub(buffer, signal)
  if (ext === 'doc') return parseDoc(buffer, signal)
  if (ext === 'ppt') return parseLegacyOffice(buffer, 'ppt', signal)
  if (ext === 'xls') return parseLegacyOffice(buffer, 'xlsx', signal)
  // txt / md / csv / json / log / code and anything else text-like
  return decodeText(buffer)
}

function decodeText(buffer: Uint8Array): string {
  // UTF-8 with a GBK/GB18030 fallback: Chinese exports of txt/csv/log are
  // often GBK-encoded, and decoding them as UTF-8 silently yields U+FFFD
  // garbage. BOM wins; otherwise a decode with many replacement chars (or a
  // strict-mode failure) falls back to GB18030.
  if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
    return new TextDecoder('utf-8').decode(buffer.subarray(3))
  }
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buffer)
  // A cheap heuristic: count replacement characters. Real text (CJK or
  // latin) virtually never contains U+FFFD; GBK bytes decode to it in bulk.
  let replacements = 0
  for (let i = 0; i < utf8.length; i += 1) {
    if (utf8.charCodeAt(i) === 0xfffd) {
      replacements += 1
      if (replacements > 8) break
    }
  }
  if (replacements <= 8) return utf8
  try {
    return new TextDecoder('gb18030').decode(buffer)
  } catch {
    return utf8
  }
}

/** Strip an HTML document down to its title and body text. */
export function extractFromHtml(html: string): { title: string; text: string } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch !== null ? decodeEntities(titleMatch[1].trim()) : ''
  const withoutBlocks = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
  const withBreaks = withoutBlocks
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote)>/gi, '\n')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
  const withoutTags = withBreaks.replace(/<[^>]+>/g, ' ')
  const text = decodeEntities(withoutTags)
    .split('\n')
    .map(line => line.replace(/\s+/g, ' ').trim())
    .filter(line => line.length > 0)
    .join('\n')
  return { title, text }
}

// ── HTML → Markdown (structure-preserving) ───────────────────────────────────

let turndownCtor: unknown = null

async function loadTurndown(): Promise<new (options?: Record<string, unknown>) => { turndown(html: string): string }> {
  if (turndownCtor === null) {
    const mod = await import('turndown')
    turndownCtor = mod.default ?? mod
  }
  return turndownCtor as new (options?: Record<string, unknown>) => { turndown(html: string): string }
}

/**
 * HTML → Markdown via turndown (headings/lists/links/code blocks/tables
 * survive, so the heading-aware chunker works — the local analogue of Cherry's
 * Jina Reader output). Page chrome (nav/footer/aside/form/iframe/svg) is
 * stripped first. Falls back to the regex text strip when turndown is
 * unavailable or yields nothing.
 */
export async function extractHtmlToMarkdown(html: string): Promise<string> {
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<head[\s\S]*?<\/head>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<(nav|footer|aside|form|iframe|svg|canvas|template)[\s\S]*?<\/\1>/gi, ' ')
  try {
    const Turndown = await loadTurndown()
    const converter = new Turndown({
      headingStyle: 'atx',
      codeBlockStyle: 'fenced',
      bulletListMarker: '-',
      emDelimiter: '*',
    })
    const markdown = converter.turndown(cleaned)
    if (markdown.trim().length === 0) return extractFromHtml(html).text
    return markdown.replace(/\n{3,}/g, '\n\n').trim()
  } catch {
    return extractFromHtml(html).text
  }
}

/** Full HTML document extraction: title + structure-preserving Markdown body. */
export async function extractHtmlDocument(html: string): Promise<{ title: string; text: string }> {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)
  const title = titleMatch !== null ? decodeEntities(titleMatch[1].trim()) : ''
  const text = await extractHtmlToMarkdown(html)
  return { title, text }
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  mdash: '—', ndash: '–', hellip: '…', lsquo: '\u2018', rsquo: '\u2019',
  ldquo: '\u201c', rdquo: '\u201d', copy: '©', reg: '®', trade: '™',
  middot: '·', bull: '•', times: '×', divide: '÷', deg: '°', plusmn: '±',
}

/** Decode HTML character references: numeric (decimal + hex) and common named entities. */
function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => codePointFrom(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec: string) => codePointFrom(Number(dec)))
    .replace(/&([a-z][a-z0-9]+);/gi, (match, name: string) => NAMED_ENTITIES[name.toLowerCase()] ?? match)
}

function codePointFrom(value: number): string {
  // Lone surrogates (0xD800–0xDFFF) must not pass through: String.fromCodePoint
  // accepts them, but the resulting string is not valid text and would be
  // replaced again on any later UTF-8 encode.
  if (!Number.isInteger(value) || value < 0 || value > 0x10ffff || (value >= 0xd800 && value <= 0xdfff)) return '\ufffd'
  return String.fromCodePoint(value)
}

// ── optional parsers ─────────────────────────────────────────────────────────

/**
 * Mean length of the non-empty lines of extracted text. Healthy text layers
 * average well above this (paragraphs of 20–80 chars); per-glyph-laid-out
 * math PDFs and corrupt-encoding layers average below 5 (one glyph per
 * "line"). This heuristic decides whether a text layer is usable as-is,
 * needs coordinate reassembly, or needs OCR instead. Exported for tests.
 */
export function averageLineLength(text: string): number {
  const lines = text.split('\n').map(line => line.trim()).filter(line => line.length > 0)
  if (lines.length === 0) return 0
  return lines.reduce((sum, line) => sum + line.length, 0) / lines.length
}

/**
 * Extract text with the NEW pdfjs (pdf-parse bundles an old pdf.js whose
 * textContent extraction fragments per-glyph-laid-out math into one "line"
 * per glyph). Items carry their transform matrix, so glyphs are re-clustered
 * into true lines by y (tolerance = median font height × 0.6) and sorted by
 * x within a line — the same line-reassembly Cherry's OCR pipeline applies
 * to detected text boxes.
 */
async function extractTextWithLayout(bytes: Uint8Array, signal?: AbortSignal): Promise<string[]> {
  const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as {
    getDocument(input: Record<string, unknown>): {
      promise: Promise<{ numPages: number; getPage(n: number): Promise<unknown> }>
      destroy(): Promise<void>
    }
  }
  // CID-keyed CJK fonts (SimSun/NSimSun/KaiTi…) need pdfjs-dist's cmaps to
  // map glyph ids to characters; without them extraction silently degrades
  // for Chinese PDFs (and pdfjs warns about cMapUrl/cMapPacked).
  let cMapUrl: string | undefined
  try {
    const { createRequire } = await import('node:module')
    const { dirname } = await import('node:path')
    const require = createRequire(import.meta.url)
    const pkg = require.resolve('pdfjs-dist/package.json')
    cMapUrl = `${dirname(pkg).replace(/\\/g, '/')}/cmaps/`
  } catch {
    // cmaps unavailable — extraction still works for non-CID fonts
  }
  const loadingTask = pdfjs.getDocument({
    data: Uint8Array.from(bytes),
    disableWorker: true,
    isEvalSupported: false,
    useSystemFonts: true,
    ...(cMapUrl !== undefined ? { cMapUrl, cMapPacked: true } : {}),
  })
  const abort = () => { void loadingTask.destroy().catch(() => {}) }
  signal?.addEventListener('abort', abort, { once: true })
  try {
    signal?.throwIfAborted()
    const doc = await loadingTask.promise as { numPages: number; getPage(n: number): Promise<unknown> }
    const pages: string[] = Array(doc.numPages).fill('')
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      signal?.throwIfAborted()
      const page = await doc.getPage(pageNumber) as {
        getTextContent(): Promise<{ items?: Array<{ str?: string; transform?: number[] }> }>
      }
      const content = await page.getTextContent()
      const items = (content.items ?? [])
        .map(item => ({
          str: item.str ?? '',
          x: item.transform?.[4] ?? 0,
          y: item.transform?.[5] ?? 0,
          height: Math.abs(item.transform?.[3] ?? 0) || 10,
        }))
        .filter(item => item.str.length > 0)
      if (items.length === 0) continue
      const heights = items.map(item => item.height).sort((a, b) => a - b)
      const tolerance = (heights[Math.floor(heights.length / 2)] ?? 10) * 0.6
      // Cluster glyphs into y-bands; within a band sort by x and join.
      const bands = new Map<number, Array<{ x: number; str: string }>>()
      for (const item of items) {
        const band = Math.round(item.y / tolerance)
        const list = bands.get(band) ?? []
        list.push({ x: item.x, str: item.str })
        bands.set(band, list)
      }
      const lines = [...bands.entries()]
        .sort((a, b) => b[0] - a[0])
        .map(([, list]) => list.sort((a, b) => a.x - b.x).map(entry => entry.str).join(''))
        .filter(line => line.trim().length > 0)
      if (lines.length > 0) pages[pageNumber - 1] = lines.join('\n')
    }
    return pages
  } finally {
    signal?.removeEventListener('abort', abort)
    await loadingTask.destroy().catch(() => {})
  }
}

function markNativePages(pages: readonly string[]): string {
  const token = createPageToken()
  return pages.map((text, i) => text.trim() ? `${pageMarker(i + 1, token)}\n${text.trim()}` : '').filter(Boolean).join('\n\n')
}

/** OCR fallback shared by the empty-text and corrupt-text-layer paths. */
async function ocrFallback(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  const { isOcrReady, ocrPdfText } = await import('./ocr.js')
  if (!isOcrReady()) return ''
  signal?.throwIfAborted()
  return await ocrPdfText(bytes, signal)
}

async function parsePdf(buffer: Uint8Array, signal?: AbortSignal): Promise<string> {
  // Preserve page identity across native extraction and OCR recovery.
  let primaryError: Error | null = null
  let text = ''
  let pages: PdfParseResult['pages']
  let scannedSubset: Uint8Array | undefined
  try {
    const parsed = await parsePdfInWorker(buffer, signal)
    scannedSubset = parsed.scannedSubset
    text = parsed.text
    pages = parsed.pages
  } catch (error) {
    signal?.throwIfAborted()
    if (error instanceof Error && ['TimeoutError', 'AbortError'].includes(error.name)) throw error
    primaryError = error instanceof Error ? error : new Error(String(error))
  }
  signal?.throwIfAborted()
  // Both native layout paths must account for scanned inserts. Recover
  // failed extractions before reassembling glyphs or accepting native text.
  // Aggregate parsers cannot prove page coverage. If both page readers
  // rejected a multi-page document, require a complete OCR recovery.
  if (primaryError) {
    const count = await (await import('./citation-pdf.js')).pdfPageCount(buffer).catch(() => 0)
    if (!count) throw new Error(`PDF parsing failed: ${primaryError.message}`)
    if (count > 1) {
      const recovered = await ocrFallback(buffer, signal)
      if (!recovered) throw ocrError('ocr_incomplete', 'Cannot verify all PDF pages')
      return recovered
    }
  }
  if (pages?.some(page => page.scan)) {
    const { isOcrReady, ocrPdfText } = await import('./ocr.js')
    signal?.throwIfAborted()
    if (!isOcrReady()) throw ocrError('ocr_incomplete', 'PDF contains pages with no extractable text. Install OCR or use MinerU.')
    return ocrPdfText(buffer, signal, pages, scannedSubset)
  }
  if (text.trim().length > 0) {
    const native = () => pages?.length ? markNativePages(pages.map(page => page.text)) : text
    if (averageLineLength(text) >= 5 || !text.trim().includes('\n')) return native()
    let reassembled: string[] = []
    try {
      reassembled = await extractTextWithLayout(buffer, signal)
    } catch {
      signal?.throwIfAborted()
    }
    if (averageLineLength(reassembled.join('\n')) >= 12 && (!pages || pages.length === reassembled.length)) {
      return markNativePages(reassembled.map((body, i) => body.trim() || pages?.[i]?.text || ''))
    }
    let recognized = ''
    try {
      recognized = await ocrFallback(buffer, signal)
    } catch (error) {
      signal?.throwIfAborted()
      if (['ocr_incomplete', 'ocr_gpu_busy', 'ocr_busy'].includes((error as { code?: string })?.code ?? '')) throw error
      // continue to anydoc
    }
    if (recognized.trim().length > 0) return recognized
    if (pages && pages.length > 1) return native()
    // anydoc as the last resort before the fragmented original.
    try {
      signal?.throwIfAborted()
      const anydoc = await loadAnydoc()
      const markdown = (await anydoc.toMarkdownBytes(Buffer.from(buffer))).trim()
      if (markdown.length > 0) return markdown
    } catch {
      // fallback failed — report the primary engine's error below
    }
    return native()
  }
  signal?.throwIfAborted()
  try {
    const anydoc = await loadAnydoc()
    const markdown = (await anydoc.toMarkdownBytes(Buffer.from(buffer))).trim()
    if (markdown.length > 0) return markdown
  } catch {
    // fallback failed — report the primary engine's error below
  }
  // Last resort for scanned PDFs (Cherry's local-document posture): when the
  // local OCR models are downloaded, recognize the full-page renders. Without
  // the models the original error stands, pointing at the settings panel.
  let ocrReady = false
  let ocrFailure: Error | undefined
  try {
    const { isOcrReady, ocrPdfText } = await import('./ocr.js')
    ocrReady = isOcrReady()
    signal?.throwIfAborted()
    if (ocrReady) {
      const recognized = await ocrPdfText(buffer, signal)
      if (recognized.trim().length > 0) return recognized
    }
  } catch (error) {
    signal?.throwIfAborted()
    // The models ARE downloaded (isOcrReady() was true), so this is an engine
    // failure — telling the user to download models they already have sends them
    // in the wrong direction (issue #17).
    ocrFailure = error instanceof Error ? error : new Error(String(error))
    console.warn(`[dsh-knowledge] OCR failed for a scanned PDF: ${ocrFailure.message}`)
  }
  if (ocrFailure !== undefined) {
    const message = primaryError !== null
      ? `PDF parsing failed: ${primaryError.message} (OCR fallback also failed: ${ocrFailure.message})`
      : `PDF contains no extractable text and OCR failed: ${ocrFailure.message}`
    throw Object.assign(new Error(message), { code: (ocrFailure as { code?: string }).code ?? 'ocr_failed' })
  }
  if (primaryError !== null) {
    throw new Error(`PDF parsing failed: ${primaryError.message}`)
  }
  throw new Error(
    ocrReady
      ? 'PDF contains no extractable text (it may be scanned)'
      : 'PDF contains no extractable text (it may be scanned) — install OvisOCR3 in the Knowledge settings to recognize scans',
  )
}

async function parseDocx(buffer: Uint8Array, signal?: AbortSignal): Promise<string> {
  try {
    // DOCX is a ZIP container; inflate every entry through the guarded reader
    // before mammoth touches the archive, so a forged central directory cannot
    // slip a huge entry past the declared-size check.
    const archive = await loadZip(buffer)
    signal?.throwIfAborted()
    for (const name of Object.keys(archive.files)) {
      signal?.throwIfAborted()
      const entry = archive.files[name]
      if (entry !== undefined && entry.dir !== true) await entry.bytes!()
    }
    const mammoth = await loadMammoth()
    signal?.throwIfAborted()
    const result = await mammoth.extractRawText({ buffer: Buffer.from(buffer) })
    signal?.throwIfAborted()
    const text = result?.value ?? ''
    if (text.trim().length === 0) throw new Error('DOCX contains no extractable text')
    return text
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error(`DOCX parsing failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function parseDoc(buffer: Uint8Array, signal?: AbortSignal): Promise<string> {
  try {
    const WordExtractor = await loadWordExtractor()
    signal?.throwIfAborted()
    const extractor = new WordExtractor()
    const doc = await extractor.extract(Buffer.from(buffer))
    signal?.throwIfAborted()
    const text = doc.getBody() ?? ''
    if (text.trim().length === 0) throw new Error('DOC contains no extractable text')
    return text
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error(`DOC parsing failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/** Legacy OLE office formats (.ppt / .xls) via @firecrawl/anydoc → Markdown. */
async function parseLegacyOffice(buffer: Uint8Array, format: string, signal?: AbortSignal): Promise<string> {
  try {
    const anydoc = await loadAnydoc()
    signal?.throwIfAborted()
    const markdown = await anydoc.toMarkdownBytes(buffer, format)
    signal?.throwIfAborted()
    const text = markdown.trim()
    if (text.length === 0) throw new Error('document contains no extractable content')
    return text
  } catch (error) {
    signal?.throwIfAborted()
    throw new Error(`document parsing failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function parsePptx(buffer: Uint8Array, signal?: AbortSignal): Promise<string> {
  const zip = await loadZip(buffer)
  signal?.throwIfAborted()
  const slides: string[] = []
  for (const name of Object.keys(zip.files).sort()) {
    signal?.throwIfAborted()
    if (!/^ppt\/slides\/slide\d+\.xml$/.test(name)) continue
    const xml = await zip.files[name].async('string')
    signal?.throwIfAborted()
    slides.push(stripXmlText(xml, 'a:t'))
  }
  if (slides.length === 0) throw new Error('PPTX contains no extractable slides')
  return slides.join('\n\n')
}

async function parseXlsx(buffer: Uint8Array, signal?: AbortSignal): Promise<string> {
  const zip = await loadZip(buffer)
  signal?.throwIfAborted()
  const shared = zip.files['xl/sharedStrings.xml']
  const sharedStrings: string[] = []
  if (shared !== undefined) {
    const xml = await shared.async('string')
    signal?.throwIfAborted()
    // One entry per <si> — a rich-text shared string with multiple runs
    // (<r><t>…</t></r>×N) must join into ONE string, not N entries, or every
    // later index would be off by the run count.
    for (const si of xml.matchAll(/<si>([\s\S]*?)<\/si>/g)) {
      const inner = si[1] ?? ''
      const text = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => decodeEntities(m[1] ?? '')).join('')
      sharedStrings.push(text)
    }
  }
  const lines: string[] = []
  for (const name of Object.keys(zip.files).sort()) {
    signal?.throwIfAborted()
    if (!/^xl\/worksheets\/sheet\d+\.xml$/.test(name)) continue
    const xml = await zip.files[name].async('string')
    signal?.throwIfAborted()
    const rows = xml.split(/<row\b/)
    for (const row of rows) {
      const cells: string[] = []
      for (const cell of row.matchAll(/<c\b[^>]*>([\s\S]*?)<\/c>/g)) {
        const tag = cell[0] ?? ''
        const type = /<c\b[^>]*\bt="([^"]*)"/.exec(tag)?.[1]
        const content = cell[1] ?? ''
        const inline = /<is>([\s\S]*?)<\/is>/.exec(content)
        if (inline !== null) {
          const text = [...(inline[1] ?? '').matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map(m => decodeEntities(m[1] ?? '')).join('')
          cells.push(text)
          continue
        }
        const ref = /<v>([\s\S]*?)<\/v>/.exec(content)
        const raw = ref?.[1] ?? ''
        if (type === 's') {
          // Shared-string reference: the <v> is an INDEX, and only for t="s".
          const sharedIdx = Number(raw)
          if (Number.isInteger(sharedIdx) && sharedIdx >= 0 && sharedIdx < sharedStrings.length) {
            cells.push(sharedStrings[sharedIdx])
          }
        } else if (type === 'b') {
          cells.push(raw === '1' ? '1' : '0')
        } else if (raw.trim().length > 0) {
          // Numbers, dates, formula results etc.: <v> is the literal value.
          cells.push(decodeEntities(raw))
        }
      }
      if (cells.some(cell => cell.trim().length > 0)) lines.push(cells.join('\t'))
    }
  }
  if (lines.length === 0) throw new Error('XLSX contains no extractable cells')
  return lines.join('\n')
}

async function parseEpub(buffer: Uint8Array, signal?: AbortSignal): Promise<string> {
  const zip = await loadZip(buffer)
  signal?.throwIfAborted()
  const pages: string[] = []
  for (const name of Object.keys(zip.files).sort()) {
    signal?.throwIfAborted()
    if (!/\.(xhtml|html|htm)$/.test(name)) continue
    if (/nav|toc|cover/i.test(name)) continue
    const html = await zip.files[name].async('string')
    signal?.throwIfAborted()
    const text = await extractHtmlToMarkdown(html)
    signal?.throwIfAborted()
    if (text.trim().length > 0) pages.push(text)
  }
  if (pages.length === 0) throw new Error('EPUB contains no extractable pages')
  return pages.join('\n\n')
}

/** Extract the text nodes of one XML tag name, in document order. */
function stripXmlText(xml: string, tag: string): string {
  const parts: string[] = []
  const pattern = new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, 'g')
  for (const match of xml.matchAll(pattern)) {
    if (match[1] !== undefined) parts.push(decodeEntities(match[1]))
  }
  return parts.join('')
}

// ── lazy loaders ─────────────────────────────────────────────────────────────

// ── pdf-parse worker client ──────────────────────────────────────────────────
// pdf-parse v1 leaks an unhandled rejection on documents that fail to load (see
// pdf-parse-worker.ts). Its own thread keeps that stray rejection out of the
// host process on every Node version, and gives each call a hard timeout so a
// wedged parse cannot pin an import forever.

/** Per-request ceiling; a PDF the engine cannot finish must not block an import. */
const PDF_PARSE_WORKER_TIMEOUT_MS = 120_000

interface PdfParseResult {
  text: string
  pages?: Array<{ text: string; scan: boolean }>
  scannedSubset?: Uint8Array
}

interface PdfTask {
  startTimer: () => void
  id: number
  bytes: Uint8Array
  finish: (error?: Error, value?: PdfParseResult) => void
}
interface PdfSlot { worker: Worker; current?: PdfTask }

// One owner per thread. A timeout, cancellation or parser crash can retire
// that thread without invalidating another document's result.
const pdfSlots = new Set<PdfSlot>()
const pdfWaiting = new Set<PdfTask>()
const retiringPdfs = new Set<Promise<number>>()
let pdfParseRequestSeq = 0

function retirePdf(slot: PdfSlot, error: Error): void {
  if (!pdfSlots.delete(slot)) return
  const stopped = slot.worker.terminate()
  retiringPdfs.add(stopped)
  const clear = () => { retiringPdfs.delete(stopped); dispatchPdfs() }
  void stopped.then(clear, clear)
  slot.current?.finish(error)
}

export async function disposePdfParseWorker(): Promise<void> {
  const error = new DOMException('PDF parser disposed', 'AbortError')
  for (const task of pdfWaiting) task.finish(error)
  for (const slot of pdfSlots) retirePdf(slot, error)
  await Promise.all([...retiringPdfs])
}

function createPdfSlot(): PdfSlot {
  const worker = new Worker(fileURLToPath(new URL('./pdf-parse-worker.mjs', import.meta.url)))
  const slot: PdfSlot = { worker }
  pdfSlots.add(slot)
  worker.on('message', (message: PdfParseResult & { id?: number; ok?: boolean; error?: string }) => {
    const task = slot.current
    if (!task || message.id !== task.id) return
    slot.current = undefined
    worker.unref()
    if (message.ok) task.finish(undefined, message)
    else task.finish(new Error(message.error ?? 'PDF parser failed'))
    dispatchPdfs()
  })
  worker.on('error', error => retirePdf(slot, error instanceof Error ? error : new Error(String(error))))
  worker.on('exit', () => retirePdf(slot, new Error('PDF worker exited')))
  return slot
}

function dispatchPdfs(): void {
  for (const task of pdfWaiting) {
    let slot = [...pdfSlots].find(entry => !entry.current)
    if (!slot && pdfSlots.size + retiringPdfs.size >= 2) return
    pdfWaiting.delete(task)
    try {
      slot ??= createPdfSlot()
      slot.current = task
      task.startTimer()
      slot.worker.ref()
      const data = Uint8Array.from(task.bytes)
      slot.worker.postMessage({ id: task.id, data }, [data.buffer])
    } catch (error) {
      const reason = error instanceof Error ? error : new Error(String(error))
      if (slot) retirePdf(slot, reason)
      else task.finish(reason)
    }
  }
}

async function parsePdfInWorker(bytes: Uint8Array, signal?: AbortSignal): Promise<PdfParseResult> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const cancel = (error: Error) => {
      const slot = [...pdfSlots].find(entry => entry.current === task)
      if (slot) retirePdf(slot, error)
      else task.finish(error)
    }
    const abort = () => cancel(signal?.reason ?? new DOMException('PDF cancelled', 'AbortError'))
    let timer: ReturnType<typeof setTimeout> | undefined
    const task: PdfTask = {
      startTimer() { timer = setTimeout(() => cancel(new DOMException('PDF parsing timed out', 'TimeoutError')), PDF_PARSE_WORKER_TIMEOUT_MS) },
      id: ++pdfParseRequestSeq, bytes,
      finish(error, result) {
        pdfWaiting.delete(task)
        signal?.removeEventListener('abort', abort)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve(result!)
      },
    }
    pdfWaiting.add(task)
    signal?.addEventListener('abort', abort, { once: true })
    dispatchPdfs()
  })
}

async function loadMammoth(): Promise<{ extractRawText(input: { buffer: Buffer }): Promise<{ value?: string }> }> {
  const mod = await import('mammoth')
  return (mod.default ?? mod) as { extractRawText(input: { buffer: Buffer }): Promise<{ value?: string }> }
}

async function loadWordExtractor(): Promise<new () => { extract(input: Buffer): Promise<{ getBody(): string }> }> {
  const mod = await import('word-extractor')
  return (mod.default ?? mod) as new () => { extract(input: Buffer): Promise<{ getBody(): string }> }
}

async function loadAnydoc(): Promise<{ toMarkdownBytes(bytes: Uint8Array, format?: string): Promise<string> }> {
  const mod = await import('@firecrawl/anydoc')
  return mod as unknown as { toMarkdownBytes(bytes: Uint8Array, format?: string): Promise<string> }
}

interface ZipEntry {
  readonly dir?: boolean
  async(type: 'string'): Promise<string>
  bytes?(): Promise<Uint8Array>
  nodeStream?(type: 'nodebuffer'): AsyncIterable<Buffer | string> & { destroy?(): void }
}

interface ZipHandle {
  files: Record<string, ZipEntry>
}

/** Cap on actual inflated bytes from an office/EPUB archive (zip-bomb guard). */
const MAX_ARCHIVE_UNCOMPRESSED_BYTES = 64 * 1024 * 1024
/** A single entry must not inflate past the archive cap. */
const MAX_ZIP_ENTRY_BYTES = 64 * 1024 * 1024
const MAX_ZIP_ENTRIES = 10_000

interface ZipEntrySource {
  async(type: 'string' | 'uint8array'): Promise<string | Uint8Array>
  nodeStream?(type: 'nodebuffer'): AsyncIterable<Buffer | string> & { destroy?(): void }
}

interface ZipBudget { used: number }

async function inflateZipEntry(
  entry: ZipEntrySource,
  type: 'string' | 'uint8array',
  budget: ZipBudget = { used: 0 },
): Promise<string | Uint8Array> {
  const stream = entry.nodeStream?.('nodebuffer')
  if (stream === undefined) {
    // Without a stream the loader has already inflated the entry in memory, so
    // a declared-size check cannot stop a zip bomb. Refuse rather than call an
    // unbounded async().
    throw new Error('archive entry cannot be safely unpacked: the loader exposes no stream')
  }
  const chunks: Buffer[] = []
  let total = 0
  const collect = (piece: Buffer | string): void => {
    total += typeof piece === 'string' ? Buffer.byteLength(piece) : piece.byteLength
    budget.used += typeof piece === 'string' ? Buffer.byteLength(piece) : piece.byteLength
    if (total > MAX_ZIP_ENTRY_BYTES || budget.used > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
      throw new Error(`archive entry too large to unpack (over ${Math.round(MAX_ZIP_ENTRY_BYTES / 1024 / 1024)} MB)`)
    }
    chunks.push(typeof piece === 'string' ? Buffer.from(piece) : piece)
  }
  if (typeof (stream as { [Symbol.asyncIterator]?: unknown })[Symbol.asyncIterator] === 'function') {
    try {
      for await (const piece of stream as AsyncIterable<Buffer | string>) collect(piece)
    } catch (error) {
      stream.destroy?.()
      throw error instanceof Error ? error : new Error(String(error))
    }
  } else {
    // JSZip's NodejsStreamOutputAdapter exposes an EventEmitter instead of an
    // async iterator in some Node builds. A throwing data listener would escape
    // the promise and crash the host, so record the failure and destroy the
    // stream instead.
    const emitter = stream as unknown as {
      on(event: 'data', listener: (piece: Buffer | string) => void): unknown
      once(event: 'end' | 'error' | 'close', listener: (...args: never[]) => void): unknown
      removeListener?(event: string, listener: (...args: never[]) => void): unknown
      destroy?(): void
    }
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let ended = false
      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        emitter.destroy?.()
        reject(error)
      }
      const finish = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      emitter.on('data', piece => {
        if (settled) return
        try { collect(piece) } catch (error) { fail(error instanceof Error ? error : new Error(String(error))) }
      })
      emitter.once('end', () => { ended = true; finish() })
      emitter.once('error', ((error: unknown) => fail(error instanceof Error ? error : new Error(String(error)))) as never)
      emitter.once('close', () => {
        if (!ended) fail(new Error('archive entry stream closed before it ended'))
      })
    })
  }
  const buffer = Buffer.concat(chunks)
  return type === 'string' ? buffer.toString('utf8') : new Uint8Array(buffer)
}

/** Read one archive entry as text through the same actual-byte cap. */
export async function readZipEntryText(entry: { async(type: 'string'): Promise<string>; nodeStream?(type: 'nodebuffer'): AsyncIterable<Buffer | string> & { destroy?(): void } }): Promise<string> {
  const source: ZipEntrySource = {
    async: async type => (entry.async as unknown as (typeName: 'string' | 'uint8array') => Promise<string | Uint8Array>)(type),
    ...(entry.nodeStream !== undefined ? { nodeStream: (type: 'nodebuffer') => entry.nodeStream!(type) } : {}),
  }
  return (await inflateZipEntry(source, 'string')) as string
}

async function loadZip(buffer: Uint8Array): Promise<ZipHandle> {
  const mod = await import('jszip')
  const JSZip = (mod.default ?? mod) as unknown as new () => { loadAsync(data: Uint8Array): Promise<ZipHandle> }
  let zip: ZipHandle
  try {
    zip = await new JSZip().loadAsync(buffer)
  } catch (error) {
    throw new Error(`archive parsing failed: ${error instanceof Error ? error.message : String(error)}`)
  }
  const entries = Object.values(zip.files).filter(entry => entry.dir !== true)
  if (entries.length > MAX_ZIP_ENTRIES) {
    throw new Error(`archive has too many entries (${entries.length})`)
  }
  // Declared sizes are only a cheap first check; a forged central directory can
  // understate them. Every entry's async() now streams through the actual-byte
  // budget, so a forged archive cannot inflate past the cap.
  const declared = entries.reduce((sum, entry) => {
    const size = (entry as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize
    return sum + (typeof size === 'number' && Number.isFinite(size) ? size : 0)
  }, 0)
  if (declared > MAX_ARCHIVE_UNCOMPRESSED_BYTES) {
    throw new Error(`archive too large to unpack (${Math.round(declared / 1024 / 1024)} MB declared)`)
  }
  const budget: ZipBudget = { used: 0 }
  for (const entry of entries) {
    // Preserve the prototype methods: spreading a JSZip entry drops async and
    // nodeStream, which made the streaming path unreachable.
    const source: ZipEntrySource = {
      async: async type => (entry.async as unknown as (typeName: 'string' | 'uint8array') => Promise<string | Uint8Array>)(type),
      ...(entry.nodeStream !== undefined ? { nodeStream: (type: 'nodebuffer') => entry.nodeStream!(type) } : {}),
    }
    entry.async = async () => (await inflateZipEntry(source, 'string', budget)) as string
    entry.bytes = async () => (await inflateZipEntry(source, 'uint8array', budget)) as Uint8Array
  }
  return zip
}
