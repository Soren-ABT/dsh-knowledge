/**
 * Local OCR for scanned PDFs (Cherry's local-document posture). When
 * pdf-parse and anydoc both fail to extract a text layer, the PDF's pages are
 * rendered through MuPDF with a per-page raster budget and PaddleOCR
 * recognizes the full-page raster (216dpi for ordinary-sized pages).
 * Embedded rasters are extracted via pdfjs operator lists when rendering is
 * unavailable. PaddleOCR/Tesseract inference runs in a separate process so a
 * fatal native error cannot take down the host.
 * @module dsh-knowledge/knowledge/ocr
 */

import { randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { existsSync } from 'node:fs'
import { httpFetch } from './net.js'
import { readResponseBytes } from './response-body.js'
import { localModelCacheDir } from './embed.js'
import { OcrProcessClient } from './ocr-process-client.js'
import { MAX_OCR_TOTAL_MS, ocrError } from './ocr-protocol.js'
import { countPdfPages, cpuOcrPages, ocrSettings, probeCpuOcrTools, type OcrPage } from './ocr-fallback.js'
import { isOvisAvailable, ovisOcrPdfPages } from './ovis.js'
import { createPageToken, pageMarker, releasePageToken } from './page-markers.js'
import { lineBreaks } from './line-breaks.mjs'

export { extractPdfImages, normalizeRgba, rgbaToPng, prepareForOcr } from './ocr-embedded.js'
export { MAX_PAGE_RASTER_BYTES, ocrRenderScale, renderPdfPages } from './ocr-renderer.js'

export interface OcrModelStatus {
  status: 'idle' | 'downloading' | 'ready' | 'error'
  /** 0–100 aggregate download progress across languages. */
  progress: number
  message: string
}

/**
 * PaddleOCR engine (Cherry's local OCR) — PP-OCRv5 mobile: full Chinese
 * dictionary (18383 entries incl. 15k+ CJK). PP-OCRv6's ONNX repos ship a
 * symbol-only dict (no CJK), so v5 mobile is the practical Chinese-capable
 * choice; det 4.8MB + rec 16.5MB + dict ≈ 21MB total.
 *
 * Files are fetched from a Hugging Face endpoint so users outside China can
 * point the download at huggingface.co via the shared `hfEndpoint` setting
 * (default mirror: hf-mirror.com, the China-friendly HF mirror).
 */
interface OcrModelFile {
  /** Repo-relative path on the Hugging Face endpoint, e.g. `/owner/repo/resolve/main/file`. */
  repoPath: string
  fileName: string
  minBytes: number
}

export const DEFAULT_OCR_MIRROR = 'https://hf-mirror.com'

/** Join a configured HF endpoint with an OCR model's repo path (Cherry model mirror posture). */
export function buildOcrUrl(mirror: string | undefined, repoPath: string): string {
  const base = (mirror === undefined || mirror.trim() === '' ? DEFAULT_OCR_MIRROR : mirror).trim().replace(/\/+$/, '')
  return `${base}${repoPath}`
}

const PPOCR_FILES: readonly OcrModelFile[] = [
  {
    repoPath: '/PaddlePaddle/PP-OCRv5_mobile_det_onnx/resolve/main/inference.onnx',
    fileName: 'ppocrv5_det.onnx',
    minBytes: 1_000_000,
  },
  {
    repoPath: '/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/resolve/main/inference.onnx',
    fileName: 'ppocrv5_rec.onnx',
    minBytes: 1_000_000,
  },
  {
    repoPath: '/PaddlePaddle/PP-OCRv5_mobile_rec_onnx/resolve/main/inference.yml',
    fileName: 'ppocrv5_dict.txt',
    minBytes: 10_000,
  },
]

function ocrCacheDir(): string {
  return join(localModelCacheDir(), 'ocr')
}

function ppocrPath(fileName: string): string {
  return join(ocrCacheDir(), fileName)
}

/** Parse a PaddleOCR inference.yml `character_dict` block (list of `- 'x'` / `- x` lines). */
export function parseCharacterDict(yml: string): string[] {
  const lines = yml.split('\n')
  const idx = lines.findIndex(line => line.trim() === 'character_dict:')
  if (idx < 0) return []
  const chars: string[] = []
  for (let i = idx + 1; i < lines.length; i += 1) {
    // Note: no trim() on the value — the CJK full-width space (U+3000) is a
    // legitimate dictionary entry and trim() would strip it.
    const stripped = lines[i].replace(/^\s+/, '')
    if (!stripped.startsWith('- ')) break
    let value = stripped.slice(2)
    // YAML strings may be wrapped in single OR double quotes (`- '中'`,
    // `- "'"` for a literal quote character, or `- "\""`). Strip whichever
    // wrapper actually wraps the value.
    if (value.length >= 2) {
      if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1)
      else if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1)
    }
    chars.push(value)
  }
  return chars
}

