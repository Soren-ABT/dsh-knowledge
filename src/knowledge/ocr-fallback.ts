import { execFile } from 'node:child_process'
import { systemTool } from './system-tool.js'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { nativeState } from './native-scope.js'
import { ocrError } from './ocr-protocol.js'
import type { OvisPage } from './ovis.js'
import { Capacity } from './shared-work.js'

const MAX_CPU_OCR_PAGES = 100
const MAX_TSV_WORDS = 6_000
const TESSERACT_LANG_RE = /^[A-Za-z][A-Za-z0-9_]*(?:\+[A-Za-z][A-Za-z0-9_]*)*$/

export interface OcrWord {
  readonly text: string
  readonly line: number
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

export interface OcrPage {
  readonly width: number
  readonly height: number
  readonly words: readonly OcrWord[]
  readonly truncated?: boolean
  readonly languages?: readonly string[]
}

function normalizeCitationGlyphs(text: string): string {
  // Superscripts and subscripts carry mathematical meaning. Compatibility
  // folding would turn 10² into 102 or the subscript in H₂O into a digit.
  const separated = text.replace(/(\p{N})(?=[¼½¾⅐-⅞↉])/gu, '$1 ')
  return separated.replace(/[^¹²³⁰-₟]+/gu, run => run.normalize('NFKC'))
}

export function parseOcrTsv(tsv: string, width: number, height: number): OcrPage {
  const words: OcrWord[] = []
  const identities = new Map<string, number>()
  if (width <= 0 || height <= 0) return { width, height, words }
  const lines = tsv.split(/\r?\n/)
  for (const line of lines.slice(1)) {
    const cells = line.split('\t')
    if (cells.length < 12) continue
    const level = Number(cells[0])
    if (level !== 5) continue
    const text = cells.slice(11).join('\t').trim()
    if (text === '') continue
    const left = Number(cells[6])
    const top = Number(cells[7])
    const w = Number(cells[8])
    const h = Number(cells[9])
    if (![left, top, w, h].every(Number.isFinite) || w <= 0 || h <= 0) continue
    const key = cells.slice(1, 5).join('\t')
    const lineId = identities.get(key) ?? identities.size
    identities.set(key, lineId)
    if (words.length === MAX_TSV_WORDS) return { width, height, words, truncated: true }
    words.push({
      text,
      line: lineId,
      x: Math.max(0, Math.min(1, left / width)),
      y: Math.max(0, Math.min(1, top / height)),
      w: Math.max(0, Math.min(1, w / width)),
      h: Math.max(0, Math.min(1, h / height)),
    })
  }
  return { width, height, words }
}

/** Count PDF pages without loading any PR-external citation worker. */
export async function countPdfPages(bytes: Uint8Array, signal?: AbortSignal): Promise<number> {
  signal?.throwIfAborted()
  try {
    const mupdf = (await import('mupdf')) as unknown as {
      Document: { openDocument(data: Uint8Array, magic: string): { countPages(): number; destroy(): void } }
    }
    const doc = mupdf.Document.openDocument(bytes, 'application/pdf')
    try { return doc.countPages() } finally { doc.destroy() }
  } catch {
    signal?.throwIfAborted()
    const pdfjs = (await import('pdfjs-dist/legacy/build/pdf.mjs')) as unknown as {
      getDocument(input: Record<string, unknown>): { promise: Promise<{ numPages: number }>; destroy(): Promise<void> }
    }
    const task = pdfjs.getDocument({ data: Uint8Array.from(bytes), disableWorker: true, isEvalSupported: false })
    try {
      const doc = await task.promise
      return doc.numPages
    } finally {
      await task.destroy().catch(() => {})
    }
  }
}

class OcrSettings {
  ocrCpuFallback = false
  ocrCpuLanguage = 'eng'
  ocrMinFreeGpuMiB = 4096
}

export function ocrSettings(): OcrSettings {
  return nativeState(OcrSettings)
}

/** Resolve and validate the Tesseract `-l` language spec (default `'eng'`). */
export function ocrCpuLanguage(override?: string): string {
  const raw = (override?.trim() || process.env.DSH_KNOWLEDGE_OCR_CPU_LANG?.trim() || ocrSettings().ocrCpuLanguage?.trim() || '').trim()
  if (!raw) return 'eng'
  if (!TESSERACT_LANG_RE.test(raw)) {
    throw ocrError('ocr_failed', `Invalid CPU OCR language specification: ${raw}`)
  }
  return raw
}

export function ocrMinFreeGpuMiB(): number {
  const raw = process.env.DSH_KNOWLEDGE_OCR_MIN_FREE_GPU_MIB ?? process.env.DSH_KNOWLEDGE_OCR_MIN_FREE_MIB
  const value = raw?.trim() ? Number(raw) : NaN
  return Number.isSafeInteger(value) && value >= 0 ? value : ocrSettings().ocrMinFreeGpuMiB
}

function hasSystemTool(name: 'tesseract' | 'pdftoppm'): boolean {
  try { systemTool(name); return true } catch { return false }
}

export interface CpuOcrAvailability {
  available: boolean
  pdftoppm: boolean
  tesseract: boolean
}

/** Check whether the external CPU OCR tools (`pdftoppm` and `tesseract`) are available. */
export function probeCpuOcrTools(): CpuOcrAvailability {
  const pdftoppm = hasSystemTool('pdftoppm')
  const tesseract = hasSystemTool('tesseract')
  return { available: pdftoppm && tesseract, pdftoppm, tesseract }
}

const cpuSlots = new Capacity(2)

interface RecognizedPage extends OvisPage {
  boxes?: OcrPage
}

export interface LayoutConflict {
  dropped: string[]
  added: string[]
}

export interface CpuOcrOptions {
  required?: ReadonlySet<number>
  force?: boolean
  skipPages?: ReadonlySet<number>
  language?: string
  onConflict?: (page: number, conflict: LayoutConflict) => void
}

// Await child exit even on abort/timeout so temp-dir cleanup and capacity slots
// never race against a dying pdftoppm/tesseract process.
function execChecked(
  file: 'tesseract' | 'pdftoppm',
  args: string[],
  options: { cwd: string; windowsHide: boolean; signal?: AbortSignal; timeout: number; maxBuffer: number; killSignal: NodeJS.Signals; env: NodeJS.ProcessEnv },
): Promise<void> {
  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted()
    let settled = false
    let pendingError: unknown
    const child = execFile(systemTool(file), args, options, error => {
      if (error && pendingError === undefined) pendingError = error
      if (child.exitCode !== null || child.signalCode !== null) finish()
    })
    const finish = () => {
      if (settled) return
      settled = true
      if (pendingError !== undefined) reject(pendingError)
      else resolve()
    }
    child.once('close', finish)
    child.once('error', error => {
      if (pendingError === undefined) pendingError = error
      // On abort, Node emits 'error' (ABORT_ERR) before the child exits.
      // Only settle immediately if spawn failed or the process already exited.
      if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) finish()
    })
  })
}

