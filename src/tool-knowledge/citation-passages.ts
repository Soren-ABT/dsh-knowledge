import { locateCitationText } from '../knowledge/citation-text.js'
import { quoteAfterLabel } from '../knowledge/inline-quote.js'
import { withExcerpt } from '../knowledge/citations.js'

export interface PassageSource {
  href: string
  label: string
  doc: string
  chunk: string
  research: boolean
  quoted?: boolean
  passage?: string
  offset?: number
  visible?: string[]
}

export type PassageReader = (doc: string, chunk: string, revision: string) => string | undefined
const fold = (text: string) => text.replace(/\s+/gu, ' ').trim()

// A search result may include clipped text and neighboring chunks. Use the
// stored chunk for coordinates but match only evidence actually shown.
export function noteEvidence(source: PassageSource, content: string, offset: number, revision: string, read: PassageReader) {
  const start = content.lastIndexOf('[source: ', offset)
  if (start < 0) return
  const end = content.indexOf(']', start)
  if (end < 0 || end >= offset) return
  const label = content.slice(start, end)
  if (!label.includes('; docId=' + source.doc + '; chunkId=' + source.chunk + ';')) return
  const passage = source.passage ?? read(source.doc, source.chunk, revision)
  if (!passage) return
  if (!source.passage) source.visible = []
  source.passage = passage
  source.visible?.push(fold(content.slice(end + 1, offset)))
}

function match(source: PassageSource, phrase: string) {
  if (!source.passage || !phrase || phrase.length > 600) return
  if (source.visible && !source.visible.some(v => v.includes(fold(phrase)))) return
  const range = locateCitationText(source.passage, source.passage, () => [], phrase)
  if (range) {
    const offset = source.offset ?? 0
    return { ...source, href: withExcerpt(source.href, { start: range.start + offset, end: range.end + offset }) }
  }
}

// Resolve verbatim spans only. On a paraphrase accept a contiguous run
// of actual source words, never a date or number by itself.
export function preciseSource(sources: PassageSource[], source: PassageSource, before: string, after: string) {
  const related = sources.filter(s => s.doc === source.doc && s.passage && s.research === source.research)
  const block = before.trim().startsWith('>') ? before.trim().slice(1).trim().replaceAll('**', '') : undefined
  const literal = quoteAfterLabel(after) ?? [...before.matchAll(/["“]([^"”\n]{8,600})["”]/g)].at(-1)?.[1] ?? block
  if (literal) {
    // An embedded quotation may lowercase a sentence's initial capital.
    // Keep the source spelling and require a unique range across pages.
    const initial = literal[0]!.toUpperCase()
    const variants = initial !== literal[0] && initial.length === 1 ? [literal, initial + literal.slice(1)] : [literal]
    const found = related.flatMap(s => variants.flatMap(phrase => match(s, phrase) ?? []))
    // Overlapping search crops can resolve to the same publication and span.
    const hits = [...new Map(found.map(hit => [hit.href, hit])).values()]
    return hits.length === 1 ? { ...hits[0]!, quoted: true } : source
  }
  if (source.research) return source
  const words = fold(before.replaceAll('**', '').replace(/[\s(,.:;-]+$/, '')).split(' ').slice(-36)
  if (words.length < 4) return source
  const passages = related.map(s => ({ source: s, text: fold(s.passage!) }))
  for (let start = 0; start <= words.length - 4; start++) {
    const phrase = words.slice(start).join(' ')
    if (phrase.length < 18 || !/\p{L}{3,}.*\p{L}{3,}/u.test(phrase)) continue
    const hits = passages.flatMap(({ source, text }) => {
      const at = text.toLowerCase().indexOf(phrase.toLowerCase())
      if (at < 0) return []
      return match(source, text.slice(at, at + phrase.length)) ?? []
    })
    if (hits.length) return hits.every(hit => hit.href === hits[0]!.href) ? hits[0]! : source
  }
  return source
}
