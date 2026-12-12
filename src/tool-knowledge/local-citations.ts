import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { locateCitationText } from '../knowledge/citation-text.js'
import { parseOriginalSourceUrl, withExcerpt } from '../knowledge/citations.js'

type Message = GenerateOptions['messages'][number]
interface Source {
  href: string
  label: string
  doc: string
  chunk: string
  research: boolean
  passage?: string
}

const link = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,1024}\/knowledge\/documents\/[^\s)]{1,1024})\)/g
const markdown = (source: Source) => `[${source.label}](${source.href})`

/** One request owns its source handles. Never ask LFM3 to generate file URLs or revision IDs. */
export class LocalCitations {
  private readonly entries = new Map<Message, string>()
  private readonly sources: Source[] = []
  private readonly used = new Set<string>()
  private readonly researchHandles = new Map<string, number | null>()
  private pending = ''
  private firstLine = true
  private bibliography = false
  private readonly listed = new Set<string>()

  constructor(turn: readonly Message[], private readonly origin?: string) {
    if (!origin) return
    const calls = new Map(turn.flatMap(m => m.role !== 'assistant' ? [] : m.content.flatMap(b =>
      b.type === 'tool-call' ? [[b.id, b.name] as const] : [])))
    for (const entry of turn) {
      const name = entry.role === 'tool' && !entry.isError ? calls.get(entry.toolCallId) : undefined
      if (String(entry.source?.kind) === 'dsh-knowledge' || name === 'knowledge_search' || name === 'knowledge_research' ||
        name === 'knowledge_get_document' || name === 'knowledge_read_document') {
        this.entries.set(entry, name ?? 'context')
      }
    }
  }

  prompt(entry: Message, content: string): string {
    if (!this.origin || entry.source?.kind === 'user') return content
    const kind = this.entries.get(entry)
    // History is still readable, but its handles must not alias the current evidence.
    const pages: Array<{ start: number; end: number; marker: string }> = []
    const bodyStart = kind === 'knowledge_read_document' ? content.indexOf('\n') + 1 : 0
    const bodyEnd = bodyStart ? content.lastIndexOf('\n\nCite each passage with its supplied link.\n') : -1
    const rendered = content.replace(link, (full: string, label: string, href: string, offset: number) => {
      const target = parseOriginalSourceUrl(href, this.origin)
      if (!target) return kind || entry.role === 'assistant' ? label : full
      if (!kind || !target.chunkId) return label === '↗ original' ? '' : label
      let index = this.sources.findIndex(item => item.href === href)
      if (index < 0) {
        index = this.sources.length
        this.sources.push({ href, label, doc: target.documentId, chunk: target.chunkId, research: false })
      }
      if (bodyStart && offset > bodyEnd && target.pageIndex !== undefined) {
        const span = /\[chunk \d+; span=(\d+)-(\d+)\] $/.exec(content.slice(Math.max(0, offset - 70), offset))
        if (span) {
          const start = bodyStart + Number(span[1]), end = bodyStart + Number(span[2])
          if (start < end && end <= bodyEnd) {
            this.sources[index]!.passage = content.slice(start, end)
            pages.push({ start, end, marker: `[Page ${target.pageIndex + 1}] [K${index + 1}]` })
          }
        }
      }
      if (kind === 'knowledge_research') {
        this.sources[index]!.research = true
        // A source number belongs to the result that introduced it. Never
        // assume S2 is the second hit or reuse an ambiguous number across runs.
        const ref = /(?:^|\n)\[(S[1-9]\d{0,5})\] $/.exec(content.slice(Math.max(0, offset - 12), offset))?.[1]
        if (ref) {
          const prior = this.researchHandles.get(ref)
          this.researchHandles.set(ref, prior === undefined || prior === index ? index : null)
          return label
        }
      }
      return `${label} [K${index + 1}]`
    })
    if (!pages.length || !rendered.startsWith(content.slice(0, bodyEnd))) return rendered
    let position = 0
    const segments: string[] = []
    for (const page of pages.sort((a, b) => a.start - b.start)) {
      if (page.start < position) return rendered
      segments.push(rendered.slice(position, page.start), page.marker, '\n', rendered.slice(page.start, page.end), '\n')
      position = page.end
    }
    return segments.join('') + rendered.slice(position)
  }

  get instructions(): string {
    if (!this.sources.length) return ''
    const lead = 'First line of your final reply: the direct answer in bold, or what is unknown. No preamble. Then explain briefly. '
    if (this.researchHandles.size) {
      return lead + 'Cite each fact inline with the supplied [S1] style reference. These references are clickable links. The interface adds the Sources list.'
    }
    return lead + 'Cite facts inline with [K1], [K2] style references. The interface adds links and a Sources list. Omit raw document IDs and URLs.'
  }

