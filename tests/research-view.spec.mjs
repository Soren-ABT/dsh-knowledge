import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'
import { activityFor } from '../src/tool-knowledge/research-activity.ts'

const host = createRequire(new URL('../../dsh/package.json', import.meta.url))
const { JSDOM } = host('jsdom')
const uiNodeModules = fileURLToPath(new URL('../../dsh/packages/client/ui-react/node_modules/', import.meta.url))

// Stub host-provided UI primitives cleanly for JSDOM component verification.
const primitivesStub = {
  name: 'primitives-stub',
  setup(b) {
    b.onResolve({ filter: /^@deepseek-ai\/dsh-client-ui-primitives$/ }, () => ({
      path: 'primitives', namespace: 'stub',
    }))
    b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
      loader: 'jsx',
      resolveDir: uiNodeModules,
      contents: `
        export function Button({ children, ...rest }) { return <button type="button" {...rest}>{children}</button> }
        export function DisclosureRow({ title, collapsedContent, open, children }) {
          return <div data-disclosure="1"><div data-disclosure-title="1">{title}</div>{collapsedContent}{open && children}</div>
        }
        export function IconSearchOutlineRegular() { return <span data-icon="search" /> }
        export function IconBrowseOutlineRegular() { return <span data-icon="browse" /> }
        export function IconThinkOutlineRegular() { return <span data-icon="think" /> }
        export function TextShimmer({ children }) { return <span data-shimmer="1">{children}</span> }
      `,
    }))
  },
}

let dom
let ResearchConfirmation, selectCredit, ResearchRow, createRoot, flushSync, createElement

beforeAll(async () => {
  const result = await build({
    stdin: {
      loader: 'tsx',
      resolveDir: fileURLToPath(new URL('../', import.meta.url)),
      contents: `
        export { createElement } from 'react'
        export { createRoot } from 'react-dom/client'
        export { flushSync } from 'react-dom'
        export { ResearchConfirmation, selectCredit } from './src/ui/client/ResearchConfirmation'
        export { ResearchRow } from './src/ui/client/ResearchRow'
      `,
    },
    nodePaths: [uiNodeModules],
    plugins: [primitivesStub],
    bundle: true, write: false, jsx: 'automatic', format: 'cjs', platform: 'browser',
    define: { 'process.env.NODE_ENV': '"production"' },
  })
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://library.invalid/' })
  for (const key of ['window', 'document', 'Event', 'CustomEvent', 'HTMLElement', 'Node']) {
    vi.stubGlobal(key, dom.window[key])
  }
  const mod = { exports: {} }
  new Function('module', 'exports', 'window', 'document', result.outputFiles[0].text)(
    mod, mod.exports, dom.window, dom.window.document,
  )
  ;({ ResearchConfirmation, selectCredit, ResearchRow, createRoot, flushSync, createElement } = mod.exports)
})

afterAll(() => {
  dom?.window.close()
  vi.unstubAllGlobals()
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

it('omits stray dot before waiting for confirmation and omits 0:00 on declined/early returns', () => {
  const container = document.createElement('div')
  const root = createRoot(container)
  const labels = {
    researchMode: 'Deep research',
    researchConfirmation: 'Waiting for confirmation…',
    researchNoCredit: 'Not confirmed. No credit used.',
    researchComplete: 'Research complete',
    researchIncomplete: 'Research incomplete',
    researchRunning: 'Researching…',
    researchStopped: 'Research stopped',
  }
  const t = k => labels[k] ?? k
  const useDisclosure = () => ({ expanded: false, toggle: () => {} })
  try {
    // 1. Waiting for confirmation: no stray dot and no empty time span before text.
    flushSync(() => root.render(createElement(ResearchRow, {
      callId: 'c1', phase: 'start', block: {}, useProjection: () => null, useDisclosure, t,
    })))
    expect(container.textContent).toContain('Waiting for confirmation…')
    expect(container.querySelector('.kb-research-dot')).toBeNull()
    expect(container.querySelector('.kb-research-time')).toBeNull()

    // 2. Declined / unconfirmed early return: no 0:00 timer shown.
    flushSync(() => root.render(createElement(ResearchRow, {
      callId: 'c2', phase: 'result',
      block: { meta: { status: 'unavailable', unconfirmed: true, elapsedMs: 0, timeline: [] } },
      useProjection: () => null, useDisclosure, t,
    })))
    expect(container.textContent).toContain('Not confirmed. No credit used.')
    expect(container.textContent).not.toContain('0:00')
    expect(container.querySelector('.kb-research-time')).toBeNull()

    // 3. Completed run with duration: renders dot and formatted duration.
    flushSync(() => root.render(createElement(ResearchRow, {
      callId: 'c3', phase: 'result',
      block: { meta: { status: 'complete', elapsedMs: 65_000, timeline: [] } },
      useProjection: () => null, useDisclosure, t,
    })))
    expect(container.querySelector('.kb-research-dot')).not.toBeNull()
    expect(container.querySelector('.kb-research-time')?.textContent).toBe('1:05')
  } finally { root.unmount() }
})
