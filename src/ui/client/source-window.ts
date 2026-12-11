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

/** Height of one page at `width`, clamped to a sane aspect ratio. */
export function pageHeight(width: number, ratio: number, gap = PAGE_GAP): number {
  if (!(width > 0)) return gap
  const aspect = Number.isFinite(ratio) && ratio > 0 ? Math.max(0.05, ratio) : 1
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
