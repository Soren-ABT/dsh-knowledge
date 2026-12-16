import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { JSDOM, VirtualConsole } from 'jsdom'
import { start } from '../server.mjs'

test('Standalone portal renders a live Knowledge library and hides infrastructure for a guest', async (t) => {
  const home = await mkdtemp(join(tmpdir(), 'portal-fixture-'))
  t.after(() => rm(home, { force: true, recursive: true, maxRetries: 4 }))
  const service = await start({ home, port: 0, knowledge: { authMode: 'none' } })
  t.after(service.close)
  const base = await service.service.createBase({ name: 'Aster commissioning' })
  await service.service.addTextDocument({
    title: 'Handover',
    baseId: base.id,
    content: 'Handover record',
  })
  const [html, js] = await Promise.all(
    ['/knowledge/', '/knowledge/portal.js'].map((path) =>
      fetch(service.origin + path).then((r) => r.text()),
    ),
  )
  const errors = []
  const console = new VirtualConsole().on('jsdomError', (error) => errors.push(error.message))
  const { window } = new JSDOM(html, {
    url: service.origin + '/knowledge/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole: console,
  })
  t.after(() => window.close())
  Object.assign(window, {
    fetch: (url, opts) => fetch(new URL(url, service.origin), opts),
    AbortController,
    AbortSignal,
    TextEncoder,
    TextDecoder,
  })
  window.eval(js)
  await t.waitFor(
    () => assert.match(window.document.body.textContent, /Handover/, JSON.stringify(errors)),
    { timeout: 3000 },
  )
  assert.match(window.document.body.textContent, /Aster commissioning/)
  assert.doesNotMatch(window.document.body.textContent, /Infrastructure/)
  assert.equal((await fetch(service.origin + '/knowledge/infrastructure')).status, 403)
  assert.deepEqual(errors, [])
})
