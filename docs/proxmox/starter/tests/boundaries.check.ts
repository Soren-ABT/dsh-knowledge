import { test } from 'node:test'
import assert from 'node:assert/strict'
import { approvedOrigin, destination, evictionPlan, project, visible } from '../src/boundaries.ts'
import { authorizedBytes } from '../src/workflow.ts'

const ref = { tenant: 'A', base: 'B', document: 'D', revision: '1' }
const call = {
  trace: 't',
  signal: new AbortController().signal,
  deadlineMs: 90,
  tenant: 'A',
  subject: 'alice',
  session: 's',
  expiresMs: 80,
}
const grant = { ...ref, subject: 'alice', untilMs: 70, allowed: true }

for (const [path, expected] of Object.entries({
  '/knowledge': 'kb',
  '/knowledge/documents/x/raw': 'kb',
  '/chat': 'web',
  '/knowledgebase': 'web',
  '/knowledge//a': 'reject',
  '/knowledge/../chat': 'reject',
  '/knowledge%2Fdocuments': 'reject',
  '/knowledge?query=1': 'reject',
}))
  test('Route canonical path ' + path, () => assert.equal(destination(path), expected))

const origin = 'https://kb.example.org'
test('Configured origins are operator-approved', () => {
  for (const value of [origin, 'https://192.0.2.8']) assert.equal(approvedOrigin(value, [value]), value)
  for (const value of [
    'http://kb.example.org',
    origin + '/',
    origin + '?q=x',
    'https://other.example.org',
    'https://user@kb.example.org',
    'invalid',
  ])
    assert.throws(() => approvedOrigin(value, [origin]))
})
test('Allowed evidence contains only explicit model fields', () => {
  const hit = {
    excerpt: 'An allowed quote',
    title: 'Notice',
    privatePath: 'private',
    source: { ...ref, chunk: 'c', quote: 'allowed', page: 3, internal: 'private' },
  }
  const expected = {
    excerpt: hit.excerpt,
    title: hit.title,
    source: { ...ref, chunk: 'c', quote: 'allowed', page: 3 },
  }
  assert.deepEqual(project(call, hit, grant, 69), expected)
  assert.equal(project(call, hit, grant, 70), undefined)
  assert.equal(project(call, { ...hit, excerpt: 'unrelated' }, grant, 1), undefined)
})
for (const key of ['subject', 'tenant', 'base', 'document', 'revision'] as const)
  test('Refuse mismatched ' + key, () =>
    assert.equal(visible(call, ref, { ...grant, [key]: 'different' }, 1), false),
  )
test('Missing, revoked, expired or cancelled access fails closed', () => {
  assert.equal(visible(call, ref, undefined, 1), false)
  assert.equal(visible(call, ref, { ...grant, allowed: false }, 1), false)
  for (const change of [{ expiresMs: 5 }, { deadlineMs: 5 }, { signal: AbortSignal.abort() }])
    assert.equal(visible({ ...call, ...change }, ref, grant, 5), false)
})
test('Access denial prevents opening even a cached stream', async () => {
  let opened = false
  const read = authorizedBytes(
    call,
    ref,
    {
      async requireCurrentRead() {
        throw new Error('denied')
      },
    },
    async function* () {
      opened = true
      yield new Uint8Array([1])
    },
  )
  await assert.rejects(read.next(), /denied/)
  assert.equal(opened, false)
})
test('Revocation cuts off remaining blocks and closes the source', async () => {
  let denied = false,
    closed = false
  const read = authorizedBytes(
    call,
    ref,
    {
      async requireCurrentRead() {
        if (denied) throw new Error('revoked')
      },
    },
    async function* () {
      try {
        yield new Uint8Array([1])
        yield new Uint8Array([2])
      } finally {
        closed = true
      }
    },
  )
  assert.deepEqual((await read.next()).value, new Uint8Array([1]))
  denied = true
  await assert.rejects(read.next(), /revoked/)
  assert.equal(closed, true)
})
const entry = { ...ref, id: 'old', bytes: 5, pins: 0, inserted: 1, recoverable: true }
const newer = { ...entry, id: 'new', inserted: 2 }
test('FIFO uses insertion order and one tenant and base', () => {
  const entries = [newer, { ...entry, base: 'other' }, entry, { ...entry, tenant: 'other' }]
  assert.deepEqual(evictionPlan(entries, ref, 1, 10), ['old'])
  assert.deepEqual(evictionPlan(entries, ref, 7, 10), ['old', 'new'])
  assert.equal(entries[0]?.id, 'new')
})
test('Pinning protects streams and managed copies', () => {
  for (const change of [{ pins: 1 }, { recoverable: false }]) {
    const items = [{ ...entry, ...change }, newer]
    assert.deepEqual(evictionPlan(items, ref, 2, 10), ['new'])
    assert.equal(evictionPlan(items, ref, 6, 10), undefined)
  }
})
test('Invalid or oversized cache plans cause no deletions', () => {
  for (const bytes of [-1, 11, NaN, Infinity, 0.5])
    assert.equal(evictionPlan([entry], ref, bytes, 10), undefined)
  assert.equal(evictionPlan([entry, entry], ref, 1, 10), undefined)
  assert.deepEqual(evictionPlan([entry], ref, 5, 10), [])
})