// The text and coordinates must come from the same recognition pass. A
// second rasterization can change even a single letter in an exact quote.
async function readBoxes(path: string, languages: readonly string[], signal?: AbortSignal): Promise<OcrPage | undefined> {
  if ((await stat(path)).size > 4 * 1024 * 1024) return
  const tsv = await readFile(path, { encoding: 'utf8', signal })
  const header = tsv.split(/\r?\n/, 2)[1]?.split('\t')
  if (header?.[0] !== '1') return
  const width = Number(header[8]), height = Number(header[9])
  if (!(width > 0 && height > 0)) return
  const page = parseOcrTsv(tsv, width, height)
  if (page.words.length && !page.truncated) return { ...page, languages }
}

// Extract case-sensitive multisets of numeric measurements, signs, currencies,
// comparators, SI units, and digit-bearing identifiers so a prose-expanding
// layout retry can never silently overwrite a reading (e.g. "12 mm" -> "72 mm",
// "-12 mm" -> "12 mm", "5 mW" -> "5 MW", "$500" -> "€500", "SN-9941-K8" -> "SN-9941-K3").
const CRITICAL_UNIT_SRC = String.raw`(?:[%‰‱٪\p{Sc}]|°\s*[CFK]|(?:[qryzafpnμumcdhkMGTPEZYRQ]|da)?(?:g|m|s|A|K|mol|cd|Hz|N|Pa|J|W|C|V|F|Ω|S|Wb|T|H|lm|lx|Bq|Gy|Sv|kat|L|l|Wh|Ah|eV)|min|hr|h|ft|lbs?|oz|yd|mi|mph|rpm|ppm|kph|bar|psi|USD|EUR|GBP|CAD|AUD|JPY|CNY|INR|RMB|CHF)(?![\p{L}\p{N}])`
const CRITICAL_DENOM_UNIT_SRC = String.raw`(?:(?:days?|weeks?|months?|years?|wks?|mo|yrs?|d)(?![\p{L}\p{N}])|${CRITICAL_UNIT_SRC})`
const CRITICAL_RATE_CHAIN_SRC = String.raw`(?:(?:\s*[/⁄∕·⋅×*]\s*|\s+per\s+)(?:\p{N}+(?:[.,]\p{N}+)*\s*)?${CRITICAL_DENOM_UNIT_SRC})`
const CRITICAL_MEASURE_RE = new RegExp(
  String.raw`(?:[!<>≤≥≠≈=~]+\s*)?(?:\(\s*)?(?:[+±∓-]\s*)?(?:\p{Sc}\s*)?(?:[+±∓-]\s*)?(?:(?:[\p{L}]+[-_./:])+|[.,])?\p{N}+(?:[.,'’ʼ٬٫/⁄∕:∶\-_][\p{L}\p{N}]+)*(?:\s*${CRITICAL_UNIT_SRC}${CRITICAL_RATE_CHAIN_SRC}*|${CRITICAL_RATE_CHAIN_SRC}+)?(?:\s*\))?`,
  'gu',
)
const DIGIT_TOKEN_RE = /(?<![\p{L}\p{N}])(?:\.(?=\p{N})|[\p{L}\p{N}]*)\p{N}[\p{L}\p{N}\-_./:]*/gu

