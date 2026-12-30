/**
 * The continuous Original viewer windows its page strip instead of mounting
 * every page image. These tests pin the geometry that keeps the scrollbar and
 * citation landing on the right passage, plus the source contract that the strip
 * is windowed and memoized.
 */
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import {
  STRIP_EXTENT, stripOrigin,
  PAGE_GAP,
  PAGE_WINDOW_RADIUS,
  clampPage, citationTop, restorePageMarker, visiblePages,
  pageAtOffset,
  pageHeight,
  pageStripLayout,
  pageWindow,
} from '../src/ui/client/source-window.js'

describe('original page strip geometry', () => {
  it('clamps page numbers and windows around the reading position', () => {
    expect(clampPage(-5, 10)).toBe(0)
    expect(clampPage(4, 10)).toBe(4)
    expect(clampPage(99, 10)).toBe(9)
    expect(clampPage(Number.NaN, 3)).toBe(0)
    expect(pageWindow(0, 10)).toEqual({ start: 0, end: PAGE_WINDOW_RADIUS })
    expect(pageWindow(9, 10)).toEqual({ start: 10 - 1 - PAGE_WINDOW_RADIUS, end: 9 })
    expect(pageWindow(4, 10)).toEqual({ start: 2, end: 6 })
    expect(pageWindow(0, 1)).toEqual({ start: 0, end: 0 })
  })

  it('lays out mixed page ratios without forcing the cited page height on all', () => {
    const ratios: Record<number, number> = { 0: 1, 1: 2 } // page 1 is half as tall
    const layout = pageStripLayout(3, 200, page => ratios[page] ?? 1)
    expect(layout.heights[0]).toBe(200 + PAGE_GAP)
    expect(layout.heights[1]).toBe(100 + PAGE_GAP)
    expect(layout.heights[2]).toBe(200 + PAGE_GAP)
    expect(layout.offsets).toEqual([0, 214, 328])
    expect(layout.total).toBe(542)
  })

  it('finds the page at a scroll marker with a binary search', () => {
    const layout = pageStripLayout(5, 100, () => 1)
    expect(pageAtOffset(layout.offsets, -10)).toBe(0)
    expect(pageAtOffset(layout.offsets, 0)).toBe(0)
    expect(pageAtOffset(layout.offsets, 114)).toBe(1)
    expect(pageAtOffset(layout.offsets, 227)).toBe(1)
    expect(pageAtOffset(layout.offsets, 228)).toBe(2)
    expect(pageAtOffset(layout.offsets, 10_000)).toBe(4)
    expect(pageAtOffset([], 100)).toBe(0)
  })

  it('covers the entire viewport on a tall narrow display, including the last page', () => {
    const layout = pageStripLayout(50, 200, () => 4)
    expect(visiblePages(layout, 640, 960)).toEqual({ start: 8, end: 27 })
    expect(visiblePages(layout, layout.total - 120, 120)).toEqual({ start: 46, end: 49 })
  })

  it('keeps a highlight in place across late image loads and a resize', () => {
    const initial = pageStripLayout(10, 200, () => 1)
    const actual = pageStripLayout(10, 400, page => page === 0 ? 2 : 1)
    expect(restorePageMarker(initial, actual, 428 + 160)).toBe(628 + 320)
    expect(citationTop(actual, 2, 200, [{ y: 0.75, h: 0.1 }])).toBe(628 + 220)
    expect(citationTop(actual, 2, 100, [{ y: 0.25, h: 0.6 }])).toBe(628 + 88)
    expect(citationTop(actual, 2, 100, [])).toBe(628)
  })

  it('moves the physical scroll window without changing logical page distances', () => {
    const total = STRIP_EXTENT * 12
    let previous = 0
    for (const top of [0, 7_500_000, 7_500_001, total - 500, total / 2, 100, 0]) {
      const origin = stripOrigin(total, top, previous)
      expect(top - origin).toBeGreaterThanOrEqual(0)
      expect(top - origin).toBeLessThan(STRIP_EXTENT)
      if (top === 7_500_001) expect(origin).toBe(previous)
      previous = origin
    }
    expect(stripOrigin(1200, 400, 2000)).toBe(0)
  })

  it('keeps a sane height for missing or invalid image dimensions', () => {
    expect(pageHeight(100, 1 / 30)).toBe(3000 + PAGE_GAP)
    expect(pageHeight(0, 2)).toBe(PAGE_GAP)
    expect(pageHeight(100, 0)).toBe(100 + PAGE_GAP)
    expect(pageHeight(100, Number.NaN)).toBe(100 + PAGE_GAP)
  })
})

describe('original viewer source contract', () => {
  it('windows, unmounts off-window pages, memoizes pages and dedupes setDisplayPage', async () => {
    const source = await readFile(new URL('../src/ui/client/source-viewer.tsx', import.meta.url), 'utf8')
    expect(source).toContain('const OriginalPage = React.memo(')
    expect(source).toContain('visiblePages(current, top, height)')
    expect(source).toContain('topSpacer')
    expect(source).toContain('bottomSpacer')
    expect(source).toContain('if (next === displayPageRef.current) return')
    // Per-page aspect ratio comes from the loaded image, not the cited page.
    expect(source).toContain('image.naturalWidth / image.naturalHeight')
    expect(source).toContain('aspectRatio: String(ratio)')
    // Click-time quote hints are computed inside onClick and never written into DOM a.href.
    const ensureStart = source.indexOf('const ensureOriginalLinks')
    const ensureEnd = source.indexOf('const scheduleOriginalLinks')
    expect(ensureStart).toBeGreaterThan(0)
    expect(ensureEnd).toBeGreaterThan(ensureStart)
    const ensureBody = source.slice(ensureStart, ensureEnd)
    expect(ensureBody).toContain("url.searchParams.delete('quoteHint')")
    expect(ensureBody).not.toContain('applyCitationHint(')
    expect(ensureBody).not.toMatch(/searchParams\.set\(\s*['"]quoteHint['"]/)
    const onClickStart = source.indexOf('const onClick =')
    const onClickBody = source.slice(onClickStart, ensureStart)
    expect(onClickBody).toContain('applyCitationHint(')
  })
})