// ── status / download management (settings panel) ────────────────────────────

let ocrStatus: OcrModelStatus = { status: 'idle', progress: 0, message: '' }
let ocrDownloadInFlight: { promise: Promise<OcrModelStatus>; controller: AbortController } | undefined
let stopping: Promise<void> | undefined
let removing: Promise<void> | undefined

export function getOcrModelStatus(): OcrModelStatus {
  if (ocrStatus.status !== 'idle') return ocrStatus
  if (isOvisAvailable()) return { status: 'ready', progress: 100, message: 'OvisOCR3 detected' }
  if (ocrSettings().ocrCpuFallback) {
    const tools = probeCpuOcrTools()
    if (tools.available) return { status: 'ready', progress: 100, message: 'CPU OCR ready (pdftoppm + tesseract)' }
    const missing = [!tools.pdftoppm && 'pdftoppm', !tools.tesseract && 'tesseract'].filter(Boolean).join(' and ')
    return { status: 'error', progress: 0, message: `CPU OCR enabled, but ${missing} not found in system locations or configured paths` }
  }
  return ocrStatus
}

function isPaddleOcrReady(): boolean {
  return PPOCR_FILES.every(file => existsSync(ppocrPath(file.fileName)))
}

/**
 * Whether any local OCR engine is ready (opt-in managed OvisOCR3, opt-in CPU
 * OCR fallback, or upstream PaddleOCR weights on disk).
 */
export function isOcrReady(): boolean {
  return isOvisAvailable() || ocrSettings().ocrCpuFallback || isPaddleOcrReady()
}

function setOcrStatus(status: OcrModelStatus): void {
  ocrStatus = status
}

/**
 * Download the PaddleOCR engine files with aggregate progress; idempotent per
 * file and coalesced (concurrent callers share one in-flight download —
 * Cherry's LocalModelDownloadService.inFlight). The dictionary is parsed out
 * of the recognition model's inference.yml (Cherry's dictTextFromInferenceYml).
 *
 * @param mirror - optional HF endpoint override (the `hfEndpoint` setting);
 *   defaults to the China-friendly hf-mirror.com.
 */
export async function downloadOcrModels(mirror?: string): Promise<OcrModelStatus> {
  if (stopping || removing) throw new Error('OCR is shutting down')
  if (ocrDownloadInFlight) return ocrDownloadInFlight.promise
  const controller = new AbortController()
  const { signal } = controller
  const dir = ocrCacheDir()
  const missing = PPOCR_FILES.filter(file => !existsSync(join(dir, file.fileName)))
  let done = PPOCR_FILES.length - missing.length
  const update = (status: OcrModelStatus['status'], message = '') => {
    setOcrStatus({ status, progress: Math.round(done / PPOCR_FILES.length * 100), message })
  }
  if (missing.length === 0) {
    update('ready')
    return getOcrModelStatus()
  }
  update('downloading')
  const run = async () => {
    try {
      await mkdir(dir, { recursive: true })
      for (const file of missing) {
        signal.throwIfAborted()
        await downloadModelFile(file, buildOcrUrl(mirror, file.repoPath), dir, signal)
        done++
        update('downloading')
      }
      update('ready')
      return getOcrModelStatus()
    } catch (error) {
      if (signal.aborted) update('idle')
      else update('error', error instanceof Error ? error.message : String(error))
      throw error
    }
  }
  const promise = run().finally(() => { ocrDownloadInFlight = undefined })
  ocrDownloadInFlight = { promise, controller }
  return promise
}

