import { normalizeCitationGlyphs } from './citation-text.js'
import { chooseOccurrence, inRegion, type CitationEvidence } from './citation-occurrence.js'
import { Capacity } from './shared-work.js'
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

const tesseractSlots = new Capacity(MAX_TESSERACT_PROCESSES, MAX_TESSERACT_WAITERS, () => new OcrCapacityError())

/** Cache the `tesseract --version` probe so an absent binary is not spawned
 *  (and does not create a temp directory) on every citation click. */
let tesseractProbe: { at: number; available: boolean } | undefined
let probingTesseract: Promise<boolean> | undefined
/** Generation that owns {@link probingTesseract}; an older in-flight probe is
 *  never joined after a reset because its answer describes the pre-install host. */
let probingTesseractGeneration = -1
/** Incremented by every cache reset so an in-flight probe cannot repopulate a
 *  cache that the install/removal hook already invalidated. */
let tesseractProbeGeneration = 0

async function tesseractAvailable(): Promise<boolean> {
  if (tesseractProbe !== undefined && Date.now() - tesseractProbe.at < TESSERACT_PROBE_TTL_MS) return tesseractProbe.available
  // Share one child process between callers that start together, but only
  // while the in-flight probe belongs to the current cache generation.
  if (probingTesseract !== undefined && probingTesseractGeneration === tesseractProbeGeneration) return probingTesseract
  const generation = tesseractProbeGeneration
  const probe = run('tesseract', ['--version'], { timeout: TESSERACT_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024 })
    .then(() => true, () => false)
    .then(available => {
      // A reset that happened while this process ran means its answer describes
      // the pre-install host. Drop it instead of reviving the old cache entry.
      if (generation === tesseractProbeGeneration) tesseractProbe = { at: Date.now(), available }
      return available
    })
    .finally(() => {
      // Only clear the single-flight slot if it still points at this probe; a
      // reset + new caller may already have installed a newer one.
      if (probingTesseract === probe) {
        probingTesseract = undefined
        probingTesseractGeneration = -1
      }
    })
  probingTesseract = probe
  probingTesseractGeneration = generation
  return probe
}

/** Test hook: forget the binary probe after changing PATH or installing tesseract. */
export function resetTesseractProbeCache(): void {
  tesseractProbe = undefined
  probingTesseract = undefined
  probingTesseractGeneration = -1
  tesseractProbeGeneration += 1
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
  readonly truncated?: boolean
  /** Installed traineddata set actually passed to tesseract. `ocrPageWords`
   *  stamps the selection it used so callers can key a cache on what ran, not
   *  on what the quote requested (a host with only `eng` installed recognizes
   *  CJK with `eng` too). */
  readonly languages?: readonly string[]
}

/** Parse tesseract's TSV word output and normalize every box to 0..1. */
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
    // Tesseract restarts paragraph and line numbers for each block.
    const key = cells.slice(1, 5).join('\t')
    const lineId = identities.get(key) ?? identities.size
    identities.set(key, lineId)
    if (words.length === MAX_WORDS) return { width, height, words, truncated: true }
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
  readonly extra?: Array<{ line: number; rect: CitationRect }>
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
 * The installed traineddata set tesseract will actually use for this quote.
 * A CJK quote on a host without CJK traineddata resolves to `eng`; keying the
 * cache on this selection (not the requested script) lets that recognition
 * serve both scripts instead of re-running the page for a key that can never
 * occur.
 */
export async function selectedTesseractLanguages(text: string): Promise<string[]> {
  // Reuse the cached binary probe: a host without tesseract must not spawn a
  // `--list-langs` process on every citation click just to build a cache key.
  if (!(await tesseractAvailable())) return selectTesseractLanguages(text, [])
  return selectTesseractLanguages(text, await tesseractLanguages())
}

/** Pure form of {@link selectedTesseractLanguages}, for callers/tests that
 *  already know the installed language list. */
export function ocrLanguageKeyFrom(text: string, available: readonly string[]): string {
  return selectTesseractLanguages(text, available).join('+')
}

/**
 * Cache discriminator for OCR results, from the selected installed language
 * set. Recognition is script-dependent when the needed traineddata exists: a
 * page recognized with `eng` alone cannot serve a later CJK quote when
 * `chi_sim` is installed, so that quote gets its own key. When the traineddata
 * is absent the selection is just `eng` and the page result is reused.
 */
