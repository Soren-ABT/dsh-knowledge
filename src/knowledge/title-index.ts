import { ContentIndex } from './content-index.js'
/** A textual reference is a retrieval
 * hypothesis. It never becomes a citation or an answer on its own. */
export type Source = { id: string; title: string }
export type Term = { word: string; key: string; proper: boolean }
export type Mention = { start: number; end: number; exact: boolean; frequency: number }
type Entry = { id: string; exact: boolean }
type Title = { original: string; terms: Term[]; keys: Set<string>; alias: string; occurrences: number }
type Names = { byName: Map<string, Entry[]>; lengths: number[]; second?: Set<string> }
const ignore = new Set(
  'a an and are as at be been being both by can could did do does for from had has have he her his how i in into is it its of on or that the their them these they this to was were what when where which who whom whose why will with would than also other same then not there she so such often if him we us you your that during here while about where before after over under through where'.split(
    ' ',
  ),
)
const skip = new Set(
  'a an the to of on for as at it is that this by or and but was were are in from he she what which where who how when be can have has had my some that can his her its all no one two first second other up new most also time more did which their they do not with very sometimes named name known both world people years year'.split(
    ' ',
  ),
)
function stem(word: string) {
  if (ignore.has(word)) return ''
  if (word.length <= 4) return word
  return word
    .replace(/(?:ies|ied)$/u, 'y')
    .replace(/(?:ations?|ings?|ments?)$/u, '')
    .replace(/(?:ers?|ors?|ed|es|s)$/u, '')
    .replace(/e$/u, '')
}
export function terms(input: string, limit = 512): Term[] {
  const text = input
    .normalize('NFKD')
    .replace(/\p{M}/gu, '')
    .replace(/[’']s\b/giu, '')
  const result: Term[] = []
  for (const token of text.match(/[\p{L}\p{N}]+/gu) ?? []) {
    const word = token.toLowerCase()
    result.push({ word, key: stem(word), proper: /^\p{Lu}/u.test(token) })
    if (result.length >= limit) break
  }
  return result
}
export const keySet = (xs: readonly Term[]) => new Set(xs.map((x) => x.key).filter(Boolean))
export const sequence = (xs: readonly Term[]) => xs.map((x) => x.word).join(' ')
export const ratio = (part: number, total: number) => part / Math.max(1, total)
export function overlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size > b.size) return overlap(b, a)
  let n = 0
  for (const k of a) if (b.has(k)) n++
  return n
}

/** The index is independent of document order and has no question history. */
export class TitleIndex {
  readonly content = new ContentIndex()
  addBody(doc: Source & { text: string }) {
    this.content.add(doc.id, this.titles.get(doc.id)?.terms ?? [], terms(doc.text.slice(0, 3072), 320))
  }
  readonly titles = new Map<string, Title>()
  private readonly links = new Map<string, Map<string, Mention>>()
  private linkCount = 0
  private readonly names = new Map<string, Names>()
  private readonly postings = new Map<string, string[]>()

  constructor(docs: readonly Source[]) {
    for (const doc of docs) {
      // A source without a usable title still participates in body
      // retrieval. Never turn a truncated title into an exact alias.
      const name = doc.title.length <= 256 ? doc.title : ''
      const xs = terms(name, 32)
      const short = terms(name.replace(/\s*\([^()]{1,72}\)\s*$/u, ''), 32)
      const keys = keySet(xs)
      const alias = sequence(short)
      this.titles.set(doc.id, { original: doc.title, terms: xs, keys, alias, occurrences: 0 })
      for (const key of keys) {
        const posting = this.postings.get(key)
        if (posting) posting.push(doc.id)
        else this.postings.set(key, [doc.id])
      }
      this.add(doc.id, xs, true)
      if (short.length < xs.length) this.add(doc.id, short, false)
      if (short.length > 1 && /^(?:the|an|a)$/u.test(short[0].word)) this.add(doc.id, short.slice(1), false)
    }
    const freq = new Map<string, number>()
    for (const t of this.titles.values()) freq.set(t.alias, (freq.get(t.alias) ?? 0) + 1)
    for (const t of this.titles.values()) t.occurrences = t.alias ? freq.get(t.alias)! : 1
  }
  private add(id: string, xs: Term[], exact: boolean) {
    if (!xs.length || xs.length > 16) return
    const head = xs[0].word
    if (xs.length === 1 && (head.length < 3 || skip.has(head) || /^\d+$/u.test(head))) return
    let bucket = this.names.get(head)
    if (!bucket) {
      bucket = { byName: new Map(), lengths: [] }
      this.names.set(head, bucket)
    }
    if (!bucket.lengths.includes(xs.length)) bucket.lengths.push(xs.length)
    if (xs.length > 1) (bucket.second ??= new Set()).add(xs[1].word)
    const name = sequence(xs)
    const matches = bucket.byName.get(name)
    if (matches) matches.push({ id, exact })
    else bucket.byName.set(name, [{ id, exact }])
  }
  weight(key: string) {
    return Math.log(1 + (this.titles.size + 1) / ((this.postings.get(key)?.length ?? 0) + 1))
  }
  /** Body mentions only depend on the current snapshot. Keep bounded
   * edge lists containing offsets and target IDs, never unverified text. */
  references(id: string, body: readonly Term[]) {
    const existing = this.links.get(id)
    if (existing) return existing
    const edges = this.mentions(body)
    edges.delete(id)
    if (this.linkCount + edges.size <= 65_536 && this.titles.has(id)) {
      this.linkCount += edges.size
      this.links.set(id, edges)
    }
    return edges
  }
  /** Match whole token spans, with parenthetical and leading-article aliases.
   * Disambiguation remains a job for the ranker. */
  mentions(xs: readonly Term[], cap = 80): Map<string, Mention> {
    const found = new Map<string, Mention>()
    for (let i = 0; i < xs.length; i++) {
      const bucket = this.names.get(xs[i].word)
      if (!bucket) continue
      const multi = i + 1 < xs.length && bucket.second?.has(xs[i + 1].word)
      for (const len of bucket.lengths) {
        if (i + len > xs.length || (!multi && len > 1)) continue
        let seq = xs[i].word
        for (let j = 1; j < len; j++) seq += ' ' + xs[i + j].word
        const group = bucket.byName.get(seq)
        if (!group || group.length > 16) continue
        for (const { id, exact } of group) {
          const old = found.get(id)
          if (!old || len > old.end - old.start || (exact && !old.exact))
            found.set(id, { start: i, end: i + len, exact, frequency: group.length })
          if (found.size >= cap) return found
        }
      }
    }
    return found
  }
  /** Titles can be absent from the body of an otherwise relevant source. */
  candidates(q: readonly Term[], mentions: Map<string, Mention>, limit: number) {
    const votes = new Map<string, number>()
    for (const key of keySet(q)) {
      const list = this.postings.get(key)
      if (!list || list.length > 768) continue
      const w = this.weight(key)
      for (const id of list) votes.set(id, (votes.get(id) ?? 0) + w)
    }
    for (const id of mentions.keys()) if (!votes.has(id)) votes.set(id, 0)
    const scored = Array.from(votes, ([id, n]) => {
      const title = this.titles.get(id)!
      const m = mentions.get(id)
      return {
        id,
        value:
          n / Math.sqrt(Math.max(1, title.keys.size)) +
          (m ? 30 + 5 * (m.end - m.start) + Number(m.exact) - Math.log(m.frequency) : 0),
        title: title.original,
      }
    })
    return scored
      .sort((a, b) => b.value - a.value || a.title.localeCompare(b.title))
      .slice(0, limit)
      .map((s) => s.id)
  }
}
