import { foldCitationWhitespace, joinCitationRows, normalizeCitationGlyphs, splitsNumber } from '../../shared/quantity-boundaries.mjs'
import { chooseOccurrence, inRegion, type CitationEvidence } from './citation-occurrence.js'
import { Capacity, SharedResources } from './shared-work.js'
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

// Install/removal invalidates completed probes across all mounts. Running
// children and their last-viewer cancellation belong to only one mount.
let binaryGeneration = 0
let languageGeneration = 0
export function resetTesseractProbeCache(): void { binaryGeneration++ }
export function resetTesseractLanguageCache(): void { languageGeneration++ }

class Probe<T> {
  private readonly pending = new SharedResources<T>()
  private cached?: { generation: number; at: number; value: T }

  async read(generation: number, signal: AbortSignal | undefined, load: (owner: AbortSignal) => Promise<T>): Promise<T> {
    signal?.throwIfAborted()
    if (this.cached?.generation === generation && Date.now() - this.cached.at < TESSERACT_PROBE_TTL_MS) return this.cached.value
    return this.pending.run(String(generation), signal, async owner => {
      const value = await load(owner)
      owner.throwIfAborted()
      if (!this.cached || generation >= this.cached.generation) this.cached = { at: Date.now(), generation, value }
      return value
    })
  }
}

export class CitationOcrRuntime {
  private readonly version = new Probe<boolean>()
  private readonly languages = new Probe<string[]>()
  private readonly children = new Set<Promise<void>>()

  async execute(args: string[], signal?: AbortSignal, recognition = false): Promise<string> {
    signal?.throwIfAborted()
    const task = run('tesseract', args, {
      // Page concurrency is already bounded by the two recognition slots.
      // Extra OpenMP threads contend with embeddings and can stall a click.
      ...(recognition && !process.env.OMP_THREAD_LIMIT
        ? { env: { ...process.env, OMP_THREAD_LIMIT: '1' } } : {}),
      timeout: recognition ? TESSERACT_TIMEOUT_MS : TESSERACT_PROBE_TIMEOUT_MS,
      maxBuffer: recognition ? MAX_TSV_BYTES : 64 * 1024, encoding: 'utf8', killSignal: 'SIGKILL',
    })
    // execFile's abort rejection can precede close. Keep the capacity slot
    // and the mount's drain barrier until the process actually exits.
    const closed = new Promise<void>(resolve => task.child.once('close', () => resolve()))
    this.children.add(closed)
    const cancel = () => { task.child.kill('SIGKILL') }
    signal?.addEventListener('abort', cancel, { once: true })
    try { return (await task).stdout }
    finally {
      await closed
      signal?.removeEventListener('abort', cancel)
      this.children.delete(closed)
    }
  }

  async drain(): Promise<void> { await Promise.all(this.children) }

  available(signal?: AbortSignal): Promise<boolean> {
    return this.version.read(binaryGeneration, signal, async owner =>
      this.execute(['--version'], owner).then(() => true, () => false))
  }

  installed(signal?: AbortSignal): Promise<string[]> {
    return this.languages.read(languageGeneration, signal, async owner =>
      this.execute(['--list-langs'], owner)
        .then(stdout => stdout.split(/\r?\n/).map(line => line.trim()).filter(line => line !== '' && !/^List of available languages/i.test(line)))
        .catch(() => ['eng']))
  }
}

