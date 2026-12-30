import { ensureWellFormed } from './text-safety.js'
import { createRequire } from 'node:module'
import { posix } from 'node:path'

interface SaxesPlainTag {
  name: string
  attributes: Record<string, string>
}

interface SaxesNsAttribute {
  local: string
  uri: string
  value: string
}

interface SaxesNsTag {
  local: string
  uri: string
  attributes: Record<string, SaxesNsAttribute>
}

interface SaxesParserInstance<Ns extends boolean> {
  on(event: 'opentag', handler: (tag: Ns extends true ? SaxesNsTag : SaxesPlainTag) => void): void
  on(event: 'closetag', handler: (tag: Ns extends true ? SaxesNsTag : SaxesPlainTag) => void): void
  on(event: 'text' | 'cdata', handler: (value: string) => void): void
  write(chunk: string): this
  close(): this
}

type SaxesParserConstructor = new <Ns extends boolean = false>(options?: { xmlns?: Ns }) => SaxesParserInstance<Ns>

// Resolve saxes directly when installed at top level, or via word-extractor's
// dependency graph under strict pnpm isolation.
const rootRequire = createRequire(import.meta.url)
let cachedSaxesParser: SaxesParserConstructor | undefined

function loadSaxesParser(): SaxesParserConstructor {
  if (cachedSaxesParser !== undefined) return cachedSaxesParser
  let mod: { SaxesParser: SaxesParserConstructor }
  try {
    mod = rootRequire('saxes') as { SaxesParser: SaxesParserConstructor }
  } catch {
    const wordExtractorRequire = createRequire(rootRequire.resolve('word-extractor'))
    mod = wordExtractorRequire('saxes') as { SaxesParser: SaxesParserConstructor }
  }
  cachedSaxesParser = mod.SaxesParser
  return cachedSaxesParser
}

type Archive = { files: Record<string, { async(type: 'string'): Promise<string> }> }
type Attributes = Record<string, string>
interface Events { open?(name: string, attrs: Attributes): void; close?(name: string): void; text?(value: string): void }

function readXml(xml: string, events: Events): void {
  if (xml.includes('AlternateContent')) events = selectOfficeBranches(events)
  const SaxesParser = loadSaxesParser()
  const parser = new SaxesParser({ xmlns: false })
  const local = (name: string) => name.slice(name.lastIndexOf(':') + 1)
  parser.on('opentag', tag => events.open?.(local(tag.name), tag.attributes))
  parser.on('closetag', tag => events.close?.(local(tag.name)))
  parser.on('text', value => events.text?.(value))
  parser.on('cdata', value => events.text?.(value))
  parser.write(xml).close()
}

// Compatibility branches describe alternative renditions of one object.
// Select the first choice requiring only core Office vocabularies, otherwise
// consume its fallback. Keep nested choices and prefix bindings local.
function selectOfficeBranches(events: Events): Events {
  const core = /^http:\/\/(?:schemas\.openxmlformats\.org\/(?:drawingml|presentationml|spreadsheetml)\/2006|purl\.oclc\.org\/ooxml\/(?:drawingml|presentationml|spreadsheetml))\/main$/
  const scopes: Set<string>[] = [new Set()]
  const alternatives: { depth: number; selected: boolean }[] = []
  let skipped = 0
  return {
    open(name, attrs) {
      if (skipped) { skipped++; return }
      let supported = scopes.at(-1)!
      for (const [key, uri] of Object.entries(attrs)) {
        if (!key.startsWith('xmlns:')) continue
        if (supported === scopes.at(-1)) supported = new Set(supported)
        if (core.test(uri)) supported.add(key.slice(6))
        else supported.delete(key.slice(6))
      }
      const branch = alternatives.at(-1)
      if (branch?.depth === scopes.length && (name === 'Choice' || name === 'Fallback')) {
        const required = attrs.Requires?.trim().split(/\s+/)
        if (branch.selected || (name === 'Choice' && !required?.every(prefix => supported.has(prefix)))) {
          skipped = 1
          return
        }
        branch.selected = true
      }
      scopes.push(supported)
      if (name === 'AlternateContent') alternatives.push({ depth: scopes.length, selected: false })
      events.open?.(name, attrs)
    },
    close(name) {
      if (skipped) { skipped--; return }
      if (name === 'AlternateContent') alternatives.pop()
      scopes.pop()
      events.close?.(name)
    },
    text(value) { if (!skipped) events.text?.(value) },
  }
}

