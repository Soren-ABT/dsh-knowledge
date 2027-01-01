import { expect, test } from 'vitest'
import { mountGrounding } from '../../tests/helpers/grounding.js'
import { visitDriveRecords } from './drive.mjs'
import { hasLocator } from './reference.mjs'

// Keep this scorer separate from the tool call. No expected text, project
// identifiers, file names or answer keys are added to the user's query.
function coverage(expected, evidence) {
  const matches = expected.map(({ file, locator }) =>
    evidence.some(entry => entry.file === file && hasLocator(entry.text, locator)))
  return { count: matches.filter(Boolean).length, complete: matches.every(Boolean) }
}

test('only credits the right document and complete values', () => {
  const target = [{ file: 'signed', locator: '27 kPa' }]
  expect(coverage(target, [
    { file: 'draft', text: '27 kPa' }, { file: 'signed', text: '127 kPa' },
  ])).toEqual({ count: 0, complete: false })
  expect(coverage(target, [{ file: 'signed', text: '27 kPa' }])).toEqual({ count: 1, complete: true })
})

test('measures first-search and delivered evidence on the fictional shared drive', async () => {
  const { service, baseId, search } = await mountGrounding()
  const docs = new Map()
  const questions = []
  // Only the synthetic source paragraphs are indexed. The directory path is
  // a stable label even when two projects use the same receipt file name.
  await visitDriveRecords(async (file, content) => {
    const doc = await service.addTextDocument({ baseId, title: file, content })
    docs.set(doc.id, file)
  }, (id, query, _answer, sources) => questions.push({ id, query, sources }))
  expect(new Set(docs.values()).size).toBe(96)
  expect(new Set(questions.map(q => q.id)).size).toBe(60)
  const required = questions.reduce((sum, q) => sum + q.sources.length, 0)
  expect(required).toBe(180)
  await service.waitForIdle()
  for (const [budget, multiHop] of [[256, false], [256, true], [1024, false], [1024, true]]) {
    const counts = { retrieved: 0, delivered: 0, completeRetrieved: 0, completeDelivered: 0, ambiguousRefs: 0 }
    for (const { query, sources } of questions) {
      const { text, hits, refs } = await search(query, budget, multiHop)
      const raw = hits.map(hit => ({ file: docs.get(hit.docId), text: hit.text }))
      const retrieved = coverage(sources, raw)
      const aligned = refs.filter(ref => ref.displayStart !== undefined)
      counts.ambiguousRefs += refs.length - aligned.length
      const visible = aligned.map(ref => ({
        file: docs.get(ref.docId),
        text: text.slice(ref.displayStart, ref.displayStart + ref.end - ref.start),
      }))
      const delivered = coverage(sources, visible)
      for (const entry of visible) {
        expect(raw.some(hit => hit.file === entry.file && hit.text.includes(entry.text))).toBe(true)
      }
      counts.retrieved += retrieved.count
      counts.delivered += delivered.count
      counts.completeRetrieved += Number(retrieved.complete)
      counts.completeDelivered += Number(delivered.complete)
    }
    console.info('Drive evidence', JSON.stringify({ budget, multiHop, required, questions: questions.length, ...counts }))
    // Each source in this corpus occupies exactly one chunk.
    // Allow tie-breaking differences across SQLite builds. Losing the directory
    // or the second hop across most projects should still fail this test.
    expect(counts.retrieved).toBeGreaterThanOrEqual(multiHop ? 90 : 54)
    expect(counts.delivered).toBeGreaterThanOrEqual(budget === 256 ? 48 : (multiHop ? 90 : 54))
    if (multiHop) expect(counts.completeDelivered).toBeGreaterThanOrEqual(48)
    expect(counts.delivered).toBeLessThanOrEqual(counts.retrieved)
    expect(counts.completeDelivered).toBeLessThanOrEqual(counts.completeRetrieved)
  }
}, 60_000)