function normalizeCriticalSource(text: string): string {
  return normalizeCitationGlyphs(text)
    .replace(/[\p{Pd}−]/gu, '-')
    .replace(/\s+/gu, ' ')
}

function criticalMultiset(text: string): Map<string, number> {
  const counts = new Map<string, number>()
  const normalized = normalizeCriticalSource(text)
  const add = (key: string) => {
    const clean = key.replace(/\s+/gu, ' ').trim()
    if (clean) counts.set(clean, (counts.get(clean) ?? 0) + 1)
  }
  for (const match of normalized.matchAll(CRITICAL_MEASURE_RE)) add('M:' + match[0])
  for (const match of normalized.matchAll(DIGIT_TOKEN_RE)) add('T:' + match[0])
  return counts
}

/** Detect whether `block` drops or alters any critical number, sign, unit, or identifier present in `automatic`. */
export function findCriticalNumericConflict(automatic: string, block: string): LayoutConflict | undefined {
  const before = criticalMultiset(automatic)
  if (!before.size) return undefined
  const after = criticalMultiset(block)
  const dropped: string[] = []
  for (const [key, count] of before) {
    if ((after.get(key) ?? 0) < count) dropped.push(key.slice(2))
  }
  if (!dropped.length) return undefined
  const added: string[] = []
  for (const [key, count] of after) {
    if ((before.get(key) ?? 0) < count) added.push(key.slice(2))
  }
  return { dropped, added }
}

// A rotated single-column scan can lose an entire block during automatic
// segmentation. Accept a second layout only when it preserves most of the
// recognized words and adds substantial new content, not repeated noise.
function preferProseExpansion(automatic: string, block: string): boolean {
  const tokens = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu))
  const before = tokens(automatic), after = tokens(block)
  if (after.size < before.size + Math.max(4, before.size * 0.15)) return false
  let retained = 0
  for (const term of before) if (after.has(term)) retained++
  return retained >= before.size * 0.8
}

