import { expect, it } from 'vitest'
import { connectedQuote } from '../src/tool-knowledge/research-prose.js'

const first = 'The review was complete.'
const second = 'The lights came on.'
const link = ' She pressed the switch. '
const text = first + link + second

it('keeps the connecting sentence in an already revealed paragraph', () => {
  const shown = [{ start: 0, end: text.length }]
  expect(connectedQuote(text, shown, second, [first])).toBe(link.trimStart() + second)
  expect(connectedQuote(text, shown, first, [second])).toBeUndefined()
  expect(connectedQuote(text, [{ start: 0, end: first.length }, { start: first.length + link.length, end: text.length }],
    second, [first])).toBeUndefined()
})

it.each([' ', '\n\nUnrelated text. ', '\n# Different section. ', ' A | B. ', 'x'.repeat(250) + '. '])(
  'leaves the quote alone across boundaries and large gaps',
  gap => {
    const source = first + gap + second
    expect(connectedQuote(source, [{ start: 0, end: source.length }], second, [first])).toBeUndefined()
  },
)
