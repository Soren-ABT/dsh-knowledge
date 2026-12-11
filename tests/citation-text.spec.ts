import { describe, expect, it } from 'vitest'
import { citationTextWindow, locateCitationText } from '../src/knowledge/citation-text.js'

describe('citation text offsets', () => {
  it('maps collapsed spaces, CRLF and overlapping chunks back to the original occurrence', () => {
    const text = 'tea   tea\r\n\ttea and  tea     tea'
    const excerpt = locateCitationText(text, 'tea tea', () => ['tea tea', 'tea tea', 'tea and'])
    expect(excerpt).toEqual({ start: text.indexOf('tea     tea'), end: text.length })
    expect(locateCitationText('aa aa aa', 'aa aa', () => ['aa aa'])).toEqual({ start: 3, end: 8 })
    const repeated = 'lead repeat tail\n\nrepeat'
    expect(locateCitationText(repeated, 'repeat', () => ['lead repeat tail']))
      .toEqual({ start: repeated.lastIndexOf('repeat'), end: repeated.length })
    expect(locateCitationText('yes yes', 'yes', () => ['missing'])).toBeUndefined()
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
