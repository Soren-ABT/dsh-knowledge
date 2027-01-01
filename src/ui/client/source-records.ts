import { isSourceReference, MAX_SOURCE_REFS, type SourceReference } from '../../knowledge/source-reference.js'
import type { Translate } from './locales.js'

type SourceMeta = { knowledgeSources?: unknown }
type Body = { content?: readonly { type?: string; text?: string }[] }
export type Call = { root?: Body & { kind: string; isError?: boolean; call?: { name?: string }; meta?: SourceMeta } }
export type Background = Body & { source?: SourceMeta & { kind?: string } }
export type Closing = { closing?: null | { status?: string; blocks: readonly { kind: string; text?: string }[] } }
export type LiteralMatch = { text: string; source: SourceReference }

/** Two quotes may start with the same words but end at different offsets. */
export function sourceKey(ref: SourceReference): string {
  return ref.focus ? ref.fingerprint + '-' + ref.focus.start + '-' + ref.focus.end : ref.fingerprint
}

/** A turn can contain different documents with identical titles and several
 * ranges of one chunk. Keep the original positions for previous/next. */
export function readerDocuments(items: readonly SourceReference[], t: Translate) {
  const groups: { title: string; positions: number[] }[] = []
  const labels = new Map<string, { title: string; prefix: string; part: string; detail: string }>()
  for (const [i, item] of items.entries()) {
    const group = groups.find(({ positions }) => {
      const first = items[positions[0]]
      return first.baseId === item.baseId && first.docId === item.docId
    })
    if (group) group.positions.push(i)
    else groups.push({ title: item.title.trim() || t('readerUntitled'), positions: [i] })
  }
  const names = groups.map(g => g.title.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' '))
  for (const [i, group] of groups.entries()) {
    const duplicate = names.indexOf(names[i]) !== names.lastIndexOf(names[i])
    const prefix = duplicate ? t('readerDocument').replace('{n}', String(i + 1)) + ' · ' : ''
    group.title = prefix + group.title
    for (const pos of group.positions) {
      const ref = items[pos]
      const ranges = group.positions.filter(p => items[p].chunkId === ref.chunkId)
      const part = ranges.length > 1 ? ' · ' + t('readerPart').replace('{n}', String(ranges.indexOf(pos) + 1)) : ''
      const detail = t('readerChunk').replace('{n}', String(ref.index + 1)) + part
      labels.set(ref.fingerprint, { title: group.title, prefix, part, detail: group.positions.length > 1 ? detail : '' })
    }
  }
  return { groups, labels }
}

/** Keep retrieval order and one stop per locator. A direct click may
 * override this default when a passage contains several literal quotes. */
export function readerItems(retrieved: SourceReference[], quotes: readonly LiteralMatch[]): SourceReference[] {
  if (!quotes.length) return retrieved
  return retrieved.map(ref => quotes.find(q => q.source.fingerprint === ref.fingerprint)?.source ?? ref)
}

/** Only host records of successful searches and plugin contexts participate. A number in prose is not a citation. */
export function turnSources(calls: readonly Call[], backgrounds: readonly Background[]): SourceReference[] {
  const sources = new Map<string, SourceReference>()
  const add = (items: unknown) => {
    if (!Array.isArray(items)) return
    for (const item of items.slice(0, MAX_SOURCE_REFS)) {
      if (!isSourceReference(item)) continue
      if (sources.size >= MAX_SOURCE_REFS) return
      // Focus is a reader selection, never proof that the answer quoted this
      // range. Only literalMatches can assign a focus to a turn result.
      if (item.focus) {
        const { focus, ...passage } = item
        sources.set(item.fingerprint, passage)
      } else sources.set(item.fingerprint, item)
    }
  }
  for (const { root } of calls) {
    if (root?.kind === 'tool-result' && !root.isError && root.call?.name === 'knowledge_search') add(root.meta?.knowledgeSources)
  }
  for (const { source } of backgrounds) {
    if (source?.kind === 'dsh-knowledge') add(source.knowledgeSources)
  }
  return Array.from(sources.values())
}

function messageText(body: Body): string {
  const block = body.content?.length === 1 ? body.content[0] : undefined
  return block?.type === 'text' && typeof block.text === 'string' ? block.text : ''
}

