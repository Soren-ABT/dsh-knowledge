import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { testHome } from './test-home.mjs'
import { start } from '../server.mjs'

async function loadJsdom() {
  try {
    return await import('jsdom')
  } catch {
    const pnpmDir = resolve(fileURLToPath(new URL('../../../dsh/node_modules/.pnpm', import.meta.url)))
    const entry = existsSync(pnpmDir) ? readdirSync(pnpmDir).find((name) => name.startsWith('jsdom@')) : undefined
    if (!entry) throw new Error('jsdom is unavailable for portal rendering test')
    return import(pathToFileURL(join(pnpmDir, entry, 'node_modules/jsdom/lib/api.js')).href)
  }
}

async function waitFor(fn, { timeout = 3000, interval = 25 } = {}) {
  const end = Date.now() + timeout
  let lastError
  while (Date.now() < end) {
    try {
      return await fn()
    } catch (error) {
      lastError = error
      await new Promise((r) => setTimeout(r, interval))
    }
  }
  throw lastError
}

test('Standalone portal renders a live Knowledge library, AGPL-3.0 §13 source footer, and hides infrastructure for a guest', async (t) => {
  const { JSDOM, VirtualConsole } = await loadJsdom()
  const { home, defer } = await testHome(t, 'portal-fixture-')
  const customSource = 'https://git.corp.example/internal/dsh-knowledge'
  const service = await start({ home, port: 0, sourceUrl: customSource, knowledge: { authMode: 'none' } })
  defer(service.close)
  const base = await service.service.createBase({ name: 'Aster commissioning' })
  const doc = await service.service.addFileDocument({
    fileName: 'Handover.md',
    baseId: base.id,
    contentBase64: Buffer.from('Handover record').toString('base64'),
  })
  await service.service.waitForIdle()
  const [html, js] = await Promise.all(
    ['/knowledge/', '/knowledge/portal.js'].map((path) =>
      fetch(service.origin + path).then((r) => r.text()),
    ),
  )
  // Static HTML includes AGPL-3.0 §13 Corresponding Source footer link.
  assert.match(html, /agpl-source-footer/)
  assert.match(html, /Corresponding Source/)
  assert.ok(html.includes(customSource))

  const errors = []
  const virtualConsole = new VirtualConsole().on('jsdomError', (error) => errors.push(error.message))
  const { window } = new JSDOM(html, {
    url: service.origin + '/knowledge/',
    runScripts: 'outside-only',
    pretendToBeVisual: true,
    virtualConsole,
  })
  defer(() => window.close())
  Object.assign(window, {
    fetch: (url, opts) => fetch(new URL(url, service.origin), opts),
    AbortController,
    AbortSignal,
    TextEncoder,
    TextDecoder,
  })
  window.HTMLDialogElement.prototype.showModal = function () {
    this.open = true
  }
  window.HTMLDialogElement.prototype.close = function () {
    this.open = false
    this.dispatchEvent(new window.Event('close'))
  }
  window.HTMLElement.prototype.scrollIntoView = () => {}
  window.eval(js)

  await waitFor(
    () => assert.match(window.document.body.textContent, /Aster commissioning/, JSON.stringify(errors)),
    { timeout: 3000 },
  )
  // Select the base card in upstream v0.6.2's KnowledgePanel to display its document list.
  const baseButton = [...window.document.querySelectorAll('button, [role="button"]')]
    .find((el) => el.textContent?.includes('Aster commissioning'))
  assert.ok(baseButton, 'Expected Aster commissioning base selector')
  baseButton.click()
  await waitFor(
    () => assert.match(window.document.body.textContent, /Handover/, JSON.stringify(errors)),
    { timeout: 3000 },
  )
  assert.doesNotMatch(window.document.body.textContent, /Infrastructure/)
  assert.equal((await fetch(service.origin + '/knowledge/infrastructure')).status, 403)

  // Always-visible AGPL-3.0 §13 footer link rendered by portal.jsx with configured sourceUrl.
  const footerLink = window.document.querySelector('footer.agpl-source-footer a')
  assert.ok(footerLink, 'Expected prominent AGPL-3.0 footer link')
  assert.equal(footerLink.getAttribute('href'), customSource)
  assert.match(footerLink.textContent, /Corresponding Source/)

  const anchor = window.document.createElement('a')
  anchor.href = `${service.origin}/knowledge/documents/${encodeURIComponent(doc.id)}/raw`
  anchor.textContent = 'Handover'
  window.document.body.append(anchor)
  anchor.click()
  const reader = window.document.querySelector('dialog.knowledge-reader')
  assert.ok(reader.open, JSON.stringify([anchor.href, errors]))
  await waitFor(() => assert.match(reader.textContent, /Handover record/), { timeout: 2000 })
  reader.querySelectorAll('header button')[1].click()
  await waitFor(() =>
    assert.equal(reader.querySelectorAll('header button')[1].getAttribute('aria-pressed'), 'true'),
  )
  reader.close()
  assert.deepEqual(errors, [])
})
