import { test } from 'vitest'
import assert from 'node:assert/strict'
import { topicInventory } from './topics.mjs'

test('the separate topic trial keeps all twelve questions, distractors and paired references', async () => {
  const { articles, cases } = await topicInventory()
  assert.equal(new Set(articles.map(row => row.file)).size, 39)
  assert.equal(cases.length, 12)
  assert.equal(new Set(cases.map(row => row.id)).size, 12)
  assert.equal(new Set(cases.map(row => row.question)).size, 12)
  for (const prefix of ['BI', 'PS']) assert.equal(cases.filter(row => row.id.startsWith(prefix)).length, 6)
  assert.ok(cases.every(row => row.sources.length >= 2))
  const names = new Set(cases.flatMap(row => row.sources.map(s => s.file)))
  assert.ok(articles.some(row => !names.has(row.file)))
})
