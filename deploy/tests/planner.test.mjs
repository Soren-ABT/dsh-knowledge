import { test } from 'node:test'
import assert from 'node:assert/strict'
import { planner, readAction } from '../planner.mjs'
import { fixture } from '../inference/test/harness.mjs'

test('streaming exposes counts and one complete tool action, never private model text', async () => {
  const frames = [
    { delta: { reasoning_content: 'internal' } },
    { delta: { tool_calls: [{ index: 0, function: { name: 'lookup', arguments: '{"q":' } }] } },
    { delta: { tool_calls: [{ index: 0, function: { arguments: '"café"}' } }] }, finish_reason: 'tool_calls' },
  ].map(choice => 'data: ' + JSON.stringify({ choices: [choice] }) + '\r\n\r\n')
  const bytes = Buffer.from(frames.join('') + 'data: [DONE]\n\n')
  const counts = []
  const result = await readAction(Array.from(bytes, b => Buffer.from([b])), n => counts.push(n))
  assert.deepEqual(counts, [8, 13, 20])
  assert.deepEqual(result.choices[0].message.tool_calls[0].function, { name: 'lookup', arguments: '{"q":"café"}' })
  assert.ok(!JSON.stringify(result).includes('internal'))
  const counters = 'data: {"choices":[],"usage":{"prompt_tokens":130,"completion_tokens":22}}\n\n'
  const input = [Buffer.from(frames.join('') + counters + 'data: [DONE]\n\n')]
  input.headers = { 'x-inference-queue-ms': '42' }
  const metered = await readAction(input, () => {})
  assert.deepEqual(metered.usage, { prompt_tokens: 130, completion_tokens: 22 })
  assert.equal(metered.queueMs, 42)
  await assert.rejects(readAction([Buffer.from(frames.join(''))], () => {}), /Incomplete/)
  await assert.rejects(readAction([Buffer.from(frames.join('').replace('"index":0', '"index":1'))], () => {}), /Expected one/)
  const batch = Buffer.from(frames.join('').replace('"index":0', '"index":1') + counters + 'data: [DONE]\n\n')
  await assert.rejects(readAction([batch], () => {}), {
    code: 'INVALID_PLANNER_ACTION', reason: 'multiple calls', usage: { prompt_tokens: 130, completion_tokens: 22 },
  })
})

test('KB planning runs on the same local worker pool as interactive chat', async (t) => {
  const app = await fixture(t)
  await app.register(app.firstConfig)
  await app.waitReady('first')
  const service = planner({ origin: app.address, model: 'large', tokenFile: app.client.file })
  const usage = []
  const events = await Array.fromAsync(
    service.stream({
      onUsage: counters => usage.push(counters),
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
  assert.equal(usage[0].queued, true)
  assert.deepEqual(usage.at(-1), { inputTokens: 10, outputTokens: 2 })
  const chat = await app.request('user')
  assert.match(await chat.text(), /large-v1/)
})
