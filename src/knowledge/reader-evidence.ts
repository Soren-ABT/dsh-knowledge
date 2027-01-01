import { containsStrictIdentifier, extractStrictIdentifiers, isRecordKey } from './identifier.js'
import { currentRecord, focusedRecord, matchesSelection, recordRelevance, selectionKeys } from './record-links.js'
import { relatedPassages } from './reader-links.js'
import { searchHitOf } from './search-context.js'
import { recordEligible, snapshotCurrent, sourceLibrary } from './source-library.js'
import type { Store } from './store.js'
import type { KnowledgeChunk, SearchHit } from './types.js'

const spaces = (text: string) => text.trim().replace(/\s+/gu, ' ')
type Lookup = (baseId: string, key: string) => Promise<readonly SearchHit[]>
export type ReaderHit = SearchHit & { readerRange?: [number, number] }

// One comparison sheet can contain several near-identical model codes.
// Retain only a complete, uniquely attributable sentence from that sheet.
function singleRecord(text: string, title: string, key: string): [number, number] | undefined {
  if (!currentRecord(text, title) || !containsStrictIdentifier(text, { kind: 'compound', value: key })) return
  let range: [number, number] | undefined
  for (const match of text.matchAll(/[^\n]+?(?:[。！？!?]|\.(?=\s|$)|(?=\n|$))/gu)) {
    const line = match[0]
    if (!matchesSelection(line, title, key)) {
      // Explicit compatibility statements can name both the product and
      // its accessory. Do not follow the accessory identifier recursively.
      const ids = extractStrictIdentifiers(line).filter(isRecordKey)
      if (ids.length !== 2 || ids[0].value.toLowerCase() !== key
        || !/\b(?:pairs? with|compatible with|connects? to|requires?|uses?)\b|配套|适配|兼容|连接到/iu.test(
          line.slice(line.indexOf(ids[0].value) + key.length, line.indexOf(ids[1].value)))) continue
    }
    if (range) return
    range = [match.index, match.index + line.length]
  }
  return range
}

// Retain the original chunk for reference validation. Locate complete
// sentence boundaries in UTF-16 offsets before trimming a long paragraph.
function around(text: string, selection: string): [number, number] | undefined {
  if (text.length <= 512 || selection.length > 224) return
  const at = text.indexOf(selection)
  if (at < 0 || at !== text.lastIndexOf(selection)) return
  const before = Math.max(0, at - 128)
  const after = at + selection.length
  const boundary = /[。！？!?\n]|\.(?=\s)/gu
  const left = before ? boundary.exec(text.slice(before, at)) : undefined
  const end = Math.min(text.length, after + 156)
  const right = end < text.length ? [...text.slice(after, end).matchAll(/[。！？!?\n]|\.(?=\s)/gu)].at(-1) : undefined
  if ((before && !left) || (end < text.length && !right)) return
  return [left ? before + left.index + 1 : 0, right ? after + right.index + 1 : end]
}

