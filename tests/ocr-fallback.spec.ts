import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { configOverridesSchema } from '../src/knowledge/domain.js'
import { withNativeOwner } from '../src/knowledge/native-scope.js'
import { ocrError } from '../src/knowledge/ocr-protocol.js'
import { ocrPdfText } from '../src/knowledge/ocr.js'
import { cpuOcrPages, ocrCpuLanguage, ocrSettings, recognizeLayout } from '../src/knowledge/ocr-fallback.js'
import { ovisOcrPdfPages } from '../src/knowledge/ovis.js'
import { clearPageTokens, createPageToken, MAX_LIVE_TOKENS, pageMarker, releasePageToken, splitMarkedPages, stripPageMarkers } from '../src/knowledge/page-markers.js'

vi.mock('../src/knowledge/ovis.js', () => ({ isOvisAvailable: vi.fn(() => false), ovisOcrPdfPages: vi.fn() }))
vi.mock('../src/knowledge/ocr-fallback.js', async importOriginal => ({
  ...await importOriginal<typeof import('../src/knowledge/ocr-fallback.js')>(),
  cpuOcrPages: vi.fn(),
}))

afterEach(() => {
  vi.unstubAllEnvs()
})

it.each(['ocr_gpu_busy', 'ocr_unavailable'])('uses CPU only when enabled on %s and preserves page numbers', async code => {
  await withNativeOwner(new Map(), async () => {
    vi.mocked(ovisOcrPdfPages).mockRejectedValue(ocrError(code, 'no GPU'))
    const subset = new Uint8Array([3])
    const words = new Map()
    const scan = () => ocrPdfText(new Uint8Array(), undefined, [{ text: 'cover', scan: false }, { text: '', scan: true }], subset, { words, includePageMarkers: true })
    await expect(scan()).rejects.toMatchObject({ code })
    ocrSettings().ocrCpuFallback = true
    const boxes = { width: 600, height: 800, words: [] }
    vi.mocked(cpuOcrPages).mockResolvedValueOnce([{ page: 1, text: 'invoice', verifiedOcr: true, boxes }])
    expect(splitMarkedPages(await scan())).toMatchObject([{ pageIndex: 0, text: 'cover' }, { pageIndex: 1, text: 'invoice' }])
    expect([...words]).toEqual([[1, boxes]])
    expect(cpuOcrPages).toHaveBeenLastCalledWith(subset, 1, undefined)
    vi.mocked(ovisOcrPdfPages).mockRejectedValueOnce(ocrError('ocr_incomplete', 'missing'))
    await expect(scan()).rejects.toMatchObject({ code: 'ocr_incomplete' })
  })
})

it('keeps text and word coordinates together when a block pass recovers a missing paragraph', async () => {
  const first = { text: 'Inspection report. Recheck before release.' }
  const block = { text: 'Inspection report. The gauge measured 12 mm in March. Recheck before release.',
    boxes: { width: 500, height: 600, words: [] } }
  const read = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(block)
  expect(await recognizeLayout(read)).toBe(block)
  expect(read.mock.calls).toEqual([['3'], ['6']])
})

it('preserves a short reading when the retry repeats, replaces or fails to recover content', async () => {
  const first = { text: 'Inspection report. Recheck before release.' }
  for (const text of [first.text.repeat(5), 'one two three four five six seven eight nine ten', '']) {
    expect(await recognizeLayout(async mode => mode === '3' ? first : { text })).toBe(first)
  }
  expect(await recognizeLayout(vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('timeout')))).toBe(first)
})

it('skips the retry on dense pages, uses sparse mode on empty pages and honors cancellation', async () => {
  const dense = vi.fn().mockResolvedValue({ text: 'A'.repeat(512) })
  await recognizeLayout(dense)
  expect(dense.mock.calls).toEqual([['3']])
  const sparse = vi.fn().mockResolvedValueOnce({ text: '' }).mockResolvedValueOnce({ text: 'stamp' })
  expect(await recognizeLayout(sparse)).toEqual({ text: 'stamp' })
  expect(sparse.mock.calls).toEqual([['3'], ['11']])
  const controller = new AbortController()
  await expect(recognizeLayout(async mode => {
    if (mode === '6') controller.abort()
    return { text: 'partial' }
  }, controller.signal)).rejects.toMatchObject({ name: 'AbortError' })
})

