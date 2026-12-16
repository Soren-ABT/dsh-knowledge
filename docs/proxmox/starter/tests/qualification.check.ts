import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { cases, missing } from '../src/qualification.ts'
const read = (name: string) => readFileSync(new URL('../../' + name, import.meta.url), 'utf8')
const matrix = read('ACCEPTANCE.md')
const tasks = read('TODO.md')
const rows = cases(matrix, tasks)
const sha = 'a'.repeat(40)
test('Every backlog item has an ordered test procedure and explicit environment', () => {
  assert.equal(rows.length, 30)
  assert.deepEqual(
    rows.filter((r) => r.environment === 'deferred').map((r) => r.id),
    ['D28', 'D29'],
  )
  assert.equal(missing(rows, sha, []).length, 28)
  assert.throws(() => cases(matrix.replace('| D16 |', '| D17 |'), tasks))
  assert.throws(() => cases(matrix, tasks.replace('D04', 'D05')))
})
test('Cached, simulated, incomplete or duplicate evidence cannot qualify a lab case', () => {
  const one = {
    id: 'D01',
    revision: sha,
    result: 'pass',
    reviewer: 'fixture',
    observed: 'test',
    artifact: 'fixture',
    environment: 'lab',
  }
  assert.equal(missing(rows, sha, [one]).length, 27)
  for (const patch of [
    { revision: 'b'.repeat(40) },
    { environment: 'fixture' },
    { result: 'blocked' },
    { reviewer: ' ' },
    { artifact: '' },
  ]) {
    assert.equal(missing(rows, sha, [{ ...one, ...patch }]).length, 28)
  }
  assert.throws(() => missing(rows, sha, [one, one]))
  assert.throws(() => missing(rows, sha, [{ ...one, id: 'D99' }]))
})
