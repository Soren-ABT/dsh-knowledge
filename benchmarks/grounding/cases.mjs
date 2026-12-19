import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { hasLocator } from './reference.mjs'

const editions = {
  A: 'Alice’s Adventures in Wonderland', O: 'The Wonderful Wizard of Oz', P: 'The Adventures of Pinocchio',
}
const fold = text => text.normalize('NFKC').replace(/\s+/g, ' ').trim()
const table = async file => (await readFile(new URL(file, import.meta.url), 'utf8'))
  .trim().split('\n').slice(1).map(line => line.split('\t'))
const pdfPages = path => execFileSync('pdftotext', ['-layout', path, '-'], { encoding: 'utf8', maxBuffer: 8 << 20 }).split('\f')
const numbers = s => Number(s.replaceAll(',', ''))
const format = n => n.toLocaleString('en-US')

async function literature(root, add) {
  const editionsById = new Map()
  const pages = new Map()
  for (const [letter, name] of Object.entries(editions)) {
    const file = 'output/pdf/' + name + '.pdf'
    pages.set(letter, { file, text: pdfPages(join(root, file)).map(value => fold(value).toLowerCase()) })
  }
  for (const [id, locator, question, expected] of await table('literature.tsv')) {
    const { file, text } = pages.get(id[0])
    const page = text.findIndex(p => hasLocator(p, locator)) + 1
    if (!page) throw Error('Missing passage for ' + id)
    const source = { file, page, locator }
    editionsById.set(id, source)
    add(id, 'In ' + editions[id[0]] + ', ' + question[0].toLowerCase() + question.slice(1), expected, [source])
  }
  for (const [id, ids, question, expected] of await table('comparisons.tsv')) {
    const keys = ids.split(',')
    const books = [...new Set(keys.map(k => editions[k[0]]))]
    add(id, question + ' Use ' + books.join(', ') + '.', expected, keys.map(k => editionsById.get(k)))
  }
}

function government(root, add) {
  // Derive answers directly from the official data columns, independently of
  // the index parser. Cross-check overlapping columns across all four tables.
  const data = new Map()
  for (const key of ['01', '02', '03', 'A']) {
    const file = 'census-' + key + '.pdf'
    const records = new Map()
    pdfPages(join(root, file)).forEach((page, index) => {
      for (const line of page.split('\n')) {
        const row = /^\s*([A-Za-z][A-Za-z ]*?)\s+([\d,]+(?:\s+[-\d,]+)*)\s*$/.exec(line)
        if (!row) continue
        if (records.has(row[1])) throw Error('Ambiguous Census row for ' + row[1])
        records.set(row[1], { file, page: index + 1, locator: fold(line), values: row[2].split(/\s+/).map(numbers) })
      }
    })
    data.set(key, records)
  }
  function state(name) {
    const [seat, resident, overseas, changes] = [...data.values()].map((r, i) => {
      const record = r.get(name)
      if (!record || record.values.length !== [3, 1, 1, 6][i] ||
          !record.values.every((v, column) => Number.isSafeInteger(v) && (v >= 0 || (i === 0 && column === 2)))) {
        throw Error('Incomplete Census data for ' + name)
      }
      return record
    })
    const [all, count, change] = seat.values
    const [local] = resident.values
    const [abroad] = overseas.values
    const [total, inside, outside, former, oldLocal, oldAbroad] = changes.values
    if (!count || count > 435 || count - change <= 0 || local + abroad !== all || total !== all ||
        inside !== local || outside !== abroad || former !== oldLocal + oldAbroad)
      throw Error('Inconsistent Census inputs for ' + name)
    return { seat, resident, overseas, changes, all, count, change, local, abroad, former, oldLocal, oldAbroad }
  }
  const rows = [
    ['Texas', 'California'], ['Arizona', 'Nevada'], ['Colorado', 'Utah'], ['Florida', 'Georgia'], ['New York', 'New Jersey'],
    ['Washington', 'Oregon'], ['Alaska', 'Hawaii'], ['Ohio', 'Michigan'], ['Montana', 'Wyoming'], ['Virginia', 'Maryland'],
  ]
  let n = 0
  const id = () => 'G' + String(++n).padStart(2, '0')
  for (const [a, b] of rows) {
    const x = state(a), y = state(b)
    add(id(), 'Using the 2020 Census tables 1, 2 and 3, reconcile the resident and apportionment populations of ' + a + '. What accounts for the difference?',
      format(x.local) + ' residents plus ' + format(x.abroad) + ' overseas equals ' + format(x.all), [x.seat, x.resident, x.overseas])
    add(id(), 'Compare ' + a + ' with ' + b + ' in the 2020 Census. Which had more residents per House seat? Round both ratios to a whole person. Use resident counts.',
      a + ' ' + format(Math.round(x.local / x.count)) + ', ' + b + ' ' + format(Math.round(y.local / y.count)),
      [x.seat, x.resident, y.seat, y.resident])
    add(id(), 'In ' + b + ', how much did resident population change from 2010 to 2020? Did its apportionment count change by exactly that much? Explain using Table A and report the seat change from Table 1.',
      'Resident change ' + format(y.local - y.oldLocal) + ', apportionment change ' + format(y.all - y.former) +
      ', overseas change ' + format(y.abroad - y.oldAbroad) + ', seat change ' + y.change, [y.changes, y.seat])
  }
}

