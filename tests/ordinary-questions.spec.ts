import { readFile } from 'node:fs/promises'
import { afterAll, beforeAll, expect, it } from 'vitest'
import { ChunkDatabase } from '../src/knowledge/chunkdb.js'

const prompts = [
  ['expense', 'hi, when do travel receipts need to be in?'],
  ['backup', 'ok so when are the restore drills?'],
  ['leave', 'can u tell me how early I need to file for annual leave?'],
  ['procurement', 'hey uh how many vendor quotes are we supposed to get for purchases?'],
  ['onboarding', 'new here. when does my mentor do the first review?'],
  ['incident', 'who gets a notification for a severity one incident'],
  ['release', 'what error rate means we roll back the canary?'],
  ['hardware', 'when does raven quit accepting jobs because of temperature'],
  ['support', 'urgent premium suport tickets... how long?'],
  ['retention', 'are contracts kept longer than support records?'],
  ['api', 'where does the quartz trace header come from?'],
  ['security', 'do we rotate the key after suspected credential exposure?'],
]

const db = new ChunkDatabase(':memory:')
beforeAll(async () => {
  const documents = await Promise.all(prompts.map(async ([id]) => ({
    id, text: await readFile(new URL('../benchmarks/corpus/en-' + id + '.md', import.meta.url), 'utf8'),
  })))
  documents.push(
    { id: 'history', text: 'History of travel and the booking desk. Please tell us how we can help you.' },
    { id: 'codes', text: 'OK restore codes, HI travel zone and U leave category. Which do you need?' },
  )
  db.putChunks(documents.map(doc => ({ ...doc, docId: doc.id, baseId: 'work', index: 0 })))
})
afterAll(() => db.close())

it.each(prompts)('ranks %s first for “%s”', async (id, question) => {
  expect((await db.lexical(question, ['work'], 6)).hits[0]?.id).toBe(id)
})

it.each(['HI travel', 'OK restore', 'U leave'])('keeps the code in %s', async query => {
  expect((await db.lexical(query, ['work'], 6)).hits.map(hit => hit.id)).toContain('codes')
})

it('does not retrieve passages matching only the conversational framing', async () => {
  expect((await db.lexical('please can you tell me about axolotls?', ['work'], 6)).hits).toHaveLength(0)
})

it('does not let a mid-word acronym suppress the subject of a question', async () => {
  const docs = ['Northlake appeals are heard by the regional court.', 'The broadcast reports an appeal to the court.']
  db.putChunks(docs.map((text, i) => ({ text, id: 'law' + i, docId: 'law' + i, baseId: 'law', index: 0 })))
  const query = 'Which court hears Northlake appeals in DC?'
  expect((await db.lexical(query, ['law'], 4)).hits[0]?.id).toBe('law0')
  db.putChunks([{ id: 'law2', docId: 'law2', baseId: 'law', index: 0, text: 'The appeals court in DC.' }])
  expect((await db.lexical(query, ['law'], 4)).hits.map(row => row.id)).toEqual(['law2'])
})

it('distinguishes a dated decision from an often repeated running header', async () => {
  const header = 'Marchfield Planning Board'
  const records = Array.from({ length: 30 }, (_, i) => ({
    text: header + '\nThe board decided which projects to review. '.repeat(8),
    id: 'meeting' + i, baseId: 'minutes', docId: 'minutes', index: i,
  }))
  db.putChunks([...records, {
    text: header + '\nPermit decision. Decided February 7, 2023.',
    id: 'ruling', baseId: 'minutes', docId: 'minutes', index: 30,
  }])
  expect((await db.lexical('Marchfield board decided', ['minutes'], 6)).hits[0]?.id).toBe('ruling')
})

it('uses an isolated short subject even when another document matches the question words', async () => {
  db.putChunks(['HR department', '年假说明', 'What is the deadline?'].map((text, i) =>
    ({ text, id: 'term' + i, baseId: 'terms', docId: 'terms', index: i })))
  for (const [query, target] of [['What is HR?', 'term0'], ['What is 年假?', 'term1'], ['Hi 年假', 'term1']]) {
    expect((await db.lexical(query, ['terms'], 6)).hits.map(row => row.id), query).toEqual([target])
  }
})
