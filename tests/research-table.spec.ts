import { expect, it } from 'vitest'
import { tableHeading } from '../src/tool-knowledge/research-table.js'

it('carries a visible heading to a later visible row only while the table structure continues', () => {
  const prefix = 'AREA\nRESIDENTS\nSEATS\nWest\n450\n3\nNorth\nX\n2\n'
  const row = 'South\n952\n5'
  function resolve(gap: string, end = prefix.length, skip = 0) {
    const text = prefix + gap + row + '\nTotal\n1,550\n10'
    const offset = text.indexOf(row)
    const ranges = [{ start: 0, end }, { start: offset + skip, end: offset + row.length }]
    return tableHeading({ hit: { text }, ranges }, row, offset)
  }
  expect(resolve('East\n148\n0\n')).toBe('AREA RESIDENTS SEATS')
  expect(resolve('East\n148\n0\n', 6)).toBeUndefined()
  expect(resolve('East\n148\n0\n', prefix.length, 1)).toBeUndefined()
  expect(resolve('East\n148\n0\nSITE\nAREA\nBUDGET\n')).toBeUndefined()
})