const has = (zip: Archive, name: string): boolean => Object.hasOwn(zip.files, name)
function internal(source: string, value: string): string | undefined {
  const raw = value.split('#', 1)[0]
  if (!raw || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(raw)) return undefined
  let name: string
  try { name = decodeURIComponent(raw) } catch { return undefined }
  if (name.includes('\\') || name.includes('\0')) return undefined
  const path = posix.normalize(name.startsWith('/') ? name.slice(1) : posix.join(posix.dirname(source), name))
  return path !== '..' && !path.startsWith('../') ? path : undefined
}
function orderedNames(zip: Archive, match: RegExp) {
  return Object.keys(zip.files).filter(name => match.test(name)).sort((a, b) => a.localeCompare(b, 'en', { numeric: true }))
}

export async function officeOrder(zip: Archive, slides: boolean, sharedPart?: (path: string) => void): Promise<string[]> {
  let main = slides ? 'ppt/presentation.xml' : 'xl/workbook.xml'
  const packageRelationships = '_rels/.rels'
  if (has(zip, packageRelationships)) {
    let selected: string | undefined
    readXml(await zip.files[packageRelationships]!.async('string'), { open(name, attrs) {
      if (name !== 'Relationship' || !['http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
        'http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument'].includes(attrs.Type ?? '')) return
      const target = attrs.TargetMode !== 'External' && attrs.Target && internal('', attrs.Target)
      if (selected || !target || !has(zip, target)) throw new Error('Invalid Office main part relationship')
      selected = target
    } })
    if (!selected) throw new Error('Office main part relationship is missing')
    main = selected
  }
  const rels = posix.join(posix.dirname(main), '_rels', posix.basename(main) + '.rels')
  if (has(zip, packageRelationships) && !has(zip, rels)) throw new Error('Office main part relationships are missing')
  if (!has(zip, main) || !has(zip, rels)) return orderedNames(zip, slides ? /^ppt\/slides\/slide\d+\.xml$/ : /^xl\/worksheets\/sheet\d+\.xml$/)
  const [book, relationships] = await Promise.all([zip.files[main]!.async('string'), zip.files[rels]!.async('string')])
  const targets = new Map<string, string>()
  readXml(relationships, { open(name, attrs) {
    if (name !== 'Relationship') return
    if (!slides && (attrs.Type === 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings'
      || attrs.Type === 'http://purl.oclc.org/ooxml/officeDocument/relationships/sharedStrings')) {
      const path = attrs.TargetMode !== 'External' && attrs.Target && internal(main, attrs.Target)
      if (!path || !has(zip, path)) throw new Error('Spreadsheet shared-string part is unavailable')
      sharedPart?.(path)
    }
    if (attrs.TargetMode === 'External' || !attrs.Id || !attrs.Target) return
    const path = internal(main, attrs.Target)
    if (path && has(zip, path)) targets.set(attrs.Id, path)
  } })
  const parts: string[] = []
  const vocabulary = slides ? 'presentationml' : 'spreadsheetml'
  const mainUris = new Set(['', 'http://schemas.openxmlformats.org/' + vocabulary + '/2006/main',
    'http://purl.oclc.org/ooxml/' + vocabulary + '/main'])
  const relationshipUris = new Set(['http://schemas.openxmlformats.org/officeDocument/2006/relationships',
    'http://purl.oclc.org/ooxml/officeDocument/relationships'])
  const expected = slides ? ['presentation', 'sldIdLst', 'sldId'] : ['workbook', 'sheets', 'sheet']
  const path: Array<{ local: string; uri: string }> = []
  const SaxesParser = loadSaxesParser()
  const parser = new SaxesParser({ xmlns: true })
  parser.on('opentag', tag => {
    path.push({ local: tag.local, uri: tag.uri })
    if (path.length !== 3 || !mainUris.has(tag.uri) || !path.every((node, n) => node.uri === tag.uri && node.local === expected[n])) return
    const id = Object.values(tag.attributes).find(attr => attr.local === 'id' && relationshipUris.has(attr.uri))?.value
    if (!id || !targets.has(id)) throw new Error('Office part relationship is missing')
    parts.push(targets.get(id)!)
  })
  parser.on('closetag', () => { path.pop() })
  parser.write(book).close()
  return parts
}

export function presentationText(xml: string): string {
  const lines: string[] = []
  let text = '', active = false
  readXml(xml, {
    open(name) { if (name === 't') active = true; else if (name === 'br') text += '\n' },
    text(value) { if (active) text += value },
    close(name) {
      if (name === 't') active = false
      if (name === 'p') { if (text) lines.push(text); text = '' }
    },
  })
  if (text) lines.push(text)
  return lines.join('\n')
}

