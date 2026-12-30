import JSZip from 'jszip'
import { normalizeMineruArchive } from '../src/knowledge/parsed-document.js'
import { describe, expect, it } from 'vitest'
import { escapeHtml, inlineMarkdown, renderMarkdown } from '../src/ui/client/source-markdown.js'

describe('source markdown rendering', () => {
  it('keeps the values in a projected MinerU table beneath their original headers', async () => {
    const archive = new JSZip()
    const content = '<table><tr><th>Part</th><th>Cost</th></tr><tr><td>A|B</td><td>50</td></tr></table>'
    archive.file('middle_json.json', JSON.stringify({ schema: 'docvortex.middle', schema_version: '2.0', is_full_document: true,
      pages: [{ page_idx: 0, blocks: [{ type: 'table', content: [{ type: 'table_body', content }] }] }] }))
    const result = await normalizeMineruArchive(await archive.generateAsync({ type: 'uint8array' }), new Uint8Array([1]), { tier: 'basic' })
    const html = renderMarkdown(result.document.text).map(block => block.html).join('')
    expect([...html.matchAll(/<td[^>]*>(.*?)<\/td>/g)].map(match => match[1])).toEqual(['A|B', '50'])
  })

  it('renders a complete data chart without interpreting labels as HTML', () => {
    const chart = ['```chart', '{"title":"Visits","labels":["<A>","B"],"values":[4,8]}', '```'].join('\n')
    const [block] = renderMarkdown(chart)
    expect(block).toMatchObject({ start: 1, end: 3 })
    expect(block!.html).toContain('<caption>Visits</caption>')
    expect(block!.html).toContain('&lt;A&gt;')
    expect(block!.html).toContain('width:50%')
    expect(renderMarkdown(chart.replace('[4,8]', '[4]'))[0]!.html).toContain('<pre')
    expect(renderMarkdown(chart.slice(0, -3))[0]!.html).toContain('<pre')
    const pie = renderMarkdown('~~~mermaid\npie title Share\n"A" : 1\n"B" : 2\n~~~')
    expect(pie[0]!.html).toContain('<caption>Share</caption>')
    expect(pie[0]!.html).toContain('width:50%')
  })

  it('renders underline headings and aligned data columns', () => {
    const [heading, table] = renderMarkdown('Revenue\n===\n\nRegion | USD\n--- | ---:\nNorth | 25')
    expect(heading).toMatchObject({ start: 1, end: 2, html: '<h1>Revenue</h1>' })
    expect(table!.html).toContain('text-align:right')
  })

  it('formats Windows headings without changing source line numbers', () => {
    const blocks = renderMarkdown('# Title\r\nBody\r\n\r\n## Next\r\n')
    expect(blocks.map(({ start, end }) => [start, end])).toEqual([[1, 1], [2, 2], [4, 4]])
    expect(blocks[0]!.html).toContain('<h1')
    expect(blocks[2]!.html).toContain('<h2')
  })

  it('renders headings, paragraphs and lists with line ranges', () => {
    const blocks = renderMarkdown('# Title\n\nFirst line\ncontinues here.\n\n- one\n- two')
    expect(blocks).toHaveLength(3)
    expect(blocks[0]).toMatchObject({ start: 1, end: 1 })
    expect(blocks[0]!.html).toContain('<h1')
    expect(blocks[1]).toMatchObject({ start: 3, end: 4 })
    expect(blocks[1]!.html).toContain('First line continues here.')
    expect(blocks[2]!.html).toContain('<ul')
    expect(blocks[2]!.html).toContain('<li')
  })

  it('starts midway through a numbered list and separates following bullets', () => {
    const blocks = renderMarkdown('75. Step\n76. Next\n- Note\n81. Resume')
    expect(blocks).toHaveLength(3)
    expect(blocks[0]!.html).toContain('<ol start="75"')
    expect(blocks[1]!.html).toContain('<ul')
    expect(blocks[2]!.html).toContain('<ol start="81"')
  })

  it('keeps nonconsecutive clause numbers inside one list', () => {
    const html = renderMarkdown('75. Scope\n81. Exceptions')[0]!.html
    expect(html).toContain('<li value="75"')
    expect(html).toContain('<li value="81"')
  })

  it('renders fenced code without interpreting markup', () => {
    const blocks = renderMarkdown('```ts\nconst x = 1 < 2\n```')
    expect(blocks).toHaveLength(1)
    expect(blocks[0]!.html).toContain('<pre')
    expect(blocks[0]!.html).toContain('const x = 1 &lt; 2')
  })

  it.each(['--- Important exception', '--- | --- More', '--- | --- | ---'])('preserves a nonmatching table delimiter %s', line => {
    const html = renderMarkdown(['A | B', line, 'Keep this.'].join('\n')).map(row => row.html).join('')
    expect(html).not.toContain('<table')
    expect(html).toContain(line)
    expect(html).toContain('Keep this.')
  })

  it('renders blockquotes and tables', () => {
    const quote = renderMarkdown('> quoted **text**')
    expect(quote[0]!.html).toContain('<blockquote')
    expect(quote[0]!.html).toContain('color:inherit')
    expect(quote[0]!.html).toContain('<strong>text</strong>')

    const table = renderMarkdown('| A | B |\n| --- | --- |\n| 1 | 2 |')
    expect(table[0]!.html).toContain('<table')
    expect(table[0]!.html).toContain('<th')
    expect(table[0]!.html).toContain('<td')
  })

  it('escapes html and only links http(s) urls', () => {
    expect(escapeHtml('<script>alert(1)</script>')).toBe('&lt;script&gt;alert(1)&lt;/script&gt;')
    expect(escapeHtml(`"reader's"`)).toBe('&quot;reader&#39;s&quot;')
    expect(inlineMarkdown('[ok](https://example.com/a)')).toContain('href="https://example.com/a"')
    expect(inlineMarkdown('[bad](javascript:alert(1))')).not.toContain('href="javascript')
  })

  it('preserves arithmetic and escaped asterisks in paragraphs and table cells', () => {
    const expression = 'Cost = 2 * 3 * 4 and 2*3*4'
    expect(inlineMarkdown(expression)).toBe(expression)
    expect(inlineMarkdown('\\*literal\\* and *emphasis*')).toBe('*literal* and <em>emphasis</em>')
    expect(inlineMarkdown('** spaced **')).toBe('** spaced **')
    const html = renderMarkdown('| Cost | Notes |\n| --- | --- |\n| ' + expression + ' | **total** |')[0]!.html
    expect(html).toContain(expression)
    expect(html).toContain('<strong>total</strong>')
  })

  it('keeps balanced parentheses and literal asterisks in link destinations', () => {
    const wiki = 'https://en.wikipedia.org/wiki/Kotlin_(programming_language)'
    const path = 'https://example.org/a*b*c?q=(one(two))&n=3'
    const html = inlineMarkdown('See [**Kotlin**](' + wiki + ') or [*this*](' + path + ').')
    expect(html).toContain('href="' + wiki + '"')
    expect(html).toContain('<strong>Kotlin</strong></a> or ')
    expect(html).toContain('href="' + escapeHtml(path) + '"')
    expect(html.endsWith('<em>this</em></a>.')).toBe(true)
    expect(inlineMarkdown('[open](https://example.org/unclosed(')).not.toContain('<a ')
    expect(inlineMarkdown('`[literal](' + wiki + ')`')).not.toContain('<a ')
  })

  it('formats inline code, bold and italics', () => {
    const html = inlineMarkdown('use `a*b` and **bold** and *italic*')
    expect(html).toContain('<code')
    expect(html).toContain('<strong>bold</strong>')
    expect(html).toContain('<em>italic</em>')
  })
})
