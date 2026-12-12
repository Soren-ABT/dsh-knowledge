import { afterEach, describe, expect, it, vi } from 'vitest'
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { matchOcrCitation, ocrLanguageKey, ocrLanguageKeyFrom, ocrPageWords, parseOcrTsv, resetTesseractCaches, resetTesseractLanguageCache, resetTesseractProbeCache, selectTesseractLanguages } from '../src/knowledge/citation-ocr.js'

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
  resetTesseractLanguageCache()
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

describe('OCR cache language key', () => {
  it('keys on the installed selection, not the requested script', () => {
    expect(ocrLanguageKeyFrom('plain english quote', ['eng'])).toBe('eng')
    // A CJK quote on a host without CJK traineddata is recognized with `eng`;
    // keying on the requested script would create an entry tesseract never runs.
    expect(ocrLanguageKeyFrom('中文测试', ['eng'])).toBe('eng')
    expect(ocrLanguageKeyFrom('中文测试', ['eng', 'chi_sim'])).toBe('eng+chi_sim')
    expect(ocrLanguageKeyFrom('日本語のテスト', ['eng', 'chi_sim', 'jpn'])).toBe('eng+chi_sim+jpn')
    expect(ocrLanguageKeyFrom('한국어 테스트', ['eng', 'kor'])).toBe('eng+kor')
    // A bilingual quote requests the union of the installed sets.
    expect(ocrLanguageKeyFrom('English 中文', ['eng', 'chi_sim'])).toBe('eng+chi_sim')
  })

  it('resolves the key from the installed probe and records the selection used', async () => {
    const { bin } = await fakeTesseract(`if [ "$1" = "--version" ]; then echo 'tesseract 5'; exit 0; fi
if [ "$1" = "--list-langs" ]; then printf 'List of available languages (2):\\neng\\nchi_sim\\n'; exit 0; fi
printf 'level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n5\\t1\\t1\\t1\\t1\\t1\\t95\\t10\\t10\\t20\\t20\\t90\\tword\\n'`)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? '/bin:/usr/bin'}`)
    resetTesseractProbeCache()
    resetTesseractLanguageCache()

    expect(await ocrLanguageKey('中文测试')).toBe('eng+chi_sim')
    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    const page = await ocrPageWords(pngHeader(), '中文测试')
    expect(page?.languages).toEqual(['eng', 'chi_sim'])
    // The cache key can be rebuilt from the returned page's selection.
    expect(page?.languages?.join('+')).toBe(await ocrLanguageKey('中文测试'))
  })

  it('does not let an in-flight binary probe repopulate the cache after a reset', async () => {
    const { dir, bin } = await fakeTesseract('exit 1')
    // Replace the fixture script with one that records every invocation and
    // keeps `--version` in flight long enough to reset the cache mid-probe.
    const calls = join(dir, 'probe-calls.log')
    const path = join(bin, 'tesseract')
    await writeFile(path, `#!/bin/sh
echo "$@" >> '${calls}'
if [ "$1" = "--version" ]; then sleep 0.25; echo 'tesseract 5'; exit 0; fi
if [ "$1" = "--list-langs" ]; then printf 'List of available languages (1):\neng\n'; exit 0; fi
exit 1
`)
    await chmod(path, 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? '/bin:/usr/bin'}`)
    resetTesseractCaches()
    const inFlight = ocrLanguageKey('plain latin')
    // Let the version probe start, then simulate an install/removal reset while
    // it is still running. Its answer must not become the new cache entry.
    await new Promise(resolve => setTimeout(resolve, 60))
    resetTesseractCaches()
    await expect(inFlight).resolves.toBe('eng')
    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    const invocations = (await readFile(calls, 'utf8')).trim().split('\n')
    expect(invocations.filter(line => line === '--version')).toHaveLength(2)
  }, 15_000)

  it('shares one in-flight binary probe between concurrent lookups', async () => {
    const { dir, bin } = await fakeTesseract('exit 1')
    const calls = join(dir, 'probe-calls.log')
    const path = join(bin, 'tesseract')
    await writeFile(path, `#!/bin/sh
echo "$@" >> '${calls}'
if [ "$1" = "--version" ]; then sleep 0.25; echo 'tesseract 5'; exit 0; fi
if [ "$1" = "--list-langs" ]; then printf 'List of available languages (1):\neng\n'; exit 0; fi
exit 1
`)
    await chmod(path, 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? '/bin:/usr/bin'}`)
    resetTesseractCaches()
    // Both callers start while the first `--version` child is still running;
    // they must join that probe instead of spawning a second process.
    const keys = await Promise.all([ocrLanguageKey('plain latin'), ocrLanguageKey('plain latin')])
    expect(keys).toEqual(['eng', 'eng'])
    const invocations = (await readFile(calls, 'utf8')).trim().split('\n')
    expect(invocations.filter(line => line === '--version')).toHaveLength(1)
    expect(invocations.filter(line => line === '--list-langs')).toHaveLength(1)
  }, 15_000)

  it('resetTesseractCaches invalidates both the binary and language probes', async () => {
    const { dir, bin } = await fakeTesseract('exit 1')
    const calls = join(dir, 'probe-calls.log')
    const path = join(bin, 'tesseract')
    await writeFile(path, `#!/bin/sh
echo "$@" >> '${calls}'
if [ "$1" = "--version" ]; then echo 'tesseract 5'; exit 0; fi
if [ "$1" = "--list-langs" ]; then printf 'List of available languages (1):\\neng\\n'; exit 0; fi
exit 1
`)
    await chmod(path, 0o755)
    vi.stubEnv('PATH', `${bin}:${process.env.PATH ?? '/bin:/usr/bin'}`)
    resetTesseractCaches()

    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    // Both probes are cached: a second call spawns nothing.
    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    expect((await readFile(calls, 'utf8')).trim().split('\n')).toHaveLength(2)

    // The install/removal hook drops both caches, so the next lookup probes
    // again instead of reporting the pre-install state for up to a minute.
    resetTesseractCaches()
    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    const invocations = (await readFile(calls, 'utf8')).trim().split('\n')
    expect(invocations.filter(line => line === '--version')).toHaveLength(2)
    expect(invocations.filter(line => line === '--list-langs')).toHaveLength(2)
  })
})

describe('citation OCR boxes', () => {
  it.each(['Balance', '余额'])('keeps numeric meaning in explicit quotes for %s', label => {
    const scan = (...values: string[]) => parseOcrTsv(['header', ...[label, ...values].map((text, i) => word(text, i*100, 30, 60, 18))].join('\n'), 700, 100)
    const match = (amount: string, ...values: string[]) => matchOcrCitation(scan(...values), label + ' ' + amount, { explicit: true })
    for (const [operator, tail] of [['!=', '='], ['<>', '>'], ['!==', '==']] as const) {
      expect(match(tail + ' 5', ...operator, '5')).toEqual([])
      expect(match(operator + ' 5', ...operator, '5')).toHaveLength(1)
    }
    expect(match('≤ 5%', '≥', '5', '%')).toEqual([])
    expect(match('≤ 5%', '≤', '5', '%')).toHaveLength(1)
    expect(match('(500)', '500')).toEqual([])
    expect(match('500', '(', '500', ')')).toEqual([])
    expect(match('(500)', '(', '500', ')')).toHaveLength(1)
    expect(match('500', '500', '‰')).toEqual([])
    expect(match('−500', '500')).toEqual([])
    expect(match('500', '−500')).toEqual([])
    expect(match('500', '-', '500')).toEqual([])
    expect(match('−500', '-', '500')).toHaveLength(1)
    expect(match('-500', '−500')).toHaveLength(1)
    for (const separator of ["'", '’', 'ʼ', '٬', '٫']) {
      expect(match('1', '1', separator, '500')).toEqual([])
      expect(match('1' + separator + '500', '1', separator, '500')).toHaveLength(1)
    }
    expect(match('500', '500.01')).toEqual([])
    expect(match('500', '500e-3')).toEqual([])
    expect(match('500', '500', 'e', '-', '3')).toEqual([])
    expect(match('500e-3', '500', 'e', '-', '3')).toHaveLength(1)
    expect(match('1', '1', '500.00')).toEqual([])
    expect(match('1 500.00', '1', '500.00')).toHaveLength(1)
    expect(match('50', '-.50')).toEqual([])
    expect(match('.50', '50')).toEqual([])
    expect(match('50', '-', '.', '50')).toEqual([])
    expect(match('-.50', '-', '.', '50')).toHaveLength(1)
    expect(match('-.50', '-.50')).toHaveLength(1)
    expect(match('500', '500', '.', '01')).toEqual([])
    expect(match('500', '500', '%')).toEqual([])
    expect(match('500', '$', '500')).toEqual([])
    expect(match('500.01', '500', '.', '01')[0]!.w).toBeCloseTo(360 / 700)
    expect(match('500%', '500', '%')).toHaveLength(1)
    expect(match('-$500', '-', '$', '500')).toHaveLength(1)
    expect(match('1,500', '1,', '500')).toHaveLength(1)
  })

  it('declines highlights when the TSV word limit cuts off an additional occurrence', () => {
    const row = word('Balance', 20, 40, 60, 20)
    const tsv = ['header', row, ...Array(5999).fill(word('other', 90, 40, 50, 20))].join('\n')
    expect(matchOcrCitation(parseOcrTsv(tsv, 200, 100), 'Balance', { explicit: true })).toHaveLength(1)
    const cut = parseOcrTsv(tsv + '\n' + row, 200, 100)
    expect(cut.truncated).toBe(true)
    expect(matchOcrCitation(cut, 'Balance', { explicit: true })).toEqual([])
  })

  it('locates repeated words from the source context or reports ambiguity', () => {
    const lines = ['Cedar', 'Balance is owed', 'Lilac', 'Balance is owed']
    const tsv = ['header', ...lines.flatMap((line, i) => line.split(' ').map((text, j) => word(text, 30 + 70*j, 100*i, 60, 20, i + 1)))].join('\n')
    const page = parseOcrTsv(tsv, 1000, 500), ambiguous = vi.fn()
    expect(matchOcrCitation(page, 'Balance is owed', {}, ambiguous)).toEqual([])
    expect(ambiguous).toHaveBeenCalledOnce()
    expect(matchOcrCitation(page, 'Balance is owed Tuesday', { explicit: true })).toEqual([])
    expect(matchOcrCitation(page, 'Balance is owed', { context: 'Lilac. Balance is owed' }).map(box => box.y)).toEqual([.6])
  })

  it('parses normalized word boxes from tesseract TSV', () => {
    const tsv = ['level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext', word('refunds', 100, 50, 200, 20)].join('\n')
    const page = parseOcrTsv(tsv, 1000, 500)
    expect(page.words).toHaveLength(1)
    expect(page.words[0]).toMatchObject({ text: 'refunds', x: 0.1, y: 0.1, w: 0.2, h: 0.04 })
  })

  it('keeps equal line and paragraph numbers in separate blocks distinct', () => {
    const page = parseOcrTsv(['header', word('travel', 40, 100, 80, 20), word('refund', 130, 100, 80, 20),
      word('different', 640, 100, 80, 20).replace(/^5\t1\t1/, '5\t1\t2')].join('\n'), 1000, 500)
    expect(page.words[0]!.line).not.toEqual(page.words[2]!.line)
    const boxes = matchOcrCitation(page, 'travel refund different')
    expect(boxes).toHaveLength(2)
    expect(boxes.every(box => box.w < 0.25)).toBe(true)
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

  it('keeps an abbreviation inside the quote so duplicate rows resolve to the cited one', () => {
    const words = [
      'FALSIFYING', 'BUSINESS', 'RECORDS', '-1ST', 'DEGREE', '(Check', 'No.',
    ]
    const row = (count: number, check: string, line: number): string[] => [
      word(String(count), 100, line === 2 ? 400 : 600, 20, 20, line),
      ...words.map((token, index) => word(token, 130 + index * 70, line === 2 ? 400 : 600, 65, 20, line)),
      word(check, 650, line === 2 ? 400 : 600, 60, 20, line),
      word('$35,000)', 720, line === 2 ? 400 : 600, 70, 20, line),
    ]
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      ...row(25, '002908;', 2),
      ...row(34, '003006;', 3),
    ].join('\n')
    const page = parseOcrTsv(tsv, 1000, 800)
    const boxes = matchOcrCitation(page, '34 FALSIFYING BUSINESS RECORDS -1ST DEGREE (Check No. 003006; $35,000)')
    expect(boxes).toHaveLength(1)
    expect(boxes[0]!.y).toBeCloseTo(0.75)
  })

  it('prefers table rows over repeated court captions and expands to the full line', () => {
    const tsv = [
      'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext',
      word('SUPREME', 100, 100, 90, 20, 1),
      word('COURT', 200, 100, 60, 20, 1),
      word('OF', 270, 100, 20, 20, 1),
      word('THE', 300, 100, 30, 20, 1),
      word('STATE', 340, 100, 50, 20, 1),
      word('OF', 400, 100, 20, 20, 1),
      word('NEW', 430, 100, 35, 20, 1),
      word('YORK', 475, 100, 45, 20, 1),
      word('25', 100, 400, 20, 20, 2),
      word('FALSIFYING', 130, 400, 90, 20, 2),
      word('BUSINESS', 230, 400, 80, 20, 2),
      word('RECORDS', 320, 400, 75, 20, 2),
      word('-1ST', 405, 400, 40, 20, 2),
      word('DEGREE', 455, 400, 60, 20, 2),
      word('(Check', 525, 400, 50, 20, 2),
      word('No.', 585, 400, 30, 20, 2),
      word('002908;', 625, 400, 60, 20, 2),
      word('$35,000)', 695, 400, 70, 20, 2),
    ].join('\n')
    const page = parseOcrTsv(tsv, 1000, 500)
    const boxes = matchOcrCitation(page, 'SUPREME COURT OF THE STATE OF NEW YORK\n25 FALSIFYING BUSINESS RECORDS -1ST DEGREE (Check No. 002908; $35,000)')
    expect(boxes).toHaveLength(1)
    expect(boxes[0]!.y).toBeCloseTo(0.8)
    expect(boxes[0]!.x).toBeCloseTo(0.1)
    expect(boxes[0]!.w).toBeCloseTo(0.66)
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
