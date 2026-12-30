import type { GraphNetwork, GraphSpan, Reading } from './graph-inference.js'

export type FocusRange = { semanticFocus: number; semanticFocusEnd: number }

/** A span is a hint for selecting a sentence, never quoted as generated
 * text. Recheck token IDs in the live title and chunk, and map to complete
 * source words so an offset cannot split a surrogate pair or a subword. */
export function graphFocus(
  net: Pick<GraphNetwork, 'tokens'>,
  title: string,
  text: string,
  span: GraphSpan,
): FocusRange | undefined {
  const { term, offset, margin } = span
  if (
    !Number.isInteger(offset) ||
    !Number.isFinite(margin) ||
    margin <= 0 ||
    term.length < 1 ||
    term.length > 16 ||
    term.some((x) => x < 104) ||
    offset + term.length > 288
  )
    return
  const head = title + ' . '
  const combined = (head + text).slice(0, 8192)
  const prefix = net.tokens(head, 288).length
  if (offset < prefix) return
  const end = offset + term.length
  const current = net.tokens(combined, 288)
  if (!term.every((value, i) => current[offset + i] === value)) return
  let position = prefix
  let start: number | undefined
  for (const match of combined.slice(head.length).matchAll(/\S+/gu)) {
    const piece = net.tokens(match[0], 288 - position)
    if (!piece.every((value, i) => value === current[position + i])) return
    const stop = position + piece.length
    if (position <= offset && offset < stop) start = match.index
    if (stop >= end && start !== undefined) {
      const finish = match.index + match[0].length
      if (finish < text.length && !/\s/u.test(text[finish])) return
      return { semanticFocus: start, semanticFocusEnd: finish }
    }
    position = stop
    if (position >= 288) return
  }
}

export function focusReading(direct: Reading, contextual?: Reading) {
  const quality = (x: Reading) =>
    x.span && x.relevance >= -2 && x.span.margin > 0 ? Math.min(12, x.span.margin) + 0.8 * x.relevance : -Infinity
  const selected = contextual && quality(contextual) > quality(direct) ? contextual : direct
  return Number.isFinite(quality(selected)) ? selected.span : undefined
}
