import { createRequire } from 'node:module'
import { Context } from '@deepseek-ai/cordis'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { en } from '../src/ui/client/locales.js'
import {
  THREAD_WORKING_STORAGE_PREFIX,
  WORKING_CONFIG_EVENT,
  isWorkingMetadataLabel,
  shouldCollapseWorking,
} from '../src/ui/client/working-collapse-model.js'
import { installWorkingCollapse } from '../src/ui/client/working-collapse.js'

const host = createRequire(new URL('../../dsh/package.json', import.meta.url))
interface JsdomInstance { window: Window & typeof globalThis & { close(): void } }
const { JSDOM } = host('jsdom') as { JSDOM: new (html: string, options?: { url?: string }) => JsdomInstance }

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

describe('shouldCollapseWorking', () => {
  it('collapses only when the setting is explicitly enabled', () => {
    expect(shouldCollapseWorking(undefined, undefined)).toBe(false)
    expect(shouldCollapseWorking(false, undefined)).toBe(false)
    expect(shouldCollapseWorking(true, undefined)).toBe(true)
    expect(shouldCollapseWorking(true, false)).toBe(true)
  })

  it('shows working details when the global setting is off', () => {
    expect(shouldCollapseWorking(false, undefined)).toBe(false)
    expect(shouldCollapseWorking(false, false)).toBe(false)
  })

  it('lets one conversation opt out without changing the global setting', () => {
    expect(shouldCollapseWorking(true, true)).toBe(false)
    expect(shouldCollapseWorking(undefined, true)).toBe(false)
  })

  it('never lets a per-conversation override re-enable a globally disabled collapse', () => {
    expect(shouldCollapseWorking(false, true)).toBe(false)
  })
})

describe('isWorkingMetadataLabel', () => {
  it('recognizes the working row titles required by the feature', () => {
    for (const label of [
      'Context injection',
      'Think',
      'Tool call',
      'Preparing tool call',
      'Working',
      'Deep diving',
      'Deep diving for 12s ···',
    ]) {
      expect(isWorkingMetadataLabel(label), label).toBe(true)
    }
  })

  it('normalizes whitespace and case for disclosure headers', () => {
    expect(isWorkingMetadataLabel('  context   INJECTION  ')).toBe(true)
    expect(isWorkingMetadataLabel('COMPLETED IN 1m 2s')).toBe(false)
    expect(isWorkingMetadataLabel('Completed in 4s')).toBe(false)
  })

  it('recognizes the Chinese labels shipped by the installed DSH client', () => {
    expect(isWorkingMetadataLabel('上下文注入')).toBe(true)
    expect(isWorkingMetadataLabel('思考')).toBe(true)
    expect(isWorkingMetadataLabel('正在准备调用')).toBe(true)
    expect(isWorkingMetadataLabel('已完成，用时 3秒')).toBe(false)
  })

  it('does not classify ordinary answer text or empty headers', () => {
    expect(isWorkingMetadataLabel('')).toBe(false)
    expect(isWorkingMetadataLabel('   ')).toBe(false)
    expect(isWorkingMetadataLabel('The build completed successfully.')).toBe(false)
    expect(isWorkingMetadataLabel('Working directory changed')).toBe(false)
    expect(isWorkingMetadataLabel('Here is the answer')).toBe(false)
  })
})

describe('storage and event hooks', () => {
  it('keeps the per-conversation key namespaced and stable', () => {
    expect(THREAD_WORKING_STORAGE_PREFIX).toBe('dsh-knowledge:working-details:')
    expect(WORKING_CONFIG_EVENT).toBe('dsh-knowledge:config-changed')
  })
})

describe('settings copy', () => {
  it('uses the exact labels the feature was specified with', () => {
    expect(en.collapseWorking).toBe('Collapse working details')
    expect(en.collapseWorkingHint).toBe(
      'Collapse context injections, thinking and tool calls into one non-expandable Working row when enabled.',
    )
    expect(en.showWorkingDetails).toBe('Show working details')
  })
})

