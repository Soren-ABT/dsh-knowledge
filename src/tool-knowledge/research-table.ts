import type { ResearchFinding } from './research.js'

type Passage = { hit: { text: string }; ranges: Array<{ start: number; end: number }> }
const cells = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
const label = (line = '') => /\p{L}/u.test(line)
const number = /^[+\-−]?\d[\d,.]*%?$/
// A suppressed or inapplicable value occupies one cell. Keep its position
// without ever treating the marker as a number or imputing a zero.
const placeholder = /^(?:X|N\/A|…|\.{2,3}|[-–—])$/i
const valueCell = (value: string) => number.test(value) || placeholder.test(value)

/** PDF extraction can return one cell per line. Recognize a visible heading
 * followed by two or more records of the same shape. Stop at the first
 * change of structure rather than attributing another table to this one. */
function visibleTable(source: Passage, through = 0) {
  const prefix = source.ranges.find(r => r.start === 0)?.end
  if (!prefix) return
  const text = source.hit.text
  // Two crops can show the header and the selected row separately. Check
  // the intervening structure without including those cells in the prompt.
  // Missing-row suggestions below only ever examine the visible prefix.
  const end = Math.max(prefix, through)
  const cut = end < text.length && text[end] !== '\n' ? text.lastIndexOf('\n', end - 1) : end
  if (cut < 1) return
  const lines = cells(text.slice(0, cut))
  const first = lines.findIndex(line => number.test(line))
  if (first < 3 || !label(lines[first - 1])) return
  if (through > prefix && cells(text.slice(0, prefix)).length <= first) return
  const next = lines.findIndex((line, i) => i > first && !valueCell(line))
  if (next <= first) return
  const width = next - first + 1
  const header = lines.slice(0, first - 1).join(' ')
  if (header.length > 400) return
  const records: string[][] = []
  for (let i = first - 1; i + width <= lines.length; i += width) {
    const record = lines.slice(i, i + width)
    if (!label(record[0]) || !record.slice(1).every(valueCell)) break
    records.push(record)
  }
  if (records.length >= 2) return { header, records, width, start: first - 1, cut }
}

/** Keep the heading separate from the clickable quotation. A quotation
 * can contain several consecutive rows, each with a full label and values. */
export function tableHeading(source: Passage, quote: string, offset: number): string | undefined {
  if (!quote.includes('\n') || !/\d/.test(quote)) return
  if (!source.ranges.some(range => range.start <= offset && offset + quote.length <= range.end)) return
  const table = visibleTable(source, offset + quote.length)
  if (!table || offset + quote.length > table.cut) return
  const rows = cells(quote)
  if (!rows.length || rows.length % table.width) return
  const first = (cells(source.hit.text.slice(0, offset)).length - table.start) / table.width
  if (first < 0 || !Number.isInteger(first)) return
  if (rows.every((value, i) => value === table.records[first + Math.floor(i / table.width)]?.[i % table.width])) {
    return table.header
  }
}

/** A planner can mention two inputs in a claim but quote only one row.
 * Ask for evidence only when the omitted label and an exact numeric cell
 * appear in that claim. Never add a guessed value to the answer. */
export function incompleteTableSource(findings: ResearchFinding[], sources: ReadonlyMap<string, Passage>) {
  for (const row of findings) {
    if (!row.tableHeading) continue
    const table = visibleTable(sources.get(row.source)!)
    if (!table) continue
    const quoted = new Set(findings.filter(f => f.source === row.source).flatMap(f => cells(f.quote)))
    const claim = row.claim.toLowerCase()
    const numbers = new Set(claim.match(/[+\-−]?\d+(?:[,.]\d+)*%?/g))
    const words = ' ' + claim.replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ') + ' '
    for (const record of table.records) {
      const key = record[0]!
      if (!quoted.has(key) && words.includes(' ' + key.toLowerCase() + ' ') &&
          record.slice(1).some(value => numbers.has(value))) return row.source
    }
  }
}