it('rejects a block layout retry when any number, sign, SI unit case, currency, or identifier conflicts', async () => {
  const cases = [
    {
      name: 'digit substitution',
      first: 'Audit summary for district valve check: measured 12 mm clearance.',
      block: 'Audit summary for district valve check: measured 72 mm clearance. Additional inspection commentary recorded in archive log.',
    },
    {
      name: 'sign flip',
      first: 'Thermal drift sensor reading: -12 mm offset observed.',
      block: 'Thermal drift sensor reading: 12 mm offset observed. Additional calibration commentary recorded in archive log.',
    },
    {
      name: 'SI unit case flip',
      first: 'Auxiliary transmitter output recorded at 5 mW continuous.',
      block: 'Auxiliary transmitter output recorded at 5 MW continuous. Additional engineering commentary recorded in archive log.',
    },
    {
      name: 'currency flip',
      first: 'Approved vendor deposit schedule requires $500 upfront.',
      block: 'Approved vendor deposit schedule requires €500 upfront. Additional procurement commentary recorded in archive log.',
    },
    {
      name: 'duplicate number drift',
      first: 'Part 12 inspection sheet: measured 12 mm tolerance.',
      block: 'Part 12 inspection sheet: measured 72 mm tolerance. Additional quality commentary recorded in archive log.',
    },
    {
      name: 'compound identifier mutation',
      first: 'Valve assembly SN-9941-K8 passed pressure testing.',
      block: 'Valve assembly SN-9941-K3 passed pressure testing. Additional maintenance commentary recorded in archive log.',
    },
  ]
  for (const tc of cases) {
    const first = { text: tc.first }
    const block = { text: tc.block, boxes: { width: 500, height: 600, words: [] } }
    const onConflict = vi.fn()
    const chosen = await recognizeLayout(async mode => mode === '3' ? first : block, undefined, onConflict)
    expect(chosen, tc.name).toBe(first)
    expect(onConflict, tc.name).toHaveBeenCalledOnce()
  }
})

it('recovers a missing paragraph without replacing a conflicting header or its boxes', async () => {
  function reading(rows: [string, number][]) {
    return {
      text: rows.map(([text]) => text).join('\n'),
      boxes: { width: 500, height: 600, words: rows.flatMap(([text, y], line) =>
        text.split(' ').map((word, i) => ({ text: word, x: i / 12, y, w: 0.06, h: 0.03, line }))) },
    }
  }
  const first = reading([['Inspection 17', 0.1], ['Load test summary', 0.2], ['Signed by the duty manager', 0.6]])
  const block = reading([['Inspection 77', 0.1], ['Load test summary', 0.2],
    ['Test at maximum flow', 0.3], ['Peak reading 9.2 mm/s', 0.4], ['Signed by the duty manager', 0.6]])
  const onConflict = vi.fn()
  const read = () => recognizeLayout(async mode => mode === '3' ? first : block, undefined, onConflict)
  const result = await read()
  expect(onConflict).toHaveBeenCalledOnce()
  expect(result.text).toEqual(block.text.replace('Inspection 77', 'Inspection 17'))
  expect(result.boxes?.words.map(w => w.text)).toEqual(result.text.split(/\s+/))
  expect(result.boxes?.words.find(w => w.text === '9.2')).toMatchObject({ y: 0.4, line: 3 })
  expect(result.boxes?.words.at(-1)).toMatchObject({ y: 0.6, line: 4 })
  expect(first.boxes.words.at(-1)?.line).toBe(2)

  // The same glyph can decode differently at the same position. Retain
  // the first identifier without dropping the separate paragraph below it.
  first.text = first.text.replace('Load test', 'Load PT-37')
  first.boxes.words.find(w => w.text === 'test')!.text = 'PT-37'
  block.text = block.text.replace('Load test', 'Load PT-87')
  block.boxes.words.find(w => w.text === 'test')!.text = 'PT-87'
  const recovered = await read()
  expect(recovered.text).toContain('Load PT-37 summary\nTest at maximum flow')
  expect(recovered.boxes?.words.map(w => w.text)).toEqual(recovered.text.split(/\s+/))

  // Similar wording on another row or column cannot establish a gap.
  block.boxes.words.at(-1)!.x += 0.1
  expect(await read()).toBe(first)
  block.boxes.words.at(-1)!.x = first.boxes.words.at(-1)!.x
  block.boxes.words.filter(w => w.line === 3).forEach(w => { w.y = 0.7 })
  expect(await read()).toBe(first)
})

