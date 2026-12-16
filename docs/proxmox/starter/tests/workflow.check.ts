import { test } from 'node:test'
import assert from 'node:assert/strict'
import { syncPage } from '../src/workflow.ts'
import type { SourceAdapter, IndexWriter } from '../src/ports.ts'

function scenario(interrupt?: string) {
  const calls: string[] = []
  const abort = new AbortController()
  const ref = { tenant: 't', base: 'b', document: 'd', revision: 'v2' }
  const record = (s: string) => {
    calls.push(s)
    if (s === interrupt) throw new Error('interrupted')
  }
  const source: SourceAdapter = {
    async changes(cursor) {
      record('page ' + cursor)
      return {
        next: 'next',
        items: [
          { source: { ...ref, document: 'old' }, action: 'withdraw' },
          { source: ref, action: 'upsert' },
        ],
      }
    },
    async capture() {
      record('capture')
      return (async function* () {
        yield new Uint8Array([1])
      })()
    },
    async refreshGrants() {
      record('permission')
    },
  }
  const writer: IndexWriter = {
    async withdraw(r) {
      record('withdraw ' + r.document)
    },
    async publish(r, stage) {
      record('publish ' + stage + ' ' + r.revision)
    },
    async checkpoint(old, next) {
      record('commit ' + old + ' ' + next)
    },
  }
  const run = () =>
    syncPage(
      source,
      writer,
      'first',
      async (_r, stream) => {
        for await (const block of stream) assert.equal(block.length, 1)
        record('stage')
        if (interrupt === 'abort') abort.abort()
        return 'verified'
      },
      abort.signal,
    )
  return { calls, run }
}
test('Sync publishes once after staging and rechecking grants, then commits cursor', async () => {
  const { calls, run } = scenario()
  await run()
  assert.deepEqual(calls, [
    'page first',
    'withdraw old',
    'capture',
    'stage',
    'permission',
    'publish verified v2',
    'commit first next',
  ])
})
for (const point of ['withdraw old', 'capture', 'stage', 'permission', 'publish verified v2', 'abort'])
  test('Keep old sync cursor on interruption at ' + point, async () => {
    const { calls, run } = scenario(point)
    await assert.rejects(run(), /interrupted|aborted/i)
    assert.ok(!calls.some((s) => s.startsWith('commit')))
    if (!point.startsWith('publish')) assert.ok(!calls.some((s) => s.startsWith('publish')))
  })