const defaultRuntime = new CitationOcrRuntime()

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
export async function selectedTesseractLanguages(text: string, signal?: AbortSignal, runtime = defaultRuntime): Promise<string[]> {
  // Reuse the cached binary probe: a host without tesseract must not spawn a
  // `--list-langs` process on every citation click just to build a cache key.
  if (!(await runtime.available(signal))) return selectTesseractLanguages(text, [])
  return selectTesseractLanguages(text, await runtime.installed(signal))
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

// An explicit sign, decimal or percent can wrap. Two runs of digits
// on separate rows are never evidence for a thousands grouping.
// Normalize each word before recording offsets since NFKC can change length.
function normalizeExact(text: string): string {
  return normalizeCitationGlyphs(text).replace(/−/gu, '-')
}

function* exactSpans(normalized: string, characters: boolean) {
  // Keep comparisons, accounting parentheses and per-unit suffixes on
  // the amount. Otherwise the opposite condition can look like an exact run.
  const pattern = /(?:[!<>≤≥≠≈=~](?:[ \t]*[=<>]){0,2}[ \t]*)?(?:\([ \t]*)?(?:(?:[+±∓\p{Pd}][ \t]*)?\p{Sc}[ \t]*|\p{Sc}[ \t]*[+±∓\p{Pd}][ \t]*|[+±∓\p{Pd}][ \t]*)?(?:\p{N}+(?:[ \t]+\p{N}{3}(?!\p{N}))*(?:[ \t]+\p{N}+(?=[ \t]*[/⁄∕][ \t]*\p{N}))?(?:[ \t]*[.,'’ʼ٬٫/⁄∕:∶][ \t]*\p{N}+)*|[.,][ \t]*\p{N}+)(?:[ \t]*(?:[⁺⁻₊₋][ \t]*)?[⁰¹²³⁴⁵⁶⁷⁸⁹₀-₉]+)?(?:[ \t]*(?:[Ee]|\^|\*\*)[ \t]*(?:[({][ \t]*)?(?:[+±∓\p{Pd}][ \t]*)?\p{N}+(?:[ \t]*[)}])?)?(?:[ \t]*(?:[%‰‱٪]|\p{Sc}(?![ \t]*(?:[+±∓\p{Pd}][ \t]*)?(?:[.,][ \t]*)?\p{N})))?(?:[ \t]*\))?|\p{L}+|[\p{Sm}\p{Pd}°!~*^·/⁄∕(){}\[\]]/gu
  const joined = joinCitationRows(normalized)
  for (const match of joined.matchAll(pattern)) {
    // Preserve mixed fractions as distinct from an improper fraction
    // such as 51/2 while folding separators split across OCR words.
    const unit = match[0].replace(/(\p{N})[ \t]+(?=\p{N}+[ \t]*[/⁄∕][ \t]*\p{N})/gu, '$1_').replace(/[ \t]/g, '')
    const tokens = characters && /^\p{L}/u.test(unit) ? [...unit] : [unit]
    yield { start: match.index, end: match.index + match[0].length, tokens }
  }
}

function exactUnits(text: string, characters: boolean): string[] {
  const normalized = foldCitationWhitespace(normalizeExact(text))
  return [...exactSpans(normalized, characters)].flatMap(span => span.tokens)
}

function exactBoxes(page: OcrPage, characters: boolean) {
  const boxes: (TokenBox & { start: number; stop: number })[] = []
  const starts: number[] = []
  let at = 0
  const text = page.words.map((word, index) => {
    starts.push(at)
    const value = normalizeExact(word.text)
    at += value.length + 1
    const next = page.words[index + 1]
    return next ? value + (next.line === word.line ? ' ' : '\n') : value
  }).join('')
  let first = 0
  const geometry = ({ line, x, y, w, h }: OcrWord) => ({ line, rect: { x, y, w, h } })
  for (const span of exactSpans(text, characters)) {
    while (first + 1 < starts.length && starts[first + 1]! <= span.start) first++
    let end = first + 1
    while (end < starts.length && starts[end]! < span.end) end++
    const box = geometry(page.words[first]!)
    const extra = end === first + 1 ? undefined : page.words.slice(first + 1, end).map(geometry)
    // A whole line of unsegmented text can share one OCR rectangle. Check
    // the boundaries of the quoted characters inside it, not just the box.
    let start = span.start
    for (const token of span.tokens) {
      const stop = span.tokens.length === 1 ? span.end : start + token.length
      boxes.push({ token, ...box, extra, start, stop })
      start = stop
    }
  }
  return { text, boxes }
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

// On a skewed scan the union of a long line can overlap both adjacent
// lines. Trim opposite corners only where every word still has at least
// 80% of its height covered at its center. Preserve the enclosing box for
// scrolling and for clients without angled highlights.
function fitOcrLine(words: CitationRect[]): CitationRect {
  const first = words[0]!
  if (words.length === 1) return first
  let x = first.x, y = first.y, right = x + first.w, bottom = y + first.h
  for (const word of words) {
    x = Math.min(x, word.x)
    y = Math.min(y, word.y)
    right = Math.max(right, word.x + word.w)
    bottom = Math.max(bottom, word.y + word.h)
  }
  const box = { x, y, w: right - x, h: bottom - y }
  if (words.length < 4 || box.w <= 0 || box.h <= 0) return box
  let down = 0.75, up = 0.75
  for (const word of words) {
    const u = (word.x + word.w / 2 - x) / box.w
    const above = (word.y - y + 0.1 * word.h) / box.h
    const below = (bottom - word.y - 0.9 * word.h) / box.h
    down = Math.min(down, above / u, below / (1 - u))
    up = Math.min(up, above / (1 - u), below / u)
  }
  if (down >= 0.25 && up < 0.25) return { ...box, tilt: down }
  if (up >= 0.25 && down < 0.25) return { ...box, tilt: -up }
  return box
}

function boxForRun(boxes: readonly TokenBox[], start: number, length: number, expandLines = false): CitationRect[] {
  const matched = boxes.slice(start, start + length)
  const lines = expandLines ? new Set(matched.map(item => item.line)) : undefined
  const source = lines === undefined ? matched : boxes.filter(item => lines.has(item.line))
  const byLine = new Map<number, CitationRect[]>()
  for (const item of source.flatMap(box => box.extra ? [box, ...box.extra] : [box])) {
    const line = byLine.get(item.line)
    if (line) line.push(item.rect)
    else if (byLine.size < 40) byLine.set(item.line, [item.rect])
  }
  return [...byLine.values()].map(fitOcrLine)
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
  const exact = evidence.explicit ? exactBoxes(page, characterMode) : undefined
  const boxes = exact?.boxes ?? (characterMode ? characterBoxes(page) : tokenBoxes(page))
  if (boxes.length === 0) return []

  const separator = characterMode ? '' : ' '
  let pageText: string | undefined, starts: number[] = [], context = ''
  const select = (indices: number[], length: number) => {
    // Only a candidate's outer boundaries can split a quantity. Checking
    // every unrelated OCR word is costly on dense pages (up to 6,000 words).
    if (exact) indices = indices.filter(i => !splitsNumber(exact.text, exact.boxes[i]!.start)
      && !splitsNumber(exact.text, exact.boxes[i + length - 1]!.stop))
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
    const minimum = wanted.length <= 4 ? wanted.length : Math.ceil(wanted.length * 0.75)
    if (ambiguous && length >= minimum) uncertain = true
    if (start < 0 || length < minimum) continue
    // A table row or list item that starts exactly where the quote starts is a
    // stronger signal than a longer match in the middle of a repeated header.
    const anchored = boxes[start]?.token === wanted[0]
    scored.push({
      score: length + (anchored ? 4 : 0),
      numeric: /\p{N}/u.test(segment),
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
    // cited row. Take up to twelve rows in score order.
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
  runtime = defaultRuntime,
): Promise<OcrPage | undefined> {
  if (signal?.aborted) return undefined
  if (!(await runtime.available(signal))) return undefined
  const release = await tesseractSlots.acquire(1, signal)
  let directory: string | undefined
  try {
    signal?.throwIfAborted()
    directory = await mkdtemp(join(tmpdir(), 'kb-citation-ocr-'))
    const imagePath = join(directory, 'page.png')
    await writeFile(imagePath, png)
    const selected = languages !== undefined && languages.length > 0
      ? [...languages]
      : await selectedTesseractLanguages(quotedText, signal, runtime)
    signal?.throwIfAborted()
    const stdout = await runtime.execute([imagePath, 'stdout', '--psm', '6', '-l', selected.join('+'), 'tsv'], signal, true)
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