/**
 * Remove the OCR cache. The child process exits first so a Windows file lock
 * cannot block the unlink (Cherry terminates its OCR worker before deleting
 * weights for the same reason).
 */
export function removeOcrModels(): Promise<void> {
  const dir = ocrCacheDir()
  removing ??= disposeOcrWorker().then(async () => {
    await rm(dir, { recursive: true, force: true })
    setOcrStatus({ status: 'idle', progress: 0, message: '' })
  }).finally(() => { removing = undefined })
  return removing
}

/**
 * Download one engine file atomically (tmp + rename, Cherry's fetchToFile
 * posture). The dictionary entry (inference.yml) is parsed into its text file.
 */
async function downloadModelFile(file: OcrModelFile, url: string, dir: string, signal: AbortSignal): Promise<void> {
  const response = await httpFetch(url, { timeoutMs: 240000, signal })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`HTTP ${response.status} for ${url}`)
  }
  const limit = file.fileName.endsWith('.txt') ? 2 * 1024 * 1024 : 64 * 1024 * 1024
  const bytes = await readResponseBytes(response, limit, signal, () => new Error(`OCR download exceeds file size limit for ${file.fileName}`))
  if (bytes.length < file.minBytes) {
    throw new Error(`${url} too small (${bytes.length} bytes) — mirror error page?`)
  }
  const dest = join(dir, file.fileName)
  let output: Uint8Array | string = bytes
  if (file.fileName.endsWith('.txt')) {
    // Dictionary: the downloaded bytes are the recognition model's
    // inference.yml — parse the character_dict block out of it.
    const chars = parseCharacterDict(new TextDecoder('utf-8').decode(bytes))
    if (chars.length < 1000 || !chars.some(ch => /[\u4e00-\u9fff]/.test(ch))) {
      throw new Error(`character_dict in inference.yml looks incomplete (${chars.length} entries, no CJK)`)
    }
    // Leading blank line = CTC blank token (Cherry's dictionary format).
    output = `\n${chars.join('\n')}\n`
  }
  const temporary = `${dest}.tmp-${randomUUID()}`
  try {
    await writeFile(temporary, output, { signal })
    signal.throwIfAborted()
    await rename(temporary, dest)
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

// ── recognition pipeline ─────────────────────────────────────────────────────

const ocrProcess = new OcrProcessClient()

export function setOcrWorkerIdleTimeoutMs(ms: number): void {
  ocrProcess.setIdleTimeoutMs(ms)
}

/** Legacy function name retained for callers; waits for the OCR child to exit. */
export function disposeOcrWorker(): Promise<void> {
  if (stopping) return stopping
  const download = ocrDownloadInFlight
  download?.controller.abort(new Error('OCR download cancelled'))
  stopping = Promise.all([ocrProcess.dispose(), download?.promise.catch(() => {})])
    .then(() => {}).finally(() => { stopping = undefined })
  return stopping
}

/**
 * OCR a scanned PDF. The preferred path renders every page to a full-page
 * raster via mupdf (Cherry's pdfPageOcr) so vector-only pages — e.g. PDFs
 * whose body is drawn with subsetted fonts instead of embedded bitmaps — are
 * recognized as complete pages rather than as isolated character fragments.
 * Without a renderer it falls back to extracting embedded rasters via pdfjs
 * operator lists.
 *
 * Returns '' when the OCR models are not downloaded (the caller keeps its
 * "download the models" hint) or when the pages simply contained no text.
 * THROWS on a missing page, an engine failure, or a work-budget limit. Partial
 * text is never returned as a successful import (issues #17 and #37).
 */
/** Match each native line at most once. A scanned body can separate a
 * selectable header and footer even when OCR already captured both. */
function mergeScanText(recognized: string, native: string): string {
  const key = (text: string) => text.trim().replace(/\s+/gu, ' ')
  if ((' ' + key(recognized) + ' ').includes(' ' + key(native) + ' ')) return recognized
  const lines = recognized.split(lineBreaks)
  const positions = new Map<string, number[]>()
  for (let i = lines.length - 1; i >= 0; i--) {
    const value = key(lines[i]!).replace(/^#{1,6} /, '')
    const offsets = positions.get(value) ?? []
    offsets.push(i)
    positions.set(value, offsets)
  }
  const merged: string[] = []
  let cursor = 0
  let pending: string[] = []
  for (const line of native.split(lineBreaks)) {
    const value = key(line)
    if (!value) continue
    const match = positions.get(value)?.pop()
    if (match === undefined) { pending.push(line); continue }
    if (match < cursor) continue
    const insert = cursor === 0 ? 0 : match
    while (cursor < insert) merged.push(lines[cursor++]!)
    for (const missing of pending) merged.push(missing)
    pending = []
    while (cursor <= match) merged.push(lines[cursor++]!)
  }
  return merged.concat(lines.slice(cursor), pending).join('\n')
}

function avgLineLen(text: string): number {
  const lines = text.split(lineBreaks).map(line => line.trim()).filter(Boolean)
  if (!lines.length) return 0
  return lines.reduce((sum, line) => sum + line.length, 0) / lines.length
}

function shouldReplaceNativeRepair(original: string, recognized: string): boolean {
  const before = original.trim()
  const after = recognized.trim()
  if (!after) return false
  if (!before) return true
  if (before.includes('\uFFFD')) return true
  if (before.includes('\n') && avgLineLen(before) < 5) {
    const compactBefore = before.replace(/\s+/g, '').length
    const compactAfter = after.replace(/\s+/g, '').length
    return avgLineLen(after) > avgLineLen(before) && compactAfter >= compactBefore * 0.6
  }
  return /\s/.test(after) && after.length > before.length
}

async function runOvisOrCpuOcr(
  bytes: Uint8Array,
  signal: AbortSignal | undefined,
  native: readonly { text: string; scan: boolean }[] | undefined,
  scannedSubset: Uint8Array | undefined,
  options: { repair?: boolean; pageCount?: number; words?: Map<number, OcrPage>; includePageMarkers?: boolean },
): Promise<string> {
  const indices = native?.flatMap((page, i) => page.scan ? [i] : []) ?? []
  const required = new Set(indices.map((page, i) => (scannedSubset ? i : page) + 1))
  const force = !!scannedSubset || !native?.length || indices.length === native.length
  const skipPages = !scannedSubset && options.repair && native?.length
    ? new Set(native.flatMap((page, i) => !page.scan && !page.text.trim() ? [i + 1] : []))
    : undefined
  const input = scannedSubset ?? bytes
  const recognized = new Map<number, OcrPage>()
  let pages = await ovisOcrPdfPages(input, signal, required, force).catch(async error => {
    signal?.throwIfAborted()
    if (!ocrSettings().ocrCpuFallback || !['ocr_unavailable', 'ocr_gpu_busy'].includes((error as { code?: string })?.code ?? '')) throw error
    const count = scannedSubset ? indices.length : native?.length ?? options.pageCount
    const cpu = force && !skipPages?.size
      ? await cpuOcrPages(input, count, signal)
      : await cpuOcrPages(input, count, signal, { required, force, skipPages })
    for (const { page, boxes } of cpu) {
      const index = scannedSubset ? indices[page - 1] : page - 1
      if (boxes && index !== undefined) recognized.set(index, boxes)
    }
    return cpu
  })
  if (scannedSubset && native) {
    if (pages.length !== indices.length) throw ocrError('ocr_incomplete', 'OCR response does not cover every scanned page')
    let scan = 0
    pages = native.map((original, i) => ({ page: i + 1, text: original.scan ? pages[scan++]!.text : original.text }))
  }
  signal?.throwIfAborted()
  const expected = options.pageCount ?? native?.length ?? await countPdfPages(bytes, signal)
  if (!expected || pages.length !== expected || pages.some(({ page }, i) => page !== i + 1)) {
    throw ocrError('ocr_incomplete', 'OCR response does not cover the source PDF')
  }
  let token: string | undefined
  let output: string[]
  try {
    output = pages.map(({ page, text, verifiedOcr }, i) => {
      const original = native?.[i]
      if (original?.scan && !text.trim()) throw ocrError('ocr_incomplete', 'Missing scan text')
      if (original?.text) {
        if (!original.scan) {
          if (!options.repair || !verifiedOcr || !shouldReplaceNativeRepair(original.text, text)) text = original.text
        } else text = mergeScanText(text, original.text)
      }
      if (!text.trim()) return ''
      if (!options.includePageMarkers) return text
      token ??= createPageToken()
      return `${pageMarker(page, token)}\n${text}`
    })
  } catch (error) {
    if (token !== undefined) releasePageToken(token)
    throw error
  }
  for (const [index, boxes] of recognized) options.words?.set(index, boxes)
  return output.filter(Boolean).join('\n\n')
}

export async function ocrPdfText(
  bytes: Uint8Array,
  signal?: AbortSignal,
  native?: readonly { text: string; scan: boolean }[],
  scannedSubset?: Uint8Array,
  options: { repair?: boolean; pageCount?: number; words?: Map<number, OcrPage>; includePageMarkers?: boolean } = {},
): Promise<string> {
  signal?.throwIfAborted()
  if (stopping || removing) throw ocrError('ocr_failed', 'OCR is shutting down')
  if (native !== undefined || scannedSubset !== undefined || isOvisAvailable() || ocrSettings().ocrCpuFallback) {
    return runOvisOrCpuOcr(bytes, signal, native, scannedSubset, options)
  }
  if (!isPaddleOcrReady()) return ''
  try {
    const pages = await ocrProcess.recognizePdfPages(bytes, ocrCacheDir(), Date.now() + MAX_OCR_TOTAL_MS, signal)
    let token: string | undefined
    return pages
      .map(({ page, text: raw }) => {
        const text = postprocessOcrText(raw)
        if (!text.trim()) return ''
        if (!options.includePageMarkers) return text
        token ??= createPageToken()
        return `${pageMarker(page, token)}\n${text}`
      })
      .filter(Boolean)
      .join('\n\n')
  } catch (error) {
    signal?.throwIfAborted()
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[dsh-knowledge] OCR failed for scanned PDF: ${message}`)
    throw ocrError((error as { code?: string }).code ?? 'ocr_incomplete', `OCR could not process this document completely: ${message}`)
  }
}

/**
 * Tesseract separates CJK glyphs with spaces ("中 文 测 试"); collapse spaces
 * between CJK characters so the indexed text matches natural search queries.
 * Only HORIZONTAL whitespace is folded: newlines separate OCR lines and must
 * survive (a CJK line ending next to a CJK line starting would otherwise be
 * glued into one line, destroying paragraph structure).
 */
export function postprocessOcrText(text: string): string {
  return text.replace(/([\u4e00-\u9fff\u3400-\u4dbf])[ \t\u3000\u00a0]+(?=[\u4e00-\u9fff\u3400-\u4dbf])/g, '$1')
}

/** List engine files currently on disk (settings panel detail). */
export async function listOcrLanguages(): Promise<Array<{ lang: string; ready: boolean }>> {
  let files: string[] = []
  try {
    files = await readdir(ocrCacheDir())
  } catch {
    // no cache yet
  }
  const onDisk = new Set(files)
  return PPOCR_FILES.map(file => ({ lang: file.fileName, ready: onDisk.has(file.fileName) }))
}