export async function ocrLanguageKey(text: string): Promise<string> {
  return (await selectedTesseractLanguages(text)).join('+')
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

// Match amounts across word and line boundaries. Keep each source box on its own line.
// Normalize each word before recording offsets since NFKC can change length.
function normalizeExact(text: string): string {
  return normalizeCitationGlyphs(text).toLowerCase().replace(/−/gu, '-')
}

function* exactSpans(normalized: string, characters: boolean) {
  // Keep comparisons, accounting parentheses and per-unit suffixes on
  // the amount. Otherwise the opposite condition can look like an exact run.
  const pattern = /(?:[!<>≤≥≠≈=~](?:[ \t]*[=<>]){0,2}[ \t]*)?(?:\([ \t]*)?(?:(?:[+±-][ \t]*)?\p{Sc}[ \t]*|\p{Sc}[ \t]*[+±-][ \t]*|[+±-][ \t]*)?(?:\p{N}+(?:[ \t]+\p{N}{3}(?!\p{N}))*(?:[ \t]+\p{N}+(?=[ \t]*[/⁄∕][ \t]*\p{N}))?(?:[ \t]*[.,'’ʼ٬٫/⁄∕][ \t]*\p{N}+)*|[.,][ \t]*\p{N}+)(?:[ \t]*e[ \t]*[+-]?[ \t]*\p{N}+)?(?:[ \t]*(?:[%‰‱٪]|\p{Sc}(?![ \t]*(?:[+±-][ \t]*)?(?:[.,][ \t]*)?\p{N})))?(?:[ \t]*\))?|\p{L}+|[!<>≤≥≠≈=~+±-]/gu
  for (const match of normalized.matchAll(pattern)) {
    // Preserve mixed fractions as distinct from an improper fraction
    // such as 51/2 while folding separators split across OCR words.
    const unit = match[0].replace(/(\p{N})[ \t]+(?=\p{N}+[ \t]*[/⁄∕][ \t]*\p{N})/gu, '$1_').replace(/[ \t]/g, '')
    const tokens = characters && /^\p{L}/u.test(unit) ? [...unit] : [unit]
    yield { start: match.index, end: match.index + match[0].length, tokens }
  }
}

function exactUnits(text: string, characters: boolean): string[] {
  return [...exactSpans(normalizeExact(text).replace(/\s+/gu, ' '), characters)].flatMap(span => span.tokens)
}

function exactBoxes(page: OcrPage, characters: boolean): TokenBox[] {
  const result: TokenBox[] = []
  const starts: number[] = []
  let at = 0
  const text = page.words.map(word => {
    starts.push(at)
    const value = normalizeExact(word.text)
    at += value.length + 1
    return value
  }).join(' ')
  let first = 0
  const geometry = ({ line, x, y, w, h }: OcrWord) => ({ line, rect: { x, y, w, h } })
  for (const span of exactSpans(text, characters)) {
    while (first + 1 < starts.length && starts[first + 1]! <= span.start) first++
    let end = first + 1
    while (end < starts.length && starts[end]! < span.end) end++
    const box = geometry(page.words[first]!)
    const extra = end === first + 1 ? undefined : page.words.slice(first + 1, end).map(geometry)
    for (const token of span.tokens) result.push({ token, ...box, extra })
  }
  return result
}

/** A suffix automaton finds the longest contiguous run and ties in one
 * pass over the OCR tokens. Repeated rows must not default to row one. */
function longestRun(wanted: readonly string[], boxes: readonly TokenBox[], select: (starts: number[], length: number) => number | undefined) {
  const states = [{ next: new Map<string, number>(), len: 0, link: -1 }]
  let last = 0
  for (const token of wanted) {
    const cur = states.push({ next: new Map(), len: states[last]!.len + 1, link: 0 }) - 1
    let p = last
    while (p >= 0 && !states[p]!.next.has(token)) { states[p]!.next.set(token, cur); p = states[p]!.link }
    if (p >= 0) {
      const q = states[p]!.next.get(token)!
      if (states[p]!.len + 1 === states[q]!.len) states[cur]!.link = q
      else {
        const clone = states.push({ next: new Map(states[q]!.next), len: states[p]!.len + 1, link: states[q]!.link }) - 1
        while (p >= 0 && states[p]!.next.get(token) === q) { states[p]!.next.set(token, clone); p = states[p]!.link }
        states[q]!.link = states[cur]!.link = clone
      }
    }
    last = cur
  }
  let node = 0, matched = 0, length = 0
  const starts: number[] = []
  for (let i = 0; i < boxes.length; i++) {
    const token = boxes[i]!.token
    while (node && !states[node]!.next.has(token)) { node = states[node]!.link; matched = states[node]!.len }
    const next = states[node]!.next.get(token)
    if (next === undefined) { node = matched = 0; continue }
    node = next
    matched++
    if (matched > length) { length = matched; starts.length = 0 }
    if (matched === length && starts.length <= 128) starts.push(i - matched + 1)
  }
  const start = starts.length > 128 || !starts.length ? undefined : select(starts, length)
  return { start: start ?? -1, length, ambiguous: starts.length > 1 && start === undefined }
}

function boxForRun(boxes: readonly TokenBox[], start: number, length: number, expandLines = false): CitationRect[] {
  const matched = boxes.slice(start, start + length)
  const lines = expandLines ? new Set(matched.map(item => item.line)) : undefined
  const source = lines === undefined ? matched : boxes.filter(item => lines.has(item.line))
  const byLine = new Map<number, CitationRect>()
  for (const item of source.flatMap(box => box.extra ? [box, ...box.extra] : [box])) {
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

export function matchOcrCitation(page: OcrPage, chunkText: string | undefined, evidence: CitationEvidence = {}, onAmbiguous?: () => void): CitationRect[] {
  if (page.truncated || chunkText === undefined || chunkText.trim() === '') return []
  const characterMode = characterMatching(chunkText)
  const boxes = evidence.explicit ? exactBoxes(page, characterMode) : characterMode ? characterBoxes(page) : tokenBoxes(page)
  if (boxes.length === 0) return []

  const separator = characterMode ? '' : ' '
  let pageText: string | undefined, starts: number[] = [], context = ''
  const select = (indices: number[], length: number) => {
    if (evidence.regions?.length) {
      indices = indices.filter(i => boxes.slice(i, i + length).some(b => inRegion(b.rect, evidence.regions)
        || b.extra?.some(part => inRegion(part.rect, evidence.regions))))
    }
    if (indices.length < 2) return indices[0]
    if (pageText === undefined) {
      let at = 0
      starts = boxes.map(box => { const start = at; at += box.token.length + separator.length; return start })
      pageText = boxes.map(box => box.token).join(separator)
      context = (evidence.explicit ? exactUnits(evidence.context ?? '', characterMode) : characterMode ? normalizedCharacters(evidence.context ?? '') : tokenize(evidence.context ?? '')).join(separator)
    }
    const candidates = indices.map(index => {
      const last = index + length - 1
      return { start: starts[index]!, end: starts[last]! + boxes[last]!.token.length }
    })
    const pos = chooseOccurrence(pageText, context, candidates)
    return pos === undefined ? undefined : indices[pos]
  }
  if (evidence.explicit) {
    const wanted = exactUnits(chunkText, characterMode)
    if (!wanted.length) return []
    const found = longestRun(wanted, boxes, select)
    if (found.length !== wanted.length) return []
    if (found.ambiguous) { onAmbiguous?.(); return [] }
    return found.start >= 0 ? boxForRun(boxes, found.start, found.length) : []
  }
  let uncertain = false
  const scored: Array<{ score: number; numeric: boolean; rects: CitationRect[] }> = []
  for (const segment of citationSegments(chunkText)) {
    const wanted = characterMode ? normalizedCharacters(segment) : tokenize(segment)
    if (wanted.length === 0) continue
    const { start, length, ambiguous } = longestRun(wanted, boxes, select)
    const minimum = wanted.length <= 2 ? wanted.length : Math.max(4, Math.ceil(wanted.length * 0.75))
    if (ambiguous && length >= minimum) uncertain = true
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
  const { start, length, ambiguous } = longestRun(wanted, boxes, select)
  const minimum = wanted.length <= 4 ? wanted.length : Math.max(3, Math.ceil(wanted.length * 0.4))
  if (start < 0 || length < minimum) { if (uncertain || (ambiguous && length >= minimum)) onAmbiguous?.(); return [] }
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

/**
 * Invalidate both tesseract probes after an install/removal changes what the
 * host can run. The binary probe and the traineddata probe cache independently
 * (60 s each); an install that completes inside that window would otherwise
 * keep reporting the pre-install state until the TTL expired.
 */
export function resetTesseractCaches(): void {
  resetTesseractProbeCache()
  resetTesseractLanguageCache()
}

/** Run the system tesseract binary on a rendered page image. `languages` is
 *  the installed selection the caller already resolved (cache key); when
 *  omitted it is resolved here. The returned page records the set that ran. */
export async function ocrPageWords(
  png: Uint8Array,
  quotedText = '',
  languages?: readonly string[],
  signal?: AbortSignal,
): Promise<OcrPage | undefined> {
  if (signal?.aborted) return undefined
  if (!(await tesseractAvailable())) return undefined
  const release = await tesseractSlots.acquire(1, signal)
  let directory: string | undefined
  try {
    signal?.throwIfAborted()
    directory = await mkdtemp(join(tmpdir(), 'kb-citation-ocr-'))
    const imagePath = join(directory, 'page.png')
    await writeFile(imagePath, png)
    const selected = languages !== undefined && languages.length > 0
      ? [...languages]
      : await selectedTesseractLanguages(quotedText)
    signal?.throwIfAborted()
    const { stdout } = await run(
      'tesseract',
      [imagePath, 'stdout', '--psm', '6', '-l', selected.join('+'), 'tsv'],
      { signal, timeout: TESSERACT_TIMEOUT_MS, maxBuffer: MAX_TSV_BYTES, encoding: 'utf8' },
    )
    const size = readPngSize(png)
    if (size === undefined) return undefined
    return { ...parseOcrTsv(stdout, size.width, size.height), languages: selected }
  } catch (error) {
    return undefined
  } finally {
    release()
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

