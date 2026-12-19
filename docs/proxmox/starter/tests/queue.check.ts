import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FairQueue } from '../src/queue.ts'

const entry = (key: string, reader: string, until = 100) => ({ key, reader, until, value: key })
const admit = (id: string) => ({ id })
test('Round robin across readers and FIFO within each reader', () => {
  const queue = new FairQueue<string>(5, 3)
  for (const item of [entry('a1', 'a'), entry('a2', 'a'), entry('b1', 'b'), entry('b2', 'b')])
    assert.ok(queue.enqueue(item, 1))
  assert.deepEqual(
    Array.from({ length: 4 }, () => queue.dispatch(2, admit).admitted?.lease.id),
    ['a1', 'b1', 'a2', 'b2'],
  )
  assert.equal(queue.size, 0)
})
test('A busy reader leaves the head request queued when another can run', () => {
  const queue = new FairQueue<string>(5, 3)
  queue.enqueue(entry('pinned', 'a'), 1)
  queue.enqueue(entry('flexible', 'b'), 1)
  assert.equal(
    queue.dispatch(2, (id) => (id === 'pinned' ? undefined : admit(id))).admitted?.item.reader,
    'b',
  )
  assert.equal(queue.dispatch(3, admit).admitted?.item.key, 'pinned')
})
test('Enforce global and reader caps, ownership of cancellation and expiry', () => {
  const queue = new FairQueue<string>(2, 1)
  assert.ok(queue.enqueue(entry('a1', 'a', 2), 1))
  assert.equal(queue.enqueue(entry('a2', 'a'), 1), false)
  assert.ok(queue.enqueue(entry('b1', 'b'), 1))
  assert.equal(queue.enqueue(entry('c1', 'c'), 1), false)
  assert.equal(queue.cancel('c', 'b1'), false)
  assert.equal(queue.cancel('b', 'b1'), true)
  const result = queue.dispatch(2, admit)
  assert.equal(result.admitted, undefined)
  assert.equal(result.expired[0]?.key, 'a1')
  assert.equal(queue.size, 0)
  assert.ok(queue.enqueue(entry('c1', 'c'), 2))
})
test('Invalid bounds, expired requests and duplicate waiting keys are rejected', () => {
  assert.throws(() => new FairQueue(1, 2))
  const queue = new FairQueue<string>(3, 2)
  assert.throws(() => queue.enqueue(entry('a1', 'a', 1), 1))
  queue.enqueue(entry('a1', 'a'), 1)
  assert.throws(() => queue.enqueue(entry('a1', 'b'), 1))
  assert.equal(queue.size, 1)
})
