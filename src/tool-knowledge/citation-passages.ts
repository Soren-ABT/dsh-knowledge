import { citationCells, locateCitationText } from '../knowledge/citation-text.js'
import { quoteAtLabel } from '../knowledge/inline-quote.js'
import { withExcerpt } from '../knowledge/citations.js'
import { sameQualifiers } from './citation-quotation.js'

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
export function noteEvidence(source: PassageSource, excerpt: string, revision: string, read: PassageReader) {
  const passage = source.passage ?? read(source.doc, source.chunk, revision)
  if (!passage) return
  if (!source.passage) source.visible = []
  source.passage = passage
  source.visible?.push(fold(excerpt))
}

function match(source: PassageSource, phrase: string) {
  if (!source.passage || !phrase || phrase.length > 600) return
  if (source.visible && !source.visible.some(v => v.includes(fold(phrase)))) return
  const cells = citationCells(source.passage, source.label)
  const range = locateCitationText(cells, cells, () => [], citationCells(phrase, source.label))
  if (range) {
    const offset = source.offset ?? 0
    return { ...source, href: withExcerpt(source.href, { start: range.start + offset, end: range.end + offset }) }
  }
}

// Unquoted text must match the whole claim. Matching only its last few
// words can discard a different person, amount or negation.
export function preciseSource(sources: PassageSource[], source: PassageSource, before: string, after: string, documents?: ReadonlySet<string>) {
  const related = sources.filter(s => s.passage && (documents ? documents.has(s.doc) : s.doc === source.doc && s.research === source.research))
  const block = before.trim().startsWith('>') ? before.trim().slice(1).trim().replaceAll('**', '') : undefined
  const literal = quoteAtLabel(before, after) ?? block
  if (literal) {
    // Case is part of the evidence, especially for units such as MW and mW.
    let found = related.flatMap(s => match(s, literal) ?? [])
    // Prefer literal source punctuation. Models often emphasize just the
    // date or amount inside a quotation with a pair of Markdown delimiters.
    if (!found.length && literal.includes('**')) {
      const plain = literal.replace(/\*\*([^*\n]+)\*\*/gu, '$1')
      if (plain !== literal) found = related.flatMap(s => match(s, plain) ?? [])
    }
    // Overlapping search crops can resolve to the same publication and span.
    const hits = [...new Map(found.map(hit => [hit.href, hit])).values()]
    return hits.length === 1 ? { ...hits[0]!, quoted: true } : source
  }
  if (source.research || documents) return source
  const phrase = fold(before.replaceAll('**', '').replace(/^\s*(?:[-+*]|\d+[.)])\s+/, '').replace(/[\s(,.:;]+$/, ''))
  if (phrase.length < 18 || phrase.length > 600 || phrase.split(' ').length < 4 || !/\p{L}{3,}.*\p{L}{3,}/u.test(phrase)) return source
  const hits = related.flatMap(item => {
    const text = fold(item.passage!)
    // Unquoted prose may start mid-sentence. Match a capitalized
    // opening word but preserve symbols, abbreviations and the rest.
    let at = text.indexOf(phrase)
    if (at < 0 && /^\p{Lu}\p{Ll}{3,}\s/u.test(phrase)) {
      const initial = phrase[0]!.toLowerCase()
      if (initial.length === 1) at = text.indexOf(initial + phrase.slice(1))
    }
    if (at < 0 || /[\p{L}\p{N}]/u.test(text[at - 1] ?? '') || /[\p{L}\p{N}]/u.test(text[at + phrase.length] ?? '')) return []
    if (!sameQualifiers(phrase, text, at)) return []
    return match(item, text.slice(at, at + phrase.length)) ?? []
  })
  return hits.length && hits.every(hit => hit.href === hits[0]!.href) ? hits[0]! : source
}
