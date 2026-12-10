import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { matchOcrCitation, ocrPageWords, parseOcrTsv, resetTesseractProbeCache, selectTesseractLanguages } from '../src/knowledge/citation-ocr.js'

function word(text: string, left: number, top: number, width: number, height: number, line = 1): string {
  return ['5', '1', '1', String(line), '1', '95', String(left), String(top), String(width), String(height), '90', text].join('\t')
}

/** Minimal PNG header: tesseract only needs the box dimensions for the TSV. */
function pngHeader(width = 100, height = 100): Uint8Array {
  const png = Buffer.alloc(24)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0)
  png.writeUInt32BE(width, 16)
  png.writeUInt32BE(height, 20)
  return png
}

const tempDirs: string[] = []

afterEach(async () => {
  vi.unstubAllEnvs()
  resetTesseractProbeCache()
  await Promise.all(tempDirs.splice(0).map(dir => rm(dir, { recursive: true, force: true }).catch(() => undefined)))
})

async function fakeTesseract(body: string): Promise<{ dir: string; bin: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-citation-ocr-test-'))
  tempDirs.push(dir)
  const bin = join(dir, 'bin')
  await mkdir(bin, { recursive: true })
  const path = join(bin, 'tesseract')
  await writeFile(path, `#!/bin/sh\n${body}\n`)
  await chmod(path, 0o755)
  return { dir, bin }
}

describe('citation OCR boxes', () => {
  it('parses normalized word boxes from tesseract TSV', () => {
    const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext', word('refunds', 100, 50, 200, 20)].join('\n')
    const page = parseOcrTsv(tsv, 1000, 500)
    expect(page.words).toHaveLength(1)
    expect(page.words[0]).toMatchObject({ text: 'refunds', x: 0.1, y: 0.1, w: 0.2, h: 0.04 })
  })

  it('finds the longest run for a quote despite punctuation differences', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      word('travel', 40, 100, 80, 20),
      word('is', 130, 100, 20, 20),
      word('reimbursed', 160, 100, 140, 20),
      word('within', 310, 100, 80, 20),
      word('14', 400, 100, 30, 20),
      word('days.', 440, 100, 60, 20),
      word('Something', 40, 200, 120, 20),
    ].join('\n')
    const page = parseOcrTsv(tsv, 1000, 500)
    const boxes = matchOcrCitation(page, '"Travel is reimbursed within 14 days."')
    expect(boxes).toHaveLength(1)
    expect(boxes[0]!.x).toBeCloseTo(0.04)
    expect(boxes[0]!.w).toBeCloseTo(0.46)
  })

  it('matches CJK quotes character by character and merges boxes per line', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      word('中文', 100, 100, 80, 20, 1),
      word('测试', 190, 100, 80, 20, 1),
      word('第一条', 100, 150, 120, 20, 2),
    ].join('\n')
    const page = parseOcrTsv(tsv, 1000, 500)
    const boxes = matchOcrCitation(page, '中文测试第一条')
    expect(boxes).toHaveLength(2)
    expect(boxes[0]!.x).toBeCloseTo(0.1)
    expect(boxes[0]!.w).toBeCloseTo(0.17)
    expect(boxes[1]!.y).toBeCloseTo(0.3)
    expect(boxes[1]!.w).toBeCloseTo(0.12)
  })

  it('returns no boxes when the quote is absent', () => {
    const page = parseOcrTsv(['header', word('refund', 10, 10, 50, 20)].join('\n'), 500, 500)
    expect(matchOcrCitation(page, 'travel policy')).toEqual([])
  })
})

describe('tesseract process gate', () => {
  it('caps concurrent recognitions at two and rejects when the waiter list is full', async () => {
    const { bin } = await fakeTesseract(`if [ "$1" = "--version" ]; then echo 'tesseract 5'; exit 0; fi
sleep 0.5
printf 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n5\t1\t1\t1\t1\t1\t95\t10\t10\t20\t20\t90\tword\n'`)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? '/bin:/usr/bin'}`)
    resetTesseractProbeCache()
    const results = await Promise.allSettled(Array.from({ length: 11 }, () => ocrPageWords(pngHeader())))
    const rejected = results.filter(result => result.status === 'rejected')
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ status: 429, code: 'ocr_busy' })
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(10)
  }, 15_000)

  it('probes a missing tesseract once and fails fast afterwards', async () => {
    const { dir, bin } = await fakeTesseract('sleep 0.01; exit 1')
    const calls = join(dir, 'calls.log')
    // Replace the script with one that records every invocation and always
    // fails, then call twice. A cached negative probe means one invocation.
    const path = join(bin, 'tesseract')
    await writeFile(path, `#!/bin/sh\necho "$@" >> '${calls}'\nexit 1\n`)
    await chmod(path, 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? '/bin:/usr/bin'}`)
    resetTesseractProbeCache()
    await expect(ocrPageWords(pngHeader())).resolves.toBeUndefined()
    await expect(ocrPageWords(pngHeader())).resolves.toBeUndefined()
    const invocations = (await readFile(calls, 'utf8')).trim().split('\n').filter(Boolean)
    expect(invocations).toEqual(['--version'])
  })
})

describe('selectTesseractLanguages', () => {
  it('adds the installed traineddata for the quoted script', () => {
    expect(selectTesseractLanguages('中文测试', ['eng', 'chi_sim', 'jpn'])).toEqual(['eng', 'chi_sim'])
    expect(selectTesseractLanguages('ひらがな', ['eng', 'chi_sim', 'jpn'])).toEqual(['eng', 'jpn'])
    expect(selectTesseractLanguages('plain latin', ['eng', 'chi_sim'])).toEqual(['eng'])
  })

  it('falls back to English when the needed traineddata is absent', () => {
    expect(selectTesseractLanguages('中文测试', ['eng'])).toEqual(['eng'])
  })
})

describe('short latin quotes', () => {
  it('does not match inside a longer word', () => {
    const page = parseOcrTsv(
      ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
        '5\t1\t1\t1\t1\t1\t100\t100\t200\t40\t95\tquick'].join('\n'),
      1000, 1000,
    )
    expect(matchOcrCitation(page, 'q')).toEqual([])
  })
})