// The host serializes a reader selection as plain Markdown. No part of
// that Markdown is an ID, a capability or a reason to expand library scope.
export async function readerEvidence(store: Store, bases: readonly string[], title: string, selected: string,
  question: string, signal: AbortSignal, lookup: Lookup) {
  const keys = selectionKeys(selected, title)
  if (keys.length > 2 || question.length > 1024) return
  const requested = extractStrictIdentifiers(question).filter(isRecordKey)
  const id = store.catalog.uniqueTitle(bases, title)
  const doc = id && store.getDocument(id)
  if (!doc || doc.incomplete || doc.embeddingProgress || !bases.includes(doc.baseId)) return
  const { baseId } = doc
  const versions = bases.map(b => store.catalog.metadataRevision(b))
  const revision = store.retrievalLane?.sourceRevision?.(baseId)
  const current = () => !signal.aborted && bases.every((b, i) => versions[i] === store.catalog.metadataRevision(b))
    && revision === store.retrievalLane?.sourceRevision?.(baseId)
  const live = (chunk: KnowledgeChunk, docId: string) => {
    const source = store.getDocument(docId)
    return source && source.baseId === baseId && !source.incomplete && !source.embeddingProgress
      && chunk.docId === docId && chunk.baseId === baseId && source.processing?.revision === chunk.processingRevision
      && !chunk.sourceSpans?.some(span => span.revision !== source.processing?.revision)
  }
  const excerpt = spaces(selected)
  const exact = (text: string) => spaces(text).includes(excerpt)
    && keys.every(value => containsStrictIdentifier(text, { value, kind: 'compound' }))

  // Long PDFs use bounded index lookups, never a full-document hydration
  // for each turn. Reuse this same lookup if a companion also needs it.
  const pending = new Map<string, Promise<readonly SearchHit[]>>()
  function lexical(key: string) {
    if (!pending.has(key)) pending.set(key, lookup(baseId, key))
    return pending.get(key)!
  }
  let anchor: KnowledgeChunk | undefined
  if (doc.chunkCount <= 16) {
    const chunks = store.listChunksByDoc(doc.id, 16, 0, false)
    anchor = chunks.find(chunk => live(chunk, doc.id) && exact(chunk.text))
  } else {
    const candidates = await lexical(keys[0] ?? excerpt.slice(0, 128))
    const hit = candidates.find(hit => hit.docId === doc.id && exact(hit.text))
    if (!current() || !hit) return
    anchor = store.getChunk(hit.chunkId, false)
  }
  if (!anchor || !live(anchor, doc.id) || !exact(anchor.text)) return
  // A sentence immediately following the highlighted one may be the
  // missing detail. Do not score overlap with the highlight itself.
  const readerRange = around(anchor.text, selected)
  const section = readerRange ? anchor.text.slice(...readerRange) : anchor.text
  const remainder = spaces(section).replace(excerpt, ' ')
  const short = section.length <= 512 && excerpt.length >= 4 && currentRecord(section, doc.title)
  const adjacent = short && !keys.length ? selectionKeys(section, doc.title) : []
  // A bare selection may omit the identifier in the same short paragraph.
  // Only extend through a single current key, and include its visible proof.
  const linkKeys = adjacent.length === 1 ? adjacent : keys
  if (requested.some(key => !linkKeys.includes(key.value.toLowerCase()))) return
  const wanted = requested.length ? linkKeys.filter(key => requested.some(id => id.value.toLowerCase() === key)) : linkKeys
  const extra = recordRelevance(question, remainder)
  const local = short && remainder.trim() && adjacent.length <= 1
    && !extractStrictIdentifiers(remainder).some(key => isRecordKey(key) && !linkKeys.includes(key.value.toLowerCase()))
    ? searchHitOf(anchor, { id: anchor.id, score: extra }) : undefined
  const nearby: ReaderHit[] = local ? [{ ...local, documentTitle: doc.title, readerRange }] : []
  if (!wanted.length || (!wanted.some(value => isRecordKey({ value, kind: 'compound' }))
    && /\p{Script=Han}/u.test(section) && /[a-z]/iu.test(section))) {
    if (!short || !current() || adjacent.length > 1) return
    const origin = { ...searchHitOf(anchor, { id: anchor.id, score: 0 })!, text: section, documentTitle: doc.title }
    const related = await relatedPassages(origin, excerpt, question, async query => {
      if (!current()) return []
      const found = await lexical(query)
      if (!current()) return []
      return found.filter(hit => {
        const chunk = store.getChunk(hit.chunkId, false)
        return chunk && live(chunk, hit.docId) && hit.text === chunk.text
      })
    })
    return { hits: [...nearby, ...related], current }
  }

  // The existing SQLite-backed snapshot stores postings only. Avoid
  // constructing a full title index for large or long-document libraries.
  const snapshot = recordEligible(store, baseId) && store.catalog.summary(baseId).charCount <= 96_000
    ? await sourceLibrary(store, baseId, () => signal.throwIfAborted(), signal, true) : undefined
  if (!current() || (snapshot && !snapshotCurrent(store, snapshot))) return
  const groups = snapshot?.records?.selection(doc.id, wanted)
  const hits: ReaderHit[] = []
  for (const [i, key] of wanted.entries()) {
    const members = groups?.[i] ?? []
    if (members.length > 7) return
    let chunks: KnowledgeChunk[]
    if (members.length) {
      chunks = store.listChunksByIndexRanges(members.map(docId => ({ docId, fromIdx: 0, toIdx: 0 })), false)
    } else {
      // Free-form aliases require a unique declaration and destination in
      // the snapshot. A mere lexical match cannot establish that relation.
      if (!isRecordKey({ kind: 'compound', value: key })) continue
      const found = await lexical(key)
      if (!current()) return
      chunks = found.filter(hit => hit.baseId === baseId && hit.docId !== doc.id).flatMap(hit => {
        const chunk = store.getChunk(hit.chunkId, false)
        return chunk && chunk.docId === hit.docId && chunk.text === hit.text ? [chunk] : []
      })
    }
    const facts: ReaderHit[] = []
    for (const chunk of chunks) {
      if (chunk.docId === doc.id || !live(chunk, chunk.docId)) continue
      const source = store.getDocument(chunk.docId)!
      if (exact(chunk.text)) continue
      const whole = matchesSelection(chunk.text, source.title, key)
      const span = whole ? undefined : singleRecord(chunk.text, source.title, key)
      if (!whole && !span) continue
      if (/\b(?:advertised?|advertises|rated|theoretical|up to)\b|标称|理论值|宣传值/iu.test(chunk.text)
        && /\b(?:measured?|observed?|test(?:ed)?|did we get|actual)\b|实测|实际|测试/iu.test(anchor.text + ' ' + question)
        && !/\b(?:advertised?|rated|theoretical|specification)\b|标称|理论值/iu.test(question)) continue
      // A record for the container of an item is not a measurement of its
      // contents. The same identifier may be printed on both.
      if (/\b(?:weigh|weight|heavy|grams?|kilograms?)\b|重量|多重/iu.test(question)
        && /\b(?:envelope|package|packaging|case|box|container|wrapper|carton) (?:of|for|holding)\b|包装(?:箱|袋|盒)?(?:重|净重)|空箱/iu.test(chunk.text)
        && !/\b(?:envelope|package|packaging|case|box|container|wrapper|carton)\b|包装|箱|袋|盒/iu.test(selected + ' ' + question)) continue
      const score = recordRelevance(question, chunk.text)
      const hit = searchHitOf(chunk, { id: chunk.id, score })
      if (hit) facts.push({ ...hit, documentTitle: source.title, readerRange: span })
    }
    facts.sort((a, b) => b.score - a.score)
    hits.push(...(focusedRecord(question, facts) ? facts.slice(0, 1) : facts))
  }
  // A Chinese field name need not occur in the English companion or
  // vice versa. Suppress weak matches only for a self-contained sentence
  // followed by a local answer, never for a bare serial number.
  if (local && extra && !adjacent.length && /[。！？.!?]$/u.test(excerpt)
    && hits.every(hit => hit.score === 0)) return { hits: nearby, current }
  if (local && (adjacent.length || extra || !hits.length)) hits.unshift(...nearby)
  if (hits.length > 3) return
  return { hits, current }
}
