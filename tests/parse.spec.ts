import { isolatedHome } from './helpers/isolated-home.js'
import { splitMarkedPages } from '../src/knowledge/page-markers.js'
import { EventEmitter } from 'node:events'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { averageLineLength, extractFromHtml, extractHtmlDocument, parseDocumentBuffer, readZipEntryText } from '../src/knowledge/parse.js'

/** Build a minimal, structurally valid single-page PDF with one text line. */
function makePdf(text: string, scan: boolean | string = false, imageSize = 0, repeats = 1, decoration = '', whiteBackground = false): Buffer {
  const objects: string[] = []
  const add = (body: string): number => {
    objects.push(body)
    return objects.length
  }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add(scan ? '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>' : '<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = decoration + ' ' + (imageSize ? `q ${imageSize} 0 0 ${imageSize} 0 0 cm /Im Do Q `.repeat(repeats) : '') + `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
  add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> ${imageSize ? '/XObject << /Im 6 0 R >>' : ''} >> >>`)
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  if (imageSize) add('<< /Type /XObject /Subtype /Image /Width 1 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 3 >>\nstream\n' + (whiteBackground ? 'FF>' : '30>') + '\nendstream')
  if (scan) {
    const raster = scan === 'white raster' || scan === 'ink raster'
    const image = raster ? 'q 120 0 0 160 0 0 cm /Separator Do Q' : typeof scan === 'string' ? scan : '12 20 60 60 re f'
    add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 160] /Contents 7 0 R' + (raster ? ' /Resources << /XObject << /Separator 8 0 R >> >>' : '') + ' >>')
    add(`<< /Length ${image.length} >>\nstream\n${image}\nendstream`)
    if (raster) add('<< /Type /XObject /Subtype /Image /Width 2 /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /ASCIIHexDecode /Length 5 >>\nstream\n' + (scan === 'white raster' ? 'FFFF>' : 'FF00>') + '\nendstream')
  }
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
  beforeEach(isolatedHome)

  it('extracts text from a valid PDF', async () => {
    const pdf = makePdf('Hello PDF World')
    const text = await parseDocumentBuffer(pdf, 'doc.pdf', 'application/pdf')
    expect(text).toContain('Hello PDF World')
  })

  it('keeps a short native text page on a proven white raster without OCR', async () => {
    await expect(parseDocumentBuffer(makePdf('Paid in full', false, 790, 1, '', true), 'receipt.pdf')).resolves.toContain('Paid in full')
  })

  it('distinguishes page-sized raster under dense watermark text from a logo on native text', async () => {
    const body = 'watermark '.repeat(23)
    await expect(parseDocumentBuffer(makePdf(body, false, 600), 'overlay.pdf')).rejects.toMatchObject({ code: 'ocr_incomplete' })
    const native = await parseDocumentBuffer(makePdf('An invoice heading', false, 32), 'logo.pdf')
    expect(splitMarkedPages(native)).toMatchObject([{ pageIndex: 0, text: 'An invoice heading' }])
  })

  it('keeps several distinct lines of selectable prose over a solid raster background', async () => {
    const lines = ['Four distinct lines of selectable prose', 'The second native line remains readable', 'Another independent statement in the document', 'A final native line on colored stationery']
    const text = lines.join(') Tj 0 -30 Td (')
    const native = await parseDocumentBuffer(makePdf(text, false, 790), 'stationery.pdf')
    for (const line of lines) expect(native).toContain(line)
  })

  it('does not publish only the selectable footer when the page body is outlined', async () => {
    const outlines = Array.from({ length: 36 }, (_, i) => `${50 + (i % 12) * 31} ${320 + Math.floor(i / 12) * 50} 12 17 re`).join(' ') + ' f'
    await expect(parseDocumentBuffer(makePdf('Page 2', false, 0, 1, outlines), 'outlined.pdf')).rejects.toMatchObject({ code: 'ocr_incomplete' })
    const headers = ['Confidential report header text', 'Department reporting designation', 'Document reporting period line', 'Additional native document label'].join(') Tj 0 -30 Td (')
    await expect(parseDocumentBuffer(makePdf(headers, false, 0, 1, outlines), 'outlined-with-headers.pdf')).rejects.toMatchObject({ code: 'ocr_incomplete' })
    const rules = Array.from({ length: 12 }, (_, i) => '40 ' + (60+i*40) + ' 420 1 re f').join(' ')
    await expect(parseDocumentBuffer(makePdf(headers, false, 0, 1, 'q .8 g 0 0 612 792 re f Q ' + rules), 'native-with-rules.pdf')).resolves.toContain('Confidential report header')
    const logo = await parseDocumentBuffer(makePdf('Short selectable page', false, 0, 1, '20 30 12 10 re f'), 'small-logo.pdf')
    expect(splitMarkedPages(logo)?.[0]?.text).toBe('Short selectable page')
  })

  it('keeps white-painted separator pages and counts overlapping illustrations once', async () => {
    const native = await parseDocumentBuffer(makePdf('Native page with evidence', '1 g 0 0 120 160 re f'), 'separator.pdf')
    expect(splitMarkedPages(native)?.[0]?.text).toBe('Native page with evidence')
    const logos = await parseDocumentBuffer(makePdf('Illustrated native page', false, 130, 12), 'logos.pdf')
    expect(splitMarkedPages(logos)?.[0]?.text).toBe('Illustrated native page')
  })

  it('recognizes a strictly white duplex scan and still requires OCR for visible raster ink', async () => {
    const native = await parseDocumentBuffer(makePdf('Native front', 'white raster'), 'duplex.pdf')
    expect(splitMarkedPages(native)).toMatchObject([{ pageIndex: 0, text: 'Native front' }])
    await expect(parseDocumentBuffer(makePdf('Native front', 'ink raster'), 'ink.pdf')).rejects.toMatchObject({ code: 'ocr_incomplete' })
  })

  it('preserves known text when OCR repairs only some fragmented pages', async () => {
    const lib = await import('mupdf')
    const doc = new lib.PDFDocument()
    const ready = vi.spyOn(await import('../src/knowledge/ocr.js'), 'isOcrReady').mockReturnValue(true)
    const recognize = vi.spyOn(await import('../src/knowledge/ovis.js'), 'ovisOcrPdfPages')
      .mockResolvedValue([{ page: 1, text: '' }, { page: 2, text: 'Better result', verifiedOcr: true }])
    try {
      for (const letter of ['A', 'B']) {
        const source = lib.Document.openDocument(makePdf(letter), 'application/pdf').asPDF()!
        try { doc.graftPage(-1, source, 0) } finally { source.destroy() }
      }
      const output = doc.saveToBuffer()
      try {
        const text = await parseDocumentBuffer(Uint8Array.from(output.asUint8Array()), 'short.pdf')
        expect(recognize).toHaveBeenCalledOnce()
        expect(splitMarkedPages(text)).toMatchObject([{ pageIndex: 0, text: 'A' }, { pageIndex: 1, text: 'Better result' }])
      } finally { output.destroy() }
    } finally { ready.mockRestore(); recognize.mockRestore(); doc.destroy() }
  })

  it('keeps exact page ids for repeated native text beyond the fallback scan window', async () => {
    const lib = await import('mupdf')
    const source = lib.Document.openDocument(makePdf('A repeated native citation'), 'application/pdf').asPDF()!
    const doc = new lib.PDFDocument()
    try {
      for (let i = 0; i < 204; i++) doc.graftPage(-1, source, 0)
      const output = doc.saveToBuffer()
      try {
        const text = await parseDocumentBuffer(Uint8Array.from(output.asUint8Array()), 'native.pdf')
        const pages = splitMarkedPages(text)
        expect(pages).toHaveLength(204)
        expect(pages?.at(-1)).toMatchObject({ pageIndex: 203, text: 'A repeated native citation' })
      } finally { output.destroy() }
    } finally { doc.destroy(); source.destroy() }
  })

  it('cancels one PDF parse while an independent request completes', async () => {
    const controller = new AbortController()
    const pending = parseDocumentBuffer(makePdf('first document'), 'first.pdf', undefined, controller.signal)
    const other = parseDocumentBuffer(makePdf('second document'), 'second.pdf')
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
    await expect(other).resolves.toContain('second document')
  })

  it('rejects a corrupt PDF with a clear error', async () => {
    await expect(parseDocumentBuffer(Buffer.from('this is not a pdf at all %%%'), 'broken.pdf', 'application/pdf'))
      .rejects.toThrow(/PDF parsing failed/)
  })

  it.each(['ordinary native text', 'a'])('refuses to publish a mixed scan without OCR for %s', async text => {
    await expect(parseDocumentBuffer(makePdf(text, true), 'mixed.pdf')).rejects.toMatchObject({ code: 'ocr_incomplete' })
  })

  it('flags a textless PDF (scanned/image-only) instead of importing garbage', async () => {
    // Valid structure, but the page stream draws nothing indexable. Both
    // engines fail to extract text, so the import must reject either way.
    const pdf = makePdf('')
    await expect(parseDocumentBuffer(pdf, 'scanned.pdf', 'application/pdf'))
      .rejects.toThrow(/no extractable text|PDF parsing failed/)
  })
})

describe('archive inflation guard', () => {
  it('rejects a docx entry that declares more than the cap', async () => {
    const mod = await import('jszip')
    const JSZip = (mod.default ?? mod) as unknown as new () => {
      file(name: string, data: string): void
      generateAsync(options: { type: 'uint8array'; compression: 'DEFLATE' }): Promise<Uint8Array>
    }
    const zip = new JSZip()
    zip.file('word/document.xml', 'x'.repeat(65 * 1024 * 1024))
    const bytes = await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' })
    await expect(parseDocumentBuffer(bytes, 'bomb.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'))
      .rejects.toThrow(/archive too large|too many entries/)
  }, 60_000)
})

describe('zip entry streaming guards', () => {
  it('refuses an entry whose loader exposes no stream', async () => {
    const entry = { async: async () => 'payload' }
    await expect(readZipEntryText(entry)).rejects.toThrow(/no stream/)
  })

  it('rejects an oversized event stream without throwing out of the listener', async () => {
    const emitter = new EventEmitter() as EventEmitter & { destroy(): void }
    let destroyed = false
    emitter.destroy = () => { destroyed = true }
    const entry = {
      async: async () => '',
      nodeStream: () => emitter,
    }
    setImmediate(() => {
      emitter.emit('data', Buffer.alloc(65 * 1024 * 1024))
      emitter.emit('end')
    })
    await expect(readZipEntryText(entry as never)).rejects.toThrow(/too large/)
    expect(destroyed).toBe(true)
  }, 30_000)
})
