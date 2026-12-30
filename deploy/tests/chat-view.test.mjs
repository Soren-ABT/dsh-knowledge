import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

async function loadJsdom() {
  try {
    return await import('jsdom')
  } catch {
    const pnpmDir = resolve(fileURLToPath(new URL('../../../dsh/node_modules/.pnpm', import.meta.url)))
    const entry = existsSync(pnpmDir) ? readdirSync(pnpmDir).find((name) => name.startsWith('jsdom@')) : undefined
    if (!entry) throw new Error('jsdom is unavailable')
    return import(pathToFileURL(join(pnpmDir, entry, 'node_modules/jsdom/lib/api.js')).href)
  }
}

function extraReactNodePaths() {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  if (existsSync(join(root, 'node_modules/react')) && existsSync(join(root, 'node_modules/react-dom'))) return []
  const pnpmDir = resolve(root, '../dsh/node_modules/.pnpm')
  if (!existsSync(pnpmDir)) return []
  const entries = readdirSync(pnpmDir)
  const paths = []
  const reactDir = entries.find((name) => /^react@19\./.test(name)) ?? entries.find((name) => /^react@/.test(name))
  const reactDomDir = entries.find((name) => /^react-dom@19\./.test(name)) ?? entries.find((name) => /^react-dom@/.test(name))
  if (reactDir) paths.push(join(pnpmDir, reactDir, 'node_modules'))
  if (reactDomDir) paths.push(join(pnpmDir, reactDomDir, 'node_modules'))
  return paths
}

