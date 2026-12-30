import { splitsNumber } from '../../shared/quantity-boundaries.mjs'
import { excerptRange, withExcerpt } from '../knowledge/citations.js'
import type { PassageSource } from './citation-passages.js'

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' })
const fold = (text: string) => text.replace(/\s+/gu, ' ').trim()
const common = new Set(('a an the as at be by for in is of on to was and are has had did do does it '
  + 'that this with from have were will about which would their there these those they been when given apply').split(' '))
// Fold sentence capitalization while preserving abbreviations such as MW and mW.
const anchors = (text: string) => (text.match(/[\p{L}\p{N}]+/gu) ?? [])
  .filter(word => !common.has(word.toLowerCase()))
  .map(word => /^\p{Lu}\p{Ll}{2,}$/u.test(word) ? word.toLowerCase() : word)
const clauseBreak = /[;；，—]|[,:](?!\s*\p{N})|\b(?:and|but|or|yet|while|whereas|when|which|that)\b/iu
const qualifiers = new Set(('no not none never neither nor without cannot '
  + 'false falsely untrue incorrect incorrectly inaccurate wrongly wrong misleading '
  + 'deny denies denied disputed unconfirmed unlikely uncertain possible possibly '
  + 'if unless only except provided might could would').split(' '))
const qualification = (text: string) => (text.toLowerCase().match(/\p{L}+(?:['’]\p{L}+)*/gu) ?? [])
  .filter(word => qualifiers.has(word) || /n['’]t$/u.test(word)).join(' ')
// Removing "was ... by" can reverse the role of two otherwise identical
// names. Keep the link without inferring a quote across that change.
const passiveAgent = /\b(?:is|are|was|were|be|being|been|got)\s+(?:[\p{L}'’-]+\s+){1,3}by\b/iu

// Both a literal substring and a paraphrase can omit a denial or condition.
// Compare all the qualifiers, including when the claim itself is negative.
export function sameQualifiers(claim: string, text: string, at?: number): boolean {
  if (at === undefined) return qualification(claim) === qualification(text)
  const sentence = sentences.segment(text).containing(at)
  return !!sentence && at + claim.length <= sentence.index + sentence.segment.length
    && qualification(claim) === qualification(sentence.segment)
}

// Use the same boundaries as the viewer. Signs, currency, scale and unit
// case belong to the quantity even when the source contains extra spaces.
function quantities(text: string): string {
  const values: string[] = []
  let end = 0
  for (const number of text.matchAll(/\p{N}+(?:[.,]\p{N}+)*/gu)) {
    let start = number.index!
    if (start < end) continue
    end = start + number[0].length
    while (splitsNumber(text, start)) start--
    while (splitsNumber(text, end)) end++
    values.push(text.slice(start, end).replace(/\s+/gu, ''))
  }
  return values.join('\n')
}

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
  const prose = claim.replaceAll('**', '').replace(/^\s*\d+[.)]\s+/, '')
  const terms = anchors(prose)
  if (new Set(terms.filter(word => word.length >= 4 && /\p{L}/u.test(word))).size < 2) return source
  const sequence = ' ' + terms.join(' ') + ' '
  const amounts = quantities(prose)
  const candidates = new Map<string, PassageSource>()
  for (const crop of source.passage ? [source] : crops) {
    if (crop.href !== source.href || !crop.passage || crop.passage.length > 16000) continue
    for (const { segment, index } of sentences.segment(crop.passage)) {
      const text = segment.trim()
      if (text.length < 12 || text.length > 480 || !/[.!?。！？]["'”’)]?$/u.test(text)) continue
      if (crop.visible && !crop.visible.some(part => part.includes(fold(text)))) continue
      // Only common words may separate the anchors. Keep dates and amounts
      // with their subject, even if another clause has the same verb.
      if (!text.split(clauseBreak).some(part => (' ' + anchors(part).join(' ') + ' ').includes(sequence))) continue
      if (!sameQualifiers(prose, text)) continue
      if (passiveAgent.test(prose) !== passiveAgent.test(text)) continue
      if (amounts && amounts !== quantities(text)) continue
      const start = (crop.offset ?? 0) + index + segment.indexOf(text)
      const href = withExcerpt(crop.href, { start, end: start + text.length })
      if (href !== crop.href) candidates.set(href, { ...crop, href })
      if (candidates.size > 1) return source
    }
  }
  return candidates.values().next().value ?? source
}
