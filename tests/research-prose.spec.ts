import { expect, it } from 'vitest'
import { connectedQuote, dialogueContext, namedContext, precedingExchange } from '../src/tool-knowledge/research-prose.js'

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

it('keeps a role before a pronoun only if the question and claim both mention it', () => {
  const quote = 'His real name was Henry.'
  const body = 'A carpenter lived in town. ' + quote
  const context = (question: string, claim: string) =>
    namedContext(body, [{ start: 0, end: body.length }], quote, question, claim)
  expect(context('Who is the carpenter?', 'The carpenter is Henry.')).toBe(body)
  expect(context('Who is the doctor?', 'The carpenter is Henry.')).toBeUndefined()
  expect(context('Who is the carpenter?', 'He is Henry.')).toBeUndefined()
})

it('restores a visible speaker attribution inside one speech and respects both ends of the range', () => {
  const quote = 'It costs half as much.'
  const speech = '“The pump,” said the foreman, “lasted five years. ' + quote + '”'
  const body = first + '\n\n' + speech
  const start = body.indexOf(speech)
  const end = body.length
  const restore = (ranges: { start: number; end: number }[], selected = quote) =>
    dialogueContext(body, ranges, selected, 'The foreman described a pump.', [])
  expect(restore([{ start: 0, end }])).toBe(speech)
  expect(restore([{ start: 0, end }], quote + '”')).toBe(speech)
  expect(restore([{ start: 0, end: end - 1 }])).toBeUndefined()
  expect(restore([{ start: start + 2, end }])).toBeUndefined()
  expect(restore([{ start: 0, end: start + 10 }, { start: start + 11, end }])).toBeUndefined()
  const immediate = '“Yes,” said Mary, “it is.”'
  for (const selected of ['“it is.”', 'it is.', 'it is.”']) {
    expect(dialogueContext(immediate, [{ start: 0, end: immediate.length }], selected, 'Mary confirms.', [])).toBe(immediate)
  }
})

it('picks up an immediately preceding question or a relevant speech without joining scenes', () => {
  const reply = '“I disagree,” said Morgan.'
  const statement = '“The reservoir is full,” said Alex. “We should leave.”'
  const question = '“Is the reservoir full?”'
  const claim = 'Morgan disagrees about the reservoir.'
  const restore = (prefix: string, current = reply, others: string[] = []) => {
    const body = prefix + '\n\n' + current
    return dialogueContext(body, [{ start: 0, end: body.length }], current, claim, others)
  }
  expect(restore('Alex wondered. ' + question)).toBe(question + '\n\n' + reply)
  expect(restore('The pump stopped. Alex asked, ' + question)).toBe('Alex asked, ' + question + '\n\n' + reply)
  expect(restore(question + '\f')).toBeUndefined()
  expect(restore(statement)).toBe(statement + '\n\n' + reply)
  const action = 'At these last words, Morgan smiled.'
  expect(restore('“We should leave.”', action)).toBe('“We should leave.”\n\n' + action)
  expect(restore('“We should leave.”')).toBeUndefined()
  expect(restore(statement, reply, [statement])).toBeUndefined()
  expect(restore(statement + '\n\n# Next scene')).toBeUndefined()
  expect(restore(statement + '\n\n' + reply)).toBeUndefined()
  expect(restore('“' + 'full '.repeat(80) + 'reservoir.”')).toBeUndefined()
  expect(restore(statement, '“No.”\n\n' + 'More. '.repeat(95))).toBeUndefined()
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
  const acrossPages = question + '\f\n\n' + reply
  expect(precedingExchange(acrossPages, [{ start: 0, end: acrossPages.length }], reply, [], [])).toBeUndefined()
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
