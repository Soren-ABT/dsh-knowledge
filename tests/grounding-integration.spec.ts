import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Font, PDFDocument } from 'mupdf'
import { expect, it } from 'vitest'
import type { SourcePage } from '../src/knowledge/source-reference.js'
import { mountGrounding } from './helpers/grounding.js'

function manual() {
  const pdf = new PDFDocument()
  const font = new Font('Helvetica')
  try {
    const resources = { Font: { F1: pdf.addSimpleFont(font) } }
    for (const line of ['Draft intake pressure is 127 kPa.', 'Signed intake pressure is 27 kPa.']) {
      const page = pdf.addPage([0, 0, 600, 800], 0, resources, 'BT /F1 16 Tf 60 600 Td (' + line + ') Tj ET')
      pdf.insertPage(-1, page)
    }
    const bytes = pdf.saveToBuffer()
    try { return Buffer.from(bytes.asUint8Array()) } finally { bytes.destroy() }
  } finally { font.destroy(); pdf.destroy() }
}

function score(passage: string, page: SourcePage | undefined, expected: { text: string; page?: number }) {
  const internal = passage === expected.text
  // Applicability comes from the fixture, not the implementation's ability to open a PDF.
  const original = expected.page === undefined ? null : internal && !!page && page.page + 1 === expected.page
    && page.match === 'text' && page.boxes.length > 0 && page.png.startsWith('iVBORw0KGgo')
  return { internal, original }
}

it('checks delivered quotations against the indexed text and automatically located original page', async () => {
  const { home, service, baseId, search } = await mountGrounding()
  const path = join(home, 'manual.pdf')
  await writeFile(path, manual())
  await service.importFileFromPath(baseId, path)
  const note = await service.addTextDocument({ baseId, title: 'Hall', content: 'Signed capacity is 54 seats.' })
  const result = await search('signed', 1024)
  expect(result.refs).toHaveLength(2)
  // Deterministic extractive reply. Its only input is the rendered tool text.
  const quotes = result.text.match(/\bSigned [a-z ]+ is \d+ [A-Za-z]+\./g) ?? []
  expect(quotes).toHaveLength(2)
  const outcomes = []
  for (const quote of quotes) {
    const citations = result.cite(quote)
    expect(citations).toHaveLength(1)
    const { source } = citations[0]
    const { passage, hasPdf } = service.getSourceWindow(source)
    const article = service.getSourceText(source, {})
    expect(article.text.slice(...article.highlight!)).toBe(quote)
    expect(service.getSourceText(source, { query: 'signed' }).matches).toBe(1)
    expect(() => service.getSourceText({ ...source, fingerprint: '0'.repeat(64) }, {})).toThrow()
    expect(passage).toBe(quote)
    const page = hasPdf ? await service.getSourcePage(source) : undefined
    if (source.docId === note.id) {
      expect(hasPdf).toBe(false)
      outcomes.push(score(passage, page, { text: 'Signed capacity is 54 seats.' }))
    } else {
      const expected = { text: 'Signed intake pressure is 27 kPa.', page: 2 }
      outcomes.push(score(passage, page, expected))
      expect(score(passage, undefined, expected).original).toBe(false)
      expect(score(passage, page, { ...expected, page: 1 }).original).toBe(false)
      expect(score(passage, page, { ...expected, text: quote.replace('27', '127') })).toEqual({ internal: false, original: false })
      // The fixture prints the line at x=60, y=600 in a 600x800 bottom-origin page.
      expect(page?.boxes.some(([l, t, r, b]) => l <= .11 && r >= .35 && t < .25 && b > .25)).toBe(true)
    }
  }
  expect(outcomes.filter(o => o.internal)).toHaveLength(2)
  expect(outcomes.map(o => o.original).filter(v => v !== null)).toEqual([true])
  expect(result.cite('Signed intake pressure is 127 kPa.')).toEqual([])
}, 25_000)

it('does not credit a retrieved source that the tool budget withheld from the model', async () => {
  const { service, baseId, search } = await mountGrounding()
  for (let i = 0; i < 8; i++) {
    await service.addTextDocument({ baseId, title: 'Hall ' + i, content: 'Signed capacity is ' + (41 + i) + ' seats.' })
  }
  const result = await search('signed capacity', 256)
  expect(result.hits).toHaveLength(8)
  expect(result.refs.length).toBeGreaterThan(0)
  const hidden = result.hits.find(hit => !result.text.includes(hit.text))
  expect(hidden).toBeDefined()
  expect(result.refs.some(ref => ref.docId === hidden!.docId)).toBe(false)
  expect(result.cite(hidden!.text)).toEqual([])
})
