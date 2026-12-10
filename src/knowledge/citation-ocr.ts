import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { CitationRect } from './citation-pdf.js'

const run = promisify(execFile)
const TESSERACT_TIMEOUT_MS = 20_000
const MAX_TSV_BYTES = 16 * 1024 * 1024
const MAX_WORDS = 6_000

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

/**
 * Select OCR word boxes for the cited chunk. The quote and the OCR text may
 * differ in punctuation, casing, or a few words, so the longest contiguous
 * token run is used instead of an exact string match.
 */
export function matchOcrCitation(page: OcrPage, chunkText: string | undefined): CitationRect[] {
  if (chunkText === undefined || chunkText.trim() === '') return []
  const wanted = tokenize(chunkText)
  if (wanted.length === 0) return []
  const boxes: TokenBox[] = []
  for (const word of page.words) {
    for (const token of tokenize(word.text)) {
      boxes.push({ token, line: word.line, rect: { x: word.x, y: word.y, w: word.w, h: word.h } })
    }
  }
  if (boxes.length === 0) return []

  // Longest common contiguous token run; one row of dynamic programming keeps
  // memory bounded for a page with thousands of words.
  let bestStart = -1
  let bestLength = 0
  let previous = new Uint16Array(wanted.length + 1)
  let current = new Uint16Array(wanted.length + 1)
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

  const minimum = wanted.length <= 4 ? wanted.length : Math.max(3, Math.ceil(wanted.length * 0.4))
  if (bestStart < 0 || bestLength < minimum) return []

  const byLine = new Map<number, CitationRect>()
  for (const item of boxes.slice(bestStart, bestStart + bestLength)) {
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

/** Run the system tesseract binary on a rendered page image. */
export async function ocrPageWords(png: Uint8Array): Promise<OcrPage | undefined> {
  const directory = await mkdtemp(join(tmpdir(), 'kb-citation-ocr-'))
  const imagePath = join(directory, 'page.png')
  try {
    await writeFile(imagePath, png)
    const { stdout } = await run(
      'tesseract',
      [imagePath, 'stdout', '--psm', '6', 'tsv'],
      { timeout: TESSERACT_TIMEOUT_MS, maxBuffer: MAX_TSV_BYTES, encoding: 'utf8' },
    )
    const size = readPngSize(png)
    if (size === undefined) return undefined
    return parseOcrTsv(stdout, size.width, size.height)
  } catch {
    return undefined
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(() => undefined)
  }
}

function readPngSize(png: Uint8Array): { width: number; height: number } | undefined {
  if (png.length < 24) return undefined
  const signature = [0x89, 0x50, 0x4e, 0x47]
  if (!signature.every((byte, index) => png[index] === byte)) return undefined
  const view = new DataView(png.buffer, png.byteOffset, png.byteLength)
  return { width: view.getUint32(16), height: view.getUint32(20) }
}

