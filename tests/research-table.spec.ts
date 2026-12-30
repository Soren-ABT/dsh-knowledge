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

it('keeps a printed caption extracted after the rows, only when the same visible table supports it', () => {
  const row = 'North\n14\n4'
  const body = 'LOCATION\nEVENT CAPACITY\nSTAFF SEATS\nWest\n20\n3\n' + row
  const header = 'LOCATION EVENT CAPACITY STAFF SEATS'
  const caption = 'Table 7. Event capacity and seats'
  const notes = '\nFootnote: Seats reserved for employees.'
  const resolve = (suffix: string, hide = 0, pages = [0]) => {
    const text = body + '\n' + suffix
    const sourceSpans = pages.map(pageIndex => ({ pageIndex }))
    return tableHeading({ hit: { text, sourceSpans }, ranges: [{ start: 0, end: text.length - hide }] }, row, body.indexOf(row))
  }
  expect(resolve(caption + notes)).toBe(caption + '\n' + header)
  expect(resolve(caption + '\nMissing entries are estimates.' + notes)).toBe(caption + '\n' + header)
  expect(resolve('Total\n34\nCounty Office\n' + caption + notes)).toBe(caption + '\n' + header)
  expect(resolve('STAFF SEATS\nINCREASE\nEast\n6\n9\n' + caption)).toBe(header)
  expect(resolve(caption + '…' + notes)).toBe(header)
  expect(resolve(caption + '...' + notes)).toBe(header)
  expect(resolve('\f' + caption)).toBeUndefined()
  expect(resolve('3\n' + caption)).toBeUndefined()
  expect(resolve('X\n' + caption)).toBeUndefined()
  expect(resolve('Table B. Staff seats')).toBe('Table B. Staff seats\n' + header)
  expect(resolve('Table 7. Staff seats', 3)).toBe(header)
  expect(resolve(caption + notes, notes.length + 1)).toBe(header)
  expect(resolve(caption, 0, [0, 1])).toBe(header)
  expect(resolve('Table 7. Number of deliveries')).toBe(header)
  expect(resolve(caption + '\nTable 8. Other seats')).toBe(header)
  expect(resolve(caption + '\nEast\n20\n2')).toBe(header)
  expect(resolve(caption + '\nSource\nBUDGET\nEast\n2\n3\nSouth\n5\n6')).toBe(header)
  expect(resolve(caption + '\nEast 500.' + notes)).toBe(header)
  expect(resolve('See Table 7. Event capacity and seats')).toBe(header)
})

it('counts a suppressed first cell without shifting the next numeric column', () => {
  const row = 'North\n14\n4'
  const text = 'LOCATION\nCAPACITY\nSTAFF\nWest\nX\n3\n' + row
  const source = { hit: { text }, ranges: [{ start: 0, end: text.length }] }
  expect(tableHeading(source, row, text.indexOf(row))).toBe('LOCATION CAPACITY STAFF')
  expect(tableHeading(source, 'West\nX\n3', text.indexOf('West'))).toBe('LOCATION CAPACITY STAFF')
})

it.each(['3', 'X'])('checks the visible end of a later row for an unexpected cell %s', extra => {
  const prefix = 'LOCATION\nCAPACITY\nSTAFF\nWest\n20\n3\n'
  const row = 'North\n14\n4'
  const text = prefix + 'East\n20\n8\n' + row + '\n' + extra
  const start = text.indexOf(row)
  const ranges = [{ start: 0, end: prefix.length }, { start, end: text.length }]
  expect(tableHeading({ hit: { text }, ranges }, row, start)).toBeUndefined()
})
