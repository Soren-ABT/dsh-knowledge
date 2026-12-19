import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareUpgrade, retire, updateSettings, type SettingsStore } from '../src/operations.ts'
import { openPanel } from '../src/panel.ts'
import type { Engine, Installer } from '../src/ports.ts'

const signal = new AbortController().signal
const call = {
  signal,
  trace: 'trace',
  deadlineMs: 100,
  tenant: 'a',
  subject: 'reader',
  session: 'session',
  expiresMs: 95,
}
const next = { kb: 'https://kb.example.org', router: 'https://router.example.org', allowFallback: false }
const trust = { kb: [next.kb], router: [next.router] }
for (const failure of ['none', 'denied', 'incompatible', 'revoked', 'conflict']) {
  test('Settings transaction: ' + failure, async () => {
    let authorized = 0,
      saved = false,
      probes = 0
    const store: SettingsStore = {
      async authorizeAdmin() {
        authorized++
        if (failure === 'denied' || (failure === 'revoked' && authorized === 2))
          throw new Error('denied')
      },
      async compatible() {
        probes++
        return failure !== 'incompatible'
      },
      async compareAndSet(_call, version, draft) {
        assert.equal(version, 'before')
        assert.deepEqual(draft, next)
        saved = failure !== 'conflict'
        return saved
      },
    }
    const action = updateSettings(store, call, 'before', next, trust)
    if (failure === 'none') await action
    else await assert.rejects(action, /denied|Incompatible|Settings changed/)
    assert.equal(saved, failure === 'none')
    if (failure === 'denied') assert.equal(probes, 0)
  })
}
test('Insufficient storage stops upgrade before staging or activation', async () => {
  let staged = false
  const installer: Installer = {
    async inspect() {
      return { blockers: [], bytesNeeded: 100n }
    },
    async stage(digest) {
      staged = true
      return digest
    },
    async activate() {
      assert.fail()
    },
    async restore() {
      assert.fail()
    },
  }
  const input = { manifest: {}, digest: 'fixture' }
  await assert.rejects(prepareUpgrade(installer, input, 99n, signal), /prerequisites/)
  assert.equal(staged, false)
  assert.equal(await prepareUpgrade(installer, input, 100n, signal), 'fixture')
})
for (const timeout of [true, false])
  test('Worker drain with timeout=' + timeout, async () => {
    const events: string[] = []
    const registry = {
      async drain() {
        events.push('drain')
      },
      async waitForIdle() {
        events.push('wait')
        if (timeout) throw new Error('busy')
      },
      async remove() {
        events.push('remove')
      },
    }
    const engine: Engine = {
      async probe() {
        throw new Error('unexpected')
      },
      async *generate() {
        throw new Error('unexpected')
      },
      async stopAccepting() {
        events.push('local')
      },
      async stop() {
        events.push('stop')
      },
    }
    const action = retire(engine, registry, signal)
    if (timeout) await assert.rejects(action, /busy/)
    else await action
    assert.deepEqual(
      events,
      timeout ? ['drain', 'local', 'wait'] : ['drain', 'local', 'wait', 'stop', 'remove'],
    )
  })
for (const surface of ['standalone', 'harness'] as const)
  test('Session cleanup for ' + surface, () => {
    const events: string[] = []
    const close = openPanel({
      surface,
      session: 's',
      mount({ basePath, signal }) {
        assert.equal(basePath, '/knowledge')
        signal.addEventListener('abort', () => events.push('abort'))
        return () => events.push('unmount')
      },
      disposeReaderState() {
        events.push('clear')
      },
    })
    close()
    close()
    assert.deepEqual(events, ['abort', 'unmount', 'clear'])
  })
