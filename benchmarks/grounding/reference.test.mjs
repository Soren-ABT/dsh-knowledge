import { test } from 'vitest'
import assert from 'node:assert/strict'
import { citationSpan, fallbackSplitsNumber, hasLocator } from './reference.mjs'
import { viewerChecks } from './viewers.mjs'

test('scores whole words and quantities, including wrapped phrases', () => {
  assert.equal(hasLocator('132 jurisdictions', '32 jurisdictions'), false)
  assert.equal(hasLocator('3.20 percent', '20 percent'), false)
  assert.equal(hasLocator('120 percent and 20\npercent', '20 percent'), true)
  assert.equal(hasLocator('preapproved', 'approved'), false)
  assert.equal(hasLocator('record_id', 'id'), false)
  assert.equal(hasLocator('empty', ' '), false)
})

test('a distractor chunk does not hide a later, verifiable source', async () => {
  const text = '20 percent'
  const service = {
    listChunks: () => [{ id: 'other', text: '120 percent' }, { id: 'correct', text }],
    getCitationText: async (_, { chunkId, quote }) => {
      assert.equal(chunkId, 'correct')
      assert.equal(quote, text)
      return { text, start: 0, focus: { start: 0, end: text.length } }
    },
  }
  const docs = [{ id: 'record', sourcePath: 'report.html' }]
  const { evidence } = viewerChecks({ service, docs, root: '.' })
  assert.equal((await evidence({ file: 'report.html', locator: text })).internal, true)
})

test('preserves table cell boundaries and skips partial-word lookalikes', () => {
  assert.equal(citationSpan('Berkshire    100\nShire    100', 'Shire 100'), 'Shire    100')
  assert.equal(citationSpan('fictional', 'fiction'), undefined)
  assert.equal(citationSpan('123,400   88', '123,40'), undefined)
  assert.equal(citationSpan('Jan 3, 1998—Decided Jan 4', 'Decided Jan 4'), 'Decided Jan 4')
  assert.equal(citationSpan('Jan 3, 1998—Decided—Filed Jan 4', 'Decided—Filed Jan 4'), 'Decided—Filed Jan 4')
})

test('widens an ambiguous phrase to one identifiable occurrence, or declines it', () => {
  assert.equal(citationSpan('here is one record then another one record', 'one record'), 'is one record then')
  assert.equal(citationSpan('first two words then “two words”', 'two words'), 'first two words then')
  assert.equal(citationSpan('one '.repeat(20), 'one'), undefined)
  assert.equal(citationSpan('any words', '  '), undefined)
})

test('fallbackSplitsNumber guards numeric boundaries without catastrophic backtracking', () => {
  assert.equal(fallbackSplitsNumber('3.20 percent', 2), true)
  assert.equal(fallbackSplitsNumber('123,400', 3), true)
  assert.equal(fallbackSplitsNumber('-20 percent', 1), true)
  assert.equal(fallbackSplitsNumber('$20', 1), true)
  assert.equal(fallbackSplitsNumber('(500)', 1), true)
  assert.equal(fallbackSplitsNumber('(500)', 4), true)
  assert.equal(fallbackSplitsNumber('(2026 audit report)', 1), false)
  assert.equal(fallbackSplitsNumber('and 20 percent', 4), false)

  const adversarial = '(' + '1' + ' '.repeat(50_000) + 'x)'
  const start = performance.now()
  assert.equal(fallbackSplitsNumber(adversarial, 1), false)
  assert.ok(performance.now() - start < 200, 'fallbackSplitsNumber must remain linear-time')
})

test('whitespace after punctuation does not falsely split neighboring numbers', () => {
  assert.equal(hasLocator('In 1954, 32 jurisdictions opted in.', '32 jurisdictions'), true)
  assert.equal(hasLocator('Page 12. 20 percent of vessels', '20 percent'), true)
  assert.equal(hasLocator('Table 1: 20 percent decrease', '20 percent'), true)
  assert.equal(hasLocator('In 1954, 32 jurisdictions', 'In 1954'), true)
})
