import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearPageTokens,
  createPageToken,
  MAX_LIVE_TOKENS,
  pageMarker,
  releasePageToken,
  splitMarkedPages,
  stripPageMarkers,
} from '../src/knowledge/page-markers.js'
import { untilAbort } from '../src/knowledge/shared-work.js'
import { parseHtml, webReadingCopy } from '../src/knowledge/html-dom.js'

afterEach(() => {
  clearPageTokens()
  vi.useRealTimers()
})

describe('page-markers lifecycle hardening', () => {
  it('never expires a live token based on wall-clock time during long parses', () => {
    vi.useFakeTimers()
    const token = createPageToken()
    // Advance far past the old 10-minute TTL window.
    vi.advanceTimersByTime(60 * 60_000)
    const marked = `${pageMarker(1, token)}\nPage one\n\n${pageMarker(2, token)}\nPage two`
    expect(splitMarkedPages(marked, token)).toEqual([
      { pageIndex: 0, text: 'Page one' },
      { pageIndex: 1, text: 'Page two' },
    ])
    expect(stripPageMarkers(marked, token)).toBe('\nPage one\n\n\nPage two')
  })

  it('supports explicit releasePageToken and expectedToken isolation', () => {
    const tokenA = createPageToken()
    const tokenB = createPageToken()
    const markerA = pageMarker(1, tokenA)
    const markerB = pageMarker(2, tokenB)
    const mixed = `${markerA}\nAlpha\n${markerB}\nBeta`

    // Filtering by tokenA leaves tokenB untouched as literal text.
    expect(splitMarkedPages(mixed, tokenA)).toEqual([
      { pageIndex: 0, text: `Alpha\n${markerB}\nBeta` },
    ])
    expect(stripPageMarkers(mixed, tokenA)).toContain(markerB)
    expect(stripPageMarkers(mixed, tokenA)).not.toContain(markerA)

    releasePageToken(tokenA)
    expect(() => pageMarker(1, tokenA)).toThrow(/not live/)
    expect(splitMarkedPages(mixed, tokenA)).toBeUndefined()
    // tokenB remains live after tokenA is released.
    expect(splitMarkedPages(`${markerB}\nBeta`, tokenB)).toEqual([{ pageIndex: 1, text: 'Beta' }])
  })

  it('bounds live tokens with LRU eviction while preserving recently touched tokens', () => {
    const pinned = createPageToken()
    const evicted = createPageToken()
    // Touch `pinned` so `evicted` becomes the oldest entry.
    pageMarker(1, pinned)
    for (let i = 0; i < MAX_LIVE_TOKENS - 1; i++) createPageToken()
    expect(splitMarkedPages(`${pageMarker(1, pinned)}\nStill live`, pinned)).toEqual([
      { pageIndex: 0, text: 'Still live' },
    ])
    expect(() => pageMarker(1, evicted)).toThrow(/not live/)
  })
})

describe('untilAbort rejection safety', () => {
  it('does not trigger an unhandledRejection when signal is already aborted and promise rejects', async () => {
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const controller = new AbortController()
      const abortReason = new Error('already aborted')
      controller.abort(abortReason)

      let rejectWork!: (err: Error) => void
      const work = new Promise<string>((_resolve, reject) => { rejectWork = reject })
      await expect(untilAbort(work, controller.signal)).rejects.toBe(abortReason)

      // Rejecting the underlying promise after early abort must not leak an unhandledRejection.
      rejectWork(new Error('late worker failure'))
      await new Promise<void>(resolve => setTimeout(resolve, 25))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })
})

describe('html-dom domino resolution', () => {
  it('parses HTML and strips active elements into a static reading copy', () => {
    const doc = parseHtml('<main><h1>Title</h1><script>alert(1)</script><p>Body text</p></main>')
    expect(doc.querySelector('h1')?.textContent).toBe('Title')
    const reading = webReadingCopy('<main><h1>Title</h1><script>alert(1)</script><p>Body text</p></main>')
    expect(reading).toContain('Title')
    expect(reading).toContain('Body text')
    expect(reading).not.toContain('script')
    expect(reading).not.toContain('alert(1)')
  })
})
