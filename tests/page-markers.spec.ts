import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clearPageTokens,
  createPageToken,
  MAX_LIVE_TOKENS,
  pageMarker,
  refreshPageToken,
  releasePageToken,
  splitMarkedPages,
  stripPageMarkers,
} from '../src/knowledge/page-markers.js'
import { parsedTextDocument } from '../src/knowledge/parsed-document.js'

afterEach(() => {
  clearPageTokens()
  vi.useRealTimers()
})

describe('page-markers', () => {
  it('splits and strips trusted markers while ignoring spoofed markers in document text', () => {
    const token = createPageToken()
    const spoofed = '<!-- dsh-page:11111111-1111-4111-8111-111111111111:9 -->'
    const text = `${pageMarker(1, token)}\nPage one ${spoofed}\n\n${pageMarker(3, token)}\nPage three`

    const pages = splitMarkedPages(text)
    expect(pages).toEqual([
      { pageIndex: 0, text: `Page one ${spoofed}` },
      { pageIndex: 2, text: 'Page three' },
    ])
    expect(stripPageMarkers(text)).toBe(`\nPage one ${spoofed}\n\n\nPage three`)
    expect(splitMarkedPages(`plain text ${spoofed}`)).toBeUndefined()
  })

  it('does not expire a live token mid-processing after >10 minutes (TTL regression)', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'))

    const longJobToken = createPageToken()
    const page1 = `${pageMarker(1, longJobToken)}\nFirst page recognized at t=0`

    // Simulate a slow multi-page CPU OCR job taking 45 minutes while other
    // concurrent imports also allocate tokens along the way.
    vi.advanceTimersByTime(15 * 60_000)
    const otherJobToken = createPageToken()
    expect(otherJobToken).not.toBe(longJobToken)

    vi.advanceTimersByTime(30 * 60_000)
    const page2 = `${pageMarker(2, longJobToken)}\nSecond page recognized at t=45m`
    const combined = `${page1}\n\n${page2}`

    // Markers must still be recognized and stripped — never leaked into rawText or blocks.
    const parsed = parsedTextDocument(combined, new Uint8Array([1, 2, 3]), 'builtin', 'fp')
    expect(parsed.document.text).not.toContain('dsh-page:')
    expect(parsed.document.processedPages).toEqual([0, 1])
    expect(parsed.document.blocks).toMatchObject([
      { pageIndex: 0, text: 'First page recognized at t=0' },
      { pageIndex: 1, text: 'Second page recognized at t=45m' },
    ])
    expect(stripPageMarkers(combined)).not.toContain('dsh-page:')
  })

  it('supports explicit expectedToken even after global table eviction or release', () => {
    const token = createPageToken()
    const marked = `${pageMarker(1, token)}\nAlpha\n\n${pageMarker(2, token)}\nBeta`
    releasePageToken(token)

    expect(splitMarkedPages(marked)).toBeUndefined()
    expect(splitMarkedPages(marked, token)).toEqual([
      { pageIndex: 0, text: 'Alpha' },
      { pageIndex: 1, text: 'Beta' },
    ])
    expect(stripPageMarkers(marked, token)).toBe('\nAlpha\n\n\nBeta')
  })

  it('keeps memory bounded at MAX_LIVE_TOKENS and preserves recently refreshed tokens', () => {
    const kept = createPageToken()
    for (let i = 0; i < MAX_LIVE_TOKENS - 1; i++) createPageToken()
    // Touching kept promotes it to the MRU tail before overflow eviction runs.
    expect(refreshPageToken(kept)).toBe(true)
    createPageToken()
    expect(() => pageMarker(1, kept)).not.toThrow()
    releasePageToken(kept)
    expect(refreshPageToken(kept)).toBe(false)
    expect(() => pageMarker(1, kept)).toThrow(/not live/)
  })
})
