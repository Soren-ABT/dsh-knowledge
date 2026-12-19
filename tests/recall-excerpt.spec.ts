import { expect, it } from 'vitest'
import { recallExcerpt } from '../src/ui/client/recall-excerpt.js'
import { citationQuote } from '../src/knowledge/citation-text.js'
import { withExcerpt } from '../src/knowledge/citations.js'

it('links to the strongest sentence using offsets from the original text', () => {
  const sentence = 'An observer could cost $710 per day, reducing annual returns to the vessel\r\nowner by up to 20 percent.'
  const chunk = '📄 Preliminary findings. The observer joined the vessel.\n' + sentence + ' Another year.'
  const match = recallExcerpt(chunk, 'What might an observer cost per day and how would this affect annual returns?')
  expect(match).toEqual({ start: chunk.indexOf(sentence), end: chunk.indexOf(sentence) + sentence.length })
  const url = new URL(withExcerpt('https://localhost/document?chunk=abc&processingRevision=r1#page=12', match!))
  expect(url.hash).toBe('#page=12')
  expect(url.href).not.toContain('observer')
  expect(citationQuote(chunk, undefined, undefined, url.searchParams.get('excerpt')!)).toBe(sentence)
})

it('preserves CJK offsets and skips unrelated or ambiguous matches', () => {
  const text = '前一页是摘要。项目何时开工？工期为六个月。'
  const match = recallExcerpt(text, '工期')
  expect(text.slice(match?.start, match?.end)).toBe('工期为六个月。')
  expect(recallExcerpt('The difference in the estimate.', 'what is the cost?')).toBeUndefined()
  expect(recallExcerpt('Safety approved. Safety approved.', 'safety')).toBeUndefined()
  expect(recallExcerpt('The date was ' + 'late '.repeat(140), 'date')).toBeUndefined()
})

it('selects a matching list item even when the full list exceeds the excerpt budget', () => {
  const item = '- (b) The new cart carries refrigerated supplies.'
  const text = 'Items:\r\n - (a) ' + 'Packaging '.repeat(75) + '\r\n    ' + item + '\r\n    - (c) Supplies remain in storage.'
  const range = recallExcerpt(text, 'refrigerated supplies')
  expect(text.slice(range?.start, range?.end)).toBe(item)
})