/** Bound the work per completed turn. Never interpret bare ranks, paraphrases or links as evidence. */
export function literalMatches(calls: readonly Call[], backgrounds: readonly Background[], tails: readonly Closing[]): LiteralMatch[] {
  const reply = tails.length === 1 ? tails[0].closing : null
  if (reply?.status !== 'settled' || reply.blocks.length > 256) return []
  const prose = reply.blocks.flatMap(b => b.kind === 'text' && typeof b.text === 'string' ? [b.text] : []).join('')
  if (prose.length > 32_768 || !/[“「"]/.test(prose)) return []
  const records: { text: string; refs: SourceReference[] }[] = []
  let size = 0
  const add = (body: Body, items: unknown) => {
    const text = messageText(body)
    if (!text || !Array.isArray(items)) return
    size += text.length
    if (size <= 131_072) records.push({ text, refs: items.slice(0, MAX_SOURCE_REFS).filter(isSourceReference) })
  }
  for (const { root } of calls) {
    if (root?.kind === 'tool-result' && !root.isError && root.call?.name === 'knowledge_search') add(root, root.meta?.knowledgeSources)
  }
  for (const m of backgrounds) if (m.source?.kind === 'dsh-knowledge') add(m, m.source.knowledgeSources)
  if (!records.length || size > 131_072) return []

  const literals = new Set<string>()
  let fence: string | undefined
  for (const line of prose.split(/\r?\n/)) {
    const delimiter = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (delimiter) {
      if (!fence) fence = delimiter
      else if (delimiter.startsWith(fence)) fence = undefined
      continue
    }
    if (fence || line.includes('`') || /^(?: {4}|\t)/.test(line)) continue
    for (const token of line.matchAll(/“([^“”]{8,360})”|「([^「」]{8,360})」|"([^"]{8,360})"/gu)) {
      const quote = (token[1] ?? token[2] ?? token[3]).trim()
      if (quote.length < 8 || !/\p{L}/u.test(quote) || /[\u0000-\u001f\uFFFD]/.test(quote)) continue
      literals.add(quote)
      if (literals.size === 12) break
    }
    if (literals.size === 12) break
  }
  const matches: LiteralMatch[] = []
  for (const quote of literals) {
    const locations = new Map<string, SourceReference>()
    let ambiguous = false
    for (const { text, refs } of records) {
      const pos = text.indexOf(quote)
      if (pos < 0) continue
      if (pos !== text.lastIndexOf(quote)) { ambiguous = true; break }
      // A substring may silently discard a sign, a decimal, or a word prefix.
      const left = text.slice(Math.max(0, pos - 24), pos)
      const before = left.at(-1) ?? ''
      const after = text.slice(pos + quote.length, pos + quote.length + 12)
      if ((/^\d/.test(quote) && /[+\-−\d.,<>≤≥]/.test(before))
        || (/^\d/.test(quote) && /[+\-−<>≤≥]\s*$/.test(left))
        || (/\d$/.test(quote) && /^(\d|\s*[%‰％]|[.,]\d)/.test(after))
        || (/(?:\b(?:not|never|without|no)\s+|(?:不|并非|不得|禁止|尚未|不可)\s*)$/iu.test(left) && /^\p{L}/u.test(quote))
        || (/^[a-z]/i.test(quote) && /[a-z]/i.test(before))
        || (/[a-z]$/i.test(quote) && /^[a-z]/i.test(after))) { ambiguous = true; break }
      const candidates = refs.filter(r => r.displayStart !== undefined && r.displayStart <= pos
        && pos + quote.length <= r.displayStart + r.end - r.start && r.displayStart + r.end - r.start <= text.length)
      if (candidates.length !== 1) { ambiguous = true; break }
      const r = candidates[0]
      const start = r.start + pos - r.displayStart!
      const source = { ...r, focus: { start, end: start + quote.length } }
      locations.set(JSON.stringify([r.baseId, r.docId, r.chunkId, r.revision, start]), source)
    }
    if (!ambiguous && locations.size === 1) matches.push({ text: quote, source: Array.from(locations.values())[0] })
    if (matches.length === 3) break
  }
  return matches
}
