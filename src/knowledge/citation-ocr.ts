import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { CitationRect } from './citation-pdf.js'

const run = promisify(execFile)
const TESSERACT_TIMEOUT_MS = 20_000
const TESSERACT_PROBE_TIMEOUT_MS = 5_000
const TESSERACT_PROBE_TTL_MS = 60_000
const MAX_TSV_BYTES = 16 * 1024 * 1024
const MAX_WORDS = 6_000
/** Two concurrent recognitions keep the CPU busy without spawning a tesseract
 *  per citation; page renders are capped at two for the same reason. */
const MAX_TESSERACT_PROCESSES = 2
const MAX_TESSERACT_WAITERS = 8

/** A citation click arrived while every OCR slot and every wait slot was full. */
export class OcrCapacityError extends Error {
  readonly status = 429
  readonly code = 'ocr_busy'
  constructor(message = 'OCR is busy; too many scanned pages are queued. Try again in a moment.') {
    super(message)
    this.name = 'OcrCapacityError'
  }
}

let activeTesseract = 0
const tesseractWaiters: Array<() => void> = []

async function acquireTesseractSlot(): Promise<void> {
  if (activeTesseract < MAX_TESSERACT_PROCESSES) { activeTesseract += 1; return }
  if (tesseractWaiters.length >= MAX_TESSERACT_WAITERS) throw new OcrCapacityError()
  await new Promise<void>(resolve => { tesseractWaiters.push(resolve) })
}

function releaseTesseractSlot(): void {
  // A woken waiter already owns the slot; only a release with no waiter
  // decrements, so the cap cannot leak during hand-off.
  const next = tesseractWaiters.shift()
  if (next !== undefined) next()
  else activeTesseract = Math.max(0, activeTesseract - 1)
}

/** Cache the `tesseract --version` probe so an absent binary is not spawned
 *  (and does not create a temp directory) on every citation click. */
let tesseractProbe: { at: number; available: boolean } | undefined
let probingTesseract: Promise<boolean> | undefined

async function tesseractAvailable(): Promise<boolean> {
  if (tesseractProbe !== undefined && Date.now() - tesseractProbe.at < TESSERACT_PROBE_TTL_MS) return tesseractProbe.available
  probingTesseract ??= run('tesseract', ['--version'], { timeout: TESSERACT_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 })
    .then(() => true, () => false)
    .then(available => { tesseractProbe = { at: Date.now(), available }; return available })
    .finally(() => { probingTesseract = undefined })
  return probingTesseract
}

/** Test hook: forget the binary probe after changing PATH or installing tesseract. */
export function resetTesseractProbeCache(): void {
  tesseractProbe = undefined
  probingTesseract = undefined
}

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
}

/** Parse tesseract's TSV word output and normalize every box to 0..1. */
export function parseOcrTsv(tsv: string, width: number, height: number): OcrPage {
  const words: OcrWord[] = []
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
    words.push({
      text,
      line: Number(cells[3]) * 1000 + Number(cells[4]),
      x: Math.max(0, Math.min(1, left / width)),
      y: Math.max(0, Math.min(1, top / height)),
      w: Math.max(0, Math.min(1, w / width)),
      h: Math.max(0, Math.min(1, h / height)),
    })
    if (words.length >= MAX_WORDS) break
  }
  return { width, height, words }
}

function tokenize(text: string): string[] {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/)
    .filter(token => token !== '')
}

interface TokenBox {
  readonly token: string
  readonly line: number
  readonly rect: CitationRect
}

/** Han/Kana text has no word spaces, so token equality never matches a whole
 *  CJK quote. A no-space quote (a single Latin word, a URL fragment) has the
 *  same failure mode; both use the character-level path. */
function characterMatching(text: string): boolean {
  // Only ideographic scripts need character matching. A short no-space Latin
  // chunk must stay on the token path; its glyph boxes all share the enclosing
  // word rectangle, which made a three-letter quote highlight an unrelated word.
  return /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text.normalize('NFKC'))
}

/** Traineddata the quoted script needs, before checking which are installed. */
function requestedTesseractLanguages(text: string): string[] {
  const requested: string[] = ['eng']
  if (/[\p{Script=Han}]/u.test(text)) requested.push('chi_sim')
  if (/[\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text)) requested.push('jpn')
  if (/[\p{Script=Hangul}]/u.test(text)) requested.push('kor')
  return requested
}

/** Pick the installed traineddata that match the quoted script. */
export function selectTesseractLanguages(text: string, available: readonly string[]): string[] {
  const installed = new Set(available.map(language => language.trim().toLowerCase()).filter(Boolean))
  const usable = requestedTesseractLanguages(text).filter(language => installed.has(language))
  return usable.length > 0 ? usable : ['eng']
}

