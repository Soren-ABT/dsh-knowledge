import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { weightStore } from '../weights.mjs'

test('C1: weightStore isolates peer aborts, honors waiter abort signals, and serializes 3+ concurrent workers', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'weights-conc-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const payload = Buffer.from('verified-model-weights-payload')
  const sha256 = createHash('sha256').update(payload).digest('hex')
  const asset = { sha256, bytes: payload.byteLength, url: 'https://weights.invalid/model.bin' }

  const originalFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = originalFetch })

  let fetchCount = 0
  let inFlight = 0
  let maxConcurrent = 0
  let releaseFirst
  const firstEntered = new Promise((resolve) => { releaseFirst = resolve })

  globalThis.fetch = async (_url, init) => {
    fetchCount += 1
    inFlight += 1
    maxConcurrent = Math.max(maxConcurrent, inFlight)
    const attempt = fetchCount
    try {
      if (attempt === 1) {
        releaseFirst()
        await new Promise((_resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
        })
      }
      await new Promise((resolve) => setTimeout(resolve, 25))
      return new Response(payload, { status: 200 })
    } finally {
      inFlight -= 1
    }
  }

  const stage = weightStore(dir)

  // Worker A starts download; Workers B, C, and D wait on the same sha256.
  const ctrlA = new AbortController()
  const ctrlB = new AbortController()
  const ctrlC = new AbortController()
  const ctrlD = new AbortController()

  const pA = stage(asset, ctrlA.signal)
  await firstEntered
  const pB = stage(asset, ctrlB.signal)
  const pC = stage(asset, ctrlC.signal)
  const pD = stage(asset, ctrlD.signal)

  // Worker D cancels while Worker A is still downloading — must reject immediately without waiting for A.
  ctrlD.abort(new Error('worker-d-canceled'))
  await assert.rejects(pD, /worker-d-canceled/)

  // Worker A aborts — Workers B and C must NOT fail with A's AbortError, and must serialize cleanly.
  ctrlA.abort(new Error('worker-a-yielded'))
  await assert.rejects(pA, /worker-a-yielded/)

  const [pathB, pathC] = await Promise.all([pB, pC])
  assert.equal(pathB, join(dir, 'models', sha256))
  assert.equal(pathC, join(dir, 'models', sha256))
  // Only one active stage() at a time (no concurrent race between B and C) and at most 2 downloads total (A aborted + B succeeded, C verified installed file).
  assert.equal(maxConcurrent, 1)
  assert.equal(fetchCount, 2)
})
