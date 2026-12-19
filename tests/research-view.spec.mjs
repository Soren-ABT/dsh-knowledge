import { JSDOM } from 'jsdom'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { createElement } from 'react'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { ChatView } from '../src/ui/client/ChatView.ts'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { transform } from 'esbuild'
import { sessionChanged, watchWorkspace } from '../src/ui/client/session-events.ts'
import { activityFor } from '../src/tool-knowledge/research-activity.ts'

// The native Button is supplied by the running Harness.
const module = { exports: {} }
const require = createRequire(import.meta.url)
const component = await readFile('src/ui/client/ResearchConfirmation.tsx', 'utf8')
const { code } = await transform(component, { loader: 'tsx', jsx: 'automatic', format: 'cjs' })
new Function('module', 'require', code)(module, name =>
  name === '@deepseek-ai/dsh-client-ui-primitives' ? { Button: 'button' } : require(name))
const { ResearchConfirmation, selectCredit } = module.exports

const dom = new JSDOM('<!doctype html>', { url: 'https://library.invalid/' })
beforeAll(() => {
  for (const key of ['window', 'document', 'Event', 'CustomEvent']) vi.stubGlobal(key, dom.window[key])
})
afterAll(() => { dom.window.close(); vi.unstubAllGlobals() })

it('renews the presence watch on session refresh and stays disconnected after logout', () => {
  const requests = []
  const renewals = []
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation((url, opts) => {
    if (url === '/knowledge/auth/chat-reader') renewals.push(opts)
    else {
      expect(url).toBe('/knowledge/chat-view')
      requests.push(opts)
    }
    return new Promise(() => {})
  })
  const root = createRoot(document.createElement('div'))
  try {
    flushSync(() => root.render(createElement(ChatView, {
      useSession: select => select({ sessionId: 'demo', pendingSubmissions: [], running: true }),
      useInput: select => select({ phase: 'idle' }),
    })))
    expect(requests).toHaveLength(1)
    expect(renewals).toHaveLength(1)
    sessionChanged('refresh')
    expect(renewals[0].signal.aborted).toBe(true)
    expect(renewals).toHaveLength(2)
    expect(requests[0].signal.aborted).toBe(true)
    expect(requests).toHaveLength(2)
    expect(JSON.parse(requests[1].body).sequence).toBeGreaterThan(JSON.parse(requests[0].body).sequence)
    sessionChanged('clear')
    window.dispatchEvent(new Event('pageshow'))
    expect(requests[1].signal.aborted).toBe(true)
    expect(renewals[1].signal.aborted).toBe(true)
    expect(requests).toHaveLength(2)
  } finally { root.unmount(); fetch.mockRestore() }
})

it('keeps the two consent controls on remount and sends at most one answer', () => {
  const answer = vi.fn(async () => {})
  const item = { id: 'knowledge.research.credit', intent: { kind: 'approval', approve: 'Confirm', reject: 'Cancel' }, detail: 'Test' }
  const card = { kind: 'question', key: 'a', questions: [item], answer }
  const container = document.createElement('div')
  const root = createRoot(container)
  const render = key => flushSync(() => root.render(createElement(ResearchConfirmation, {
    matched: selectCredit({ pendingInteraction: { ...card, key } }), t: s => s,
  })))
  try {
    render('a')
    expect(container.querySelector('input,textarea')).toBeNull()
    const buttons = container.querySelectorAll('button')
    expect(buttons).toHaveLength(2)
    buttons[1].click()
    buttons[1].click()
    expect(answer).toHaveBeenCalledTimes(1)
    render('b')
    container.querySelector('button').click()
    expect(answer).toHaveBeenLastCalledWith({ answers: [{ id: item.id, selected: ['Cancel'] }] })
  } finally { root.unmount() }
})

it('counts research from its first progress event, excluding approval', () => {
  vi.useFakeTimers()
  try {
    const run = activityFor(undefined, 'demo')
    vi.advanceTimersByTime(49000)
    run.progress('Planning')
    vi.advanceTimersByTime(1200)
    expect(run.result({ gaps: [] }).elapsedMs).toBe(1200)
  } finally { vi.useRealTimers() }
})

it('keeps a visible tab delegated after a transient renewal failure and stops retries on logout', async () => {
  vi.useFakeTimers()
  const fetch = vi.spyOn(globalThis, 'fetch').mockResolvedValue({ status: 204 })
    .mockResolvedValueOnce({ status: 204 })
    .mockRejectedValueOnce(new Error('network interrupted'))
    .mockResolvedValueOnce({ status: 503 })
  const root = createRoot(document.createElement('div'))
  try {
    flushSync(() => root.render(createElement(ChatView, {
      useSession: select => select({sessionId:'demo', pendingSubmissions:[], running:false}),
      useInput: select => select({phase:'idle'}),
    })))
    await vi.advanceTimersByTimeAsync(300_001)
    expect(fetch).toHaveBeenCalledTimes(5)
    sessionChanged('clear')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(fetch).toHaveBeenCalledTimes(5)
  } finally { root.unmount(); fetch.mockRestore(); vi.useRealTimers() }
})


it('replaces an open gateway workspace on account change without affecting local installations', () => {
  const replace = vi.fn()
  const stop = watchWorkspace(replace)
  try {
    sessionChanged('refresh', new Response())
    expect(replace).not.toHaveBeenCalled()
    sessionChanged('clear', new Response(null, { headers: { 'x-knowledge-gateway': '1' } }))
    expect(replace).toHaveBeenCalledOnce()
    window.dispatchEvent(new window.StorageEvent('storage', {key:'dsh-knowledge-session',newValue:'refresh:workspace:other'}))
    expect(replace).toHaveBeenCalledTimes(2)
  } finally { stop() }
})
