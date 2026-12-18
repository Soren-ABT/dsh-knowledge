import { test } from 'vitest'
import assert from 'node:assert/strict'
import { citationSpan } from './reference.mjs'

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
