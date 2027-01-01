/** SpreadsheetML reading order and sparse cells adapted from #122. No XML DOM,
 * formula evaluator, external links or Excel installation is needed. */
import { posix } from 'node:path'
import { SaxesParser, type SaxesTagNS } from 'saxes'
import { estimateContextTokens } from './context-protocol.js'
import { ensureWellFormed } from './text-safety.js'

type Archive = { files: Record<string, { async(type: 'string'): Promise<string> }> }
type Sheet = { path: string; name?: string; state?: string }
type Tag = SaxesTagNS
const office = ['http://schemas.openxmlformats.org/officeDocument/2006/relationships',
  'http://purl.oclc.org/ooxml/officeDocument/relationships']
const spreadsheet = new Set(['', 'http://schemas.openxmlformats.org/spreadsheetml/2006/main',
  'http://purl.oclc.org/ooxml/spreadsheetml/main'])
const relationships = new Set(['', 'http://schemas.openxmlformats.org/package/2006/relationships',
  'http://purl.oclc.org/ooxml/package/relationships'])

function xml(source: string, open: (tag: Tag, parent?: string) => void,
  close?: (name: string) => void, text?: (part: string) => void, namespaces = spreadsheet) {
  const parser = new SaxesParser({ xmlns: true })
  const stack: string[] = []
  let skipped = 0
  parser.on('doctype', () => { throw new Error('Unexpected spreadsheet document type') })
  parser.on('opentag', tag => {
    if (skipped || !namespaces.has(tag.uri)) { skipped++; return }
    open(tag, stack.at(-1))
    stack.push(tag.local)
  })
  parser.on('closetag', () => {
    if (skipped) { skipped--; return }
    const name = stack.pop()!
    close?.(name)
  })
  if (text) {
    const append = (part: string) => { if (!skipped) text(part) }
    parser.on('text', append)
    parser.on('cdata', append)
  }
  parser.write(source).close()
}

function part(main: string, target: string) {
  const name = decodeURIComponent(target)
  if (!name || /^(?:[a-z][a-z\d+.-]*:|\/\/)|[\\\0?#]/i.test(name)) throw new Error('Invalid spreadsheet target')
  const path = posix.normalize(name.startsWith('/') ? name.slice(1) : posix.join(posix.dirname(main), name))
  if (path === '..' || path.startsWith('../')) throw new Error('Invalid spreadsheet target')
  return path
}

function links(source: string, main: string) {
  const result = new Map<string, { path: string; kind: string }>()
  xml(source, ({ local, attributes: a }) => {
    if (local !== 'Relationship' || a.TargetMode?.value === 'External') return
    const id = a.Id?.value, target = a.Target?.value, type = a.Type?.value
    if (!id || !target) return
    const kind = type?.slice(type.lastIndexOf('/') + 1) ?? ''
    if (type && (!office.includes(type.slice(0, type.lastIndexOf('/')))
      || !['officeDocument', 'worksheet', 'styles', 'sharedStrings', 'chartsheet', 'dialogsheet'].includes(kind))) return
    if (result.has(id)) throw new Error('Duplicate spreadsheet relationship')
    result.set(id, { path: part(main, target), kind })
  }, undefined, undefined, relationships)
  return result
}

// SpreadsheetML escapes UTF-16 code units. A single pass also preserves
// _x005F_x000A_ as a literal _x000A_.
const decode = (s: string) => ensureWellFormed(s.replace(/_x([0-9a-f]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))))
const escapes = new Map([['\\', '\\\\'], ['\t', '\\t'], ['\r', '\\r'], ['\n', '\\n']])
function escapeField(s: string) {
  return /[\\\x00-\x1f\u0085\u2028\u2029]/.test(s)
    ? s.replace(/[\\\x00-\x1f\u0085\u2028\u2029]/g, c => escapes.get(c) ?? '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'))
    : s
}

