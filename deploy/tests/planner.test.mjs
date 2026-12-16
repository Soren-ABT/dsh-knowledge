import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planner } from '../planner.mjs'
import { fixture } from '../inference/test/harness.mjs'

test('KB planning runs on the same local worker pool as interactive chat', async (t) => {
  const app = await fixture(t)
  await app.register(app.firstConfig)
  await app.waitReady('first')
  const service = planner({ origin: app.address, model: 'large', tokenFile: app.client.file })
  const events = await Array.fromAsync(
    service.stream({
      model: 'large',
      provider: 'private-router',
      signal: AbortSignal.timeout(4000),
      maxTokens: 120,
      system: 'Plan the next search',
      messages: [{ role: 'user', content: [{ text: 'Aster' }] }],
      tools: [
        { name: 'lookup_plan', description: 'Plan', parameters: { type: 'object', properties: {} } },
      ],
    }),
  )
  assert.equal(events[0].block.name, 'lookup_plan')
  assert.equal(events[1].reason.kind, 'tool-calls')
  const chat = await app.request('user')
  assert.match(await chat.text(), /large-v1/)
})
