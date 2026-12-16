import { test } from 'node:test'
import assert from 'node:assert/strict'
import { advance, deadlineMs, type Job } from '../src/research.ts'

const start: Job = { run: 'r', phase: 'pending', placement: 'harness', steps: 0 }
const active = advance(start, 'confirm').job
test('Only confirmation activates a job. Cancel continues ordinary search once', () => {
  assert.equal(advance(start, 'step').job.phase, 'pending')
  assert.equal(advance(start, 'complete').credit, 0)
  const result = advance(start, 'cancel')
  assert.equal(result.ordinary, true)
  assert.equal(result.credit, 0)
  assert.equal(advance(result.job, 'cancel').ordinary, false)
  assert.equal(advance(result.job, 'confirm').job.phase, 'cancelled')
})
test('Harness grace expiry suspends, indexer keeps going', () => {
  assert.equal(advance({ ...active, placement: 'indexer' }, 'graceExpired').job.phase, 'active')
  const suspended = advance(active, 'graceExpired').job
  assert.equal(suspended.phase, 'suspended')
  assert.deepEqual(advance(suspended, 'step').job, suspended)
  assert.equal(advance(suspended, 'complete').credit, 0)
  assert.deepEqual(advance(suspended, 'resume').job, active)
  assert.equal(advance(suspended, 'deadline').job.phase, 'partial')
})
test('Allow step 16, refuse 17 and retain five-minute limit', () => {
  let job = active
  for (let i = 0; i < 16; i++) job = advance(job, 'step').job
  assert.equal(job.steps, 16)
  assert.equal(advance(job, 'complete').credit, 1)
  assert.equal(advance(job, 'step').job.phase, 'partial')
  assert.equal(deadlineMs, 300_000)
})
for (const action of ['cancel', 'deadline', 'fail', 'complete'] as const)
  test('Terminal transition is stable after ' + action, () => {
    const result = advance(active, action)
    assert.equal(result.credit, action === 'complete' ? 1 : 0)
    for (const repeat of ['step', 'confirm', 'complete', 'cancel', 'resume'] as const) {
      const next = advance(result.job, repeat)
      assert.equal(next.credit, 0)
      assert.deepEqual(next.job, result.job)
    }
  })
