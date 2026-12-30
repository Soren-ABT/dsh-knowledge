#!/usr/bin/env node
// Production React in jsdom, with a deterministic in-process Knowledge API.
// Compare sources with: node --expose-gc scripts/benchmark-panel.mjs <root> 3000 --observe
// Measure idle/hidden model requests separately with --poll (can be combined with --bundle).
// Verify an existing client build with: node --expose-gc scripts/benchmark-panel.mjs --bundle
// Run under Node --expose-gc for the optional live-heap observation. DOM and
// request counts are the gates. Timings include jsdom work, never browser layout.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const args = process.argv.slice(2).filter(arg => !arg.startsWith('--'))
const root = resolve(args[0] ?? fileURLToPath(new URL('../', import.meta.url)))
const count = Number(args[1] ?? 3000)
const bundle = process.argv.includes('--bundle')
const pollOnly = process.argv.includes('--poll')
const observe = process.argv.includes('--observe')
let statusCalls = 0
const mode = process.env.NODE_ENV === 'development' ? 'development' : 'production'
assert(Number.isSafeInteger(count) && count > 100 && count <= 100000)
const sdk = resolve(process.env.DSH_SDK_DIR || join(root, '../dsh'))
const { JSDOM } = createRequire(join(sdk, 'package.json'))('jsdom')
const clientCode = bundle ? await readFile(join(root, 'lib/client.js'), 'utf8') : null
const subject = bundle ? `
    import * as React from 'react'
    import * as jsx from 'react/jsx-runtime'
    import * as ReactDOM from 'react-dom'
    import * as client from 'react-dom/client'
    const modules = { react: React, 'react/jsx-runtime': jsx, 'react-dom': ReactDOM, 'react-dom/client': client }
    let overlay
    window.__ModuleLoader__ = { load({id, factory}) {
      if (id !== 'dsh-knowledge') throw new Error('unexpected client id: ' + id)
      const services = {
        slots: { inject: (_, run) => run(), register: (slot, component) => {
          if (slot.name === 'shell.overlay') overlay = { component, ...slot.inject() }
        } },
        locale: { register: () => () => {}, bind: () => key => key },
      }
      factory(name => modules[name]).apply({ get: name => services[name], effect: run => run() })
    } }
    window.loadClient()
    const { component: KnowledgePanel, store } = overlay
  ` : `
    import { KnowledgePanel } from './src/ui/client/KnowledgeSection'
    import { createKnowledgePanelStore } from './src/ui/client/panel-store'
    const store = createKnowledgePanelStore()
  `
