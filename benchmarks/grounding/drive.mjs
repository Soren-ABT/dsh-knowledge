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