/**
 * Cache discriminator for OCR results. The recognition is script-dependent, so
 * a page recognized with `eng` alone cannot serve a later CJK quote: the CJK
 * glyphs were never in the selected language set. Include the requested script
 * set in the key so the second quote runs its own recognition (the installed
 * language subset is resolved inside `ocrPageWords`).
 */
export function ocrLanguageKey(text: string): string {
  return requestedTesseractLanguages(text).join('+')
}

function normalizedCharacters(text: string): string[] {
  return [...text.normalize('NFKC').toLowerCase()].filter(char => /[\p{L}\p{N}]/u.test(char))
}

function tokenBoxes(page: OcrPage): TokenBox[] {
  const boxes: TokenBox[] = []
  for (const word of page.words) {
    for (const token of tokenize(word.text)) {
      boxes.push({ token, line: word.line, rect: { x: word.x, y: word.y, w: word.w, h: word.h } })
    }
  }
  return boxes
}

/** One box per character, all sharing the recognized word's rectangle. Word
 *  boxes are the finest geometry tesseract exposes, so per-line merging below
 *  still covers exactly the recognized span. */
function characterBoxes(page: OcrPage): TokenBox[] {
  const boxes: TokenBox[] = []
  for (const word of page.words) {
    for (const token of normalizedCharacters(word.text)) {
      boxes.push({ token, line: word.line, rect: { x: word.x, y: word.y, w: word.w, h: word.h } })
    }
  }
  return boxes
}

/** Longest common contiguous run; one row of dynamic programming keeps memory
 *  bounded for a page with thousands of words. */
function longestRun(wanted: readonly string[], boxes: readonly TokenBox[]): { start: number; length: number } {
  let bestStart = -1
  let bestLength = 0
  let previous = new Uint32Array(wanted.length + 1)
  let current = new Uint32Array(wanted.length + 1)
  for (let index = 0; index < boxes.length; index += 1) {
    for (let column = 1; column <= wanted.length; column += 1) {
      if (boxes[index]!.token === wanted[column - 1]) {
        const length = previous[column - 1]! + 1
        current[column] = length
        if (length > bestLength) {
          bestLength = length
          bestStart = index - length + 1
        }
      } else {
        current[column] = 0
      }
    }
    const swap = previous
    previous = current
    current = swap
    current.fill(0)
  }
  return { start: bestStart, length: bestLength }
}

function boxForRun(boxes: readonly TokenBox[], start: number, length: number, expandLines = false): CitationRect[] {
  const matched = boxes.slice(start, start + length)
  const lines = expandLines ? new Set(matched.map(item => item.line)) : undefined
  const source = lines === undefined ? matched : boxes.filter(item => lines.has(item.line))
  const byLine = new Map<number, CitationRect>()
  for (const item of source) {
    const existing = byLine.get(item.line)
    if (existing === undefined) {
      byLine.set(item.line, item.rect)
      continue
    }
    const x = Math.min(existing.x, item.rect.x)
    const y = Math.min(existing.y, item.rect.y)
    const right = Math.max(existing.x + existing.w, item.rect.x + item.rect.w)
    const bottom = Math.max(existing.y + existing.h, item.rect.y + item.rect.h)
    byLine.set(item.line, { x, y, w: right - x, h: bottom - y })
  }
  return [...byLine.values()].slice(0, 40)
}

/**
 * Select OCR word boxes for the cited chunk. The quote and the OCR text may
 * differ in punctuation, casing, or a few words, so the longest contiguous
 * run is used instead of an exact string match. Spaced scripts match tokens;
 * CJK (and no-space quotes) match characters, because tesseract may emit one
 * box per glyph/word and a whole CJK quote is a single token.
 */
/** Split a chunk into independent evidence units. Court filings and OCR
 *  tables produce one long chunk with tags, line breaks and repeated rows; a
 *  single longest-run match over the whole chunk fails as soon as one OCR
 *  word differs. Matching each sentence/row separately keeps the surviving
 *  runs and lets the viewer draw every relevant box. */
function citationSegments(text: string): string[] {
  const normalized = text
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/td>/gi, ' ')
    .replace(/<\/(?:tr|p|li|h[1-6]|div)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/\|/g, '\n')
  return normalized
    .split(/\n+/)
    .map(segment => segment.trim())
    .filter(segment => segment !== '')
}

function dedupeRects(rects: readonly CitationRect[]): CitationRect[] {
  const seen = new Set<string>()
  const unique: CitationRect[] = []
  for (const rect of rects) {
    const key = [rect.x, rect.y, rect.w, rect.h].map(value => value.toFixed(4)).join(':')
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(rect)
  }
  return unique
}

