import assert from 'node:assert/strict'
import { writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { IndexClient } from '../../lib/bridge.js'
import { start } from '../server.mjs'
import { startForeground } from '../foreground.mjs'
import { localOrigin } from '../inference/http.mjs'
import { fixture, post, until } from '../inference/test/harness.mjs'
import { certificate } from './certificate.mjs'

async function researchFixture(t, slots = 1) {
  const app = await fixture(t, { limits: { queueTimeoutMs: 150, heartbeatTimeoutMs: 2000, backgroundSlots: slots } })
  const tls = certificate(app.folder)
  const publicOrigin = 'https://research.example.org'
  const home = join(app.folder, 'index')
  process.env.DSH_KNOWLEDGE_TLS_CA = tls.caFile
  process.env.DSH_KNOWLEDGE_TLS_CERT = tls.certFile
  process.env.DSH_KNOWLEDGE_TLS_KEY = tls.keyFile
  process.env.DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS = '1'
  process.env.DSH_KNOWLEDGE_PLANNER_SLOTS = String(slots)
  const server = await start({
    home, port: 0, publicOrigin, bridge: { ...tls, port: 0 },
    knowledge: { authMode: 'local' },
    planner: { model: 'large', tokenFile: app.client.file, origin: app.address },
  })
  delete process.env.DSH_KNOWLEDGE_REQUIRE_READER
  app.runtime.push(server)
  const { service } = server
  const base = await service.createBase({ name: 'Records' })
  await service.addTextDocument({ baseId: base.id, title: 'Policy', content: 'needle invoice policy' })
  await service.waitForIdle()
  const provider = 'test-only-foreground-provider-secret'
  const file = join(app.folder, 'chat.key')
  await writeFile(file, provider)
  const chat = await startForeground({
    port: 0, userKey: 'third-reader', routerOrigin: app.address, timeoutMs: 650,
    providerSecret: { file }, routerSecret: app.client,
    models: { chat: { name: 'Chat', model: 'large', revision: 'v1', contextWindow: 32768, maxTokens: 2048 } },
  })
  app.runtime.push(chat)
  const gate = join(app.folder, 'planner.pause')
  app.firstConfig.profiles.large.slots = slots
  app.firstConfig.profiles.large.kvTokens *= slots
  app.firstConfig.profiles.large.args.push(gate)
  await app.register(app.firstConfig)
  await app.waitReady('first')
  const client = new IndexClient('tls://127.0.0.1:' + server.bridgePort, publicOrigin)
  app.runtime.push({ close: () => client.dispose() })
  const ready = new Set()
  const progress = []
  const deadline = AbortSignal.timeout(12000)

  async function investigate(id, signal = deadline) {
    await client.watch(id, 'turn-' + id, undefined, () => {})
    return client.execute({ question: 'What is the invoice policy?' }, id, signal, async () => true, undefined,
      (preview, item) => {
        if (preview === 'Planning the search…') ready.add(id)
        if (item?.kind === 'search') progress.push(id)
      })
  }

  await writeFile(gate, '')
  return { app, chat, provider, service, gate, investigate, ready, progress }
}

test('two readers share one worker with chat and can stop a third investigation independently', { timeout: 20000 }, async t => {
  const { app, chat, provider, gate, investigate, ready, progress } = await researchFixture(t)
  const stop = new AbortController()
  const first = investigate('one')
  const done = Promise.all([first, investigate('two')])
  void done.catch(() => {})
  await Promise.race([
    done.then(() => assert.fail('Research ended before dispatch')),
    until(async () => ready.size >= 1 && (await app.status()).backgroundActive === 1),
  ])
  const cancelled = assert.rejects(investigate('three', stop.signal), /abort|stop|cancel/i)
  void cancelled.catch(() => {})
  try {
    await delay(50)
    stop.abort()
    await cancelled
    const question = post(localOrigin(chat.server) + '/v1/chat/completions', provider, {
      model: 'chat', stream: true, messages: [{ role: 'user', content: 'hold' }],
    })
    await until(async () => (await app.status()).queued === 1)
    await delay(350)
    await rm(gate)
    const response = await question
    assert.equal(response.status, 200)
    assert.ok(Number(response.headers.get('x-inference-queue-ms')) > 150)
    assert.match(await response.text(), /\[DONE\]/)
    for (const report of await done) {
      assert.equal(report.status, 'complete', JSON.stringify(report.gaps))
      assert.equal(report.usageRecorded, true)
      assert.equal(report.findings[0]?.quote, 'needle invoice policy')
    }
    assert.deepEqual(progress.sort(), ['one', 'two'])
    const { metrics, queued, active } = await app.status()
    assert.deepEqual([metrics.completed, metrics.failed, queued, active], [5, 0, 0, 0])
  } finally {
    await rm(gate, { force: true })
  }
})

test('16 concurrent readers share a multi-slot engine cleanly', { timeout: 20000 }, async t => {
  const { app, gate, investigate } = await researchFixture(t, 16)
  const jobs = Array.from({ length: 16 }, (_, i) => investigate('session-' + i))
  const done = Promise.all(jobs)
  void done.catch(() => {})
  try {
    await until(async () => (await app.status()).backgroundActive === jobs.length, 8000)
    await rm(gate)
    const reports = await done
    assert.ok(reports.every(report => report.status === 'complete' && report.usageRecorded))
    const { metrics } = await app.status()
    assert.equal(metrics.completed, 32)
    assert.equal(metrics.failed, 0)
  } finally {
    await rm(gate, { force: true })
  }
})