describe('installWorkingCollapse DOM behavior', () => {
  function setupDom(html: string) {
    const dom = new JSDOM(`<!doctype html><html><body>${html}</body></html>`, { url: 'https://library.invalid/' })
    // JSDOM returns empty client rects by default; treat connected elements as visible.
    dom.window.HTMLElement.prototype.getClientRects = function () {
      return [{} as DOMRect] as unknown as DOMRectList
    }
    const observeCalls: Array<{ target: Node; options?: MutationObserverInit }> = []
    let disconnected = 0
    class SpyMutationObserver {
      constructor(private readonly callback: MutationCallback) {}
      observe(target: Node, options?: MutationObserverInit) {
        observeCalls.push({ target, options })
      }
      disconnect() { disconnected++ }
      takeRecords() { return [] }
      trigger() { this.callback([], this as unknown as MutationObserver) }
    }
    for (const key of ['window', 'document', 'Event', 'CustomEvent', 'HTMLElement', 'Node', 'StorageEvent'] as const) {
      vi.stubGlobal(key, dom.window[key])
    }
    vi.stubGlobal('MutationObserver', SpyMutationObserver)
    return { dom, observeCalls, disconnected: () => disconnected }
  }

  it('does not attach a MutationObserver when collapseWorking is false (default off)', async () => {
    vi.useFakeTimers()
    const { dom, observeCalls } = setupDom(`
      <div data-conversation-session="sess-1" data-chat-flow>
        <div data-chat-turn="1">
          <div data-chat-flow-kind="context" id="ctx1">Context</div>
          <div data-variant="think" id="think1">Think</div>
        </div>
      </div>
    `)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, value: { collapseWorking: false } }))))
    const ctx = new Context()
    try {
      installWorkingCollapse(ctx)
      await vi.advanceTimersByTimeAsync(200)
      expect(observeCalls).toHaveLength(0)
      expect(document.getElementById('dsh-knowledge-working-styles')).toBeNull()
      expect(document.getElementById('ctx1')?.hasAttribute('data-kb-working-start')).toBe(false)
      expect(document.getElementById('think1')?.hasAttribute('data-kb-working-hidden')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      dom.window.close()
    }
  })

  it('scopes collapse per-turn and excludes knowledge_research rows when enabled', async () => {
    vi.useFakeTimers()
    const { dom, observeCalls, disconnected } = setupDom(`
      <div data-conversation-session="sess-2" data-chat-flow>
        <div data-chat-turn="turn-1">
          <div data-chat-flow-kind="context" id="t1-ctx">Context 1</div>
          <div data-variant="think" id="t1-think">Think 1</div>
          <div data-chat-flow-kind="tool-call" id="t1-research-wrap">
            <div class="kb-research" data-tool="knowledge_research" data-variant="think" id="t1-research">Deep research</div>
          </div>
          <p id="t1-answer">Answer 1</p>
        </div>
        <div data-chat-turn="turn-2">
          <div data-chat-flow-kind="context" id="t2-ctx">Context 2</div>
          <div data-chat-flow-kind="tool-call" id="t2-search" data-tool="knowledge_search">Search 2</div>
          <p id="t2-answer">Answer 2</p>
        </div>
      </div>
    `)
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, value: { collapseWorking: false } }))))
    const ctx = new Context()
    try {
      installWorkingCollapse(ctx)
      await vi.advanceTimersByTimeAsync(150)
      expect(observeCalls).toHaveLength(0)

      // Enable collapseWorking dynamically via config event.
      window.dispatchEvent(new CustomEvent(WORKING_CONFIG_EVENT, { detail: { collapseWorking: true } }))
      await vi.advanceTimersByTimeAsync(150)
      expect(observeCalls).toHaveLength(1)

      // Turn 1 gets its own Working start row and hides its other working row.
      expect(document.getElementById('t1-ctx')?.hasAttribute('data-kb-working-start')).toBe(true)
      expect(document.getElementById('t1-think')?.hasAttribute('data-kb-working-hidden')).toBe(true)

      // Turn 2 independently gets its OWN Working start row (not collapsed into Turn 1).
      expect(document.getElementById('t2-ctx')?.hasAttribute('data-kb-working-start')).toBe(true)
      expect(document.getElementById('t2-search')?.hasAttribute('data-kb-working-hidden')).toBe(true)

      // knowledge_research (and its tool-call wrapper) is NEVER hidden or converted.
      expect(document.getElementById('t1-research-wrap')?.hasAttribute('data-kb-working-hidden')).toBe(false)
      expect(document.getElementById('t1-research-wrap')?.hasAttribute('data-kb-working-start')).toBe(false)
      expect(document.getElementById('t1-research')?.hasAttribute('data-kb-working-hidden')).toBe(false)
      expect(document.getElementById('t1-research')?.hasAttribute('data-kb-working-start')).toBe(false)

      // Answers are untouched.
      expect(document.getElementById('t1-answer')?.hasAttribute('data-kb-working-hidden')).toBe(false)
      expect(document.getElementById('t2-answer')?.hasAttribute('data-kb-working-hidden')).toBe(false)

      // Disabling disconnects observer and restores all attributes.
      window.dispatchEvent(new CustomEvent(WORKING_CONFIG_EVENT, { detail: { collapseWorking: false } }))
      await vi.advanceTimersByTimeAsync(150)
      expect(disconnected()).toBe(1)
      expect(document.getElementById('t1-ctx')?.hasAttribute('data-kb-working-start')).toBe(false)
      expect(document.getElementById('t1-think')?.hasAttribute('data-kb-working-hidden')).toBe(false)
      expect(document.getElementById('t2-ctx')?.hasAttribute('data-kb-working-start')).toBe(false)
      expect(document.getElementById('t2-search')?.hasAttribute('data-kb-working-hidden')).toBe(false)
    } finally {
      await ctx.fiber.dispose()
      dom.window.close()
    }
  })
})