it('preserves unfragmented native text and omits blank separators during optional repair', async () => {
  await withNativeOwner(new Map(), async () => {
    vi.mocked(ovisOcrPdfPages).mockRejectedValue(ocrError('ocr_unavailable', 'no GPU'))
    ocrSettings().ocrCpuFallback = true
    vi.mocked(cpuOcrPages).mockResolvedValueOnce([
      { page: 1, text: 'ALFA', verifiedOcr: true },
      { page: 2, text: '', verifiedOcr: true },
      { page: 3, text: '8ETA', verifiedOcr: true },
    ])
    const text = await ocrPdfText(
      new Uint8Array([1, 2, 3]),
      undefined,
      [{ text: 'ALFA', scan: false }, { text: '', scan: false }, { text: 'BETA', scan: false }],
      undefined,
      { repair: true, includePageMarkers: true },
    )
    expect(splitMarkedPages(text)).toMatchObject([
      { pageIndex: 0, text: 'ALFA' },
      { pageIndex: 2, text: 'BETA' },
    ])
    expect(cpuOcrPages).toHaveBeenLastCalledWith(
      new Uint8Array([1, 2, 3]),
      3,
      undefined,
      expect.objectContaining({ force: false, skipPages: new Set([2]) }),
    )
  })
})

it('resolves configurable CPU OCR languages with validation and default eng', () => {
  withNativeOwner(new Map(), () => {
    vi.stubEnv('DSH_KNOWLEDGE_OCR_CPU_LANG', '')
    expect(ocrCpuLanguage()).toBe('eng')
    ocrSettings().ocrCpuLanguage = 'chi_sim+eng'
    expect(ocrCpuLanguage()).toBe('chi_sim+eng')
    vi.stubEnv('DSH_KNOWLEDGE_OCR_CPU_LANG', 'fra+deu')
    expect(ocrCpuLanguage()).toBe('fra+deu')
    expect(ocrCpuLanguage('jpn')).toBe('jpn')
    expect(() => ocrCpuLanguage('--bad-flag')).toThrow(/Invalid CPU OCR language/)
    expect(() => ocrCpuLanguage('eng; rm -rf /')).toThrow(/Invalid CPU OCR language/)
    expect(configOverridesSchema.parse({ ocrCpuLanguage: 'chi_sim+eng' })).toEqual({ ocrCpuLanguage: 'chi_sim+eng' })
    expect(configOverridesSchema.parse({ ocrCpuLanguage: '' })).toEqual({ ocrCpuLanguage: '' })
    expect(() => configOverridesSchema.parse({ ocrCpuLanguage: '--bad-flag' })).toThrow()
    expect(() => configOverridesSchema.parse({ ocrCpuLanguage: 'eng; rm -rf /' })).toThrow()
  })
})

it('returns clean plain text without leaked page-marker HTML comments by default', async () => {
  await withNativeOwner(new Map(), async () => {
    vi.mocked(ovisOcrPdfPages).mockRejectedValueOnce(ocrError('ocr_unavailable', 'no GPU'))
    ocrSettings().ocrCpuFallback = true
    vi.mocked(cpuOcrPages).mockResolvedValueOnce([
      { page: 1, text: 'Page one text', verifiedOcr: true },
      { page: 2, text: 'Page two text', verifiedOcr: true },
    ])
    const output = await ocrPdfText(new Uint8Array([1, 2]), undefined, undefined, undefined, { pageCount: 2 })
    expect(output).toBe('Page one text\n\nPage two text')
    expect(output).not.toContain('<!-- dsh-page:')
    expect(splitMarkedPages(output)).toBeUndefined()
  })
})

