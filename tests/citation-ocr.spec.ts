import { partialUnitQuotes } from './helpers/citation-quotes.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { CitationOcrRuntime, selectedTesseractLanguages, matchOcrCitation, ocrLanguageKey, ocrLanguageKeyFrom, ocrPageWords, parseOcrTsv, resetTesseractCaches, resetTesseractLanguageCache, resetTesseractProbeCache, selectTesseractLanguages } from '../src/knowledge/citation-ocr.js'
import { matchCitation } from '../src/knowledge/citation-pdf.js'
import { exactCitationOffset } from '../src/knowledge/citation-text.js'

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

// Replace only the executable, not the child-process protocol or timeouts.
// Node is available on every CI platform, including Windows without a shell.
const fixture = vi.hoisted(() => ({
  calls: [] as string[], closed: [] as string[], delay: '', missing: false,
  threads: [] as (string | undefined)[],
}))
vi.mock('../src/knowledge/system-tool.js', () => ({ systemTool: () => process.execPath }))
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>()
  const { promisify } = await import('node:util')
  const execute = promisify(actual.execFile)
  const script = [
    "const args = process.argv.slice(1)",
    "if (args[0] === '--version') console.log('tesseract 5')",
    "else if (args[0] === '--list-langs') console.log('List of available languages (2):\\neng\\nchi_sim')",
    "else if (args.at(-1) === 'tsv') console.log('header\\n5\\t1\\t1\\t1\\t1\\t1\\t10\\t10\\t20\\t20\\t90\\tword')",
    "else process.exit(1)",
  ].join('\n')
  return { ...actual, execFile: Object.assign(vi.fn(), {
    [promisify.custom]: (file: string, args: string[], options: import('node:child_process').ExecFileOptions) => {
      if (file !== process.execPath) throw new Error('Unexpected test program')
      fixture.calls.push(args.join(' '))
      fixture.threads.push((options.env ?? process.env).OMP_THREAD_LIMIT)
      const delay = fixture.delay && args.includes(fixture.delay) ? 'setTimeout(() => {}, 5000)\n' : ''
      const child = execute(process.execPath, ['-e', fixture.missing ? 'process.exit(1)' : delay + script, '--', ...args], options)
      child.child.once('close', () => fixture.closed.push(args.join(' ')))
      return child
    },
  }) }
})

afterEach(() => {
  vi.unstubAllEnvs()
  fixture.calls.length = fixture.closed.length = fixture.threads.length = 0
  fixture.delay = ''
  fixture.missing = false
  resetTesseractCaches()
})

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
    resetTesseractCaches()
    const inFlight = ocrLanguageKey('plain latin')
    // Let the version probe start, then simulate an install/removal reset while
    // it is still running. Its answer must not become the new cache entry.
    await Promise.resolve() // SharedResources starts the owner on the next microtask.
    expect(fixture.calls).toEqual(['--version'])
    resetTesseractCaches()
    await expect(inFlight).resolves.toBe('eng')
    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    const invocations = fixture.calls
    expect(invocations.filter(line => line === '--version')).toHaveLength(2)
  }, 15_000)

  it('shares one in-flight binary probe between concurrent lookups', async () => {
    resetTesseractCaches()
    // Both callers start while the first `--version` child is still running;
    // they must join that probe instead of spawning a second process.
    const keys = await Promise.all([ocrLanguageKey('plain latin'), ocrLanguageKey('plain latin')])
    expect(keys).toEqual(['eng', 'eng'])
    const invocations = fixture.calls
    expect(invocations.filter(line => line === '--version')).toHaveLength(1)
    expect(invocations.filter(line => line === '--list-langs')).toHaveLength(1)
  }, 15_000)

  it('resetTesseractCaches invalidates both the binary and language probes', async () => {
    resetTesseractCaches()

    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    // Both probes are cached: a second call spawns nothing.
    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    expect(fixture.calls).toHaveLength(2)

    // The install/removal hook drops both caches, so the next lookup probes
    // again instead of reporting the pre-install state for up to a minute.
    resetTesseractCaches()
    expect(await ocrLanguageKey('plain latin')).toBe('eng')
    const invocations = fixture.calls
    expect(invocations.filter(line => line === '--version')).toHaveLength(2)
    expect(invocations.filter(line => line === '--list-langs')).toHaveLength(2)
  })
})

