import { partialUnitQuotes } from './helpers/citation-quotes.js'
import { describe, expect, it } from 'vitest'
import { chunkText, mergeSemanticSegments, splitSemanticSegments } from '../src/knowledge/chunk.js'
import { renderMarkdown } from '../src/ui/client/source-markdown.js'
import { citationCells, citationFormat, CitationLineIndex, citationQuote, citationTextWindow, locateCitationText, locateMappedText } from '../src/knowledge/citation-text.js'

it('distinguishes prose spacing from a worksheet column separator', () => {
  const source = 'Rate 5\tpercent'
  const locate = (name: string) => {
    const text = citationCells(source, name)
    return locateCitationText(text, text, () => [], 'Rate 5')
  }
  expect(locate('notes.txt')).toBeUndefined()
  expect(locate('notes.xlsx, p. 1')).toEqual({ start: 0, end: 6 })
})

it('keeps a date separate from the next numbered paragraph in a PDF', () => {
  for (const gap of [' ', '\n\n']) {
    for (const heading of ['', 'Earlier text. '.repeat(9) + '47\n89\t']) {
      const text = heading + 'Announced May 31, 1955.' + gap + '1. The board meets.'
      const start = text.indexOf('May')
      for (const quote of ['May 31, 1955.', 'May 31, 1955']) {
        expect(locateCitationText(text, text, () => [], quote)).toEqual({ start, end: start + quote.length })
      }
    }
  }
  for (const text of ['Cost 1955. 1 dollars', 'Cost 1955. 10. Total', 'May 31, 1955. 1 percent']) {
    expect(locateCitationText(text, text, () => [], '1955.')).toBeUndefined()
  }
})

it('separates dated clauses without splitting a numeric range', () => {
  const ending = 'Issued June 25, 2018'
  const text = 'Filed May 31, 2017—' + ending
  expect(locateCitationText(text, text, () => [], ending)).toEqual({ start: text.indexOf(ending), end: text.length })
  const range = 'Dates May 31, 2017—2020'
  expect(locateCitationText(range, range, () => [], '2020')).toBeUndefined()
})

it('resolves a verified quote without accepting a cut number, duplicate or stale offset', () => {
  const page = 'Notes. Approved on May 16, 2026. More notes.'
  const quote = 'Approved on May 16, 2026.'
  const range = '7-' + (7 + quote.length)
  expect(citationQuote(page, undefined, undefined, range)).toBe(quote)
  expect(citationQuote(page, 'exact', undefined, range)).toBe('exact')
  for (const invalid of ['7-999', '7-1', '-1-0', '23-24', '7-8-9']) {
    expect(citationQuote(page, undefined, undefined, invalid)).toBeUndefined()
  }
  expect(citationQuote(page + page, undefined, undefined, range)).toBeUndefined()
})