async function inventory(zip: Archive, read: (path: string) => Promise<string>) {
  const has = (path: string) => Object.hasOwn(zip.files, path)
  let main = 'xl/workbook.xml'
  if (has('_rels/.rels')) {
    const roots = [...links(await read('_rels/.rels'), '').values()].filter(r => r.kind === 'officeDocument')
    if (roots.length !== 1) throw new Error('Invalid spreadsheet main part relationship')
    main = roots[0].path
  } else if (!has(main)) {
    // Minimal exporters sometimes supply only numbered worksheet parts.
    const sheets: Sheet[] = Object.keys(zip.files).filter(s => /^xl\/worksheets\/sheet\d+\.xml$/.test(s))
      .sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).map(path => ({ path }))
    return { sheets, date1904: false, shared: has('xl/sharedStrings.xml') ? 'xl/sharedStrings.xml' : undefined,
      styles: has('xl/styles.xml') ? 'xl/styles.xml' : undefined }
  }
  const rels = posix.join(posix.dirname(main), '_rels', posix.basename(main) + '.rels')
  const targets = links(await read(rels), main)
  const one = (kind: string) => {
    const matches = [...targets.values()].filter(r => r.kind === kind)
    if (matches.length > 1) throw new Error('Conflicting spreadsheet ' + kind + ' parts')
    return matches[0]?.path
  }
  const sheets: Sheet[] = []
  const seen = new Set<string>()
  let date1904 = false
  xml(await read(main), ({ local, attributes: a }, parent) => {
    if (local === 'workbookPr') date1904 = ['1', 'true'].includes(a.date1904?.value)
    if (local !== 'sheet' || parent !== 'sheets') return
    const id = Object.values(a).find(attr => attr.local === 'id' && office.includes(attr.uri))?.value
    const link = id && targets.get(id)
    if (!link || seen.has(link.path)) throw new Error('Missing or duplicate worksheet relationship')
    if (link.kind === 'chartsheet' || link.kind === 'dialogsheet') return
    if (link.kind && link.kind !== 'worksheet') throw new Error('Invalid worksheet relationship')
    seen.add(link.path)
    sheets.push({ path: link.path, name: decode(a.name?.value ?? ''), state: a.state?.value })
  })
  return { sheets, date1904, shared: one('sharedStrings'), styles: one('styles') }
}

function sharedStrings(source: string) {
  const strings: string[] = []
  let value = '', capture = false, phonetic = false
  xml(source, ({ local }) => {
    if (local === 'si') value = ''
    if (local === 'rPh') phonetic = true
    if (local === 't') capture = !phonetic
  }, name => {
    if (name === 't') capture = false
    if (name === 'rPh') phonetic = false
    if (name === 'si') strings.push(escapeField(decode(value)))
  }, part => { if (capture) value += part })
  return strings
}

type Format = (raw: string) => string
// Only unambiguous formats. Do not infer percentages from column names,
// apply custom conditions, or discard the exact stored number after rounding.
function formats(source: string, date1904: boolean) {
  const codes = new Map([['9', '0%'], ['10', '0.00%']])
  const styles: (Format | undefined)[] = []
  const cache = new Map<string, Format>()
  xml(source, ({ local, attributes: a }, parent) => {
    const id = a.numFmtId?.value
    if (local === 'numFmt' && parent === 'numFmts' && id && a.formatCode) codes.set(id, a.formatCode.value)
    if (local !== 'xf' || parent !== 'cellXfs') return
    const format = ['0', 'false'].includes(a.applyNumberFormat?.value) ? '' : codes.get(id) ?? ''
    if (!cache.has(format)) {
      if (/^0(?:\.0{1,8})?%$/.test(format)) {
        const digits = Math.max(0, format.length - 3)
        const formatter = new Intl.NumberFormat('en-US', {
          style: 'percent', useGrouping: false, minimumFractionDigits: digits, maximumFractionDigits: digits,
        })
        cache.set(format, raw => formatter.format(Number(raw)) + ' (' + raw + ')')
      } else if (/^0{2,16}$/.test(format)) {
        cache.set(format, raw => /^\d+$/.test(raw) ? raw.padStart(format.length, '0') : raw)
      } else if (/^yyyy-mm-dd$/i.test(format)) {
        cache.set(format, raw => {
          const n = Number(raw)
          if (!Number.isInteger(n) || n < (date1904 ? 0 : 1) || n > 2_958_465 || (!date1904 && n === 60)) return raw
          const day = date1904 ? Date.UTC(1904, 0, 1) + n * 86400000 : Date.UTC(1899, 11, 31) + (n > 60 ? n - 1 : n) * 86400000
          return day > Date.UTC(9999, 11, 31) ? raw : new Date(day).toISOString().slice(0, 10) + ' (' + raw + ')'
        })
      }
    }
    styles.push(cache.get(format))
  })
  return styles
}

