import type { ResearchFinding } from './research.js'

type Passage = {
  hit: { text: string; sourceSpans?: readonly { pageIndex?: number }[] }
  ranges: Array<{ start: number; end: number }>
}
const cells = (text: string) => text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
const label = (line = '') => /\p{L}/u.test(line)
const number = /^[+\-−]?\d[\d,.]*%?$/
// A suppressed or inapplicable value occupies one cell. Keep its position
// without ever treating the marker as a number or imputing a zero.
const placeholder = /^(?:X|N\/A|…|\.{2,3}|[-–—])$/i
const valueCell = (value: string) => number.test(value) || placeholder.test(value)

// A summary can omit columns, e.g. a total with no corresponding delta.
// Apart from that, only allow a short attribution between rows and caption.
function isFooter(lines: string[]) {
  let start = 0
  if (/^(?:grand\s+)?totals?\b/i.test(lines[0] ?? '')) {
    start++
    while (start < lines.length && valueCell(lines[start]!)) start++
    if (start === 1) return false
  }
  const attribution = lines.slice(start)
  return attribution.length <= 2 && attribution.every(line =>
    /^(?:source|notes?|footnotes?):\s+\S/i.test(line) ||
    (!/[\d|]/.test(line) && /\b(?:department|ministry|bureau|agency|institute|office)\b/i.test(line)))
}

// A PDF can emit its title after its records. Keep a single, complete
// caption from the same visible block. Do not infer it from a file suffix,
// the order of search results, or a reference to a different table.
function trailingCaption(source: Passage, header: string, lines: string[], after: number, cut: number) {
  if (new Set(source.hit.sourceSpans?.map(span => span.pageIndex)).size > 1) return
  const captions = lines.filter(line => /^table\s+(?:\d+(?:\.\d+)*|[a-z])[.:]\s+\S/i.test(line))
  const caption = captions[0]
  if (captions.length !== 1 || !caption || /(?:…|\.{3})$/.test(caption) || caption.length + header.length >= 400) return
  const index = lines.indexOf(caption)
  if (index < after || index - after > 6 || !isFooter(lines.slice(after, index))) return
  const following = lines[index + 1]
  const note = /^(?:footnotes?|notes?|source)\s*:/i
  // A short explanatory sentence can precede the footnotes. Do not
  // attach a caption that introduces the next grid or ends mid-crop.
  if (!following) {
    if (cut !== source.hit.text.length) return
  } else if (!note.test(following) &&
    !(/^[^\d|]{1,120}[.!?]$/.test(following) && note.test(lines[index + 2] ?? ''))) return
  const words = new Set(header.toLowerCase().match(/\p{L}{4,}/gu))
  const shared = new Set(caption.toLowerCase().match(/\p{L}{4,}/gu)?.filter(word => words.has(word)))
  return shared.size >= 2 ? caption : undefined
}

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
  const block = text.slice(0, cut)
  if (block.includes('\f')) return
  const lines = cells(block)
  const first = lines.findIndex(valueCell)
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
    // A longer record is not a complete row of this grid.
    if (valueCell(lines[i + width] ?? '')) break
    records.push(record)
  }
  if (records.length < 2) return
  const start = first - 1
  const caption = cut <= prefix && trailingCaption(source, header, lines, start + records.length * width, cut)
  return { header: caption ? caption + '\n' + header : header, records, width, start, cut }
}

/** Keep the heading separate from the clickable quotation. A quotation
 * can contain several consecutive rows, each with a full label and values. */
export function tableHeading(source: Passage, quote: string, offset: number): string | undefined {
  if (!quote.includes('\n') || !/\d/.test(quote)) return
  const visible = source.ranges.find(range => range.start <= offset && offset + quote.length <= range.end)
  if (!visible) return
  // Examine the rest of this crop as well. The next value can reveal that
  // the selected text ends in the middle of a row with a different shape.
  const table = visibleTable(source, visible.end)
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
