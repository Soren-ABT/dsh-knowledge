import { completeCitationRange, foldCitationWhitespace } from '../../../shared/quantity-boundaries.mjs'
import { QUESTION_WORDS } from '../../knowledge/keyword-evidence.js'

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })
const words = new Intl.Segmenter(undefined, { granularity: 'word' })

// A preview identifies a search match, never a claim. Keep the offsets
// relative to the canonical chunk, even when context includes nearby pages.
export function recallExcerpt(text: string, query: string) {
  if (!query.trim() || text.length < 12 || text.length > 32_768) return
  const terms = new Set<string>()
  for (const { segment, isWordLike } of words.segment(query)) {
    if (!isWordLike) continue
    const term = segment.toLowerCase()
    if (/^[a-z]{1,2}$/.test(segment) || QUESTION_WORDS.has(term)) continue
    terms.add(term)
  }
  if (!terms.size) return
  // Join soft PDF line wraps, but not separate paragraphs or list items.
  // Keep all UTF-16 offsets stable, including CRLF.
  const lines = text.replace(/\r\n|[\r\n]/g, (gap, at) => {
    const next = text.slice(at + gap.length, at + gap.length + 64)
    return /^[ \t]*(?:[\r\n]|(?:[-+*•]|\d+[.)])\s)/u.test(next) ? gap : ' '.repeat(gap.length)
  })
  let best: { start: number; end: number; score: number } | undefined
  for (const { segment, index } of sentences.segment(lines)) {
    const phrase = segment.trim()
    if (phrase.length < 4 || phrase.length > 600) continue
    const seen = new Set<string>()
    for (const word of words.segment(phrase)) {
      if (word.isWordLike && terms.has(word.segment.toLowerCase())) seen.add(word.segment.toLowerCase())
    }
    if (!seen.size || seen.size <= (best?.score ?? 0)) continue
    const start = index + segment.indexOf(phrase)
    best = { start, end: start + phrase.length, score: seen.size }
    if (seen.size === terms.size) break
  }
  if (!best || !completeCitationRange(text, best.start, best.end)) return
  const literal = foldCitationWhitespace(text.slice(best.start, best.end))
  const source = foldCitationWhitespace(text)
  if (!literal || source.indexOf(literal) !== source.lastIndexOf(literal)) return
  return { start: best.start, end: best.end }
}