export function matchOcrCitation(page: OcrPage, chunkText: string | undefined): CitationRect[] {
  if (chunkText === undefined || chunkText.trim() === '') return []
  const characterMode = characterMatching(chunkText)
  const boxes = characterMode ? characterBoxes(page) : tokenBoxes(page)
  if (boxes.length === 0) return []

  const scored: Array<{ score: number; numeric: boolean; rects: CitationRect[] }> = []
  for (const segment of citationSegments(chunkText)) {
    const wanted = characterMode ? normalizedCharacters(segment) : tokenize(segment)
    if (wanted.length === 0) continue
    const { start, length } = longestRun(wanted, boxes)
    const minimum = wanted.length <= 2 ? wanted.length : Math.max(4, Math.ceil(wanted.length * 0.75))
    if (start < 0 || length < minimum) continue
    // A table row or list item that starts exactly where the quote starts is a
    // stronger signal than a longer match in the middle of a repeated header.
    const anchored = boxes[start]?.token === wanted[0]
    scored.push({
      score: length + (anchored ? 4 : 0),
      numeric: /\d/.test(segment),
      rects: boxForRun(boxes, start, length, true),
    })
  }

  if (scored.length > 0) {
    // Court captions and page headers repeat the court name. When a matched
    // table row or numbered paragraph exists, prefer those over the caption
    // so the overlay lands on the cited facts, not the boilerplate.
    const numeric = scored.filter(match => match.numeric)
    const chosen = numeric.length > 0 ? numeric : scored
    chosen.sort((first, second) => second.score - first.score)
    // Keep the strongest matches only. A page-sized chunk often contains many
    // table rows with the same charge text; highlighting all of them buries the
    // cited row. Retain rows close to the best score so the overlay stays on
    // the passage the quote actually came from.
    const rects: CitationRect[] = []
    for (const match of chosen.slice(0, 12)) rects.push(...match.rects)
    const unique = dedupeRects(rects)
    if (unique.length > 0) return unique.slice(0, 40)
  }

  // Fall back to the old whole-chunk behaviour for a single paragraph whose
  // sentences were not separated cleanly.
  const wanted = characterMode ? normalizedCharacters(chunkText) : tokenize(chunkText)
  if (wanted.length === 0) return []
  const { start, length } = longestRun(wanted, boxes)
  const minimum = wanted.length <= 4 ? wanted.length : Math.max(3, Math.ceil(wanted.length * 0.4))
  if (start < 0 || length < minimum) return []
  return dedupeRects(boxForRun(boxes, start, length))
}

let tesseractLanguageProbe: { at: number; value: Promise<string[]> } | undefined
async function tesseractLanguages(): Promise<string[]> {
  if (tesseractLanguageProbe !== undefined && Date.now() - tesseractLanguageProbe.at < TESSERACT_PROBE_TTL_MS) return tesseractLanguageProbe.value
  const value = run('tesseract', ['--list-langs'], { timeout: TESSERACT_PROBE_TIMEOUT_MS, encoding: 'utf8' })
    .then(result => result.stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '' && !/^List of available languages/i.test(line)))
    .catch(() => ['eng'])
  tesseractLanguageProbe = { at: Date.now(), value }
  return value
}

/** Test hook: forget the language probe. */
export function resetTesseractLanguageCache(): void { tesseractLanguageProbe = undefined }

/** Run the system tesseract binary on a rendered page image. */
export async function ocrPageWords(png: Uint8Array, quotedText = ''): Promise<OcrPage | undefined> {
  if (!(await tesseractAvailable())) return undefined
  await acquireTesseractSlot()
  let directory: string | undefined
  try {
    directory = await mkdtemp(join(tmpdir(), 'kb-citation-ocr-'))
    const imagePath = join(directory, 'page.png')
    await writeFile(imagePath, png)
    const languages = selectTesseractLanguages(quotedText, await tesseractLanguages())
    const { stdout } = await run(
      'tesseract',
      [imagePath, 'stdout', '--psm', '6', '-l', languages.join('+'), 'tsv'],
      { timeout: TESSERACT_TIMEOUT_MS, maxBuffer: MAX_TSV_BYTES, encoding: 'utf8' },
    )
    const size = readPngSize(png)
    if (size === undefined) return undefined
    return parseOcrTsv(stdout, size.width, size.height)
  } catch (error) {
    return undefined
  } finally {
    await releaseTesseractSlot()
    if (directory !== undefined) await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

function readPngSize(png: Uint8Array): { width: number; height: number } | undefined {
  if (png.length < 24) return undefined
  const signature = [0x89, 0x50, 0x4e, 0x47]
  if (!signature.every((byte, index) => png[index] === byte)) return undefined
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