describe('citation OCR boxes', () => {
  it.each([1, -1])('follows a tilted row without shading the neighboring row (%i)', direction => {
    const text = 'The requested material was available today'
    const words = text.split(' ').map((s, i) => word(s, 20 + 100 * i, 80 + direction * i * 3, 82, 14))
    const page = parseOcrTsv(['header', ...words].join('\n'), 800, 600)
    const [box] = matchOcrCitation(page, text, { explicit: true })
    expect(Math.sign(box.tilt!)).toBe(direction)
    expect(Math.abs(box.tilt!)).toBeGreaterThan(0.4)
    for (const item of page.words) {
      const u = (item.x + item.w / 2 - box.x) / box.w
      const start = box.y + box.h * (direction === 1 ? u : 1 - u) * Math.abs(box.tilt!)
      const end = start + box.h * (1 - Math.abs(box.tilt!))
      expect(start).toBeLessThanOrEqual(item.y + item.h * 0.11)
      expect(end).toBeGreaterThanOrEqual(item.y + item.h * 0.89)
      expect((end - start) * 600).toBeLessThan(19)
    }
  })

  it('keeps a horizontal row rectangular', () => {
    const text = 'The permit is effective today'
    const words = text.split(' ').map((s, i) => word(s, i * 90, 70, 80, 14))
    const page = parseOcrTsv(['header', ...words].join('\n'), 600, 200)
    expect(matchOcrCitation(page, text, { explicit: true })[0]?.tilt).toBeUndefined()
  })

  it.each([['−', '500'], ['500', '%'], ['$', '-500'], ['500', '.01']])('keeps a wrapped amount together across lines %s %s', (a, b) => {
    const page = parseOcrTsv(['header', word(a, 20, 10, 40, 20, 1), word(b, 30, 60, 45, 20, 2)].join('\n'), 200, 100)
    expect(matchOcrCitation(page, '500', { explicit: true })).toEqual([])
    expect(matchOcrCitation(page, a + b, { explicit: true }).map(rect => rect.y)).toEqual([.1, .6])
  })

  it.each([
    ['Value 1.2 × 10⁻³', '10⁻³'], ['Value 1.2 × 10^{-3}', '10^{-3}'],
    ['5 ± 2', '5'], ['5 ± 2', '± 2'], ['5 ± 2', '2'],
    ['Balance 500-', 'Balance 500'], ['Balance 500 −', 'Balance 500'],
    ['Value 1.2 × 10⁻³', 'Value 1.2'], ['Value 1.2 × 10^{-3}', 'Value 1.2'],
    ['Value 10^{-2}', '-2'], ['Value 10^{-2}', 'Value 10^{-2'], ['10 ^ { + 2 }', '+ 2'],
    ['Limit ≤ . 50', '. 50'], ['Limit > , 25', ', 25'],
    ['Count was 10^6', 'Count was 10'], ['Value 10 ^ − 2', 'Value 10'], ['10 ^ -2', '-2'],
    ['Value 10^(+2)', 'Value 10'], ['Value 10**6', 'Value 10'],
    ...partialUnitQuotes,
    ['Value 10⁻²', 'Value 10'], ['Value 10 ⁻ ²', 'Value 10'], ['Value 10⁺²', 'Value 10'],
    ['Value 10²', 'Value 102'], ['Value 10₂', 'Value 102'], ['Value 10²', 'Value 10₂'],
    ['Scale 12 × 3', 'Scale 12 ÷ 3'], ['Scale 12 * 3', 'Scale 12 3'], ['Scale 12 ^ 3', 'Scale 12 3'],
  ])('preserves the mathematical meaning of %s in exact matching', (text, wrong) => {
    const words = text.split(' ').map((token, i) => word(token, i * 50, 20, 40, 18))
    const page = parseOcrTsv(['header', ...words].join('\n'), Math.max(400, words.length * 50 + 50), 100)
    expect(matchOcrCitation(page, wrong, { explicit: true })).toEqual([])
    expect(matchOcrCitation(page, text, { explicit: true })).toHaveLength(1)
  })

  it.each(['5 1/2%', '5 ½%', '5½%', '5 1 / 2%'])('keeps the entire mixed amount %s in a quote', amount => {
    const words = ('Fee ' + amount).split(' ').map((value, i) => word(value, i * 50, 20, 40, 18))
    const page = parseOcrTsv(['header', ...words].join('\n'), 400, 100)
    for (const part of ['Fee 5', '1/2%', '½%', 'Fee 51/2%', 'Fee 51⁄2%']) {
      expect(matchOcrCitation(page, part, { explicit: true })).toEqual([])
    }
    expect(matchOcrCitation(page, 'Fee ' + amount, { explicit: true })).toHaveLength(1)
  })

  it.each(['/', '⁄', '∕', '／'])('keeps both sides of a fraction with separator %s in an explicit quote', separator => {
    const page = parseOcrTsv(['header', word('1', 15, 10, 20, 18, 1), word(separator, 36, 10, 15, 18, 1),
      word('2%', 10, 60, 25, 20, 2)].join('\n'), 200, 100)
    for (const fragment of ['1', '2%']) expect(matchOcrCitation(page, fragment, { explicit: true })).toEqual([])
    expect(matchOcrCitation(page, '1' + separator + '2%', { explicit: true }).map(rect => rect.y)).toEqual([.1, .6])
  })

  it.each(['Page 1-2', 'Section 3 – 4', '2020–2021', 'Page 1.2', 'Chapter 10 ± 2'])(
    'keeps unrelated numbers on a later line out of a quote before %s', label => {
      const quote = 'Revenue 42'
      const text = quote + '\n' + label
      const lines = [quote, label].map((text, i) => ({ text, x: 1, y: 1 + 20 * i, w: 80, h: 8 }))
      const pdf = { width: 100, height: 100, text, lines }
      const scan = parseOcrTsv(['header', word(quote, 1, 1, 80, 8, 1), word(label, 1, 21, 80, 8, 2)].join('\n'), 100, 100)
      expect(exactCitationOffset(text, quote)).toBe(0)
      expect(matchCitation(pdf, quote, { explicit: true }).boxes).toHaveLength(1)
      expect(matchOcrCitation(scan, quote, { explicit: true })).toHaveLength(1)
    },
  )

  it.each([
    ['5 mg/kg ± 1 mg/kg', '5 mg/kg'], ['5 mg/kg ± 1 mg/kg', '1 mg/kg'],
    ['5 mg / kg ± 1 mg / kg', '± 1 mg / kg'], ['5 m/s² ± 1 m/s²', '5 m/s²'],
    ['5 W·m⁻² ± 1 W·m⁻²', '1 W·m⁻²'], ['5 kg·m/s^2 +/- 1 kg·m/s^2', '5 kg·m/s^2'],
    ['5 kg·m/s^2 +/- 1 kg·m/s^2', '1 kg·m/s^2'], ['5 mg/kg/day – 10 mg/kg/day', '5 mg/kg/day'],
    ...['∓', '±', '–', '—', '‒', '‑', '−', '﹣', '－', '+', '-'].flatMap(sign => [
      ['Tolerance ' + sign + '5%', '5%'], [sign + '500', '500'], [sign + ' . 50', '. 50'],
      [sign + ' € 5', '€ 5'], ['€ ' + sign + ' 5', sign + ' 5'], ['500' + sign, '500'],
    ]),
    ...['℃', '℉', '㎎', '㎏', '㎥', '㎧', 'Ω', 'μm', '°C', '㎯'].map(unit => ['5' + unit, '5']),
    ['5 m2/s', '5 m2'], ['5 m2', '5 m'], ['5 mWh', '5 mW'], ['5mWh', '5'], ['5 mg/kg', '5 mg'], ['5 mg / kg', '5 mg'],
    ['5 m²', '5 m'], ['5 m^2', '5 m'], ['5 °C', '5 °'],
    ['Power 5 MW', 'Power 5 mW'], ['Power 5 mW', 'Power 5 MW'],
    ['Power 5 °C', 'Power 5 C'], ['10–20%', '20%'], ['10–20%', '10'],
    ['10 – 20%', '20%'], ['10 — 20%', '10'], ['10–20%', '10 20%'],
    ['10 kg – 20 kg', '10 kg'], ['10% to 20%', '20%'], ['10‒20%', '20%'],
    ['10–20%', '–20%'], ['10–20%', '10–'], ['10−20%', '10'],
  ])('checks exact evidence consistently across all three viewers for %s versus %s', (text, fragment) => {
    const pdf = { width: 100, height: 100, text, lines: [{ text, x: 1, y: 1, w: 80, h: 8 }] }
    const words = text.split(' ').map((part, i) => word(part, i * 100, 30, 60, 18))
    const scan = parseOcrTsv(['header', ...words].join('\n'), Math.max(700, words.length * 100 + 100), 100)
    for (const quote of [text, fragment]) {
      expect(exactCitationOffset(text, quote) === 0).toBe(quote === text)
      expect(matchCitation(pdf, quote, { explicit: true }).boxes.length > 0).toBe(quote === text)
      expect(matchOcrCitation(scan, quote, { explicit: true }).length > 0).toBe(quote === text)
    }
  })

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
    expect(match('$-500', '€', '-', '500')).toEqual([])
    expect(match('-500', '$', '-', '500')).toEqual([])
    expect(match('$-500', '$', '-', '500')).toHaveLength(1)
    expect(match('€+.50', '€', '+', '.', '50')).toHaveLength(1)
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

  it.each(['line', 'block'])('keeps adjacent numbers separate across a new OCR %s', kind => {
    const following = (text: string) => kind === 'line'
      ? word(text, 10, 60, 40, 15).replace(/^5\t1\t1\t1\t1/, '5\t1\t1\t1\t2')
      : word(text, 10, 60, 40, 15).replace(/^5\t1\t1/, '5\t1\t2')
    const pair = (a: string, b: string) => parseOcrTsv(['header', word(a, 10, 10, 40, 15), following(b)].join('\n'), 200, 100)
    const page = pair('42', '123')
    for (const quote of ['42123', '42 123']) expect(matchOcrCitation(page, quote, { explicit: true })).toEqual([])
    expect(matchOcrCitation(page, '42', { explicit: true }).map(box => box.y)).toEqual([0.1])
    expect(matchOcrCitation(page, '123', { explicit: true }).map(box => box.y)).toEqual([0.6])
    expect(matchOcrCitation(page, '42\n123', { explicit: true })).toHaveLength(2)
    expect(matchOcrCitation(pair('travel', 'refund'), 'travel refund', { explicit: true })).toHaveLength(2)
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

  it.each(['Balance is 500', 'Balance is ٥٠٠'])('prioritizes an exact short numeric line over a longer heading for %s', balance => {
    const lines = ['Consolidated Statement of Accounts', balance]
    const words = lines.flatMap((line, i) => line.split(' ').map((text, j) => word(text, 100 * j, (i + 1) * 50, 85, 20, i + 1)))
    const page = parseOcrTsv(['header', ...words].join('\n'), 500, 200)
    expect(matchOcrCitation(page, lines.join('\n')).map(box => box.y)).toEqual([.5])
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
  it('limits just the recognition child and respects an explicit OpenMP limit', async () => {
    vi.stubEnv('OMP_THREAD_LIMIT', undefined)
    const runtime = new CitationOcrRuntime()
    await ocrPageWords(pngHeader(), 'word', ['eng'], undefined, runtime)
    expect(fixture.threads).toEqual([undefined, '1'])
    expect(process.env.OMP_THREAD_LIMIT).toBeUndefined()
    vi.stubEnv('OMP_THREAD_LIMIT', '3')
    await ocrPageWords(pngHeader(), 'word', ['eng'], undefined, runtime)
    expect(fixture.threads.at(-1)).toBe('3')
  })

  it.each(['--version', '--list-langs', 'tsv'])('drains a cancelled %s child without affecting a second mount', async stage => {
    const one = new CitationOcrRuntime()
    const two = new CitationOcrRuntime()
    const owner = new AbortController()
    fixture.delay = stage
    const request = stage === 'tsv'
      ? ocrPageWords(pngHeader(), 'word', ['eng'], owner.signal, one)
      : selectedTesseractLanguages('word', owner.signal, one)
    const done = Promise.allSettled([request])
    await vi.waitFor(() => expect(fixture.calls.at(-1)?.split(' ')).toContain(stage))
    const started = fixture.calls.slice()
    fixture.delay = ''
    const other = selectedTesseractLanguages('中文', undefined, two)
    owner.abort()
    await one.drain()
    expect(fixture.closed).toEqual(expect.arrayContaining(started))
    await done
    expect(await other).toContain('chi_sim')
    expect(fixture.calls.slice(started.length)).toEqual(['--version', '--list-langs'])
    expect(await selectedTesseractLanguages('中文', undefined, one)).toContain('chi_sim')
  }, 10_000)

  it('caps concurrent recognitions at two and rejects when the waiter list is full', async () => {
    resetTesseractProbeCache()
    const results = await Promise.allSettled(Array.from({ length: 11 }, () => ocrPageWords(pngHeader())))
    const rejected = results.filter(result => result.status === 'rejected')
    expect(rejected).toHaveLength(1)
    expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ status: 429, code: 'ocr_busy' })
    expect(results.filter(result => result.status === 'fulfilled')).toHaveLength(10)
  }, 15_000)

  it('probes a missing tesseract once and fails fast afterwards', async () => {
    resetTesseractProbeCache()
    fixture.missing = true
    await expect(ocrPageWords(pngHeader())).resolves.toBeUndefined()
    await expect(ocrPageWords(pngHeader())).resolves.toBeUndefined()
    const invocations = fixture.calls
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

  it('clamps out-of-bounds OCR boxes so x+w <= 1 and y+h <= 1', () => {
    const page = parseOcrTsv(
      [
        'header',
        word('edge-right', 950, 960, 200, 100, 1),
        word('neg-origin', -20, -10, 120, 60, 2),
        word('completely-outside', 1200, 1200, 50, 50, 3),
      ].join('\n'),
      1000,
      1000,
    )
    expect(page.words.map(w => w.text)).toEqual(['edge-right', 'neg-origin'])
    for (const box of page.words) {
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.w).toBeGreaterThan(0)
      expect(box.h).toBeGreaterThan(0)
      expect(box.x + box.w).toBeLessThanOrEqual(1)
      expect(box.y + box.h).toBeLessThanOrEqual(1)
    }
    expect(page.words[0]).toMatchObject({ x: 0.95, y: 0.96, w: 0.05, h: 0.04 })
    expect(page.words[1]).toMatchObject({ x: 0, y: 0, w: 0.1, h: 0.05 })
  })
})
