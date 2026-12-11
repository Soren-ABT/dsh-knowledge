import { expect, it } from 'vitest'
import { contextRecall } from '../scripts/eval-rag.mjs'

it('measures partial sentence coverage in English and Chinese and preserves decimals', () => {
  expect(contextRecall('Shipping costs 1.25 dollars. The other fee was waived.', [{ text: 'Shipping costs 1.25 dollars.' }])).toBe(0.5)
  expect(contextRecall('发货需要一天。配送需要两天。', [{ text: '配送需要两天。' }])).toBe(0.5)
})
