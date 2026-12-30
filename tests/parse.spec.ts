import { describe, expect, it } from 'vitest'
import { averageLineLength, extractFromHtml, extractHtmlDocument, parseDocumentBuffer } from '../src/knowledge/parse.js'

/** Build a minimal, structurally valid single-page PDF with one text line. */
function makePdf(text: string): Buffer {
  const objects: string[] = []
  const add = (body: string): number => {
    objects.push(body)
    return objects.length
  }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
  add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`)
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.concat(chunks).length)
    chunks.push(Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`))
  })
  const xrefPos = Buffer.concat(chunks).length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`))
  return Buffer.concat(chunks)
}

describe('extractFromHtml', () => {
  it.each(['<!-- <meta charset="windows-1252"> -->', '<meta data-charset="windows-1252">',
    '<meta name="description" content="charset=windows-1252">', '<script>"<meta charset=windows-1252>"</script>'])(
    'ignores false charset declarations in %s', async prefix => {
      const bytes = Buffer.from(prefix + '<meta charset="utf-8"><p>café</p>')
      expect(await parseDocumentBuffer(bytes, 'guide.html', 'text/html')).toBe('café')
    })

  it('ignores commented titles and keeps text between self-closing and paired graphics', async () => {
    const html = '<!-- <title>Old</title> --><head><title>Current &amp; valid</title></head>'
      + '<p>Intro</p><svg/><p>Important text</p><svg><title>Icon</title></svg><p>End</p>'
    for (const result of [extractFromHtml(html), await extractHtmlDocument(html)]) {
      expect(result.title).toBe('Current & valid')
      expect(result.text.split(/\s+/)).toEqual(['Intro', 'Important', 'text', 'End'])
    }
  })

  it('keeps HTML table captions, header spans and numeric values in Markdown', async () => {
    const html = '<h2>Summary</h2><table><caption>By site</caption><tr><th>Site</th><th>Count</th></tr><tr><td rowspan="2">A|B</td><td>3</td></tr><tr><td>4</td></tr></table>'
    const md = await parseDocumentBuffer(Buffer.from(html), 'report.html', 'text/html')
    expect(md).toContain('## Summary')
    expect(md).toContain('By site')
    expect(md).toContain('| Site | Count |\n| --- | --- |\n| A\\|B | 3 |\n| A\\|B | 4 |')
  })

  it('extracts the title and body text, dropping scripts and styles', () => {
    const html = '<html><head><title>My Title</title><style>.a{color:red}</style></head><body><script>var x=1;</script><p>Hello <b>world</b></p><p>Second para</p></body></html>'
    const result = extractFromHtml(html)
    expect(result.title).toBe('My Title')
    expect(result.text).toBe('Hello world\nSecond para')
  })

  it('decodes numeric character references (decimal and hex)', () => {
    const html = '<p>&#20013;&#25991; &#x4E2D;&#x6587; &#x1F600;</p>'
    expect(extractFromHtml(html).text).toBe('中文 中文 😀')
  })

  it('decodes common named entities', () => {
    const html = '<p>a&mdash;b &nbsp; c&hellip;</p>'
    expect(extractFromHtml(html).text).toBe('a—b c…')
  })

  it('strips HTML comments and collapses whitespace per line', () => {
    const html = '<p>keep <!-- hidden -->  this</p>'
    expect(extractFromHtml(html).text).toBe('keep this')
  })
})

describe('extractHtmlToMarkdown', () => {
  it('keeps heading/list/code structure for the heading-aware chunker', async () => {
    const { extractHtmlToMarkdown } = await import('../src/knowledge/parse.js')
    const html = [
      '<html><head><title>T</title></head><body>',
      '<nav><a href="/x">nav link</a></nav>',
      '<h1>First Heading</h1>',
      '<p>Hello <strong>world</strong></p>',
      '<ul><li>item one</li><li>item two</li></ul>',
      '<pre><code>const x = 1;</code></pre>',
      '<footer>copyright</footer>',
      '</body></html>',
    ].join('')
    const markdown = await extractHtmlToMarkdown(html)
    expect(markdown).toContain('# First Heading')
    expect(markdown).toContain('**world**')
    expect(markdown).toContain('item one')
    expect(markdown).toContain('```')
    expect(markdown).toContain('const x = 1;')
    // Page chrome is dropped, not indexed.
    expect(markdown).not.toContain('nav link')
    expect(markdown).not.toContain('copyright')
  })

  it('falls back to the regex strip on empty turndown output', async () => {
    const { extractHtmlToMarkdown } = await import('../src/knowledge/parse.js')
    expect(await extractHtmlToMarkdown('<p>中文 中文 😀</p>')).toBe('中文 中文 😀')
  })
})

describe('averageLineLength (text-layer quality gate)', () => {
  it('scores healthy paragraph text far above the fragmentation threshold', () => {
    expect(averageLineLength('这是第一行正常文本\n这是第二行正常文本')).toBeGreaterThan(5)
    expect(averageLineLength('Hello world, this is a normal line.')).toBeGreaterThan(5)
  })

  it('scores per-glyph fragments below the threshold', () => {
    expect(averageLineLength('8\n.\n0\n11\n=\np')).toBeLessThan(5)
    expect(averageLineLength('L\nPE\nT\nR t)1\nU\nM')).toBeLessThan(5)
  })

  it('scores empty text as 0', () => {
    expect(averageLineLength('')).toBe(0)
    expect(averageLineLength('\n\n  \n')).toBe(0)
  })
})

describe('parseDocumentBuffer — PDF', () => {
  it('extracts text from a valid PDF', async () => {
    const pdf = makePdf('Hello PDF World')
    const text = await parseDocumentBuffer(pdf, 'doc.pdf', 'application/pdf')
    expect(text).toContain('Hello PDF World')
  })

  it('rejects a corrupt PDF with a clear error', async () => {
    await expect(parseDocumentBuffer(Buffer.from('this is not a pdf at all %%%'), 'broken.pdf', 'application/pdf'))
      .rejects.toThrow(/PDF parsing failed/)
  })

  it('flags a textless PDF (scanned/image-only) instead of importing garbage', async () => {
    // Valid structure, but the page stream draws nothing indexable. Both
    // engines fail to extract text, so the import must reject either way.
    const pdf = makePdf('')
    await expect(parseDocumentBuffer(pdf, 'scanned.pdf', 'application/pdf'))
      .rejects.toThrow(/no extractable text|PDF parsing failed/)
  })
})