test('ChatView enforces rapid watch backoff floor, notifies session on 401, and deduplicates submitted requestIds', async (t) => {
  const { JSDOM } = await loadJsdom()
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const bundled = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { ChatView } from './src/ui/client/ChatView.ts'
        import { watchSession } from './src/ui/client/session-events.ts'
        window.__TEST_CHAT_VIEW__ = { React, createRoot, ChatView, watchSession }
      `,
      resolveDir: root,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    nodePaths: extraReactNodePaths(),
  })
  const { window } = new JSDOM('<!doctype html><div id="app"></div>', {
    url: 'https://kb.example/',
    runScripts: 'outside-only',
  })
  let rootApi
  t.after(() => {
    rootApi?.unmount()
    window.close()
  })

  const calls = []
  let watchStatus = 200
  const sessionEvents = []
  Object.assign(window, {
    AbortController,
    AbortSignal,
    fetch: async (url, opts) => {
      const body = opts?.body ? JSON.parse(opts.body) : undefined
      calls.push({ url, body, at: Date.now() })
      return {
        ok: watchStatus >= 200 && watchStatus < 300,
        status: watchStatus,
        headers: new Headers(),
      }
    },
  })
  if (!window.crypto?.randomUUID) {
    Object.defineProperty(window, 'crypto', { value: globalThis.crypto, configurable: true })
  }
  window.eval(bundled.outputFiles[0].text)
  const { React, createRoot, ChatView, watchSession } = window.__TEST_CHAT_VIEW__
  const stopWatch = watchSession((change) => sessionEvents.push(change))
  t.after(stopWatch)

  const mount = window.document.getElementById('app')
  rootApi = createRoot(mount)

  const renderState = (pendingSubmissions) => {
    const snapshot = { sessionId: 'sess-1', running: true, pendingSubmissions }
    rootApi.render(
      React.createElement(ChatView, {
        useSession: (select) => select(snapshot),
        useInput: (select) => select({ phase: 'idle' }),
      }),
    )
  }

  // Render twice with the same requestId: must deduplicate and send only once.
  renderState([{ requestId: 'req-1' }])
  await new Promise((r) => setTimeout(r, 80))
  renderState([{ requestId: 'req-1' }, { requestId: 'req-2' }])
  await new Promise((r) => setTimeout(r, 80))

  const submits = calls.filter((c) => c.body?.action === 'submit').map((c) => c.body.rpcId)
  assert.deepEqual(submits, ['req-1', 'req-2'])

  // Rapid 200 OK watch returns must NOT spin tightly (backoff floor >= 500ms means at most 1 watch in 160ms).
  const watchesSoFar = calls.filter((c) => c.body?.action === 'watch')
  assert.equal(watchesSoFar.length, 1, `expected rapid watch backoff floor, got ${watchesSoFar.length} calls`)

  // Next watch returning 401 must notify session listeners ('clear') and stop polling.
  watchStatus = 401
  await new Promise((r) => setTimeout(r, 650))
  assert.ok(sessionEvents.includes('clear'), '401 watch response must notify session listeners via checkSession')
  const countAfter401 = calls.filter((c) => c.body?.action === 'watch').length
  await new Promise((r) => setTimeout(r, 250))
  assert.equal(calls.filter((c) => c.body?.action === 'watch').length, countAfter401)
})

test('ChatView accepts 200 OK (not only 204) on /knowledge/auth/chat-reader and renews active session reader', async (t) => {
  const { JSDOM } = await loadJsdom()
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const bundled = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { ChatView } from './src/ui/client/ChatView.ts'
        window.__TEST_CHAT_VIEW_200__ = { React, createRoot, ChatView }
      `,
      resolveDir: root,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    nodePaths: extraReactNodePaths(),
  })
  const { window } = new JSDOM('<!doctype html><div id="app"></div>', {
    url: 'https://kb.example/',
    runScripts: 'outside-only',
  })
  let rootApi
  t.after(() => {
    rootApi?.unmount()
    window.close()
  })

  const requests = []
  Object.assign(window, {
    AbortController,
    AbortSignal,
    fetch: async (url, opts) => {
      requests.push({ url, headers: opts?.headers })
      if (url === '/knowledge/auth/chat-reader') {
        return { ok: true, status: 200, headers: new Headers() }
      }
      if (url === '/api/session/prompt/research-reader') {
        return { ok: true, status: 204, headers: new Headers() }
      }
      return { ok: false, status: 404, headers: new Headers() }
    },
  })
  if (!window.crypto?.randomUUID) {
    Object.defineProperty(window, 'crypto', { value: globalThis.crypto, configurable: true })
  }
  window.eval(bundled.outputFiles[0].text)
  const { React, createRoot, ChatView } = window.__TEST_CHAT_VIEW_200__

  const mount = window.document.getElementById('app')
  rootApi = createRoot(mount)

  const snapshot = { sessionId: 'sess-200', running: true, pendingSubmissions: [] }
  rootApi.render(
    React.createElement(ChatView, {
      chatReaders: true,
      useSession: (select) => select(snapshot),
      useInput: (select) => select({ phase: 'idle' }),
    }),
  )

  await new Promise((r) => setTimeout(r, 100))
  assert.ok(requests.some((r) => r.url === '/knowledge/auth/chat-reader'), 'expected chat-reader refresh')
  const renewal = requests.find((r) => r.url === '/api/session/prompt/research-reader')
  assert.ok(renewal, 'expected 200 OK chat-reader response to trigger research-reader renewal')
  assert.equal(renewal.headers['x-knowledge-session'], 'sess-200')
})

