import { parseDocumentBuffer, disposePdfParseWorker } from '../src/knowledge/parse.js'
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { citationRasterScale, isPdfBytes, matchCitation, pdfPageCount, readPdfPageText, readPdfPagesText, renderPdfPage } from '../src/knowledge/citation-pdf.js'

const fixture = readFileSync(fileURLToPath(new URL('./fixtures/citation-page.pdf', import.meta.url)))

describe('citation PDF matching', () => {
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
})