// Only join a label to a neighbouring column when Excel declares that
// exact merged range. A blank cell is never evidence of a shared unit.
function columnLabels(lines: string[], merges: string[], filter?: string) {
  const first = lines[0].split('\t')
  if (merges.length === 0) {
    // A worksheet filter starting at A1 identifies the header and its extent.
    if (filter !== 'A1:' + String.fromCharCode(64 + first.length) + lines.length) return
    return { labels: first, rowsStart: 1 }
  }
  const second = lines[1].slice(1).split('\t')
  const width = Math.max(first.length, second.length)
  if (width > 16 || width < 2) return
  const covered = new Set<number>()
  let grouped = false
  for (const range of merges) {
    const parsed = /^([A-P])1:([A-P])([12])$/.exec(range)
    if (!parsed) return
    const start = parsed[1].charCodeAt(0) - 65, end = parsed[2].charCodeAt(0) - 65
    if (end < start || end >= width || !first[start]?.trim()) return
    if (parsed[3] === '2') {
      if (start !== end || second[start]) return
    } else {
      if (start === end) return
      grouped = true
    }
    for (let i = start; i <= end; i++) {
      if (covered.has(i) || (i > start && first[i]) || (start !== end && !second[i]?.trim())) return
      covered.add(i)
      first[i] = first[start]
    }
  }
  if (!grouped) return
  const labels: string[] = []
  for (let i = 0; i < width; i++) {
    if (first[i] && second[i] && !covered.has(i)) return
    labels.push([first[i], second[i]].filter(Boolean).join(' '))
  }
  return { labels, rowsStart: 2 }
}

// The existing evidence selector keeps a Markdown table's header and selected
// row together, with offsets in the indexed text. Reserve space for the sheet
// heading and context in the default 768-token window. Never split a row or
// carry an inferred header over a gap, a body merge or a second table.
function longTable(lines: string[], merges: string[], filter: string | undefined, length: number) {
  if (length < 3072 || lines.length < 32 || merges.length > 16 || (!merges.length && !filter)) return
  if (lines[0].length > 512 || lines[1].length > 512 || lines[1][1] === '\n') return
  const layout = columnLabels(lines, merges, filter)
  if (!layout) return
  const { labels, rowsStart } = layout
  if (labels.length < 2 || labels.length > 16 || new Set(labels).size !== labels.length
    || labels.some(label => !/\p{L}/u.test(label) || /[|｜\\\r\n]/.test(label))) return
  const header = labels.join('|') + '\n' + labels.map(() => '---').join('|')
  const budget = 576
  const cost = estimateContextTokens(header + '\n')
  if (cost > budget / 6) return
  const pages: string[] = []
  let page = header, tokens = cost
  for (let i = rowsStart; i < lines.length; i++) {
    const row = lines[i].slice(1)
    if (!row || /[|｜\r\n]|\\\t/.test(row) || row.startsWith('\t') || row.endsWith('\t')
      || row.split('\t').length !== labels.length) return
    const rendered = lines[i].replace(/\t/g, '|')
    const size = estimateContextTokens(rendered)
    if (size + cost > budget) return
    if (tokens + size > budget) {
      pages.push(page)
      page = header
      tokens = cost
    }
    page += rendered
    tokens += size
  }
  if (pages.length === 0) return
  // Per-row rounding can strand a tiny last group that mostly repeats
  // the header. Count the joined text once before accepting that split.
  const tail = pages.at(-1)! + page.slice(header.length)
  if (estimateContextTokens(tail) <= budget) pages[pages.length - 1] = tail
  else pages.push(page)
  if (pages.length < 2) return
  // Cap repeated labels and the whole projection, even for narrow cells.
  if ((pages.length - 1) * (header.length + 2) > length / 8) return
  const text = pages.join('\n\n')
  if (text.length <= length * 1.125) return text
}

