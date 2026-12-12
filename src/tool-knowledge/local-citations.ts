import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { parseOriginalSourceUrl } from '../knowledge/citations.js'

type Message = GenerateOptions['messages'][number]
interface Source {
  href: string
  label: string
  doc: string
  chunk: string
  research: boolean
}

const link = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,1024}\/knowledge\/documents\/[^\s)]{1,1024})\)/g
const markdown = (source: Source) => `[${source.label}](${source.href})`

/** One request owns its source handles. Never ask LFM3 to generate file URLs or revision IDs. */
export class LocalCitations {
  private readonly entries = new Map<Message, string>()
  private readonly sources: Source[] = []
  private readonly used = new Set<string>()
  private pending = ''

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
    return content.replace(link, (full: string, label: string, href: string) => {
      const target = parseOriginalSourceUrl(href, this.origin)
      if (!target) return kind || entry.role === 'assistant' ? label : full
      if (!kind || !target.chunkId) return label === '↗ original' ? '' : label
      let index = this.sources.findIndex(item => item.href === href)
      if (index < 0) {
        index = this.sources.length
        this.sources.push({ href, label, doc: target.documentId, chunk: target.chunkId, research: false })
      }
      if (kind === 'knowledge_research') this.sources[index]!.research = true
      return `${label} [K${index + 1}]`
    })
  }

  get instructions(): string {
    return this.sources.length
      ? 'Use the supplied [K1], [K2] style references after supported claims. The interface turns them into links. Omit raw document IDs and URLs.'
      : ''
  }

  // Resolve a whole source label before emitting Markdown. Bound the delay on
  // long, unbroken paragraphs and keep the ordinary chat stream untouched.
  push(text: string, end = false): string {
    if (!this.sources.length) return text
    this.pending += text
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
    const explicit = new Set<Source>()
    const handles = /\[K([1-9]\d{0,5})\]/gi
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
        this.used.add(source.doc)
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
    return line.replace(handles, (_, number: string) => {
      const source = this.sources[Number(number) - 1]
      if (!source || inline.has(source)) return ''
      this.used.add(source.doc)
      return markdown(source)
    })
  }

  remaining(answer: string): string {
    const links: string[] = []
    for (const source of this.sources) {
      if (!source.research || this.used.has(source.doc) || answer.includes(source.href)) continue
      this.used.add(source.doc)
      links.push(markdown(source))
      if (links.length === 8) break
    }
    return links.length ? '\n\n' + links.join(' · ') : ''
  }
}
