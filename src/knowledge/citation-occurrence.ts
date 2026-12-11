import type { SourceBox } from './processing-types.js'

export interface CitationEvidence { explicit?: boolean; context?: string; regions?: readonly SourceBox[] }
export interface Occurrence { start: number; end: number; inside?: boolean }

/** Coordinates refer to the caller's normalized page and context. A repeated
 * phrase needs a unique region or a unique match to the surrounding words. */
export function chooseOccurrence(page: string, context: string, options: readonly Occurrence[]): number | undefined {
  if (options.length === 0) return undefined
  if (options.length === 1) return 0
  const inside = options.some(option => option.inside)
  const eligible = options.flatMap((option, index) => !inside || option.inside ? [index] : [])
  if (eligible.length === 1) return eligible[0]
  let best = -1, score = 0, tie = false
  for (const index of eligible) {
    const { start, end } = options[index]!, needle = page.slice(start, end)
    if (!needle) continue
    const pos = context.indexOf(needle)
    if (pos < 0 || context.indexOf(needle, pos + 1) !== -1) continue
    let l = 0, r = 0
    while (l < 128 && pos > l && start > l && context[pos-l-1] === page[start-l-1]) l++
    while (r < 128 && pos + needle.length + r < context.length && end + r < page.length
      && context[pos+needle.length+r] === page[end+r]) r++
    const evidence = (context.slice(pos-l, pos) + context.slice(pos+needle.length, pos+needle.length+r)).replace(/[^\p{L}\p{N}]/gu, '').length
    if (evidence > score) { score = evidence; best = index; tie = false }
    else if (evidence === score) tie = true
  }
  return score >= 2 && !tie ? best : undefined
}

export function inRegion(box: { x: number; y: number; w: number; h: number }, regions?: readonly SourceBox[]): boolean {
  const x = box.x + box.w / 2, y = box.y + box.h / 2
  return !!regions?.some(b => x >= b.x0 && x <= b.x1 && y >= b.y0 && y <= b.y1)
}
