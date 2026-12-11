/**
 * The continuous Original viewer windows its page strip instead of mounting
 * every page image. These tests pin the geometry that keeps the scrollbar and
 * Prev/Next landing on the right page, plus the source contract that the strip
 * is windowed and memoized.
 */
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import {
  PAGE_GAP,
  PAGE_WINDOW_RADIUS,
  clampPage,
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

  it('keeps a sane height for missing or invalid image dimensions', () => {
    expect(pageHeight(0, 2)).toBe(PAGE_GAP)
    expect(pageHeight(100, 0)).toBe(100 + PAGE_GAP)
    expect(pageHeight(100, Number.NaN)).toBe(100 + PAGE_GAP)
  })
})

describe('original viewer source contract', () => {
  it('windows, unmounts off-window pages, memoizes pages and dedupes setDisplayPage', async () => {
    const source = await readFile(new URL('../src/ui/client/source-viewer.tsx', import.meta.url), 'utf8')
    expect(source).toContain('const OriginalPage = React.memo(')
    expect(source).toContain('const mounted = pageWindow(displayPage, pageCount)')
    expect(source).toContain('topSpacer')
    expect(source).toContain('bottomSpacer')
    expect(source).toContain('if (next === displayPageRef.current) return')
    // Per-page aspect ratio comes from the loaded image, not the cited page.
    expect(source).toContain('image.naturalWidth / image.naturalHeight')
    expect(source).toContain('aspectRatio: String(ratio)')
  })
})
