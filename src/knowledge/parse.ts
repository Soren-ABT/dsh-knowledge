/**
 * Document parsing. Text-like formats decode directly; HTML is stripped to
 * text; PDF and DOCX use optional parsers; PPTX / XLSX / EPUB are extracted
 * from their zip container with jszip. Every parser loads lazily so a missing
 * dependency degrades to a clear error instead of breaking plugin load.
 * @module dsh-knowledge/knowledge/parse
 */

import { parseHtml } from './html-dom.js'
import { epubOrder, officeOrder, presentationText, sharedCellStrings, worksheetText } from './office-reading.js'
import { parsePdfInWorker, PdfParseUnavailable, pdfParseSignal } from './pdf-parse-client.js'
import { decodeMarkup, decodeText } from './text-encoding.js'
export { disposePdfParseWorker } from './pdf-parse-client.js'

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

const acceptedExtensions = new Set<string>(SUPPORTED_DOCUMENT_EXTENSIONS)

/** Uploads, directory discovery and byte estimates must accept the same names. */
export function supportsDocument(fileName: string): boolean {
  return acceptedExtensions.has(extensionOf(fileName))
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

const SAFE_MEDIA_TYPE_RE = /^[a-z0-9!#$&^_.+-]{1,64}\/[a-z0-9!#$&^_.+-]{1,128}(?:[ \t]*;[ \t]*[a-z0-9!#$&^_.+-]{1,64}=(?:[a-z0-9!#$&^_.+-]{1,128}|"[\t\x20\x21\x23-\x5b\x5d-\x7e]{0,128}"))*$/i

/** Strict RFC 9110 media-type syntax check (OWS is SP/HTAB only; rejects CR/LF/NUL/Unicode whitespace). */
export function isValidMimeType(value: string): boolean {
  if (/[\x00-\x08\x0a-\x1f\x7f\u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/.test(value)) return false
  const trimmed = value.replace(/^[ \t]+|[ \t]+$/g, '')
  return trimmed.length > 0 && trimmed.length <= 255 && SAFE_MEDIA_TYPE_RE.test(trimmed)
}

/** Keep a specific declared type. Browsers also send octet-stream for files whose type they cannot determine. */
export function mimeTypeForFileName(fileName: string, declared?: string): string | undefined {
  const trimmed = typeof declared === 'string' ? declared.trim() : undefined
  const valid = trimmed !== undefined && isValidMimeType(trimmed)
  const type = valid ? trimmed.split(';', 1)[0]!.trim().toLowerCase() : undefined
  if (valid && type && type !== 'application/octet-stream') return trimmed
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
  if (mimeType === 'application/pdf' || ext === 'pdf') return parsePdf(buffer, pdfParseSignal(signal))
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' || ext === 'docx') {
    return parseDocx(buffer, signal)
  }
  if (ext === 'html' || ext === 'htm') {
    return extractHtmlToMarkdown(decodeMarkup(Buffer.from(buffer.buffer, buffer.byteOffset, buffer.byteLength), true, mimeType))
  }
  if (ext === 'pptx') return parsePptx(buffer, signal)
  if (ext === 'xlsx') return parseXlsx(buffer, signal)
  if (ext === 'epub') return parseEpub(buffer, signal)
  if (ext === 'doc') return parseDoc(buffer, signal)
  if (ext === 'ppt') return parseLegacyOffice(buffer, 'ppt', signal)
  if (ext === 'xls') return parseLegacyOffice(buffer, 'xlsx', signal)
  // txt / md / csv / json / log / code and anything else text-like
  return decodeText(buffer, mimeType)
}

function htmlBody(html: string) {
  const doc = parseHtml(html)
  const title = doc.head?.querySelector('title')?.textContent?.trim() ?? ''
  const body = doc.body ?? doc.documentElement
  for (const node of Array.from(body.querySelectorAll('title,script,style,noscript,nav,footer,aside,form,iframe,svg,canvas,template'))) {
    node.parentNode?.replaceChild(doc.createTextNode(' '), node)
  }
  return { title, body }
}

function plainBody(body: Element): string {
  const blocks = new Set(['p', 'div', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'tr', 'section', 'article', 'blockquote', 'br', 'hr', 'pre'])
  const parts: string[] = []
  const stack: Array<Node | string> = [body]
  while (stack.length) {
    const node = stack.pop()!
    if (typeof node === 'string') { parts.push(node); continue }
    if (node.nodeType === 3) { parts.push(node.nodeValue ?? ''); continue }
    if (node.nodeType !== 1) continue
    const separator = blocks.has((node as Element).localName) ? '\n' : ' '
    parts.push(separator)
    stack.push(separator)
    for (let child = node.lastChild; child; child = child.previousSibling) stack.push(child)
  }
  return parts.join('').split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).join('\n')
}

/** Strip an HTML document down to its title and body text. */
export function extractFromHtml(html: string): { title: string; text: string } {
  const { title, body } = htmlBody(html)
  return { title, text: plainBody(body) }
}

// ── HTML → Markdown (structure-preserving) ───────────────────────────────────

let turndownCtor: unknown = null

async function loadTurndown(): Promise<new (options?: Record<string, unknown>) => {
  turndown(input: string | Element): string
  addRule(name: string, rule: { filter: string; replacement(content: string, table: Element): string }): void
}> {
  if (turndownCtor === null) {
    const mod = await import('turndown')
    turndownCtor = mod.default ?? mod
  }
  return turndownCtor as new (options?: Record<string, unknown>) => {
    turndown(input: string | Element): string
    addRule(name: string, rule: { filter: string; replacement(content: string, table: Element): string }): void
  }
}

/**
 * HTML → Markdown via inert DOM + turndown (headings/lists/links/code
 * blocks/tables survive, so the heading-aware chunker works). Page chrome
 * (nav/footer/aside/form/iframe/svg) is removed from the inert DOM first.
 * Falls back to plain DOM text when turndown is unavailable or yields nothing.
 */
export async function extractHtmlToMarkdown(html: string): Promise<string> {
  return (await extractHtmlDocument(html)).text
}

/** Full HTML document extraction: title + structure-preserving Markdown body. */
export async function extractHtmlDocument(html: string): Promise<{ title: string; text: string }> {
  const { title, body } = htmlBody(html)
  try {
    const Turndown = await loadTurndown()
    const converter = new Turndown({
      headingStyle: 'atx',
      codeBlockStyle: 'fenced',
      bulletListMarker: '-',
      emDelimiter: '*',
    })
    // Turndown flattens table cells by default. Reuse the structured
    // document projection so captions, column spans and values stay aligned.
    if (body.querySelector('table')) {
      const { tableText } = await import('./parsed-document.js')
      converter.addRule('knowledgeTable', {
        filter: 'table',
        replacement(content: string, table: Element) {
          if (table.querySelector('table')) return content
          const caption = table.querySelector('caption')?.textContent?.trim()
          try {
            const grid = tableText(table.outerHTML)
            if (!grid.startsWith('| ')) return content
            return '\n\n' + (caption ? caption + '\n\n' : '') + grid + '\n\n'
          } catch { return content }
        },
      })
    }
    const text = converter.turndown(body).replace(/\n{3,}/g, '\n\n').trim()
    if (text) return { title, text }
  } catch { /* Preserve readable body text if Markdown conversion fails. */ }
  return { title, text: plainBody(body) }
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
async function extractTextWithLayout(bytes: Uint8Array): Promise<string> {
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
  try {
    const doc = await loadingTask.promise as { numPages: number; getPage(n: number): Promise<unknown> }
    const pages: string[] = []
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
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
        .sort((a, b) => a[0] - b[0])
        .map(([, list]) => list.sort((a, b) => a.x - b.x).map(entry => entry.str).join(''))
        .filter(line => line.trim().length > 0)
      if (lines.length > 0) pages.push(lines.join('\n'))
    }
    return pages.join('\n\n')
  } finally {
    await loadingTask.destroy().catch(() => {})
  }
}

/** OCR fallback shared by the empty-text and corrupt-text-layer paths. */
async function ocrFallback(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted()
  const { isOcrReady, ocrPdfText } = await import('./ocr.js')
  if (!isOcrReady()) return ''
  return await ocrPdfText(bytes, signal)
}

async function parsePdf(buffer: Uint8Array, signal: AbortSignal): Promise<string> {
  // Primary engine: pdf-parse (pdf.js). On failure or an empty extraction,
  // fall back to @firecrawl/anydoc (Cherry's AnydocReader fallback posture):
  // anydoc detects the format by content signature and returns structured
  // Markdown, so an unusual/corrupt-ish PDF that pdf.js rejects can still be
  // indexed. Only when both engines fail does the import fail.
  let primaryError: Error | null = null
  let text = ''
  try {
    text = await parsePdfInWorker(buffer, signal)
  } catch (error) {
    if (error instanceof PdfParseUnavailable) throw error
    primaryError = error instanceof Error ? error : new Error(String(error))
  }
  signal?.throwIfAborted()
  if (text.trim().length > 0) {
    // A text layer exists — decide whether it is usable:
    // - healthy lines (avg ≥ 5 chars): keep it;
    // - per-glyph math layout: reassemble true lines from glyph coordinates;
    // - corrupt encoding (reassembly still yields junk): render + OCR.
    const avgLine = averageLineLength(text)
    if (avgLine >= 5) return text
    let reassembled = ''
    try {
      reassembled = await extractTextWithLayout(buffer)
    } catch {
      // reassembly unavailable — fall through to OCR
    }
    signal.throwIfAborted()
    if (averageLineLength(reassembled) >= 12 && reassembled.trim().length > 0) return reassembled
    const recognized = await ocrFallback(buffer, signal)
    signal.throwIfAborted()
    if (recognized.trim().length > 0) return recognized
    // anydoc as the last resort before the fragmented original.
    try {
      const anydoc = await loadAnydoc()
      signal.throwIfAborted()
      const markdown = (await anydoc.toMarkdownBytes(Buffer.from(buffer))).trim()
      signal.throwIfAborted()
      if (markdown.length > 0) return markdown
    } catch {
      signal.throwIfAborted()
      // fallback failed — report the primary engine's error below
    }
    return text
  }
  try {
    const anydoc = await loadAnydoc()
    signal.throwIfAborted()
    const markdown = (await anydoc.toMarkdownBytes(Buffer.from(buffer))).trim()
    signal.throwIfAborted()
    if (markdown.length > 0) return markdown
  } catch {
    signal.throwIfAborted()
    // fallback failed — report the primary engine's error below
  }
  // Last resort for scanned PDFs (Cherry's local-document posture): when the
  // local OCR models are downloaded, recognize the full-page renders. Without
  // the models the original error stands, pointing at the settings panel.
  let ocrReady = false
  let ocrFailure: Error | undefined
  try {
    signal?.throwIfAborted()
    const { isOcrReady, ocrPdfText } = await import('./ocr.js')
    ocrReady = isOcrReady()
    if (ocrReady) {
      const recognized = await ocrPdfText(buffer, signal)
      signal.throwIfAborted()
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
    throw Object.assign(new Error(`PDF contains no extractable text and OCR failed: ${ocrFailure.message}`),
      { code: (ocrFailure as { code?: string }).code ?? 'ocr_failed' })
  }
  if (primaryError !== null) {
    throw new Error(`PDF parsing failed: ${primaryError.message}`)
  }
  throw new Error(
    ocrReady
      ? 'PDF contains no extractable text (it may be scanned)'
      : 'PDF contains no extractable text (it may be scanned) — download the local OCR models in Settings → Local Models to auto-recognize scans',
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
  for (const name of await officeOrder(zip, true)) {
    signal?.throwIfAborted()
    const xml = await zip.files[name].async('string')
    signal?.throwIfAborted()
    slides.push(presentationText(xml))
  }
  if (slides.length === 0) throw new Error('PPTX contains no extractable slides')
  return slides.join('\n\n')
}

async function parseXlsx(buffer: Uint8Array, signal?: AbortSignal): Promise<string> {
  const zip = await loadZip(buffer)
  signal?.throwIfAborted()
  let sharedPath: string | undefined
  const order = await officeOrder(zip, false, path => {
    if (sharedPath && sharedPath !== path) throw new Error('Spreadsheet has conflicting shared-string parts')
    sharedPath = path
  })
  const shared = zip.files[sharedPath ?? 'xl/sharedStrings.xml']
  const strings = shared ? sharedCellStrings(await shared.async('string')) : []
  const sheets: string[] = []
  let remaining = MAX_ARCHIVE_UNCOMPRESSED_BYTES
  for (const name of order) {
    signal?.throwIfAborted()
    if (sheets.length) remaining -= 2
    if (remaining < 0) throw new Error('Spreadsheet exceeds the text limit')
    const text = worksheetText(await zip.files[name]!.async('string'), strings, remaining)
    remaining -= text.length
    sheets.push(text)
  }
  if (!sheets.some(text => text.trim())) throw new Error('XLSX contains no extractable cells')
  return sheets.join('\n\n')
}

async function parseEpub(buffer: Uint8Array, signal?: AbortSignal): Promise<string> {
  const zip = await loadZip(buffer)
  signal?.throwIfAborted()
  const pages: string[] = []
  for (const name of await epubOrder(zip)) {
    signal?.throwIfAborted()
    const html = await zip.files[name].async('string')
    signal?.throwIfAborted()
    const text = await extractHtmlToMarkdown(html)
    signal?.throwIfAborted()
    if (text.trim().length > 0) pages.push(text)
  }
  if (pages.length === 0) throw new Error('EPUB contains no extractable pages')
  return pages.join('\n\n')
}

// ── lazy loaders ─────────────────────────────────────────────────────────────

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
  readonly name: string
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
  html = false,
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
    const byteLen = typeof piece === 'string' ? Buffer.byteLength(piece) : piece.byteLength
    total += byteLen
    budget.used += byteLen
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
  return type === 'string' ? decodeMarkup(buffer, html) : buffer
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
    entry.async = async () => (await inflateZipEntry(source, 'string', budget, /\.(?:x?html?)$/i.test(entry.name))) as string
    entry.bytes = async () => (await inflateZipEntry(source, 'uint8array', budget)) as Uint8Array
  }
  return zip
}