type Recognition = Pick<RecognizedPage, 'text' | 'boxes'>

// A skewed scan can lose a whole paragraph in automatic mode while the
// block pass recovers it but misreads a number elsewhere on the page.
// Allow only an insertion between two aligned lines on the same raster.
// Keep every original word and copy the new lines with their own boxes.
function positionedLines(text: string, boxes: OcrPage) {
  const rows = text.split('\n').map((line, index) => ({ line: line.trim(), index, words: [] as OcrWord[] }))
    .filter(row => row.line)
  for (const word of boxes.words) {
    if (!rows[word.line]) return
    rows[word.line].words.push(word)
  }
  let previous = -1
  for (const row of rows) {
    if (row.words.map(w => w.text).join(' ') !== row.line.replace(/\s+/g, ' ')) return
    const center = row.words.reduce((y, w) => y + w.y + w.h / 2, 0) / row.words.length
    if (!(center > previous)) return // Ambiguous reading order, e.g. multiple columns.
    previous = center
  }
  return rows
}

function recoverOmittedLines(first: Recognition, block: Recognition): Recognition | undefined {
  const a = first.boxes, b = block.boxes
  if (!a || !b || a.truncated || b.truncated || a.width !== b.width || a.height !== b.height) return
  const original = positionedLines(first.text, a), retry = positionedLines(block.text, b)
  if (!original || !retry || retry.length <= original.length) return
  const extra = retry.length - original.length
  const agrees = (i: number, j: number) => {
    const left = original[i], right = retry[j]
    if (left.words.length !== right.words.length) return false
    // The same printed ID can decode differently at identical coordinates.
    // Permit one disagreement only with two or more exact corroborating
    // words. Neither anchor is copied from the retry.
    let differences = 0
    return left.words.every((w, k) => {
      const other = right.words[k]
      if (w.text !== other.text && (++differences > 1 || left.words.length < 3)) return false
      return w.x === other.x && w.y === other.y && w.w === other.w && w.h === other.h
    })
  }
  for (let i = 1; i < original.length; i++) {
    if (!agrees(i - 1, i - 1) || !agrees(i, i + extra)) continue
    const inserted = retry.slice(i, i + extra)
    const lines = first.text.split('\n')
    lines.splice(original[i].index, 0, ...inserted.map(row => row.line))
    const text = lines.join('\n')
    if (findCriticalNumericConflict(first.text, text)) return
    const rows = [...original.slice(0, i), ...inserted, ...original.slice(i)]
    const words = rows.flatMap((row, line) => row.words.map(w => ({ ...w, line })))
    return { text, boxes: { ...a, words } }
  }
}

/**
 * Tesseract's automatic layout (PSM 3) can read the header and footer of
 * a skewed bulletin while dropping the measurements between them. On a
 * short page, allow one extra single-block pass (PSM 6) on the same raster.
 * The 512-character threshold bounds the extra work to sparse readings.
 * Never combine text with another pass's coordinates, never allow additional
 * prose alone to override a conflicting number/measurement/identifier, and
 * preserve the original sparse-text fallback for empty pages.
 */
export async function recognizeLayout(
  read: (mode: '3' | '6' | '11') => Promise<Recognition>,
  signal?: AbortSignal,
  onConflict?: (conflict: LayoutConflict) => void,
): Promise<Recognition> {
  signal?.throwIfAborted()
  const first = await read('3')
  signal?.throwIfAborted()
  if (!first.text) return read('11')
  if (first.text.length >= 512) return first
  const block = await read('6').catch(() => undefined)
  signal?.throwIfAborted()
  if (!block || !preferProseExpansion(first.text, block.text)) return first
  const conflict = findCriticalNumericConflict(first.text, block.text)
  if (conflict) {
    onConflict?.(conflict)
    return recoverOmittedLines(first, block) ?? first
  }
  return block
}

/** Use one bounded raster at a time. An empty result on a required page must
 * never advance the original page map or certify a page we could not recognize. */