  // Resolve a whole source label before emitting Markdown. Bound the delay on
  // long, unbroken paragraphs and keep the ordinary chat stream untouched.
  push(text: string, end = false): string {
    if (!this.sources.length) return text
    this.pending += text
    // An occasional local reply puts evidence before an explicitly labelled
    // answer. Move that paragraph intact, including its citations. Keep the
    // normal line stream for replies that already start with an answer.
    if (this.firstLine) {
      const start = this.pending.trimStart()
      if (!end && !start.includes('\n') && start.length < 768) return ''
      if (/^(?:#{1,6} )?(?:\*\*)?(?:based on (?:the |these )?(?:evidence|documents|sources|findings)|evidence|findings|analysis|calculation|here(?:'s| is) (?:the |a )?breakdown)\b/i.test(start)) {
        if (!end && this.pending.length < 16384) return ''
        if (end && !/^(?: {0,3})(?:```|~~~)/m.test(start)) {
          const matches = [...start.matchAll(/^(?:#{1,6} )?(?:\*\*)?((?:direct |final )?answer)(?:\*\*)?:(?:\*\*)?[ \t]*\S.*$/gim)]
          const lead = matches.find(m => /^direct /i.test(m[1]!)) ?? matches[0]
          if (lead) {
            const rest = start.slice(lead.index).split(/\n\s*\n/, 1)[0]!
            const before = start.slice(0, lead.index).trimEnd().replace(/\n---$/, '').trimEnd()
            this.pending = [rest, before, start.slice(lead.index + rest.length).trimStart()].filter(Boolean).join('\n\n')
          }
        }
      }
      this.firstLine = false
    }
    let out = ''
    while (this.pending) {
      const newline = this.pending.indexOf('\n')
      let take = newline >= 0 ? newline + 1 : this.pending.length
      if (!end && newline < 0) {
        if (take < 768) break
        take = this.pending.lastIndexOf(' ', 640) + 1
        if (take < 320) take = 640
      }
      out += this.resolve(this.pending.slice(0, take))
      this.pending = this.pending.slice(take)
    }
    return out
  }

  private resolve(line: string): string {
    // The local model may wrap a handle in a copied search label, or
    // use the source metadata as a Markdown URL. Require exact agreement.
    line = line.replace(/\[(?:source:\s*)?([^\[\]\n]{1,200}?)\s+(\[K(\d+)\])(?:,\s*docId=([\w-]+))?\]/gi,
      (full, title, handle, n, id) => {
        const source = this.sources[Number(n) - 1]
        return source && title === source.label && (!id || source.doc === id) ? handle : full
      })
    line = line.replace(/\[([^\[\]\n]{1,200})\]\((?:baseId=[\w-]+;\s*)?docId=([\w-]+);\s*chunkId=([\w-]+)\)/gi,
      (full, title, doc, chunk) => {
        const index = this.sources.findIndex(item => item.doc === doc && item.chunk === chunk && item.label === title)
        return index < 0 ? full : '[K' + (index + 1) + ']'
      })
    if (this.researchHandles.size) {
      line = line.replace(/\[(S[1-9]\d{0,5})\](?!\()/gi, (full, ref: string) => {
        const index = this.researchHandles.get(ref.toUpperCase())
        return index == null ? full : '[K' + (index + 1) + ']'
      })
    }
    // Resolve placeholder links only against unique, tool-supplied records.
    line = line.replace(/\[([^\[\]\n]{1,200})\]\(https?:\/\/(?:\.{3}|…)\/([\w-]+)\)(?: \(chunk \d+\))?/gi,
      (_, title, id) => {
        const matches = this.sources.filter(s => s.doc === id && s.label.replace(/, p\. \d+$/, '') === title)
        const verified = matches.filter(s => s.research)
        const [only, other] = verified.length ? verified : matches
        return only && !other ? '[K' + (this.sources.indexOf(only) + 1) + ']' : title
      })
    // A generated bibliography sometimes uses a plain bracketed title
    // followed by the internal source metadata instead of a handle.
    line = line.replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[([^\]\n]{1,200})\](?![\[(])([^\n]*)/,
      (full, bullet, label, tail: string) => {
        const doc = /\bdocId=([\w-]+)/i.exec(tail)?.[1]
        const matches = this.sources.filter(item => item.label === label && (!doc || item.doc === doc))
        if (matches.length !== 1) return full
        return bullet + '[K' + (this.sources.indexOf(matches[0]!) + 1) + ']' +
          tail.replace(/\s*\(\[source:[^\]\n]*\bid=[\w-]+[^\]\n]*\]\)\s*$/i, '')
      })
    const explicit = new Set<Source>()
    const handles = /\[K([1-9]\d{0,5})\]/gi
    // An exact quote may bind to another page of the same document.
    // Never switch documents, infer from a date alone or guess between repeats.
    const references = [...line.matchAll(handles)]
    if (references.length === 1) {
      const cited = this.sources[Number(references[0]![1]) - 1]
      if (cited?.passage && !cited.research) {
        const phrase = line.match(/["“]([^"”\n]{18,600})["”]/)?.[1] ??
          line.split(references[0]![0])[0]!.replace(/^\s*(?:[-*>]|\d+[.)])\s+/, '').replaceAll('**', '').replace(/[\s(]+$/, '')
        if (phrase.length >= 18 && phrase.length <= 600 && phrase.split(/\s+/).length >= 4) {
          const matches = this.sources.flatMap(s => {
            if (s.doc !== cited.doc || !s.passage || s.research) return []
            const range = locateCitationText(s.passage, s.passage, () => [], phrase)
            return range ? [{ s, range }] : []
          })
          if (matches.length === 1) {
            const { s, range } = matches[0]!
            const href = withExcerpt(s.href, range)
            let target = this.sources.findIndex(item => item.href === href)
            if (target < 0) target = this.sources.push({ ...s, href, passage: undefined }) - 1
            line = line.replace(references[0]![0], '[K' + (target + 1) + ']')
          }
        }
      }
    }
    for (const match of line.matchAll(handles)) {
      const source = this.sources[Number(match[1]) - 1]
      if (source) explicit.add(source)
    }

    // LFM3 sometimes quotes the exact title and a document UUID instead of
    // emitting the handle. Only recover an unambiguous passage in this turn.
    const inline = new Set<Source>()
    for (const source of this.sources) {
      const title = source.label.replace(/, p\. \d+$/, '')
      if (!title || !line.includes(title) || inline.has(source)) continue
      const matches = this.sources.filter(other => other.label.replace(/, p\. \d+$/, '') === title)
      if (matches.length > 1 && !(explicit.has(source) && matches.filter(item => explicit.has(item)).length === 1)) continue
      const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const pattern = new RegExp('(?<![\\p{L}\\p{N}/_\\[\\x60-])(?:\\*\\*)?' + escaped + '(?:\\*\\*)?(?![\\p{L}\\p{N}\\]\\x60_-])', 'u')
      line = line.replace(pattern, (label: string, pos: number) => {
        if (line.slice(0, pos).lastIndexOf('[') > line.slice(0, pos).lastIndexOf(']')) return label
        inline.add(source)
        this.used.add(source.href)
        return markdown(source)
      })
      if (inline.has(source)) {
        for (const suffix of ['(id `' + source.doc + '`)', '(docId `' + source.doc + '`)', '[' + source.doc + ']']) {
          line = line.replace(' ' + suffix, '')
        }
      }
    }
    for (const source of new Set([...inline, ...explicit])) {
      line = line.replace(' [docId=' + source.doc + ']', '')
    }
    const resolved = line.replace(handles, (_, number: string) => {
      const source = this.sources[Number(number) - 1]
      if (!source || inline.has(source)) return ''
      this.used.add(source.href)
      return markdown(source)
    })
    if (!this.researchHandles.size) return resolved
    if (/^(?:#{1,6}\s+)?(?:\*\*)?(?:sources|citations|references)[:：]?(?:\*\*)?[:：]?$/i.test(resolved.trim())) {
      if (this.bibliography) return ''
      this.bibliography = true
    }
    if (this.bibliography) {
      for (const source of this.sources) {
        if (!resolved.includes(markdown(source))) continue
        const duplicate = this.listed.has(source.href)
        this.listed.add(source.href)
        // Never discard a quote or caveat. Only suppress redundant bare
        // placeholder links after an already-linked entry for that passage.
        const rest = resolved.replace(markdown(source), '').trim()
        if (duplicate && /^(?:[-*]?\s*)(?:,\s*p\.\s*\d+\s*)?[—–-]\s*https?:\/\/(?:\.{3}|…)\/[^\s/]+(?:\s+\(p\.\s*\d+\))?$/i.test(rest)) return ''
      }
    }
    return resolved
  }

  footer(answer: string, chinese: boolean): string {
    const candidates = this.sources.filter(source => this.used.has(source.href) || source.research)
    if (!candidates.length) return ''
    const heading = /^(?:#{1,6}\s+)?(?:\*\*)?(?:sources|citations|references|参考资料|来源|引用)[:：]?(?:\*\*)?[:：]?[ \t]*$/gim
    const start = [...answer.matchAll(heading)].at(-1)?.index
    const existing = start === undefined ? '' : answer.slice(start)
    const missing = candidates.filter(source => !existing.includes(source.href))
    if (!missing.length) return ''
    const prefix = existing ? '\n' : chinese ? '\n\n**来源**\n\n' : '\n\n**Sources**\n\n'
    return prefix + missing.map(source => '- ' + markdown(source)).join('\n')
  }
}
