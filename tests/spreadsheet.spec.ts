import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { parseDocumentBuffer } from '../src/knowledge/parse.js'
import { readWorkbook } from '../src/knowledge/spreadsheet.js'
import { chunkText } from '../src/knowledge/chunk.js'
import { composeContextWindow, serializeContextWindow } from '../src/knowledge/context.js'
import { renderSearchProjection } from '../src/tool-knowledge/render.js'
import { VisibleSources } from '../src/tool-knowledge/visible-sources.js'

const office = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
const ns = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
const sheet = (rows: string) => '<worksheet xmlns="' + ns + '"><sheetData>' + rows + '</sheetData></worksheet>'
const entry = (id: string, type: string, path: string) =>
  '<Relationship Id="' + id + '" Type="' + office + '/' + type + '" Target="' + path + '"/>'
const parse = async (zip: JSZip) => parseDocumentBuffer(await zip.generateAsync({ type: 'nodebuffer' }), 'book.xlsx')

describe('XLSX worksheet evidence (#122)', () => {
  it('keeps the displayed order, original names and distinct same-key rows in separate sibling windows', async () => {
    const zip = new JSZip()
    zip.file('_rels/.rels', '<Relationships>' + entry('main', 'officeDocument', '/other/book.xml') + '</Relationships>')
    zip.file('other/book.xml', '<workbook xmlns="' + ns + '" xmlns:link="' + office + '"><sheets>'
      + '<sheet name="南港 South" link:id="s"/><sheet name="Empty" link:id="e"/>'
      + '<sheet name="北港 North" link:id="n"/><sheet name="Draft &amp; notes" state="hidden" link:id="d"/>'
      + '</sheets></workbook>')
    zip.file('other/_rels/book.xml.rels', '<Relationships>'
      + entry('n', 'worksheet', '../parts/sheet1.xml') + entry('e', 'worksheet', '../parts/sheet2.xml')
      + entry('s', 'worksheet', '../parts/sheet8.xml') + entry('d', 'worksheet', '../parts/draft.xml')
      + entry('dict', 'sharedStrings', '/other/dict%201.xml') + entry('style', 'styles', 'design.xml') + '</Relationships>')
    zip.file('other/design.xml', '<styleSheet><cellXfs><xf numFmtId="0"/><xf numFmtId="10"/></cellXfs></styleSheet>')
    zip.file('other/dict 1.xml', '<sst><si><r><t>KITE-</t></r><r><t>42</t></r><rPh><t>phonetic</t></rPh></si></sst>')
    const first = '<row r="2"><c r="A2" t="s"><v>0</v></c>'
    zip.file('parts/sheet8.xml', sheet(first + '<c r="C2"><v>-12.5</v></c><c s="1"><v>0.125</v></c></row>'))
    zip.file('parts/sheet2.xml', sheet(''))
    zip.file('parts/sheet1.xml', sheet(first + '<c r="B2"/><c><v>12.5</v></c><c s="1"><v>0.15</v></c></row>'))
    zip.file('parts/draft.xml', sheet('<row><c><v>99</v></c></row>'))
    zip.file('xl/worksheets/sheet7.xml', sheet('<row><c><v>unreferenced</v></c></row>'))
    const text = await parse(zip)
    expect(text).toBe('## 南港 South\n\nKITE-42\t\t-12.5\t12.50% (0.125)\n\n'
      + '## 北港 North\n\nKITE-42\t\t12.5\t15.00% (0.15)\n\n## Draft & notes [hidden]\n99')
    const chunks = chunkText(text, 800, 100).map((piece, index) => ({
      ...piece, index, id: 'c' + index, baseId: 'b', docId: 'd',
    }))
    expect(chunks.map(c => c.heading)).toEqual(['南港 South', '北港 North', 'Draft & notes [hidden]'])
    for (const anchor of chunks) {
      const window = serializeContextWindow(composeContextWindow(chunks, anchor, { before: 2, after: 2 }))
      expect(window).toContain(anchor.text)
      for (const other of chunks) if (other !== anchor) expect(window).not.toContain(other.text)
    }
  })

  it('preserves prefixed rich text, omitted columns, empty rows and escaped delimiters without evaluating formulas', async () => {
    const zip = new JSZip()
    zip.file('xl/worksheets/sheet10.xml', sheet('<row><c><v>last</v></c></row>'))
    zip.file('xl/worksheets/sheet2.xml', '<x:worksheet xmlns:x="' + ns + '"><x:sheetData>'
      + '<x:row><x:c r="B1" t="inlineStr"><x:is><x:t>甲&#9;乙_x000A_</x:t><x:rPh><x:t>ignore</x:t></x:rPh>'
      + '<x:r><x:t><![CDATA[East\\North]]></x:t></x:r></x:is></x:c><x:c r="D1"><x:f>B1*2</x:f><x:v>8</x:v></x:c></x:row>'
      + '<x:row r="3"><x:c><x:f>C3*2</x:f></x:c><x:c><x:f t="shared" si="1"/></x:c>'
      + '<x:c t="str"><x:v>_x005F_x000D_</x:v></x:c></x:row></x:sheetData></x:worksheet>')
    expect(await parse(zip)).toBe('## sheet2.xml\n\t甲\\t乙\\nEast\\\\North\t\t8\n\n=C3*2\t[Uncached formula]\t_x000D_\n\n## sheet10.xml\nlast')
  })

  it.each([['0', 46368], ['1', 44906]])('applies explicit numeric formats for date1904=%s without guessing units', async (epoch, serial) => {
    const zip = new JSZip()
    zip.file('xl/workbook.xml', '<workbook xmlns:r="' + office + '"><workbookPr date1904="' + epoch + '"/>'
      + '<sheets><sheet name="Report" r:id="a"/></sheets></workbook>')
    zip.file('xl/_rels/workbook.xml.rels', '<Relationships>' + entry('a', 'worksheet', 'data.xml') + entry('b', 'styles', 'styles.xml') + '</Relationships>')
    zip.file('xl/styles.xml', '<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/>'
      + '<numFmt numFmtId="165" formatCode="00000"/><numFmt numFmtId="166" formatCode="0.0%"/>'
      + '<numFmt numFmtId="167" formatCode="0.00&quot;%&quot;"/></numFmts><cellStyleXfs><xf numFmtId="10"/></cellStyleXfs>'
      + '<cellXfs>' + [0, 164, 165, 9, 10, 166, 167].map(id => '<xf numFmtId="' + id + '"/>').join('')
      + '<xf numFmtId="10" applyNumberFormat="0"/></cellXfs></styleSheet>')
    zip.file('xl/data.xml', sheet('<row><c s="1"><v>' + serial + '</v></c><c s="2"><v>17</v></c>'
      + '<c s="3"><v>0.15</v></c><c s="4"><v>-0.0625</v></c><c s="5"><f>A2</f><v>1.5E-2</v></c>'
      + '<c s="6"><v>0.123</v></c><c s="7"><v>0.125</v></c><c s="4" t="str"><v>12.50%</v></c></row>'))
    expect(await parse(zip)).toBe('## Report\n2026-12-12 (' + serial + ')\t00017\t15% (0.15)\t-6.25% (-0.0625)\t1.5% (1.5E-2)\t0.123\t0.125\t12.50%')
  })

  it('rejects an external worksheet instead of substituting a similarly named local file', async () => {
    const zip = new JSZip()
    zip.file('xl/workbook.xml', '<workbook xmlns:r="' + office + '"><sheets><sheet r:id="a"/></sheets></workbook>')
    zip.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="a" TargetMode="External" Target="worksheets/sheet1.xml"/></Relationships>')
    zip.file('xl/worksheets/sheet1.xml', sheet('<row><c><v>unrelated</v></c></row>'))
    await expect(parse(zip)).rejects.toThrow('worksheet relationship')
  })

  it('charges skipped rows, tabs and repeated decoded strings before allocating the expanded projection', async () => {
    const zip = new JSZip()
    zip.file('xl/sharedStrings.xml', '<sst><si><t>one&#10;two</t></si></sst>')
    zip.file('xl/worksheets/sheet1.xml', sheet('<row r="2"><c r="B2" t="s"><v>0</v></c><c r="D2" t="s"><v>0</v></c></row>'))
    const expected = '\n\tone\\ntwo\t\tone\\ntwo'
    expect(await readWorkbook(zip, expected.length)).toBe(expected)
    await expect(readWorkbook(zip, expected.length - 1)).rejects.toThrow('text limit')
    await expect(readWorkbook(zip, 200, AbortSignal.abort())).rejects.toMatchObject({ name: 'AbortError' })
  })

  it.each([
    ['<row><c r="XFE1"/></row>', 'column'],
    ['<row><c r="D1"/><c r="C1"/></row>', 'column'],
    ['<row><c r="A2"/></row>', 'address'],
    ['<row><c t="s"><v>9</v></c></row>', 'shared-string'],
    ['<row><c/></row>', 'no extractable cells'],
  ])('declines ambiguous, unresolved or blank input %s', async (rows, message) => {
    const zip = new JSZip()
    zip.file('xl/worksheets/sheet1.xml', sheet(rows))
    await expect(parse(zip)).rejects.toThrow(message)
  })
})

