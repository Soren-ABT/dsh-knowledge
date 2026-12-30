import { partialUnitQuotes } from './helpers/citation-quotes.js'
import { PdfViewWorkers } from '../src/knowledge/pdf-view-workers.js'
import { parseDocumentBuffer, disposePdfParseWorker } from '../src/knowledge/parse.js'
import { describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { citationRasterScale } from '../src/knowledge/citation-raster.mjs'
import { legacyCitationPage, isPdfBytes, matchCitation, pdfPageCount, readPdfPageText, readPdfPagesText, renderPdfPage } from '../src/knowledge/citation-pdf.js'

const fixture = readFileSync(fileURLToPath(new URL('./fixtures/citation-page.pdf', import.meta.url)))

describe('citation PDF matching', () => {
  it('keeps a tight quotation below punctuation from the row above', () => {
    const line = (text: string, x: number, y: number) => ({
      text, x, y, w: text.length * 5, h: 10,
      glyphs: Float32Array.from([...text].flatMap((_, i) => [x + 5 * i, y, x + 5 * i + 5, y + 10])),
    })
    const page = { width: 100, height: 100, text: 'Above,\nSigned today.',
      lines: [line('Above,', 5, 10), line('Signed today.', 5, 18)] }
    const [box] = matchCitation(page, 'Signed', { explicit: true }).boxes
    expect(box.y).toBeCloseTo(.19)
    expect(box.y + box.h).toBeCloseTo(.28)
    expect(box.w).toBeCloseTo(.30)
    page.lines[0] = line('Above,', 65, 10)
    expect(matchCitation(page, 'Signed', { explicit: true }).boxes[0].y).toBeCloseTo(.18)
  })
  it('expires the legacy page subscription and preserves caller cancellation', async () => {
    const first = { width: 100, height: 100, lines: [], text: '', pageCount: 2 }
    const timer = new AbortController()
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timer.signal)
    try {
      const check = legacyCitationPage(first, 0, 'evidence', '', true, async (_, scan) => {
        timer.abort()
        scan.throwIfAborted()
        return []
      })
      await expect(check).resolves.toBeUndefined()
      expect(timeout).toHaveBeenCalledWith(4000)
    } finally { timeout.mockRestore() }
    const caller = new AbortController()
    await expect(legacyCitationPage(first, 0, 'evidence', '', true, async (_, scan) => {
      caller.abort()
      scan.throwIfAborted()
      return []
    }, caller.signal)).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('keeps the host event loop responsive and retires a cancelled page worker', async () => {
    const pool = new PdfViewWorkers(), controller = new AbortController()
    const drawing = '0 0 300 400 re f\n'.repeat(30000)
    const bytes = new TextEncoder().encode('%PDF-1.4\n1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj\n2 0 obj <</Type/Pages/Kids[3 0 R]/Count 1>> endobj\n3 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R>> endobj\n4 0 obj <</Length ' + drawing.length + '>>stream\n' + drawing + 'endstream\nendobj\ntrailer <</Root 1 0 R>>\n%%EOF')
    try {
      expect(await pdfPageCount(bytes, undefined, pool)).toBe(1)
      const rendering = renderPdfPage(bytes, 0, controller.signal, pool)
      const rejected = expect(rendering).rejects.toMatchObject({ name: 'AbortError' })
      await new Promise<void>(resolve => setTimeout(resolve, 10))
      controller.abort()
      await rejected
      expect(await pdfPageCount(bytes, undefined, pool)).toBe(1)
    } finally { await pool.close() }
  })

  it('cancels a queued page count without interrupting the active counts', async () => {
    const pool = new PdfViewWorkers()
    const controller = new AbortController()
    const reason = new Error('parse attempt paused')
    try {
      const active = [pdfPageCount(fixture, undefined, pool), pdfPageCount(fixture, undefined, pool)]
      const queued = pdfPageCount(fixture, controller.signal, pool)
      controller.abort(reason)
      await expect(queued).rejects.toBe(reason)
      await expect(Promise.all(active)).resolves.toEqual([1, 1])
      expect(await pdfPageCount(fixture, undefined, pool)).toBe(1)
    } finally { await pool.close() }
  })

  it('bounds both pixel area and sides for extreme sizes and aspect ratios', () => {
    for (const [w, h] of [[1e9, 1e9], [1, 1e9], [1e9, 2], [9200, 10400]]) {
      const scale = citationRasterScale(w, h)
      const width = Math.ceil(w * scale) + 1, height = Math.ceil(h * scale) + 1
      expect(width * height).toBeLessThanOrEqual(12_000_000)
      expect(Math.max(width, height)).toBeLessThanOrEqual(16_384)
    }
    expect(citationRasterScale(612, 792)).toBe(1.5)
    expect(() => citationRasterScale(0, 5)).toThrow()
  })

  it('distinguishes shifted duplicate labels from bold overprinting and separate table columns', () => {
    const quote = '2020 Census\nResident population'
    const label = { text: '2020 Census', x: 230, y: 91, w: 50, h: 11 }
    function match(x: number, y: number) {
      const lines = [label, { ...label, text: 'Resident population', y: 104 }, { ...label, x, y }]
      return matchCitation({ width: 612, height: 792, text: lines.map(l => l.text).join('\n'), lines },
        quote, { explicit: true })
    }
    expect(match(221, 88)).toMatchObject({ kind: 'no-match', ambiguous: true, boxes: [] })
    expect(match(230.5, 91)).toMatchObject({ kind: 'match' })
    expect(match(321, 91)).toMatchObject({ kind: 'match' })
  })

  it('uses the cited row or block for repeated text and withholds an ambiguous highlight', () => {
    const quote = 'Payment is due in thirty days.'
    const texts = ['Invoice Cedar', quote, 'Invoice Lilac', quote]
    const page = { width: 100, height: 100, text: texts.join('\n'), lines: texts.map((text, i) => ({ text, x: 3, y: i * 20, w: 82, h: 8 })) }
    expect(matchCitation(page, quote)).toMatchObject({ ambiguous: true, boxes: [] })
    const second = matchCitation(page, quote, { context: 'Invoice Lilac\n' + quote })
    expect(second.boxes.map(box => box.y)).toEqual([.6])
    expect(matchCitation(page, quote, { context: page.text, regions: [{ coordinateSpace: 'normalized', x0: 0, x1: 1, y0: .55, y1: .75 }] }).boxes).toEqual(second.boxes)
  })

  it.each([['Balance 500.01', 'Balance 500'], ['−500', '500'], ['- 500', '500'], ['500%', '500'],
    ['Balance 1’500.00', '500.00'], ["1'500", '500'], ['1 ʼ 500', '1'], ['١٬٥٠٠٫٠١', '٥٠٠٫٠١'], ['١٬٥٠٠٫٠١', '١٬٥٠٠'],
    ['Value 10²', 'Value 102'], ['Value 10₂', 'Value 102'], ['Scale 12 × 3', 'Scale 12 ÷ 3'],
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
    ['Fee 5 1/2%', 'Fee 5'], ['Fee 5 1/2%', '1/2%'], ['Fee 5 ½%', 'Fee 5'], ['Fee 5 ½%', '½%'],
    ['Fee 5½%', 'Fee 5'], ['Fee 5½%', 'Fee 51⁄2%'], ['Fee 5 1 / 2%', 'Fee 5'],
    ['Fee 1/2%', '2%'], ['Fee 1/2%', 'Fee 1'], ['Fee 1 / 2%', '2%'],
    ['Fee 1 ⁄ 2%', '1'], ['Fee 1 ∕ 2%', '2%'], ['Fee 1／2%', '2%'],
    ['Balance −1\u202f500.00', '500.00'], ['Balance 1 500', 'Balance 1'],
    ['Limit != 5', '= 5'], ['Limit <> 5', '> 5'], ['Limit ! = 5', '= 5'], ['Limit !== 5', '== 5'],
    ['500e-3', '500'], ['500e-3', '-3'], ['500E4', '4'], ['500E+4', '500E'],
    ['Balance $-500', '-500'], ['Balance € − . 50', '− . 50'],
    ['Total − $ 500', '$ 500'], ['Total - $ . 50', '$ . 50'], ['−€.50', '€.50'],
    ['Balance -.50', '50'], ['Balance -.50', '.50'], ['- . 50', '50'], ['.50', '50'],
    ['500 . 01', '500'], ['500 . 01', '01'], ['1,500', '500'], ['5000', '500'], ['500.01', '500.']])('rejects partial numeric quotes in %s', (text, quote) => {
    const page = { width: 100, height: 100, text, lines: [{ text, x: 1, y: 1, w: 80, h: 8 }] }
    expect(matchCitation(page, quote, { explicit: true }).boxes).toEqual([])
    expect(matchCitation(page, text, { explicit: true }).boxes).toHaveLength(1)
  })

  it('distinguishes numeric rows from grouped digits in adjacent text runs', () => {
    const match = (quote: string, sameRow = false) => {
      const lines = ['42', '123'].map((text, i) => ({ text, x: 5 + i * 15, y: !i || sameRow ? 10 : 60, w: 10, h: 10 }))
      return matchCitation({ width: 100, height: 100, text: '42\n123', lines }, quote, { explicit: true }).boxes
    }
    expect(match('42 123')).toEqual([])
    expect(match('42123')).toEqual([])
    expect(match('42').map(box => box.y)).toEqual([.1])
    expect(match('123').map(box => box.y)).toEqual([.6])
    expect(match('42\n123')).toHaveLength(2)
    expect(match('42', true)).toEqual([])
    expect(match('42 123', true)).toHaveLength(2)
  })

  it('maps the complete census row to its printed columns without merging separate quantities', () => {
    const lines = ['County', '39,576,757', '52', '-1'].map((text, i) => ({ text, x: 5 + i * 70, y: 20, w: 40, h: 11 }))
    const page = { width: 300, height: 600, text: lines.map(line => line.text).join('\n'), lines }
    const match = (quote: string) => matchCitation(page, quote, { explicit: true })
    expect(match(page.text).boxes).toHaveLength(4)
    expect(match('52\n-1').boxes).toHaveLength(2)
    expect(match('52\n1').boxes).toHaveLength(0)
    expect(match('39,576,757 52').boxes).toHaveLength(0)
  })

  it('keeps the sign attached across separate currency and fraction boxes', () => {
    const text = 'Total − $ . 50'
    const lines = text.split(' ').map((text, i) => ({ text, x: 5 + i * 15, y: 10, w: 10, h: 10 }))
    const page = { width: 100, height: 100, text, lines }
    expect(matchCitation(page, '$ . 50', { explicit: true }).boxes).toEqual([])
    expect(matchCitation(page, '− $ . 50', { explicit: true }).boxes).toHaveLength(4)
  })

  it('does not certify an explicit quote from a shared header alone', () => {
    const text = 'General accounting policies'
    const page = { width: 100, height: 100, text, lines: [{ text, x: 1, y: 1, w: 80, h: 8 }] }
    expect(matchCitation(page, text + ' payment is due Friday', { explicit: true })).toMatchObject({ kind: 'no-match', boxes: [] })
  })

  it('locates a cited phrase and returns normalized boxes', async () => {
    const page = await readPdfPageText(fixture, 0)
    const match = matchCitation(page, 'cited passage about black holes')
    expect(match.kind).toBe('match')
    expect(match.boxes.length).toBeGreaterThan(0)
    for (const box of match.boxes) {
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.w).toBeGreaterThan(0)
      expect(box.h).toBeGreaterThan(0)
      expect(box.x + box.w).toBeLessThanOrEqual(1.0001)
      expect(box.y + box.h).toBeLessThanOrEqual(1.0001)
    }
  })

  it('retains native glyph coordinates after a supplementary character', async () => {
    const { PDFDocument, Font } = await import('mupdf')
    const doc = new PDFDocument()
    const face = new Font('Helvetica')
    try {
      const font = doc.addSimpleFont(face)
      // Map the first printed X to U+1F4DD in the PDF extraction layer.
      font.put('ToUnicode', doc.addStream('begincmap\n1 begincodespacerange <00> <FF> endcodespacerange\n1 beginbfchar <58> <D83DDCDD> endbfchar\nendcmap', {}))
      doc.insertPage(-1, doc.addPage([0, 0, 300, 100], 0, { Font: { F: font } }, 'BT /F 12 Tf 10 50 Td (X Report) Tj ET'))
      const page = await readPdfPageText(doc.saveToBuffer().asUint8Array().slice(), 0)
      const line = page.lines[0]!
      expect(line.text).toBe('📝 Report')
      expect(line.glyphs).toHaveLength(line.text.length * 4)
      const [box] = matchCitation(page, 'Report', { explicit: true }).boxes
      expect(box!.x).toBeCloseTo(line.glyphs![12]! / page.width)
      expect(box!.x).toBeGreaterThan(line.x / page.width)
    } finally {
      face.destroy()
      doc.destroy()
    }
  })

  it('clips after a spacing accent that adds whitespace during normalization', () => {
    const text = 'A ´ Report'
    const glyphs = Float32Array.from(Array.from(text, (_, i) => [i, 1, i + 1, 2]).flat())
    const line = { text, glyphs, x: 0, y: 1, w: text.length, h: 1 }
    const page = { width: 100, height: 100, text, lines: [line] }
    const [box] = matchCitation(page, 'Report', { explicit: true }).boxes
    expect(box!.x).toBeCloseTo(0.04, 5)
    expect(box!.w).toBeCloseTo(0.06, 5)
  })

  it('clips native highlights to the actual beginning and end of a quote inside a printed line', async () => {
    const page = await readPdfPageText(fixture, 0)
    const line = page.lines.find(row => row.text.includes('black holes'))!
    const [box] = matchCitation(page, 'black holes', { explicit: true }).boxes
    expect(box!.x).toBeGreaterThan(line.x / page.width)
    expect(box!.x + box!.w).toBeLessThan((line.x + line.w) / page.width)
    const first = line.text.indexOf('black holes')
    expect(box!.x * page.width).toBeCloseTo(line.glyphs![first * 4]!)
    expect((box!.x + box!.w) * page.width).toBeCloseTo(line.glyphs![(first + 10) * 4 + 2]!)
  })

  it('returns undefined pages for malformed PDF bytes instead of throwing', async () => {
    const pages = await readPdfPagesText(new TextEncoder().encode('%PDF-1.7 not a real pdf'), [0, 1])
    expect(pages).toEqual([undefined, undefined])
  })

  it('reports a page without a match honestly', async () => {
    const page = await readPdfPageText(fixture, 0)
    expect(matchCitation(page, 'a sentence that is not present').kind).toBe('no-match')
    expect(matchCitation(page, undefined).kind).toBe('no-match')
  })

  it('treats a page without a text layer as a scan', async () => {
    const match = matchCitation({ width: 100, height: 100, lines: [], text: '' }, 'anything')
    expect(match.kind).toBe('scan')
  })

  it('reports the page count without rendering or extracting text', async () => {
    expect(await pdfPageCount(fixture)).toBe(1)
  })

  it('opens the same prefixed PDF in the importer and the continuous viewer', async () => {
    const prefixed = Buffer.concat([Buffer.from('\ufeff \n'), fixture])
    expect(isPdfBytes(prefixed)).toBe(true)
    expect(isPdfBytes(Buffer.concat([Buffer.alloc(1024), fixture]))).toBe(false)
    try {
      expect(await parseDocumentBuffer(prefixed, 'source.pdf')).toMatch(/black holes/i)
      expect(await pdfPageCount(prefixed)).toBe(1)
      const page = await readPdfPageText(prefixed, 0)
      expect(matchCitation(page, 'cited passage about black holes').kind).toBe('match')
    } finally { await disposePdfParseWorker() }
  })

  it('recognizes and renders PDF bytes', async () => {
    expect(isPdfBytes(fixture)).toBe(true)
    expect(isPdfBytes(Buffer.from('not a pdf'))).toBe(false)
    const image = await renderPdfPage(fixture, 0)
    expect(Buffer.from(image.png).subarray(1, 4).toString()).toBe('PNG')
    expect(image.width).toBeGreaterThan(100)
  })

  it('keeps glyph coordinates aligned across invisible/whitespace lines in PDF text extraction', async () => {
    const { PDFDocument, Font } = await import('mupdf')
    const doc = new PDFDocument()
    const face = new Font('Helvetica')
    try {
      const font = doc.addSimpleFont(face)
      // Emit a normal line, a whitespace-only line (no visible bbox), and a second normal line.
      const stream = [
        'BT /F 12 Tf 20 160 Td (First visible line) Tj ET',
        'BT /F 12 Tf 20 120 Td (   ) Tj ET',
        'BT /F 12 Tf 20 80 Td (Second visible target) Tj ET',
      ].join('\n')
      doc.insertPage(-1, doc.addPage([0, 0, 300, 200], 0, { Font: { F: font } }, stream))
      const page = await readPdfPageText(doc.saveToBuffer().asUint8Array().slice(), 0)
      const second = page.lines.find(line => line.text.includes('Second visible target'))
      expect(second).toBeDefined()
      expect(second!.glyphs).toBeDefined()
      expect(second!.glyphs!.length).toBe(second!.text.length * 4)
      const match = matchCitation(page, 'visible target', { explicit: true })
      expect(match.kind).toBe('match')
      expect(match.boxes).toHaveLength(1)
      expect(match.boxes[0]!.y).toBeGreaterThan(0.45)
    } finally {
      face.destroy()
      doc.destroy()
    }
  })
})
