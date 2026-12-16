import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Pool, type Worker, type Request } from '../src/routing.ts'

const primary: Worker = {
  id: 'a',
  host: 'rig1',
  devices: ['0'],
  model: 'large',
  state: 'ready',
  slots: 1,
  context: 8192,
  tools: true,
  vision: true,
  healthyUntil: 100,
}
const spare = { ...primary, id: 'b', host: 'rig2', model: 'small' }
const request: Request = {
  id: 'req',
  preferred: 'large',
  approvedFallback: 'small',
  pinned: false,
  tools: true,
  vision: true,
  tokens: 4096,
}
function pool(...workers: Worker[]) {
  const p = new Pool()
  for (const w of workers) p.register(w)
  return p
}
test('Prefer an exact replica before allowing spillover', () => {
  const p = pool(spare, primary, { ...primary, id: 'c', devices: ['1'] })
  assert.equal(p.reserve(request, 1)?.worker, 'a')
  assert.equal(p.reserve({ ...request, id: 'two' }, 1)?.worker, 'c')
  assert.equal(p.reserve({ ...request, id: 'three' }, 1)?.worker, 'b')
  assert.equal(p.reserve({ ...request, id: 'four' }, 1), undefined)
})
test('No fallback without explicit permission', () => {
  const p = pool(spare)
  const { approvedFallback, ...exact } = request
  assert.ok(approvedFallback)
  assert.equal(p.reserve(exact, 1), undefined)
  assert.equal(p.reserve({ ...request, pinned: true }, 1), undefined)
})
for (const [label, change] of Object.entries({
  warming: { state: 'warming' },
  offline: { state: 'offline' },
  stale: { healthyUntil: 1 },
  missingTools: { tools: false },
  missingVision: { vision: false },
  shortContext: { context: 4095 },
} satisfies Record<string, Partial<Worker>>))
  test('Skip unavailable fallback: ' + label, () => {
    assert.equal(pool({ ...spare, ...change }).reserve(request, 1), undefined)
  })
test('A device group excludes single-device workers on the same host', () => {
  const p = pool({ ...primary, devices: ['0', '1'] }, spare)
  assert.throws(() => p.register({ ...primary, id: 'other', devices: ['1'] }), /assigned/)
  assert.throws(() => p.register({ ...primary, id: 'bad', devices: ['3', '3'] }), /Invalid/)
})
test('Drain preserves current stream, then permits removal and reuse', () => {
  const p = pool(primary)
  const lease = p.reserve(request, 1)
  assert.ok(lease)
  assert.equal(p.drain('a'), 1)
  assert.throws(() => p.remove('a'), /Drain/)
  p.release(lease)
  assert.equal(p.reserve(request, 2), undefined)
  p.remove('a')
  p.register(primary)
  assert.equal(p.reserve(request, 3)?.worker, 'a')
})
test('Duplicate requests and late releases cannot double-book a slot', () => {
  const p = pool(primary)
  const first = p.reserve(request, 1)
  assert.ok(first)
  assert.throws(() => p.reserve(request, 1), /duplicate/)
  p.release(first)
  assert.ok(p.reserve(request, 2))
  p.release(first)
  assert.equal(p.reserve({ ...request, id: 'other' }, 3), undefined)
})