export async function cpuOcrPages(
  bytes: Uint8Array,
  count?: number,
  signal?: AbortSignal,
  ocrOptions: CpuOcrOptions = {},
): Promise<RecognizedPage[]> {
  const language = ocrCpuLanguage(ocrOptions.language)
  const languages = language.split('+')
  const release = await cpuSlots.acquire(1, signal)
  let dir: string | undefined
  try {
    const total = count ?? await countPdfPages(bytes, signal)
    if (!total) throw ocrError('ocr_incomplete', 'Cannot count PDF pages for CPU OCR')
    if (total > MAX_CPU_OCR_PAGES) {
      throw ocrError('ocr_incomplete', `PDF has ${total} pages (limit ${MAX_CPU_OCR_PAGES}) for CPU OCR`)
    }
    const force = ocrOptions.force ?? (ocrOptions.required === undefined)
    const required = ocrOptions.required
    const skipPages = ocrOptions.skipPages
    dir = await mkdtemp(join(tmpdir(), 'dsh-kb-ocr-'))
    const file = join(dir, 'input.pdf')
    await writeFile(file, bytes, { mode: 0o600, signal })
    const options = { cwd: dir, windowsHide: true, signal, timeout: 90_000, maxBuffer: 4 * 1024 * 1024,
      killSignal: 'SIGKILL' as const, env: { ...process.env, OMP_THREAD_LIMIT: '2' } }
    const pages: RecognizedPage[] = []
    // Bound optional geometry retained until publication. Larger files
    // still get full text and use idle/on-demand recognition for the rest.
    let remaining = 20_000
    for (let page = 1; page <= total; page++) {
      signal?.throwIfAborted()
      if (skipPages?.has(page)) {
        pages.push({ page, text: '', verifiedOcr: true })
        continue
      }
      const raster = join(dir, String(page))
      await execChecked('pdftoppm', ['-f', String(page), '-l', String(page), '-singlefile',
        '-cropbox', '-scale-to', '2400', '-gray', '-png', file, raster], options)
      const capture = page <= 64 && remaining > 0
      const read = async (mode: string) => {
        await execChecked('tesseract', [raster + '.png', raster, '-l', language, '--dpi', '220', '--psm', mode,
          '-c', 'tessedit_create_txt=1', ...(capture ? ['-c', 'tessedit_create_tsv=1'] : [])], options)
        if ((await stat(raster + '.txt')).size > options.maxBuffer) throw ocrError('ocr_failed', 'CPU OCR output too large')
        const text = (await readFile(raster + '.txt', { encoding: 'utf8', signal })).trim()
        const boxes = capture ? await readBoxes(raster + '.tsv', languages, signal).catch(() => undefined) : undefined
        signal?.throwIfAborted()
        return { text, boxes }
      }
      const { text, boxes } = await recognizeLayout(read, signal, conflict => {
        console.warn(`[dsh-knowledge] CPU OCR kept the original reading on page ${page} after a layout conflict`)
        ocrOptions.onConflict?.(page, conflict)
      })
      const mustHaveText = force || Boolean(required?.has(page))
      if (!text && mustHaveText) throw ocrError('ocr_incomplete', `CPU OCR detected no text on page ${page}`)
      signal?.throwIfAborted()
      const recognized: RecognizedPage = { page, text, verifiedOcr: true }
      if (text && boxes && boxes.words.length <= remaining) {
        recognized.boxes = boxes
        remaining -= boxes.words.length
      }
      pages.push(recognized)
      for (const ext of ['.txt', '.tsv', '.png']) await rm(raster + ext, { force: true }).catch(() => {})
    }
    return pages
  } catch (error) {
    signal?.throwIfAborted()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw ocrError('ocr_unavailable', 'CPU OCR requires pdftoppm and tesseract in system locations or configured absolute paths')
    }
    if ((error as NodeJS.ErrnoException).code === 'ocr_incomplete') throw error
    throw ocrError('ocr_failed', 'CPU OCR could not render or read the PDF. Check Poppler and the Tesseract language data.')
  } finally {
    try { if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {}) }
    finally { release() }
  }
}