function worksheet(source: string, strings: string[], styles: (Format | undefined)[], charge: (count: number) => void) {
  const lines: string[] = []
  const merges: string[] = []
  let filter: string | undefined, length = 0
  let row = 0, column = 0, line = '', cell: Tag | undefined
  let value = '', formula = '', capture = '', phonetic = false, hasFormula = false
  function field(a: Tag['attributes']) {
    const type = a.t?.value
    if (!value && hasFormula) return formula ? '=' + escapeField(formula) : '[Uncached formula]'
    if (!value) return ''
    if (type === 's') {
      if (!/^\d+$/.test(value) || strings[Number(value)] === undefined) throw new Error('Invalid spreadsheet shared-string index')
      return strings[Number(value)]
    }
    if (type === 'inlineStr' || type === 'str') return escapeField(decode(value))
    const format = styles[Number(a.s?.value ?? 0)]
    if (format && (!type || type === 'n') && value.length <= 32 && /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value)
      && Math.abs(Number(value)) <= Number.MAX_SAFE_INTEGER) return format(value)
    return escapeField(value)
  }

  xml(source, (tag, parent) => {
    const { local, attributes: a } = tag
    if (local === 'mergeCell' && parent === 'mergeCells' && merges.length <= 16) merges.push(a.ref?.value ?? '')
    if (local === 'autoFilter' && parent === 'worksheet') filter = a.ref?.value
    if (local === 'row') {
      if (parent !== 'sheetData' && parent !== 'worksheet') throw new Error('Invalid spreadsheet row location')
      const n = Number(a.r?.value ?? row + 1)
      if (!Number.isInteger(n) || n <= row || n > 1_048_576) throw new Error('Invalid spreadsheet row')
      const gap = n - Math.max(1, row)
      charge(gap)
      line = '\n'.repeat(gap)
      row = n
      column = 0
    }
    if (local === 'c' && parent === 'row') {
      let n = column + 1
      if (a.r) {
        const match = /^([a-z]{1,3})([1-9]\d{0,6})$/i.exec(a.r.value)
        if (!match || Number(match[2]) !== row) throw new Error('Invalid spreadsheet cell address')
        n = 0
        for (const ch of match[1].toUpperCase()) n = n * 26 + ch.charCodeAt(0) - 64
      }
      if (n <= column || n > 16384) throw new Error('Invalid spreadsheet column')
      const gap = n - Math.max(1, column)
      charge(gap)
      line += '\t'.repeat(gap)
      column = n
      cell = tag
      value = formula = capture = ''
      phonetic = hasFormula = false
    }
    if (!cell) return
    if (local === 'rPh') phonetic = true
    if (local === 'f') { capture = local; hasFormula = true }
    if (local === 'v' || (local === 't' && !phonetic && cell.attributes.t?.value === 'inlineStr')) capture = local
  }, name => {
    if (name === capture) capture = ''
    if (name === 'rPh') phonetic = false
    if (name === 'c' && cell) {
      const text = field(cell.attributes)
      charge(text.length)
      line += text
      cell = undefined
    }
    if (name === 'row') {
      // Cell text cannot start a new Markdown section or fence in smart chunking.
      if (/^\n* {0,3}(?:#{1,6}[ \t]|`{3}|~{3})/.test(line)) {
        charge(1)
        line = line.replace(/^(\n* *)/, '$1\\')
      }
      length += line.length
      lines.push(line)
    }
  }, part => {
    if (capture === 'f') formula += part
    else if (capture) value += part
  })
  return { lines, merges, filter, length }
}

export async function readWorkbook(zip: Archive, limit: number, signal?: AbortSignal) {
  return extractWorkbook(zip, limit, signal, true)
}

async function extractWorkbook(zip: Archive, budget: number, signal: AbortSignal | undefined, project: boolean): Promise<string> {
  let limit = budget, added = 0
  const read = async (path: string) => {
    signal?.throwIfAborted()
    if (!Object.hasOwn(zip.files, path)) throw new Error('Missing spreadsheet part')
    const data = await zip.files[path].async('string')
    signal?.throwIfAborted()
    return data
  }
  const { sheets, shared, styles, date1904 } = await inventory(zip, read)
  const strings = shared ? sharedStrings(await read(shared)) : []
  const formatsByStyle = styles ? formats(await read(styles), date1904) : []
  const charge = (count: number) => {
    if (count > limit) throw new Error('Spreadsheet exceeds the text limit')
    limit -= count
  }
  const output: string[] = []
  for (const sheet of sheets) {
    const { lines, merges, filter, length } = worksheet(await read(sheet.path), strings, formatsByStyle, charge)
    if (!lines.some(line => line.trim())) continue
    // A real heading boundary keeps identically named records on different tabs
    // out of each other's sibling windows without repeating labels on every row.
    const state = sheet.state === 'hidden' || sheet.state === 'veryHidden' ? ' [' + sheet.state + ']' : ''
    const label = sheet.name?.trim() ? escapeField(sheet.name) : sheets.length > 1 ? escapeField(posix.basename(sheet.path)) : ''
    const heading = label ? '## ' + label + state + '\n' : ''
    charge(heading.length + (output.length ? 2 : 0))
    const table = project && longTable(lines, merges, filter, length)
    if (table && added + table.length - length <= limit) {
      added += Math.max(0, table.length - length)
      output.push(heading + table)
    } else output.push(heading + lines.join(''))
  }
  if (!output.length) throw new Error('XLSX contains no extractable cells')
  // Extra headers on an early tab must never crowd out later tabs. At the
  // size limit, retry once without them instead of retaining two full copies.
  if (added > limit) return extractWorkbook(zip, budget, signal, false)
  return output.join('\n\n')
}