it('retains page tokens via bounded LRU without wall-clock expiry and honors release/expectedToken', () => {
  clearPageTokens()
  vi.useFakeTimers()
  try {
    const tokenA = createPageToken()
    const tokenB = createPageToken()
    // Advance 30 minutes (longer than a 15-minute OvisOCR3 job): live tokens must NOT expire by clock.
    vi.advanceTimersByTime(30 * 60_000)
    const markedA = `${pageMarker(1, tokenA)}\nalpha`
    const markedB = `${pageMarker(2, tokenB)}\nbeta`
    expect(splitMarkedPages(markedA)).toEqual([{ pageIndex: 0, text: 'alpha' }])
    expect(splitMarkedPages(markedA, tokenA)).toEqual([{ pageIndex: 0, text: 'alpha' }])
    expect(splitMarkedPages(markedA, tokenB)).toBeUndefined()
    expect(stripPageMarkers(markedA, tokenB)).toBe(markedA)
    expect(stripPageMarkers(markedA, tokenA).trim()).toBe('alpha')

    releasePageToken(tokenA)
    expect(splitMarkedPages(markedA)).toBeUndefined()
    expect(splitMarkedPages(markedB)).toEqual([{ pageIndex: 1, text: 'beta' }])

    // Bounded LRU: inserting MAX_LIVE_TOKENS additional tokens evicts tokenB without unbounded growth.
    for (let i = 0; i < MAX_LIVE_TOKENS; i += 1) createPageToken()
    expect(splitMarkedPages(markedB)).toBeUndefined()
  } finally {
    vi.useRealTimers()
    clearPageTokens()
  }
})

it.skipIf(process.platform === 'win32')('passes configured CPU OCR language to tesseract instead of hardcoding eng', async () => {
  const actual = await vi.importActual<typeof import('../src/knowledge/ocr-fallback.js')>('../src/knowledge/ocr-fallback.js')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cpu-ocr-lang-'))
  try {
    const pdftoppm = join(dir, 'pdftoppm')
    const tesseract = join(dir, 'tesseract')
    const argsLog = join(dir, 'tesseract-args.txt')
    await writeFile(pdftoppm, '#!/bin/sh\nfor out; do :; done\nprintf "PNG" > "${out}.png"\n')
    await writeFile(tesseract, `#!/bin/sh
printf '%s\n' "$@" > ${JSON.stringify(argsLog)}
out="$2"
printf 'Hello world\n' > "\${out}.txt"
printf 'level\tpage_num\tblock_num\tpar_num\tline_num\tword_num\tleft\ttop\twidth\theight\tconf\ttext\n1\t1\t0\t0\t0\t0\t0\t0\t600\t800\t-1\t\n5\t1\t1\t1\t1\t1\t10\t20\t50\t20\t95\tHello\n' > "\${out}.tsv"
`)
    await chmod(pdftoppm, 0o755)
    await chmod(tesseract, 0o755)
    vi.stubEnv('DSH_KNOWLEDGE_PDFTOPPM_PATH', pdftoppm)
    vi.stubEnv('DSH_KNOWLEDGE_TESSERACT_PATH', tesseract)
    await withNativeOwner(new Map(), async () => {
      actual.ocrSettings().ocrCpuLanguage = 'chi_sim+eng'
      const pages = await actual.cpuOcrPages(new Uint8Array([37, 80, 68, 70]), 1)
      expect(pages).toHaveLength(1)
      expect(pages[0]!.text).toBe('Hello world')
      expect(pages[0]!.boxes?.languages).toEqual(['chi_sim', 'eng'])
      const args = (await readFile(argsLog, 'utf8')).trim().split('\n')
      const flagIdx = args.indexOf('-l')
      expect(flagIdx).toBeGreaterThan(-1)
      expect(args[flagIdx + 1]).toBe('chi_sim+eng')
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