const compiled = await build({
  stdin: { loader: 'tsx', resolveDir: root, contents: `
    import { createRoot } from 'react-dom/client'
    import { flushSync } from 'react-dom'
    ${subject}
    store.toggle()
    const root = createRoot(document.getElementById('root'))
    flushSync(() => root.render(<KnowledgePanel store={store} api={window.api} t={key => key} />))
    window.unmount = () => root.unmount()
  ` },
  nodePaths: [join(sdk, 'packages/client/ui-react/node_modules')], bundle: true, write: false,
  jsx: 'automatic', platform: 'browser', define: { 'process.env.NODE_ENV': JSON.stringify(mode) },
})
const win = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', {
  runScripts: 'outside-only', url: 'http://localhost/', pretendToBeVisual: true,
}).window
const doc = win.document
const totals = { documentCount: count, storedDocCount: count, charCount: 400000, tokenCount: 100000, chunkCount: 1000 }
const rows = Array.from({ length: count }, (_, i) => ({
  ...totals, id: 'doc-' + i, baseId: 'b', title: 'Manual ' + i, sourceType: 'text',
  status: 'completed', createdAt: 1, updatedAt: 1,
}))
const calls = { text: 0, chunks: 0, returnedChunks: 0 }
win.api = {
  listBases: async () => [{ id: 'b', name: 'Library', updatedAt: 1, ...totals }],
  getConfig: async () => pollOnly ? { embeddingProvider: 'local', embeddingModel: 'mock' } : { embeddingProvider: 'none' },
  getLocalModelStatus: async () => {
    statusCalls++
    return { model: 'mock', status: 'ready', progress: 100, runtimeState: 'loaded', message: '' }
  },
  listGroups: async () => [], listLocalModels: async () => [],
  getKnowledgeToggle: async () => ({ enabled: true, enabledBaseIds: null }),
  stats: async () => totals, listDocuments: async () => rows, getIndexingStatus: async () => [],
  getDocument: async () => { calls.text++; return { ...rows.at(-1), rawText: 'Document body' } },
  listChunks: async (_id, limit, offset = 0) => {
    calls.chunks++
    calls.returnedChunks += limit
    return Array.from({ length: limit }, (_, i) => ({ id: 'chunk-' + (offset + i), index: offset + i, text: 'x'.repeat(800) }))
  },
}
const waitFor = async predicate => {
  const until = performance.now() + 30_000
  while (!predicate()) {
    if (performance.now() > until) throw new Error('panel benchmark timed out')
    await delay(5)
  }
}
const checkbox = id => doc.querySelector('main [role=checkbox][aria-label="Manual ' + id + '"]')
const elapsed = start => Math.round(performance.now() - start)
try {
  if (clientCode) win.loadClient = () => win.eval(clientCode)
  win.eval(compiled.outputFiles[0].text)
  await waitFor(() => doc.querySelector('.kb-card'))
  global.gc?.()
  const before = process.memoryUsage().heapUsed
  const start = performance.now()
  doc.querySelector('.kb-card').click()
  await waitFor(() => checkbox(0))
  const initialMs = elapsed(start)
  if (pollOnly) {
    await waitFor(() => statusCalls > 0)
    const visibleMs = 3400
    const hiddenMs = 2000
    await delay(visibleMs)
    const visible = statusCalls
    Object.defineProperty(doc, 'hidden', { configurable: true, value: true })
    doc.dispatchEvent(new win.Event('visibilitychange'))
    await delay(hiddenMs)
    const hidden = statusCalls - visible
    console.log(JSON.stringify({ bundle, mode, count, visibleMs, visible, hiddenMs, hidden }))
    if (!observe) {
      assert.equal(visible, 1)
      assert.equal(hidden, 0)
    }
  } else {
    await measureNavigation(start, initialMs, before)
  }
} finally {
  win.unmount?.()
  win.close()
}

async function measureNavigation(start, initialMs, before) {
  let navigationClicks = 0
  const last = doc.querySelector('button[aria-label="pageLast"]')
  if (last) {
    last.click()
    navigationClicks++
  } else {
    // For comparison with revisions that progressively mount every previous row.
    for (let i = 100; i < count; i += 100) {
      const more = [...doc.querySelectorAll('main button')].find(item => item.textContent.includes('loadMore'))
      assert.ok(more, 'missing navigation control')
      more.click()
      navigationClicks++
      await waitFor(() => checkbox(i))
    }
  }
  await waitFor(() => checkbox(count - 1))
  const lastMs = elapsed(start)
  const mountedRows = doc.querySelectorAll('main [role=checkbox]').length - 1
  const elements = doc.querySelectorAll('main *').length
  global.gc?.()
  const heapMiB = global.gc ? Number(((process.memoryUsage().heapUsed - before) / 1048576).toFixed(2)) : undefined
  checkbox(count - 1).parentElement.click()
  await waitFor(() => doc.querySelector('main pre')?.textContent === 'Document body')
  const preview = { ...calls }
  const chunksButton = [...doc.querySelectorAll('main button')].find(item => item.textContent.startsWith('chunks ('))
  assert.ok(chunksButton)
  chunksButton.click()
  await waitFor(() => doc.querySelector('main [aria-label="chunkExpand"]'))
  const chunkRows = doc.querySelectorAll('main [aria-label="chunkExpand"]').length
  console.log(JSON.stringify({ bundle, mode, count, initialMs, lastMs, navigationClicks, mountedRows, elements, heapMiB, preview, chunkRows, calls }))
  if (!observe) {
    assert.equal(mountedRows, count % 100 || 100)
    assert.ok(elements < 2600, 'unexpected element growth')
    assert.equal(navigationClicks, 1)
    assert.equal(preview.chunks, 0)
    assert.equal(preview.text, 1)
    assert.equal(calls.chunks, 1)
    assert.equal(calls.returnedChunks, 100)
    assert.equal(chunkRows, 100)
  }
}