describe('citation text offsets', () => {
  it('keeps source offsets and line numbers through CR, LF and split CRLF', () => {
    const source = 'first\rsecond\r\nthird\nfourth'
    const index = new CitationLineIndex()
    for (const [after, line] of [[6, 2], [14, 3], [20, 4]]) {
      const part = citationTextWindow(source, 'r', 'mixed.txt', { after }, index)
      expect(part).toMatchObject({ line, text: source.slice(after) })
      expect(part.partialFirst).toBeUndefined()
    }
    const seam = 'x'.repeat(65535) + '\r\nsecond\rthird'
    expect(index.at(seam, seam.length).line).toBe(3)
    expect(index.at(seam, 65537).line).toBe(2)
    expect(renderMarkdown('# First\r# Second').map(block => block.start)).toEqual([1, 2])
  })

  it.each(['The fee is $500.', 'The fee was $500.'])('accepts a full amount after short prose in %s', text => {
    expect(locateCitationText(text, text, () => [], '$500')).toEqual({ start: text.indexOf('$'), end: text.length - 1 })
  })

  it('tracks headings and numeric quotes across literal custom separators', () => {
    const text = '||# Budget||Allocation is 500 USD.||# Other||Allocation is 500 USD.'
    const quote = 'Allocation is 500 USD.'
    const chunks = chunkText(text, 1024, 0, { separator: '||' })
    for (const [index, chunk] of chunks.entries()) {
      const passage = locateCitationText(text, chunk.text, () => [], chunk.heading ? quote : undefined, chunk.heading, '||')
      expect(passage?.start).toBe(text.indexOf(chunk.text, index >= 2 ? text.indexOf('# Other') : 0))
      expect(text.slice(passage!.start, passage!.end)).toBe(chunk.text)
    }
  })

  it('keeps a passage on its own side of omitted markup and headings', () => {
    const source = '# First\nalpha\n\n---\n\nbeta\n\n# Second\nalpha beta'
    const segments = splitSemanticSegments(source)
    for (const chunks of [chunkText(source, 1024, 200),
      mergeSemanticSegments(segments, segments.map(() => [1, 0]), 1024)]) {
      expect(chunks).toHaveLength(2)
      const first = chunks[0]!
      expect(locateCitationText(source, first.text, () => [], undefined, first.heading))
        .toEqual({ start: source.indexOf('alpha'), end: source.indexOf('beta') + 4 })
      expect(locateCitationText(source, first.text, () => [], 'beta', first.heading)?.start).toBe(source.indexOf('beta'))
      expect(locateCitationText(source, first.text, () => [], 'alpha beta', first.heading)).toBeUndefined()
      expect(locateCitationText(source, chunks[1]!.text, () => [first.text], undefined, chunks[1]!.heading)?.start)
        .toBe(source.lastIndexOf('alpha beta'))
    }
    expect(locateCitationText(source, 'alpha beta', () => [], undefined, 'First')).toBeUndefined()
    const repeated = '# A\r\nalpha\r\n~~ ~\r\n~~~\r\n# B\r\n~~~\r\nbeta\r\n# B\r\nbeta'
    expect(locateCitationText(repeated, 'beta', () => [], undefined, 'A')?.start).toBe(repeated.indexOf('beta'))
  })

  it('distinguishes literal extraction from provider or file Markdown', () => {
    expect(citationFormat('a.pdf', 'builtin')).toBe('text')
    expect(citationFormat('a.md', 'builtin', 'application/pdf')).toBe('text')
    expect(citationFormat('a.pdf', 'mineru', 'application/pdf')).toBe('markdown')
    expect(citationFormat('a.pdf', 'mineru-local')).toBe('markdown')
    expect(citationFormat('a.md')).toBe('markdown')
    expect(citationFormat('Report.XLS')).toBe('markdown')
    expect(citationFormat('Report.xlsx')).toBe('text')
    expect(citationFormat('Memo')).toBe('text')
  })


  it.each(['````', '~~~~'])('keeps shorter fences and language tags literal inside %s in both directions', delimiter => {
    const body = '```ts\n# sample [literal](https://example.org)\n```\n' + delimiter + 'ts\n'
    const source = '  ' + delimiter + 'md\n' + body.repeat(4200) + delimiter + delimiter[0] + '  \n# after'
    const index = new CitationLineIndex()
    for (const backwards of [false, true]) {
      let cursor = backwards ? source.length : 0
      const output: string[] = []
      while (backwards ? cursor > 0 : cursor < source.length) {
        const part = citationTextWindow(source, 'r', 't', backwards ? { before: cursor } : { after: cursor }, index)
        const html = renderMarkdown(part.text, part.inFence, part).map(block => block.html).join('')
        if (part.start > 0) expect(part.fence).toEqual({ marker: delimiter[0], width: 4 })
        output.push(html)
        cursor = backwards ? part.start : part.end
      }
      const html = output.join('')
      expect(html.match(/(?<!`)```ts/g)).toHaveLength(4200)
      expect(html.match(/<h1/g)).toHaveLength(1)
      expect(html).not.toContain('<a ')
    }
  })

  it.each([true, false])('preserves fence-like fragments across a split line (code %s)', code => {
    const prefix = code ? '```\n' : ''
    const source = prefix + 'x'.repeat(65536 - prefix.length) + '``` literal <text>\n' + (code ? '```\n' : '') + '# After'
    const first = citationTextWindow(source, 'r', 't', { after: 0 })
    const next = citationTextWindow(source, 'r', 't', { after: first.end })
    expect(first.partialLast).toBe(true)
    expect(next.partialFirst).toBe(true)
    const html = renderMarkdown(next.text, next.inFence, next).map(block => block.html).join('')
    expect(html).toContain('``` literal &lt;text&gt;')
    expect(html).toContain('<h1')
  })

  it.each([['Balance 500.01', 'Balance 500'], ['−500', '500'], ['- 500', '500'], ['500%', '500'],
    ['Balance 500 €', 'Balance 500'], ['Balance 500€', 'Balance 500'],
    ['Balance 1’500.00', '500.00'], ["1'500", '500'], ['1 ʼ 500', '1'], ['١٬٥٠٠٫٠١', '٥٠٠٫٠١'], ['١٬٥٠٠٫٠١', '١٬٥٠٠'],
    ['Value 1.2 × 10⁻³', '10⁻³'], ['Value 1.2 × 10^{-3}', '10^{-3}'],
    ['5 +/- 2', '5'], ['5 +/- 2', '2'], ['5 +/- 2', '+/- 2'], ['5 +/- 2', '- 2'], ['5 +/- 2', '5 +/'],
    ['5 + / − 2', '+ / − 2'], ['5 + / − 2', '5 +'], ['5-/+2', '5'], ['Value 1.2 • 10⁻³', 'Value 1.2'],
    ['5% ± 2%', '5%'], ['5% ± 2%', '± 2%'], ['5% ± 2%', '2%'], ['5 ‰ + / - 2 ‰', '5 ‰'],
    ['5 °C ± 2 °C', '5 °C'], ['5 kg ± 1 kg', '5 kg'], ['€5 ± €2', '€5'], ['€5 ± €2', '€2'],
    ['Limit ≦ 5%', '5%'], ['Limit ≧ 5%', '5%'], ['Limit ⩽ 5%', '5%'], ['Limit ≳ 5%', '5%'],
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
    ['Balance (500)', '500'], ['Balance ( $ 500 )', '$ 500'], ['500‰', '500'],
    ['Limit != 5', '= 5'], ['Limit <> 5', '> 5'], ['Limit ! = 5', '= 5'], ['Limit !== 5', '== 5'],
    ['Limit ≤ 5%', '5%'], ['Limit >= 5', '= 5'], ['Limit ≥ 5', '5'],
    ['500e-3', '500'], ['500e-3', '-3'], ['500E4', '4'], ['500E+4', '500E'],
    ['Balance $-500', '-500'], ['Balance € − . 50', '− . 50'],
    ['Total − $ 500', '$ 500'], ['Total - $ . 50', '$ . 50'], ['−€.50', '€.50'],
    ['Balance -.50', '50'], ['Balance -.50', '.50'], ['- . 50', '50'], ['.50', '50'],
    ['500 . 01', '500'], ['500 . 01', '01'], ['1,500', '500'], ['5000', '500'], ['500.01', '500.']])('rejects partial numeric quotes in %s', (text, quote) => {
    expect(locateCitationText(text, text, () => [], quote)).toBeUndefined()
    expect(locateCitationText(text, quote, () => [], quote)).toBeUndefined()
    expect(locateCitationText(text, text, () => [], text)).toEqual({ start: 0, end: text.length })
  })

  it('accepts a complete battery capacity and keeps unit-like words separate', () => {
    for (const [text, quote] of [['Capacity 6 Ah. Rated at 12 V.', 'Capacity 6 Ah'],
      ['Capacity 5000 mAh.', 'Capacity 5000 mAh'], ['Entry 5 Ahoy', 'Entry 5']] as const) {
      expect(locateCitationText(text, text, () => [], quote)).toEqual({ start: 0, end: quote.length })
    }
  })

  it('does not attach the next amount’s currency to the preceding number', () => {
    const next = 'Balance 500 EUR 100'
    expect(locateCitationText(next, next, () => [], 'Balance 500')).toEqual({ start: 0, end: 11 })
    const text = 'Balance 500 €100'
    expect(locateCitationText(text, text, () => [], 'Balance 500')).toEqual({ start: 0, end: 11 })
  })

  it('falls back to the verified passage only for inferred Markdown text', () => {
    const chunk = 'You **must** follow the [policy](https://example.org/).'
    const hint = 'You must follow the policy.'
    const text = 'Read this. ' + chunk
    expect(locateCitationText(text, chunk, () => [], citationQuote(chunk, undefined, hint)))
      .toEqual({ start: 11, end: text.length })
    expect(locateCitationText(text, chunk, () => [], citationQuote(chunk, hint, 'follow'))).toBeUndefined()
    expect(citationQuote(chunk, undefined, 'follow the')).toBe('follow the')
    expect(citationQuote(undefined, undefined, hint)).toBeUndefined()
  })
  it('maps collapsed spaces, CRLF and overlapping chunks back to the original occurrence', () => {
    const text = 'tea   tea\r\n\ttea and  tea     tea'
    const excerpt = locateCitationText(text, 'tea tea', () => ['tea tea', 'tea tea', 'tea and'])
    expect(excerpt).toEqual({ start: text.indexOf('tea     tea'), end: text.length })
    expect(locateCitationText('aa aa aa', 'aa aa', () => ['aa aa'])).toEqual({ start: 3, end: 8 })
    expect(locateCitationText('aaaaaaa', 'aaaa', () => ['aaaa'])).toBeUndefined()
    const repeated = 'lead repeat tail\n\nrepeat'
    expect(locateCitationText(repeated, 'repeat', () => ['lead repeat tail']))
      .toEqual({ start: repeated.lastIndexOf('repeat'), end: repeated.length })
    expect(locateCitationText('yes yes', 'yes', () => ['missing'])).toBeUndefined()
  })
  it.each(['\t', '\t\t', '\n', '\r\n', ' \n\t', '\u2028', '\u2029'])('keeps numeric rows distinct across %j', gap => {
    const text = '42' + gap + '123'
    const locate = (quote: string) => locateCitationText(text, text, () => [], quote)
    expect(locate('42 123')).toBeUndefined()
    expect(locate('42123')).toBeUndefined()
    expect(locate('42')).toEqual({ start: 0, end: 2 })
    expect(locate('123')).toEqual({ start: text.length - 3, end: text.length })
    expect(locate('42' + gap + '123')).toEqual({ start: 0, end: text.length })
    expect(locateCitationText(text, '42 123', () => [], '42 123')).toBeUndefined()
  })

  it.each(['-123', '+123', '−123', '$123'])('treats the signed or priced cell %s as independent', cell => {
    for (const gap of ['\t', '\n', '\r\n', '\u2028', '\u2029']) {
      const text = '42' + gap + cell
      const locate = (quote: string) => locateCitationText(text, text, () => [], quote)
      expect(locate('42 ' + cell)).toBeUndefined()
      expect(locate('42')).toEqual({ start: 0, end: 2 })
      expect(locate(cell)).toEqual({ start: 2 + gap.length, end: text.length })
      expect(locate('123')).toBeUndefined()
      expect(locate(text)).toEqual({ start: 0, end: text.length })
    }
  })

  it('does not highlight a whole chunk or guess within it when an explicit quote cannot be located uniquely', () => {
    const chunk = 'Repeat this. Repeat this.'
    expect(locateCitationText(chunk, chunk, () => [], 'Absent')).toBeUndefined()
    expect(locateCitationText(chunk, chunk, () => [], 'Repeat this.')).toBeUndefined()
  })
  it.each([['| A | B |', '| final | 20 |'], ['<table><tr><th>Name</th></tr>', '<tr><td>final 20</td></tr>']])(
    'locates a later table row using the original block offsets for %s', (header, row) => {
      const separator = '\n', source = ['preface', header, row, row].join(separator)
      const chunk = header + separator + row, start = source.indexOf(header), body = source.lastIndexOf(row)
      const block = { id: 'table', type: 'table' as const, index: 0, text: source.slice(start), textStart: start, textEnd: source.length }
      const spans = [[0, header.length, 0], [header.length + 1, chunk.length, body - start]].map(([a, b, x]) =>
        ({ revision: 'r', blockId: 'table', blockType: 'table' as const, chunkStart: a, chunkEnd: b, blockStart: x, blockEnd: x + b - a }))
      const parsed = { text: source, blocks: [block] } as unknown as import('../src/knowledge/processing-types.js').ParsedDocument
      expect(locateMappedText(source, chunk, 'final', 'r', spans, parsed)?.start).toBe(source.lastIndexOf('final'))
      expect(locateMappedText(source, chunk, undefined, 'r', spans, parsed)).toEqual({ start: body, end: source.length })
      expect(locateMappedText(source, chunk, chunk, 'r', spans, parsed)).toBeUndefined()
      expect(locateMappedText(source, chunk, 'final', 'other', spans, parsed)).toBeUndefined()
    })

  it('keeps Windows line breaks intact when the window boundary falls inside CRLF', () => {
    const source = 'x'.repeat(65535) + '\r\n' + 'y'.repeat(65535)
    const index = new CitationLineIndex()
    const first = citationTextWindow(source, 'r', 'report.txt', { after: 0 }, index)
    expect(first.end).toBe(65535)
    expect(first.partialLast).toBe(true)
    const next = citationTextWindow(source, 'r', 'report.txt', { after: first.end }, index)
    expect(next.text.startsWith('\r\n')).toBe(true)
    expect(next).toMatchObject({ line: 1, partialFirst: true })
    const last = citationTextWindow(source, 'r', 'report.txt', { before: source.length }, index)
    expect(last.start).toBe(65537)
    expect(last.line).toBe(2)
    expect(last.partialFirst).toBeUndefined()
    const prev = citationTextWindow(source, 'r', 'report.txt', { before: last.start }, index)
    expect(prev.text.endsWith('\r\n')).toBe(true)
    expect(prev.partialLast).toBeUndefined()
    expect(prev.line).toBe(1)
    for (const part of [first, next, last, prev]) expect(part.text.length).toBeLessThanOrEqual(65536)
  })

  it('preserves every character across both directions and long unbroken paragraphs', () => {
    const source = 'x' + '😀'.repeat(150_000) + '\r\ntext\n\n'
    const focus = { start: 137_001, end: 137_009 }
    const middle = citationTextWindow(source, 'id', 'title', { focus })
    const parts = [middle]
    while (parts[0]!.start > 0) parts.unshift(citationTextWindow(source, 'id', 'title', { before: parts[0]!.start }))
    while (parts.at(-1)!.end < source.length) parts.push(citationTextWindow(source, 'id', 'title', { after: parts.at(-1)!.end }))
    expect(parts.every(part => part.text.length <= 65_536 && !/[\uD800-\uDFFF]/u.test(part.text))).toBe(true)
    expect(parts.map(part => part.text).join('')).toBe(source)
  })
})

it('preserves line offsets and literal fenced Markdown when scrolling either way', () => {
  const source = '```md\n' + '# example [link](https://example.org)\n'.repeat(8000) + '```\n# after'
  const index = new CitationLineIndex()
  const windows = []
  for (let after = 0; after < source.length;) {
    const part = citationTextWindow(source, 'r', 't', { after }, index)
    windows.push(part)
    after = part.end
  }
  for (const part of windows.reverse()) {
    expect(index.at(source, part.start).line).toBe(source.slice(0, part.start).split('\n').length)
    const html = renderMarkdown(part.text, part.inFence).map(block => block.html).join('')
    expect(html).not.toContain('<a ')
    if (part.end === source.length) expect(html).toContain('<h1')
  }
})
