import { describe, expect, it } from 'vitest'
import { webReadingCopy } from '../src/knowledge/html-dom.js'
import { isSyntaxOnlyBlock, matchHeading, nextFence } from '../src/knowledge/markdown-fence.js'
import { isValidMimeType, mimeTypeForFileName, parseDocumentBuffer, supportsDocument } from '../src/knowledge/parse.js'
import { hasPdfHeader } from '../src/knowledge/pdf-signature.mjs'
import { decodeMarkup, decodeText, originalContentSniffer, originalContentType } from '../src/knowledge/text-encoding.js'

describe('text-encoding', () => {
  it('keeps short GBK text and genuine UTF-8 replacement characters intact', async () => {
    const gbk = Buffer.from([0xb1, 0xb1, 0xbe, 0xa9])
    expect(await parseDocumentBuffer(gbk, 'city.txt')).toBe('北京')
    const literal = '北京 ' + '\ufffd'.repeat(10)
    expect(await parseDocumentBuffer(Buffer.from(literal), 'city.txt')).toBe(literal)
    expect(originalContentType('text/plain; charset=utf-8', gbk)).toBe('text/plain')
    expect(originalContentType('text/csv; charset=gb18030', gbk)).toBe('text/csv; charset=gb18030')
    const utf16 = Buffer.from('\ufeff北京', 'utf16le')
    expect(originalContentType('text/plain; charset=utf-8', utf16)).toBe('text/plain; charset=utf-16le')
    expect(originalContentType('text/plain', Buffer.from(literal))).toBe('text/plain; charset=utf-8')
  })

  it('sniffs streaming text encodings across chunk boundaries', () => {
    const bytes = Buffer.from('你好世界', 'utf8')
    const sniffer = originalContentSniffer('text/plain')
    sniffer.update(bytes.subarray(0, 2))
    sniffer.update(bytes.subarray(2))
    expect(sniffer.finish()).toBe('text/plain; charset=utf-8')

    const gbk = Buffer.from([0xb1, 0xb1, 0xbe, 0xa9])
    const gbkSniffer = originalContentSniffer('text/plain; charset=gb18030')
    gbkSniffer.update(gbk.subarray(0, 1))
    gbkSniffer.update(gbk.subarray(1))
    expect(gbkSniffer.finish()).toBe('text/plain; charset=gb18030')
  })

  it('decodes UTF-32 XML markup and rejects truncated or surrogate code points', () => {
    const text = '<r>Hi</r>'
    const be = Buffer.alloc(4 + text.length * 4)
    be.writeUInt32BE(0x0000feff, 0)
    for (let i = 0; i < text.length; i++) be.writeUInt32BE(text.charCodeAt(i), 4 + i * 4)
    expect(decodeMarkup(be)).toBe(text)

    const truncated = Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00])
    expect(() => decodeMarkup(truncated)).toThrow(/Truncated UTF-32/)

    const surrogate = Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0xd8, 0x00])
    expect(() => decodeMarkup(surrogate)).toThrow(/Invalid UTF-32/)
  })

  it('honors declared charsets in decodeText and XML declarations in decodeMarkup', () => {
    const latin1 = Buffer.from('café', 'latin1')
    expect(decodeText(latin1, 'text/plain; charset=windows-1252')).toBe('café')
    const xml = Buffer.from('<?xml version="1.0" encoding="windows-1252"?><p>café</p>', 'latin1')
    expect(decodeMarkup(xml)).toContain('café')
  })

  it('decodes HTML with a declared UTF-8 charset containing stray invalid bytes non-fatally', async () => {
    const bytes = Buffer.concat([Buffer.from('<p>hello '), Buffer.from([0xff]), Buffer.from(' world</p>')])
    const decoded = decodeMarkup(bytes, true, 'text/html; charset=utf-8')
    expect(decoded).toBe('<p>hello \ufffd world</p>')
    const parsed = await parseDocumentBuffer(bytes, 'page.html', 'text/html; charset=utf-8')
    expect(parsed).toContain('hello')
    expect(parsed).toContain('world')
  })

  it('falls back cleanly when HTML declares an unknown charset label', async () => {
    const bytes = Buffer.from('<meta charset="x-unknown"><p>café 北京</p>', 'utf8')
    expect(decodeMarkup(bytes, true, 'text/html')).toBe('<meta charset="x-unknown"><p>café 北京</p>')
    expect(await parseDocumentBuffer(bytes, 'page.html', 'text/html')).toBe('café 北京')
    // XML mode stays strictly fatal on invalid UTF-8 bytes and unknown encodings.
    expect(() => decodeMarkup(Buffer.from([0x3c, 0x72, 0x3e, 0xff, 0x3c, 0x2f, 0x72, 0x3e]), false)).toThrow()
    expect(() => decodeMarkup(Buffer.from('<?xml version="1.0" encoding="x-unknown"?><r/>'), false)).toThrow()
  })
})

describe('html-dom, pdf-signature, markdown-fence and MIME validation', () => {
  it('projects a static reading copy without scripts, hidden controls or arbitrary attributes', () => {
    const html = '<html><body><script>alert(1)</script><p onclick="x()" data-x="1">Hello <img alt="pic" src="https://evil.test/x.png"/></p><div hidden>secret</div><table><tr><td colspan="2">Cell</td></tr></table></body></html>'
    const copy = webReadingCopy(html)
    expect(copy).not.toContain('alert(1)')
    expect(copy).not.toContain('onclick')
    expect(copy).not.toContain('secret')
    expect(copy).not.toContain('evil.test')
    expect(copy).toContain('Hello pic')
    expect(copy).toContain('<td colspan="2">Cell</td>')
  })

  it('detects %PDF- header within the leading 1024-byte window', () => {
    expect(hasPdfHeader(Buffer.from('%PDF-1.7\n'))).toBe(true)
    expect(hasPdfHeader(Buffer.concat([Buffer.alloc(512, 0x20), Buffer.from('%PDF-1.4')]))).toBe(true)
    expect(hasPdfHeader(Buffer.concat([Buffer.alloc(1024, 0x20), Buffer.from('%PDF-1.4')]))).toBe(false)
    expect(hasPdfHeader(Buffer.from('not a pdf'))).toBe(false)
  })

  it('tracks fenced code blocks, headings and syntax-only lines', () => {
    const sample = '```ts\n# not heading\n```\n# Real Heading'
    const open = nextFence(sample, 0)
    expect(open).toEqual({ marker: '`', width: 3 })
    expect(nextFence(sample, 20, open)).toBeUndefined()
    expect(matchHeading('## Section Two')).toEqual({ level: 2, title: 'Section Two' })
    expect(isSyntaxOnlyBlock('---\n***')).toBe(true)
    expect(isSyntaxOnlyBlock('    ---')).toBe(false)
  })

  it('validates RFC 9110 MIME syntax and supported document extensions', () => {
    expect(isValidMimeType('text/plain; charset=utf-8')).toBe(true)
    expect(isValidMimeType('text/plain\r\nX-Injected: 1')).toBe(false)
    expect(mimeTypeForFileName('scan.pdf', 'bad\nheader')).toBe('application/pdf')
    expect(supportsDocument('report.xlsx')).toBe(true)
    expect(supportsDocument('archive.zip')).toBe(false)
  })
})
