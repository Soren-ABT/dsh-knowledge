import JSZip from 'jszip'
import { describe, expect, it } from 'vitest'
import { officeOrder, epubOrder, presentationText, worksheetText, sharedCellStrings } from '../src/knowledge/office-reading.js'
import { parseDocumentBuffer } from '../src/knowledge/parse.js'

const archive = (files: Record<string, string>) => ({ files: Object.fromEntries(Object.entries(files).map(([name, value]) => [name, { async: async () => value }])) })

describe('document reading order', () => {
  it.each([true, false])('follows relationships when internal filenames disagree with display order', async slides => {
    const root = slides ? 'ppt' : 'xl', stem = slides ? 'presentation' : 'workbook', tag = slides ? 'sldId' : 'sheet'
    const first = slides ? 'slides/slide10.xml' : 'worksheets/sheet10.xml', last = slides ? 'slides/slide2.xml' : 'worksheets/sheet2.xml'
    const main = 'http://schemas.openxmlformats.org/' + (slides ? 'presentationml' : 'spreadsheetml') + '/2006/main'
    const list = slides ? 'sldIdLst' : 'sheets'
    const extensions = slides ? '<extLst><ext><p14:sectionLst xmlns:p14="http://schemas.microsoft.com/office/powerpoint/2010/main"><p14:section><p14:sldIdLst><p14:sldId id="256"/></p14:sldIdLst></p14:section></p14:sectionLst></ext></extLst>' : ''
    const files = {
      [root + '/' + stem + '.xml']: `<${stem} xmlns="${main}" xmlns:link="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><${list}><${tag} link:id="b"/><${tag} link:id="a"/></${list}>${extensions}</${stem}>`,
      [root + '/_rels/' + stem + '.xml.rels']: '<r><Relationship Id="a" Target="' + last + '"/><Relationship Id="b" Target="' + first + '"/></r>',
      [root + '/' + first]: '',
      [root + '/' + last]: '',
    }
    expect(await officeOrder(archive(files), slides)).toEqual([root + '/' + first, root + '/' + last])
  })

  it.each(['xlsx', 'pptx'])('follows a relocated %s main part and its own relationship order', async ext => {
    const slides = ext === 'pptx', zip = new JSZip(), r = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    zip.file('_rels/.rels', `<Relationships><Relationship Type="${r}/officeDocument" Target="/alternate/catalog.xml" Id="main"/></Relationships>`)
    zip.file('alternate/catalog.xml', slides
      ? `<presentation xmlns:r="${r}"><sldIdLst><sldId r:id="b"/><sldId r:id="a"/></sldIdLst></presentation>`
      : `<workbook xmlns:r="${r}"><sheets><sheet r:id="b"/><sheet r:id="a"/></sheets></workbook>`)
    zip.file('alternate/_rels/catalog.xml.rels', '<Relationships><Relationship Id="a" Target="../parts/apple.xml"/><Relationship Id="b" Target="../parts/berry.xml"/></Relationships>')
    for (const word of ['apple', 'berry']) zip.file('parts/' + word + '.xml', slides
      ? `<sld><p><t>${word}</t></p></sld>` : `<worksheet><row><c t="inlineStr"><is><t>${word}</t></is></c></row></worksheet>`)
    expect(await parseDocumentBuffer(await zip.generateAsync({ type: 'nodebuffer' }), 'relocated.' + ext)).toBe('berry\n\napple')
  })

  it('retains uncached shared formulas, mixed references, cached results and unresolved cells', () => {
    const xml = '<row r="2"><c r="B2"><f t="shared" si="0" ref="B2:C4">SUM(A2,$A2,A$2,$A$2)+LOG10(10)&amp;"A2"</f></c>'
      + '<c r="C2"><f t="shared" si="0"/></c></row><row r="3"><c r="B3"><f t="shared" si="0"/></c>'
      + '<c r="C3"><f t="shared" si="0"/><v>12</v></c></row><row r="4"><c r="B4"><f t="shared" si="missing"/></c></row>'
    const text = worksheetText('<worksheet>' + xml + '</worksheet>', [], 1000)
    expect(text).toContain('=SUM(B2,$A2,B$2,$A$2)+LOG10(10)&"A2"')
    expect(text).toContain('=SUM(A3,$A3,A$2,$A$2)+LOG10(10)&"A2"\t12')
    expect(text).toContain('[Unresolved shared formula at B4]')
    const external = '<worksheet><row><c><f t="shared" si="0" ref="A1:A2">Table1[Amount]</f></c></row><row><c><f t="shared" si="0"/></c></row></worksheet>'
    expect(worksheetText(external, [], 1000)).toBe('=Table1[Amount]\n[Unresolved shared formula at A2]')
  })

  it('shifts relative whole rows and preserves absolute rows and quoted ranges', () => {
    const sheet = (expression: string) => '<worksheet><row r="2"><c r="B2"><f t="shared" si="0" ref="B2:B3">'
      + expression + '</f></c></row><row r="3"><c r="B3"><f t="shared" si="0"/></c></row></worksheet>'
    const xml = sheet('SUM(1:1,$1:2,3:$4,$1:$5, 5 : 8)+COUNTIF(A1:A2,"1:1")')
    expect(worksheetText(xml, [], 1000)).toContain('=SUM(2:2,$1:3,4:$4,$1:$5, 6 : 9)+COUNTIF(A2:A3,"1:1")')
    expect(worksheetText(sheet('SUM(1:1048576)'), [], 1000)).toContain('[Unresolved shared formula at B3]')
  })

  it('preserves unevaluated formulas and excludes inline phonetic annotations', () => {
    const xml = '<worksheet><row r="1"><c><f>SUM(A2:A4)</f></c><c><f>A1+1</f><v>8</v></c><c t="inlineStr"><is><t>東京</t><rPh><t>とうきょう</t></rPh></is></c></row></worksheet>'
    expect(worksheetText(xml, [], 100)).toBe('=SUM(A2:A4)\t8\t東京')
  })

  it.each(['Count 5', 'Obsolete'])('indexes only one slide rendition for a fallback reading %s', fallback => {
    const paragraph = (text: string) => `<a:p><a:r><a:t>${text}</a:t></a:r></a:p>`
    const xml = `<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
      <mc:AlternateContent>
        <mc:Choice Requires="newFeature">${paragraph('Unavailable')}</mc:Choice>
        <mc:Choice Requires="a">${paragraph('Count 5')}</mc:Choice>
        <mc:Fallback>${paragraph(fallback)}</mc:Fallback>
      </mc:AlternateContent>
      <mc:AlternateContent>
        <mc:Choice Requires="a" xmlns:a="urn:unsupported">${paragraph('Incompatible')}</mc:Choice>
        <mc:Fallback>${paragraph('Next')}</mc:Fallback>
      </mc:AlternateContent>
    </p:sld>`
    expect(presentationText(xml)).toBe('Count 5\nNext')
  })

  it('reads text runs and distinct paragraphs in a slide table', () => {
    expect(presentationText('<a:tbl><a:tc><a:p><a:t>First</a:t><a:t> cell</a:t></a:p></a:tc><a:tc><a:p><a:t>Next</a:t></a:p></a:tc></a:tbl>')).toBe('First cell\nNext')
  })

  it('preserves physical columns and blank rows in worksheets', () => {
    const strings = sharedCellStrings('<sst><si><r><t>Cell</t></r><r><t> C</t></r></si></sst>')
    expect(worksheetText('<sheet><row r="1"><c r="A1"><v>7</v></c><c r="B1"/><c t="s" r="C1"><v>0</v></c></row><row r="3"><c r="B3"><v>11</v></c></row></sheet>', strings, 100)).toBe('7\t\tCell C\n\n\t11')
  })

  it('preserves cell boundaries and charges escaped characters inside cells', () => {
    const xml = '<sheet><row><c t="inlineStr"><is><t>first&#10;second</t></is></c><c><v>7</v></c></row>'
      + '<row><c t="s"><v>0</v></c></row></sheet>'
    const expected = 'first\\nsecond\t7\nnext\\trow\\\\n'
    const strings = ['next\trow\\n']
    expect(worksheetText(xml, strings, expected.length)).toBe(expected)
    expect(() => worksheetText(xml, strings, expected.length - 1)).toThrow('Spreadsheet exceeds the text limit')
  })

  it('counts cell values, intervening columns and blank rows against the exact remaining text budget', () => {
    const xml = '<sheet><row r="2"><c r="B2" t="s"><v>0</v></c><c r="D2" t="s"><v>0</v></c></row></sheet>'
    const expected = '\n\tParis\t\tParis'
    expect(worksheetText(xml, ['Paris'], expected.length)).toBe(expected)
    expect(() => worksheetText(xml, ['Paris'], expected.length - 1)).toThrow('Spreadsheet exceeds the text limit')
  })

  it('reads EPUB chapters in spine order including chapters whose names contain cover', async () => {
    const zip = archive({
      'META-INF/container.xml': '<c><rootfile full-path="OPS/package.opf"/></c>',
      'OPS/package.opf': '<package><manifest><item id="a" href="end.xhtml" media-type="application/xhtml+xml"/><item id="b" href="discoveries.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="b"/><itemref idref="a"/></spine></package>',
      'OPS/end.xhtml': '',
      'OPS/discoveries.xhtml': '',
    })
    expect(await epubOrder(zip)).toEqual(['OPS/discoveries.xhtml', 'OPS/end.xhtml'])
    delete zip.files['OPS/end.xhtml']
    await expect(epubOrder(zip)).rejects.toThrow('missing chapter')
  })

  it('uses a relocated shared-string part and reports an unresolved cell', async () => {
    const zip = new JSZip(), ns = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
    zip.file('xl/workbook.xml', `<workbook xmlns:r="${ns}"><sheets><sheet r:id="w"/></sheets></workbook>`)
    zip.file('xl/_rels/workbook.xml.rels', `<Relationships><Relationship Id="w" Target="worksheets/report.xml"/><Relationship Id="strings" Type="${ns}/sharedStrings" Target="../data/strings.xml"/></Relationships>`)
    zip.file('data/strings.xml', '<sst><si><t>Lab temperature</t></si></sst>')
    const sheet = '<worksheet><row><c t="s"><v>0</v></c><c><v>23</v></c></row></worksheet>'
    zip.file('xl/worksheets/report.xml', sheet)
    const parse = async () => parseDocumentBuffer(await zip.generateAsync({ type: 'nodebuffer' }), 'report.xlsx')
    expect(await parse()).toContain('Lab temperature\t23')
    zip.file('xl/worksheets/report.xml', sheet.replace('<v>0</v>', '<v>5</v>'))
    await expect(parse()).rejects.toThrow(/shared string/)
  })

  it.each(['le', 'be'])('decodes UTF-16 %s document relationships and body parts inside real archives', async order => {
    const xml = (value: string, bom = true) => {
      const buffer = Buffer.from((bom ? '\ufeff' : '') + value, 'utf16le')
      return order === 'be' ? buffer.swap16() : buffer
    }
    const book = new JSZip()
    book.file('xl/workbook.xml', xml('<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet r:id="s"/></sheets></workbook>'))
    book.file('xl/_rels/workbook.xml.rels', xml('<Relationships><Relationship Id="s" Target="worksheets/sheet1.xml"/></Relationships>', false))
    book.file('xl/worksheets/sheet1.xml', xml('<worksheet><row><c t="inlineStr"><is><t>Été 東京</t></is></c></row></worksheet>'))
    expect(await parseDocumentBuffer(await book.generateAsync({ type: 'nodebuffer' }), 'book.xlsx')).toContain('Été 東京')
    const epub = new JSZip()
    epub.file('META-INF/container.xml', xml('<container><rootfile full-path="OPS/main.opf"/></container>'))
    epub.file('OPS/main.opf', xml('<package><manifest><item id="a" href="body.xhtml" media-type="application/xhtml+xml"/></manifest><spine><itemref idref="a"/></spine></package>', false))
    epub.file('OPS/body.xhtml', xml('<html><body><p>Été 東京</p></body></html>'))
    expect(await parseDocumentBuffer(await epub.generateAsync({ type: 'nodebuffer' }), 'book.epub')).toContain('Été 東京')
  })

  it.each(['le', 'be'])('honors the UTF-16 %s byte order marker for Excel text exports', async order => {
    const bytes = Buffer.from('\ufeffA\t北京\n2\tvalue', 'utf16le')
    if (order === 'be') bytes.swap16()
    expect(await parseDocumentBuffer(bytes, 'sheet.csv')).toBe('A\t北京\n2\tvalue')
  })
})

it('decodes Excel cell escapes once before escaping worksheet boundaries', () => {
  const strings = sharedCellStrings('<sst><si><t>A_x000D_B</t></si><si><t>_x005F_x000D_</t></si></sst>')
  const xml = '<sheet><row><c t="s"><v>0</v></c><c t="s"><v>1</v></c><c t="inlineStr"><is><t>C_x000A_D_x0009_E</t></is></c></row></sheet>'
  expect(worksheetText(xml, strings, 100)).toBe('A\\rB\t_x000D_\tC\\nD\\tE')
})