// A small fictional shared drive. Only these source documents go in the
// library. No question, rubric, or answer file belongs in the import root.
// A source-only visitor skips the questions and grading references entirely.
export async function visitDriveRecords(writeRecord, add) {
  const projects = [
    ['Kestrel', 'reading room', 'Larch'], ['Juniper', 'studio', 'Coral'], ['Camber', 'annex', 'Zephyr'],
    ['Arbor', 'observatory', 'Pebble'], ['Osprey', 'greenhouse', 'Flint'], ['Sorrel', 'lab', 'Reed'],
    ['Vesper', 'gallery', 'Opal'], ['Topaz', 'lounge', 'Willow'], ['Briar', 'workshop', 'Fjord'],
    ['Heron', 'pavilion', 'Elm'], ['Clover', 'atrium', 'Alpine'], ['Otter', 'auditorium', 'Mica'],
  ]
  const write = async (file, locator) => {
    await writeRecord(file, locator)
    return { file, locator }
  }
  let n = 0
  for (const [i, [name, place, permit]] of projects.entries()) {
    const tag = 'FA-' + (613 + 17 * i)
    const date = day => new Date(Date.UTC(2025, i, day)).toISOString().slice(0, 10)
    const handover = 2 + (i * 3) % 8, wait = 2 + i % 4, effective = handover + (i % 2 ? wait + 1 : wait - 1)
    const start = Math.max(handover + wait, effective)
    const total = 71 + 7 * i, reserved = i + 2, price = 7 + i
    const folder = 'drive/Estates/Region ' + (1 + i % 3) + '/' + tag + '/'
    const map = await write(folder + 'Directory.md', name + ' ' + place + ' is registered as ' + tag + '. Its occupancy certificate is ' + permit + '.')
    const receipt = await write(folder + 'Operations/Receipts/B-4.md', tag + ' was handed over on ' + date(handover) + '.')
    const rule = await write(folder + 'Operations/Amendments/Ratified.md', tag + ' public access is allowed on or after the date ' + wait + ' calendar days after handover, provided the occupancy certificate is valid. This signed rule supersedes proposal 01.')
    const clearance = await write('drive/Legal/Permits/' + permit + '.md', permit + ' takes effect on ' + date(effective) + ' and remains valid through ' + date(start + 10) + ' inclusive.')
    const capacity = await write(folder + 'Operations/Seating.md', tag + ' has ' + total + ' seats. Reserve ' + reserved + ' for staff during public events.')
    const fees = await write('drive/Finance/Tariffs/' + tag + '.md', 'The initial ' + tag + ' event costs USD ' + price + ' per paying visitor. Staff enter free.')
    await write(folder + 'Superseded/Proposal 01.md', 'Draft for ' + name + ' ' + place + ' ' + tag + ' opening. Proposal 01 suggests opening one day after handover. Unsigned.')
    await write(folder + 'Operations/Visitor parking.md', 'The ' + name + ' parking lot opens ' + date(1) + '. This is unrelated to public access to the ' + place + '.')
    if (!add) continue
    const ask = (question, expected, ...sources) => add('D' + String(++n).padStart(2, '0'), question, expected, [map, ...sources])
    ask('When can ' + name + ' first let the public in?', date(start) + ' from the later of the wait and effective date.', receipt, rule, clearance)
    ask('May the public enter the ' + name + ' ' + place + ' on ' + date(start - 1) + '? Which requirement would still be missing?',
      i % 2 ? 'No. Certificate not effective.' : 'No. Waiting period not complete.', receipt, rule, clearance)
    ask('At ' + name + ', would a party of ' + (total - reserved + (i % 2)) + ' paying visitors fit with staff present?',
      (i % 2 ? 'No. ' : 'Yes. ') + (total - reserved) + ' visitor seats.', capacity)
    ask('What is the maximum gross intake for the first sold-out ' + name + ' event with staffing unchanged?',
      'USD ' + (total - reserved) * price, capacity, fees)
    ask('On what last day could I use the current ' + name + ' occupancy approval? What about the following morning?',
      date(start + 10) + ' inclusive. No coverage for the next day.', clearance)
  }
}

export async function buildCases(root, scratch) {
  const cases = []
  function add(id, question, expected, sources) {
    if (!expected || !sources.length || sources.some(s => !s?.locator)) throw Error('Missing reference for ' + id)
    cases.push({ id, question, expected, sources })
  }
  await literature(root, add)
  government(root, add)
  await visitDriveRecords(async (file, locator) => {
    const dest = join(scratch, file)
    await mkdir(dirname(dest), { recursive: true })
    await writeFile(dest, locator + '\n')
  }, add)
  if (cases.length !== 150 || new Set(cases.map(c => c.question)).size !== 150) throw Error('Invalid case count')
  return cases
}
