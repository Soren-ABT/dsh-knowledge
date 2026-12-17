import { expect, it } from 'vitest'
import { connectedQuote, namedContext, precedingExchange } from '../src/tool-knowledge/research-prose.js'

const first = 'The review was complete.'
const second = 'The lights came on.'
const link = ' She pressed the switch. '
const text = first + link + second

it('keeps the named subject of the requested action only within adjacent visible prose', () => {
  const introduction = 'Morgan was on duty.'
  const source = first + ' ' + introduction + link + second
  const restore = (body: string, start = 0, claim = 'Morgan turned on the lights.') =>
    namedContext(body, [{ start, end: body.length }], second, 'What did Morgan do?', claim)
  expect(restore(source)).toBe(introduction + link + second)
  expect(restore(source, source.indexOf('Morgan') + 1)).toBeUndefined()
  expect(restore(source.replace(link, '\n\n' + link))).toBeUndefined()
  expect(restore(source.replace(link, link + first + ' '))).toBeUndefined()
  expect(restore(source, 0, 'Someone touched a switch.')).toBeUndefined()
  expect(restore(source + second)).toBeUndefined()
})

it('can restore a short exchange establishing a missing detail, with no added text', () => {
  const question = '“What was in the parcel?” asked the clerk.'
  const reply = '“A lantern,” she said.'
  const action = 'The clerk lifted the lantern.'
  const claim = 'The lantern was in the parcel.'
  const source = [first, question, reply, action].join('\n\n')
  const restore = (body: string, start = 0, asserted = claim) =>
    precedingExchange(body, [{ start, end: body.length }], action, [asserted], [first, action])
  expect(restore(source)).toBe(source.slice(source.indexOf(question)))
  const shown = [{ start: 0, end: source.length }]
  expect(precedingExchange(source, shown, reply, ['A lantern'], [reply])).toBe(question + '\n\n' + reply)
  expect(precedingExchange(source, shown, reply, ['A lantern'], [reply, question])).toBeUndefined()
  expect(precedingExchange(source, [{ start: source.indexOf(reply), end: source.length }], reply, [], [])).toBeUndefined()
  expect(restore(source, source.indexOf(question) + 1)).toBeUndefined()
  expect(restore(source, 0, 'The clerk lifted a lantern.')).toBeUndefined()
  expect(restore(source.replace(reply, '“A book.”'))).toBeUndefined()
  expect(restore(source.replace(reply, '# Next section\n\n' + reply))).toBeUndefined()
  expect(restore(source.replace(reply, reply + ' '.repeat(250)))).toBeUndefined()
  expect(restore(source + action)).toBeUndefined()
})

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
