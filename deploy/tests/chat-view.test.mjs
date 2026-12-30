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