it('spends a tight evidence budget on the named tab when two sheets share a complete first-column key', () => {
  const values = ['KITE-42\t-12.5\t12.50% (0.125)', 'KITE-42\t12.5\t15.00% (0.15)']
  const query = 'South KITE-42 offset rate'
  function visible(options: { query?: string; title?: string; revision?: string; prose?: boolean; reranked?: boolean; otherDoc?: boolean } = {}, maxTokens = 640) {
    const chunks = ['South', 'North'].map((heading, index) => ({
      id: 'row-' + index, index, heading, baseId: 'base', docId: options.otherDoc ? 'doc-' + index : 'doc',
      text: options.prose ? values[index].replace(/\t/g, ' ') : 'ID\tOffset (mV)\tRate\n' + values[index],
      processingRevision: options.revision ?? 'revision',
    }))
    const hits = chunks.map(c => ({ ...c, score: .8, documentTitle: options.title ?? 'book.xlsx',
      chunkId: c.id, contextWindow: composeContextWindow(chunks, c) }))
    const sources = new VisibleSources()
    const text = renderSearchProjection({ query: options.query ?? query, hits, total: hits.length, mode: 'lexical',
      reranked: !!options.reranked, elapsedMs: 0 }, () => undefined, { maxTokens }, sources)
    return { text, docs: sources.items.map(ref => ref.chunkId) }
  }
  const primary = visible()
  expect(primary.text).toContain('[South]')
  expect(primary.text).toContain('Offset (mV)')
  expect(primary.text).toContain(values[0])
  expect(primary.text).not.toContain(values[1])
  expect(primary.docs).toEqual(['row-0'])
  expect(visible({}, 256).docs).toEqual(['row-0'])
  // A pasted document titled like a workbook, ordinary prose, a comparison,
  // or a second file must retain the normal allocation.
  for (const options of [{ revision: '' }, { title: 'book.md' }, { prose: true }, { reranked: true },
    { otherDoc: true }, { query: 'South North KITE-42' }, { query: 'KITE-42 offset' }]) {
    expect(visible(options).docs, JSON.stringify(options)).toEqual(['row-0', 'row-1'])
  }
})