// SpreadsheetML encodes UTF-16 code units. A single pass preserves
// escaped underscores (e.g. _x005F_x000D_ means the literal _x000D_).
function decodeCell(value: string): string {
  return ensureWellFormed(value.replace(/_x([0-9a-f]{4})_/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))))
}

export function sharedCellStrings(xml: string): string[] {
  const strings: string[] = []
  let value = '', capture = false, phonetic = false
  readXml(xml, {
    open(name) { if (name === 'si') value = ''; if (name === 'rPh') phonetic = true; if (name === 't') capture = !phonetic },
    text(part) { if (capture) value += part },
    close(name) { if (name === 't') capture = false; if (name === 'rPh') phonetic = false; if (name === 'si') strings.push(decodeCell(value)) },
  })
  return strings
}

const columnNumber = (label: string) => [...label.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0)
function columnLabel(n: number): string {
  let result = ''
  while (n > 0) { n--; result = String.fromCharCode(65 + n % 26) + result; n = Math.floor(n / 26) }
  return result
}

type SharedFormula = { text: string; column: number; row: number; range: string }

/** Translate unambiguous A1 references. Quoted literals and function names
 * are copied verbatim. Structured, external or otherwise unsupported syntax
 * is reported explicitly rather than publishing a different expression. */
function relativeFormula(master: SharedFormula, column: number, row: number): string | undefined {
  const rect = /^([A-Z]{1,3})([1-9]\d{0,6}):([A-Z]{1,3})([1-9]\d{0,6})$/i.exec(master.range)
  if (!rect || [column, master.column].some(c => c < columnNumber(rect[1]!) || c > columnNumber(rect[3]!))
    || [row, master.row].some(r => r < Number(rect[2]) || r > Number(rect[4]))) return undefined
  const token = /"(?:""|[^"])*"|[A-Z_][A-Z0-9_.]*(?=\s*\()|(\$?)([A-Z]{1,3})(\$?)([1-9]\d{0,6})(?![A-Z0-9_.$])|(\$?)([1-9]\d{0,6})(\s*:\s*)(\$?)([1-9]\d{0,6})(?![A-Z0-9_.$])|(?:TRUE|FALSE)\b|(?:\d+(?:\.\d*)?|\.\d+)(?:E[+-]?\d+)?|[\s:,+\-*/^&%=<>()]/giy
  const out: string[] = []
  for (let pos = 0; pos < master.text.length;) {
    const match = token.exec(master.text)
    if (!match || match.index !== pos) return undefined
    pos = token.lastIndex
    // Excel whole-row references move with a shared formula unless
    // anchored. Match both endpoints before the numeric literal branch.
    if (match[6]) {
      const first = Number(match[6]) + (match[5] ? 0 : row - master.row)
      const last = Number(match[9]) + (match[8] ? 0 : row - master.row)
      if (first < 1 || first > 1048576 || last < 1 || last > 1048576) return undefined
      out.push(match[5]! + first + match[7]! + match[8]! + last)
      continue
    }
    if (!match[2]) { out.push(match[0]); continue }
    const c = columnNumber(match[2]) + (match[1] ? 0 : column - master.column)
    const r = Number(match[4]) + (match[3] ? 0 : row - master.row)
    if (c < 1 || c > 16384 || r < 1 || r > 1048576) return undefined
    out.push(match[1]! + columnLabel(c) + match[3]! + String(r))
  }
  return out.join('')
}