test('client index wires ChatView on conversation.input.dock, installReaderLayout for researchOnly, and external link for bridge-only mode', async (t) => {
  const { JSDOM } = await loadJsdom()
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const bundled = await build({
    stdin: {
      contents: `
        import React from 'react'
        import { createRoot } from 'react-dom/client'
        import { apply } from './src/ui/client/index.tsx'
        window.__TEST_CLIENT_ENTRY__ = { React, createRoot, apply }
      `,
      resolveDir: root,
      loader: 'tsx',
    },
    bundle: true,
    write: false,
    format: 'iife',
    platform: 'browser',
    jsx: 'automatic',
    nodePaths: extraReactNodePaths(),
  })

  async function runScenario(modeResponse, pageUrl = 'https://chat.example/') {
    const { window } = new JSDOM('<!doctype html><html><head></head><body><div id="app"></div></body></html>', {
      url: pageUrl,
      runScripts: 'outside-only',
    })
    const opened = []
    const cleanups = []
    const registrations = []
    Object.assign(window, {
      AbortController,
      AbortSignal,
      open: (...args) => { opened.push(args); return null },
      fetch: async (url) => {
        if (url === '/api/knowledge/research-mode') {
          if (modeResponse.status !== 200) return { ok: false, status: modeResponse.status, headers: new Headers() }
          return {
            ok: true,
            status: 200,
            headers: new Headers(),
            json: async () => modeResponse.body,
          }
        }
        return { ok: true, status: 200, headers: new Headers(), json: async () => ({ value: { canConfigure: false } }) }
      },
    })
    window.eval(bundled.outputFiles[0].text)
    const { React, createRoot, apply } = window.__TEST_CLIENT_ENTRY__
    const services = {
      slots: {
        inject: (_name, cb) => cb(),
        register: (options, component) => registrations.push({ options, component }),
      },
      locale: { register: () => () => {}, bind: () => (key) => key },
    }
    const ctx = {
      get: (name) => services[name],
      effect: (fn) => {
        const stop = fn()
        if (typeof stop === 'function') cleanups.push(stop)
      },
    }
    await apply(ctx)
    return {
      window,
      React,
      createRoot,
      registrations,
      opened,
      cleanupEffects: () => {
        for (const stop of cleanups.splice(0)) stop()
      },
      dispose: () => {
        for (const stop of cleanups.splice(0)) stop()
        window.close()
      },
    }
  }

  const hasReaderStyle = (doc) =>
    [...doc.head.querySelectorAll('style')].some((el) => el.textContent.includes('[data-composer-seat]'))

  // 1. Same-origin reader bridge with researchOnly: mounts ChatView on conversation.input.dock (order 90) and installs reader layout.
  const sameOrigin = await runScenario(
    { status: 200, body: { researchOnly: true, chatReaders: true, bridge: { publicOrigin: 'https://kb.example', chatReaders: true } } },
    'https://kb.example/',
  )
  t.after(() => sameOrigin.dispose())
  const dock = sameOrigin.registrations.find((r) => r.options.name === 'conversation.input.dock')
  assert.ok(dock, 'expected ChatView registered on conversation.input.dock')
  assert.equal(dock.options.id, 'knowledge-chat-view')
  assert.equal(dock.options.order, 90)
  assert.deepEqual({ ...dock.options.inject() }, { chatReaders: true })
  assert.ok(sameOrigin.registrations.some((r) => r.options.name === 'shell.overlay'))
  assert.ok(sameOrigin.registrations.some((r) => r.options.name === 'settings.section'))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(hasReaderStyle(sameOrigin.window.document), true, 'expected installReaderLayout style mounted for researchOnly')
  sameOrigin.cleanupEffects()
  assert.equal(hasReaderStyle(sameOrigin.window.document), false, 'expected reader layout style removed on dispose')

  // 2. Cross-origin / non-reader bridge: SidebarKnowledgeAction opens publicOrigin/knowledge/ and skips management overlays + ChatView.
  const bridgeOnly = await runScenario(
    { status: 200, body: { researchOnly: true, bridge: { publicOrigin: 'https://kb.example', chatReaders: false } } },
    'https://chat.example/',
  )
  let bridgeRoot
  t.after(() => {
    bridgeRoot?.unmount()
    bridgeOnly.dispose()
  })
  assert.equal(bridgeOnly.registrations.length, 1)
  const sidebar = bridgeOnly.registrations[0]
  assert.equal(sidebar.options.name, 'sidebar.footer.action')
  const sidebarProps = sidebar.options.inject()
  assert.equal(sidebarProps.publicOrigin, 'https://kb.example')
  assert.equal(hasReaderStyle(bridgeOnly.window.document), true, 'expected installReaderLayout(false) style mounted')
  bridgeRoot = bridgeOnly.createRoot(bridgeOnly.window.document.getElementById('app'))
  bridgeRoot.render(bridgeOnly.React.createElement(sidebar.component, { ...sidebarProps, wide: true }))
  await new Promise((r) => setTimeout(r, 30))
  bridgeOnly.window.document.querySelector('button.kb-sidebar-action').click()
  assert.deepEqual(bridgeOnly.opened, [['https://kb.example/knowledge/', '_blank', 'noopener,noreferrer']])

  // 3. 404 on /api/knowledge/research-mode falls back cleanly to combined mode.
  const fallback = await runScenario({ status: 404 }, 'https://local.example/')
  t.after(() => fallback.dispose())
  assert.ok(fallback.registrations.some((r) => r.options.name === 'shell.overlay'))
  assert.ok(fallback.registrations.some((r) => r.options.name === 'conversation.input.dock'))
  assert.ok(fallback.registrations.some((r) => r.options.name === 'settings.section'))
})
