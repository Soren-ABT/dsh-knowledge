/**
 * Pure geometry for the continuous Original-page strip.
 *
 * The viewer windows the strip instead of mounting every page: only pages
 * around the visible one render an image, and spacers preserve the scroll
 * height for the rest. These helpers are React-free so the math can be tested
 * without a DOM.
 * @module dsh-knowledge/client/source-window
 */

/** Pages mounted on each side of the page at the reading marker. */
export const PAGE_WINDOW_RADIUS = 2
/** `.kb-original-page` bottom margin, kept in sync with SOURCE_CSS. */
export const PAGE_GAP = 14

export interface PageStripLayout {
  /** Top offset of each page inside the scrolled content. */
  readonly offsets: readonly number[]
  /** Natural height of each page at the current strip width. */
  readonly heights: readonly number[]
  /** Offset where the strip ends, including the last gap. */
  readonly total: number
}

export function clampPage(page: number, pageCount: number): number {
  const count = Math.max(1, Math.floor(pageCount))
  if (!Number.isFinite(page)) return 0
  return Math.max(0, Math.min(count - 1, Math.floor(page)))
}

/** Inclusive page indexes worth mounting around `page`. */
export function pageWindow(page: number, pageCount: number, radius = PAGE_WINDOW_RADIUS): { start: number; end: number } {
  const count = Math.max(1, Math.floor(pageCount))
  const current = clampPage(page, count)
  const spread = Math.max(0, Math.floor(radius))
  return { start: Math.max(0, current - spread), end: Math.min(count - 1, current + spread) }
}

/** Height of one page at `width`, using the same ratio as the mounted page. */
export function pageHeight(width: number, ratio: number, gap = PAGE_GAP): number {
  if (!(width > 0)) return gap
  const aspect = Number.isFinite(ratio) && ratio > 0 ? ratio : 1
  return width / aspect + gap
}

/** Cumulative offsets for the whole strip, computed from per-page ratios. */
export function pageStripLayout(
  pageCount: number,
  width: number,
  ratioOf: (page: number) => number,
  gap = PAGE_GAP,
): PageStripLayout {
  const count = Math.max(1, Math.floor(pageCount))
  const offsets: number[] = new Array(count)
  const heights: number[] = new Array(count)
  let top = 0
  for (let page = 0; page < count; page += 1) {
    offsets[page] = top
    const height = pageHeight(width, ratioOf(page), gap)
    heights[page] = height
    top += height
  }
  // The final page keeps its bottom gap so the strip's scrollable tail matches
  // the rendered margin; `total` includes it.
  return { offsets, heights, total: top }
}

// Browsers clamp very tall elements. Keep a moving section of the full
// strip in the DOM, with native pixel distances for the mounted pages.
export const STRIP_EXTENT = 8_000_000

export function stripOrigin(total: number, top: number, previous: number): number {
  const last = Math.max(0, total - STRIP_EXTENT)
  if (!last) return 0
  const local = top - previous
  if (previous <= last && local >= STRIP_EXTENT / 4 && local <= STRIP_EXTENT * .75) return previous
  return Math.min(last, Math.max(0, Math.floor(top - STRIP_EXTENT / 2)))
}

/** Index of the page whose top is nearest above `marker` (binary search). */
export function pageAtOffset(offsets: readonly number[], marker: number): number {
  if (offsets.length === 0) return 0
  let low = 0
  let high = offsets.length - 1
  while (low < high) {
    const middle = Math.ceil((low + high) / 2)
    if ((offsets[middle] ?? 0) <= marker) low = middle
    else high = middle - 1
  }
  return low
}

/** Include every visible page, even when a narrow pane fits many landscape
 * pages, plus a small overscan for wheel and keyboard scrolling. */
export function visiblePages(layout: PageStripLayout, top: number, height: number): { start: number; end: number } {
  const first = pageAtOffset(layout.offsets, top)
  const last = pageAtOffset(layout.offsets, top + Math.max(0, height))
  return {
    start: Math.max(0, first - PAGE_WINDOW_RADIUS),
    end: Math.min(layout.offsets.length - 1, last + PAGE_WINDOW_RADIUS),
  }
}

/** Keep the same point of the same page under the reading marker after a
 * sidebar resize or learning the dimensions of a preceding page. */
export function restorePageMarker(before: PageStripLayout, after: PageStripLayout, marker: number): number {
  const page = pageAtOffset(before.offsets, marker)
  const within = marker - before.offsets[page]!
  const oldHeight = Math.max(1, before.heights[page]! - PAGE_GAP)
  const newHeight = after.heights[page]! - PAGE_GAP
  return after.offsets[page]! + Math.min(1, within / oldHeight) * newHeight + Math.max(0, within - oldHeight)
}

/** Center a short highlight. For a long highlight keep its beginning visible. */
export function citationTop(layout: PageStripLayout, page: number, height: number, boxes: readonly { y: number; h: number }[]): number {
  const top = layout.offsets[clampPage(page, layout.offsets.length)]!
  if (boxes.length === 0) return top
  const scale = layout.heights[clampPage(page, layout.offsets.length)]! - PAGE_GAP
  let start = 1
  let end = 0
  for (const box of boxes) {
    start = Math.min(start, box.y)
    end = Math.max(end, box.y + box.h)
  }
  return Math.max(0, top + start * scale - Math.max(12, (height - (end - start) * scale) / 2))
}
