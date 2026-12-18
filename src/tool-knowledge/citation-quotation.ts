import { excerptRange, withExcerpt } from '../knowledge/citations.js'
import type { PassageSource } from './citation-passages.js'

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })
const fold = (text: string) => text.replace(/\s+/gu, ' ').trim()
const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]+/gu))
const common = new Set('that this with from have were will about which would their there these those they been when'.split(' '))

/** Keep a stored quotation inert even when it contains source tags, images,
 * HTML, literal pipes or Markdown from a retrieved web page. */
export function quotedText(text: string): string {
  return fold(text).replace(/[\\\x60*_~[\]<>|&!$]/gu, '\\$&')
}

export function excerptText(source: PassageSource): string | undefined {
  if (!source.passage) return
  const url = new URL(source.href)
  if (!url.searchParams.get('processingRevision')) return
  const range = excerptRange(url.searchParams.get('excerpt') ?? '')
  if (!range) return
  const offset = source.offset ?? 0
  if (range.start < offset || range.end > offset + source.passage.length) return
  const text = source.passage.slice(range.start - offset, range.end - offset)
  if (source.visible && !source.visible.some(crop => crop.includes(fold(text)))) return
  return text
}

/** A research finding already has a verified span. An ordinary search tag
 * can name a much larger chunk. Narrow that tag only within the exact crop
 * the reader received. Keep ambiguous matches as navigation links. */
export function sentenceForTag(source: PassageSource, crops: readonly PassageSource[], claim: string): PassageSource {
  if (source.research || source.quoted || !claim || new URL(source.href).searchParams.has('excerpt')) return source
  const anchors = [...words(claim)].filter(word => word.length >= 4 && !common.has(word))
  const numbers = claim.replace(/^\s*\d+[.)]\s+/, '').match(/\d+(?:[.,]\d+)*/g) ?? []
  if (!anchors.length) return source
  const candidates = new Map<string, PassageSource>()
  for (const crop of source.passage ? [source] : crops) {
    if (crop.href !== source.href || !crop.passage || crop.passage.length > 16000) continue
    for (const { segment, index } of sentences.segment(crop.passage)) {
      const text = segment.trim()
      if (text.length < 12 || text.length > 480 || !/[.!?。！？]["'”’)]?$/u.test(text)) continue
      if (crop.visible && !crop.visible.some(part => part.includes(fold(text)))) continue
      const tokens = words(text)
      const shared = anchors.filter(word => tokens.has(word))
      // A name, number or coincidental date on its own isn't enough.
      if (shared.filter(word => /\p{L}/u.test(word)).length < 2) continue
      if (numbers.length) {
        const values = new Set(text.match(/\d+(?:[.,]\d+)*/g))
        if (numbers.some(number => !values.has(number))) continue
      }
      const start = (crop.offset ?? 0) + index + segment.indexOf(text)
      const href = withExcerpt(crop.href, { start, end: start + text.length })
      if (href !== crop.href) candidates.set(href, { ...crop, href })
      if (candidates.size > 1) return source
    }
  }
  return candidates.values().next().value ?? source
}
