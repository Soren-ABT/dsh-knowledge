import { createHash } from 'node:crypto'
import { expect, it } from 'vitest'
import { passageText } from '../src/knowledge/passage-text.js'

it('requires the original digest to certify positions in overlapping or ambiguous saved passages', () => {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex')
  const rows = [{index: 1, text: 'abcabc new'}, {index: 0, text: 'Arrival abcabc'}]
  expect(passageText(rows, hash('Arrival abcabc new'))).toEqual({text: 'Arrival abcabc new'})
  expect(passageText(rows, hash('A different document'))).toEqual({text: 'Arrival abcabc\n\nabcabc new', approximate: true})
  expect(passageText(rows).approximate).toBe(true)
})