export function worksheetText(xml: string, strings: string[], limit: number): string {
  const lines: string[] = []
  let cells: string[] = [], column = 0, type = '', value = '', capture = false, inCell = false, used = 0, row = 0
  let formula = '', inFormula = false, phonetic = false, shared: string | undefined, range = '', retained = 0
  const masters = new Map<string, SharedFormula>()
  // Account for each cell and separator before expanding it into a row.
  const reserve = (length: number) => {
    if (length > limit - used) throw new Error('Spreadsheet exceeds the text limit')
    used += length
  }
  readXml(xml, {
    open(name, attrs) {
      if (name === 'row') {
        const number = Number(attrs.r ?? row + 1)
        if (!Number.isSafeInteger(number) || number <= row || number > 1_048_576) throw new Error('Invalid spreadsheet row')
        const skip = number - row - 1
        reserve(skip + (row ? 1 : 0))
        if (skip) lines.push('\n'.repeat(skip - 1))
        cells = []; row = number
      }
      if (name === 'c') {
        column = cells.length
        if (attrs.r) {
          const match = /^([A-Z]{1,3})(\d+)$/i.exec(attrs.r)
          if (!match || +match[2]! !== row) throw new Error('Invalid spreadsheet cell')
          column = columnNumber(match[1]!) - 1
        }
        if (column < cells.length || column >= 16384) throw new Error('Invalid spreadsheet column')
        reserve(column - Math.max(0, cells.length - 1))
        type = attrs.t ?? ''; value = ''; formula = ''; inFormula = false; shared = undefined; range = ''; phonetic = false; inCell = true
      }
      if (inCell && name === 'f') {
        inFormula = true
        if (attrs.t === 'shared') { shared = attrs.si ?? ''; range = attrs.ref ?? '' }
      }
      if (inCell && name === 'rPh') phonetic = true
      if (inCell && (name === 'v' || name === 't' && type === 'inlineStr' && !phonetic)) capture = true
    },
    text(part) {
      if (inFormula) {
        if (part.length > limit - formula.length) throw new Error('Spreadsheet exceeds the text limit')
        formula += part
      }
      if (!capture) return
      if (type !== 's' && part.length > limit - used - value.length) throw new Error('Spreadsheet exceeds the text limit')
      value += part
    },
    close(name) {
      if (name === 'v' || name === 't') capture = false
      if (name === 'f') inFormula = false
      if (name === 'rPh') phonetic = false
      if (name === 'c') {
        let unresolved = ''
        if (shared !== undefined) {
          const previous = masters.get(shared)
          if (formula) {
            if (previous) { retained -= previous.text.length + previous.range.length + shared.length + 32; masters.delete(shared) }
            const size = formula.length + range.length + shared.length + 32
            if (/^\d+$/.test(shared) && size <= limit - retained) {
              masters.set(shared, { text: formula, row, column: column + 1, range }); retained += size
            }
          } else if (value === '') {
            formula = previous ? relativeFormula(previous, column + 1, row) ?? '' : ''
            if (!formula) unresolved = '[Unresolved shared formula at ' + columnLabel(column + 1) + row + ']'
          }
        }
        if (type === 's' && (!/^\d+$/.test(value) || strings[Number(value)] === undefined)) {
          throw new Error('Spreadsheet cell references an unavailable shared string')
        }
        const cell = value === '' && (formula || unresolved) ? (formula ? '=' + formula : unresolved)
          : type === 's' ? strings[Number(value)]! : type === 'inlineStr' || type === 'str' ? decodeCell(value) : value
        reserve(cell.length)
        // Keep tabs and newlines reserved for worksheet coordinates.
        // Escape backslashes too so literal "\n" stays distinguishable.
        cells[column] = cell.replace(/[\\\t\r\n]/g, delimiter => {
          reserve(1)
          return delimiter === '\\' ? '\\\\' : delimiter === '\t' ? '\\t' : delimiter === '\r' ? '\\r' : '\\n'
        })
        inCell = false
      }
      if (name === 'row') lines.push(cells.join('\t'))
    },
  })
  return lines.join('\n')
}

export async function epubOrder(zip: Archive): Promise<string[]> {
  if (!has(zip, 'META-INF/container.xml')) return orderedNames(zip, /\.(?:x?html|htm)$/i)
  let manifest: string | undefined
  readXml(await zip.files['META-INF/container.xml']!.async('string'), { open(name, attrs) {
    if (!manifest && name === 'rootfile' && attrs['full-path']) manifest = internal('', attrs['full-path'])
  } })
  if (!manifest || !has(zip, manifest)) throw new Error('EPUB package document is missing')
  const packagePath = manifest
  const parts = new Map<string, string | undefined>(), spine: string[] = []
  const manifestIds = new Set<string>()
  readXml(await zip.files[packagePath]!.async('string'), { open(name, attrs) {
    if (name === 'item' && attrs.id) manifestIds.add(attrs.id)
    if (name === 'item' && attrs.id && /^(application\/xhtml\+xml|text\/html)$/i.test(attrs['media-type'] ?? '')) {
      parts.set(attrs.id, attrs.href ? internal(packagePath, attrs.href) : undefined)
    }
    if (name === 'itemref' && attrs.idref) spine.push(attrs.idref)
  } })
  return spine.flatMap(id => {
    if (!manifestIds.has(id)) throw new Error('EPUB spine references a missing manifest entry')
    if (!parts.has(id)) return []
    const path = parts.get(id)
    if (!path || !has(zip, path)) throw new Error('EPUB spine references a missing chapter')
    return [path]
  })
}
