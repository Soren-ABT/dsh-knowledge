import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { noteEvidence, preciseSource, type PassageReader, type PassageSource as Source } from './citation-passages.js'
import { excerptRange, parseOriginalSourceUrl } from '../knowledge/citations.js'

type Message = GenerateOptions['messages'][number]
const link = /\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]{1,1024}\/knowledge\/documents\/[^\s)]{1,1024})\)/g
const markdown = (source: Source) => `[${source.label}](${source.href})`

/** One request owns its source handles. Never ask LFM3 to generate file URLs or revision IDs. */
export class LocalCitations {
  private readonly entries = new Map<Message, string>()
  private readonly sources: Source[] = []
  private readonly used = new Map<string, Source>()
  private readonly researchHandles = new Map<string, number | null>()
  private pending = ''
  private firstLine = true
  private bibliography = false
  private fence = ''
  private hasBody = false
  private blockquote = ''

  constructor(turn: readonly Message[], private readonly origin?: string, private readonly read?: PassageReader) {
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
    const bodyEnd = bodyStart || kind === 'knowledge_get_document' ? content.lastIndexOf('\n\nCite each passage with its supplied link.\n') : -1
    let rendered = content.replace(link, (full: string, label: string, href: string, offset: number) => {
      const target = parseOriginalSourceUrl(href, this.origin)
      if (!target) return kind || entry.role === 'assistant' ? label : full
      if (!kind || !target.chunkId) return label === '↗ original' ? '' : label
      if (bodyEnd >= 0 && offset < bodyEnd) return full
      let index = this.sources.findIndex(item => item.href === href)
      if (index < 0) {
        index = this.sources.length
        this.sources.push({ href, label, doc: target.documentId, chunk: target.chunkId, research: false })
      }
      if (this.read && (kind === 'knowledge_search' || kind === 'context') && target.processingRevision && target.pageIndex !== undefined) {
        noteEvidence(this.sources[index]!, content, offset, target.processingRevision, this.read)
      }
      if (kind === 'knowledge_get_document' && bodyEnd >= 0 && this.read && target.processingRevision && target.pageIndex !== undefined) {
        const source = this.sources[index]!
        const passage = source.passage ?? this.read(source.doc, source.chunk, target.processingRevision)
        if (passage) {
          if (!source.passage) source.visible = []
          source.passage = passage
          source.visible?.push(content.slice(0, bodyEnd).replace(/\s+/gu, ' '))
        }
      }
      if (bodyStart && offset > bodyEnd && target.pageIndex !== undefined) {
        const span = /\[chunk \d+; span=(\d+)-(\d+)\] $/.exec(content.slice(Math.max(0, offset - 70), offset))
        if (span) {
          const start = bodyStart + Number(span[1]), end = bodyStart + Number(span[2])
          if (start < end && end <= bodyEnd) {
            this.sources[index]!.passage = content.slice(start, end)
            this.sources[index]!.visible = undefined
            pages.push({ start, end, marker: `[Page ${target.pageIndex + 1}] [K${index + 1}]` })
          }
        }
      }
      if (kind === 'knowledge_research') {
        if (content.slice(Math.max(0, offset - 14), offset).endsWith('Retrieved: ')) return ''
        const source = this.sources[index]!
        source.research = true
        const excerpt = excerptRange(new URL(href).searchParams.get('excerpt') ?? '')
        if (excerpt && this.read && target.processingRevision) {
          const text = this.read(source.doc, source.chunk, target.processingRevision)
          if (text && excerpt.end <= text.length) {
            source.passage = text
            source.visible = [text.slice(excerpt.start, excerpt.end).replace(/\s+/gu, ' ')]
          }
        }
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
    if (kind === 'knowledge_research') rendered = rendered.replace(/^Retrieved: $[\n]*/gm, '')
    if (kind === 'context' || kind === 'knowledge_search') {
      return rendered.replace(/\[source: [^\]\n]{0,1200}; chunkIndex=\d+; title=([^\]\n]+)\]/g, '[$1]')
    }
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
    const lead = 'Give the answer first, once, without a heading. Explain briefly using exact quotes. Ignore request metadata unless asked. '
    if (this.researchHandles.size) {
      return lead + 'For each supporting finding use “exact quote” [S1] with its own reference number. Cite the rules as well as the facts. The interface adds the Sources list. Omit your own list.'
    }
    return lead + 'After each quote put just its handle, for example “exact words” [K1]. The interface supplies filenames, links and the Sources list. Omit your own list.'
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
      if (/^(?:#{1,6} )?(?:\*\*)?(?:based on (?:the |these )?(?:evidence|documents|sources|findings|(?:scanned )?records)|evidence|findings|analysis|calculation|here(?:'s| is) (?:the |a )?breakdown)\b/i.test(start)) {
        if (!end && this.pending.length < 16384) return ''
        if (end && !/^(?: {0,3})(?:```|~~~)/m.test(start)) {
          const matches = [...start.matchAll(/^(?:#{1,6} )?(?:\*\*)?((?:direct |final )?answer)(?:\*\*)?:(?:\*\*)?[ \t]*\S.*$/gim)]
          const conclusion = /(?<=\btherefore:\n\n)\*\*[^\n]{10,500}[.!?]\*\*(?=\n|$)/i.exec(start)
          const lead = matches.find(m => /^direct /i.test(m[1]!)) ?? matches[0] ?? conclusion
          if (lead) {
            const rest = start.slice(lead.index).split(/\n\s*\n/, 1)[0]!
            const before = start.slice(0, lead.index).trimEnd().replace(/\n---$/, '').replace(/\s+Therefore:$/i, '').trimEnd()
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
        if (take < 4096) break
        take = this.pending.lastIndexOf(' ', 640) + 1
        if (take < 320) take = 640
      }
      out += this.resolve(this.pending.slice(0, take))
      this.pending = this.pending.slice(take)
    }
    return out
  }

  private resolve(line: string): string {
    const fence = /^\s*(```|~~~)/.exec(line)?.[1]
    if (fence) this.fence = this.fence === fence ? '' : (this.fence || fence)
    if (fence || this.fence) return line
    if (/^(?:#{1,6}\s+)?(?:\*\*)?(?:sources|citations|references|参考资料|来源|引用)[:：]?(?:\*\*)?[:：]?$/i.test(line.trim())) {
      this.bibliography = true
      return ''
    }
    // Some templates put the entire duplicate list on the heading line.
    if (/^\s*(?:\*\*)?(?:sources|citations|references):(?:\*\*)?\s+/i.test(line) &&
        !/https?:\/\//i.test(line) && (/\[[KS]\d+\]/i.test(line) ||
        this.sources.some(s => line.includes(s.label.replace(/, p\. \d+$/, ''))))) return ''
    if (this.hasBody && /^\s*(?:#{1,6} )?(?:\*\*)?(?:(?:direct |final )?answer in (?:one )?bold(?: sentence)?|answer \(bold\))(?=[:*\s])/i.test(line)) return ''
    if (this.bibliography && /^\s*(?:[-+*]|\d+[.)])?\s*\[/.test(line) &&
        (/\[[SK]\d+\]/i.test(line) || this.sources.some(source => line.includes(source.label.replace(/, p\. \d+$/, ''))))) {
      // The interface owns bibliographies. Keep substantive unquoted notes
      // from a supplied list, without duplicating the row or its metadata.
      const note = line.split(/\s+[—–]\s+/, 2)[1]?.trim()
      return note && !/^["“]|^https?:|^\[/.test(note) && !/\b(?:docId|chunkId|id)=/.test(note) ? note + '\n' : ''
    }
    if (this.bibliography && !line.trim()) return ''
    if (this.bibliography && /^\s*(?:\(?Note: )?(?:The )?(?:user-provided |request[- ]time |current )?(?:timestamp|time zone)\b/i.test(line)) return ''
    if (!this.hasBody) line = line.replace(/^\s*\*\*(?:(?:Direct |Final )?answer):(?:\*\*\s*|\s+(?=[^\n]*\*\*))/i,
      prefix => prefix.trimEnd().endsWith('**') ? '' : '**')
    if (!this.hasBody) line = line.replace(/^\s*(?:#{1,6} )?(?:\*\*)?Answer (?:\(bold\)|in (?:one )?bold sentence):(?:\*\*)?\s*/i, '')
    if (/^Based on /i.test(line)) line = line.replace(/ \(base `[a-f0-9-]{36}`\)/gi, '')
    if (line.trim()) this.hasBody = true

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
      line = line.replace(/\*\*(S[1-9]\d{0,5})\*\*(?=\s)/g, (full, ref) =>
        this.researchHandles.get(ref) == null ? full : '[' + ref + ']')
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
    if (this.bibliography && /^\s*[-+*]\s+/.test(line) && this.sources.some(s =>
      line.includes(s.label.replace(/, p\. \d+$/, '')) && /["“]/.test(line))) return ''
    // Only accept copied page labels from the current tool results. An
    // explicit matching chunk beats an inconsistent model-written page.
    line = line.replace(/\[([^\[\]\n]{1,200}?),?\s+p\.\s*(\d+)([^\[\]\n]{0,400})\](?!\()(?:[ \t]*\[?K\d+(?:\/K\d+)*\]?)?/gi,
      (full, title: string, page, metadata: string) => {
        const doc = /\bdocId=([\w-]+)/i.exec(metadata)?.[1]
        const chunk = /\bchunk(?:Id=|\s+)([\w-]+)/i.exec(metadata)?.[1]
        const pool = this.sources.filter(s => s.label.replace(/, p\. \d+$/, '') === title && (!doc || s.doc === doc))
        if (!pool.length) return doc || chunk ? title : full
        const candidates = pool.filter(s => chunk ? s.chunk === chunk : s.label === title + ', p. ' + Number(page))
        if (candidates.length !== 1) return title
        return '[K' + (this.sources.indexOf(candidates[0]!) + 1) + ']'
      })
    line = line.replace(/(\[K\d+\])(?:[ \t]*\1)+/gi, '$1')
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
      const named = matches.filter(item => explicit.has(item))
      // A copied filename can identify the document even when the model
      // invents the page number. Require one unique quote in that document.
      const needsQuote = matches.length > 1 && !named.length
      if (needsQuote) {
        if (matches[0] !== source || matches.some(s => s.doc !== source.doc)) continue
      } else if (matches.length > 1 && (named.length !== 1 || named[0] !== source)) continue
      const escaped = title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const pattern = new RegExp('(?<![\\p{L}\\p{N}/_\\[\\x60-])(?:\\*\\*)?' + escaped + '(?:\\*\\*)?(?![\\p{L}\\p{N}\\]\\x60_-])', 'u')
      line = line.replace(pattern, (label: string, pos: number) => {
        if (line.slice(0, pos).lastIndexOf('[') > line.slice(0, pos).lastIndexOf(']')) return label
        const before = line.slice(0, pos).replace(/[\s(]+$/, '')
        // The copied handle disappears below. Skip it here as well, so
        // "filename [K1]**: quote" binds to the same words as "[K1]: quote".
        const tail = line.slice(pos + label.length).replace(/^,?\s*p\.\s*\d+/, '')
        const after = tail.replace(/^\s*\[K(\d+)\]/i, (full, number) =>
          this.sources[Number(number) - 1] === source ? '' : full)
        const hit = preciseSource(this.sources, source, before, after)
        if (needsQuote && hit === source) return label
        inline.add(source)
        this.used.set(hit.href, hit)
        return markdown(hit)
      })
      if (inline.has(source)) {
        line = line.replace(/(\]\(https?:\/\/[^\s)]+\/knowledge\/documents\/[^\s)]+\)),?\s+p\.\s*\d+/g, '$1')
        for (const suffix of ['(id `' + source.doc + '`)', '(docId `' + source.doc + '`)', '[' + source.doc + ']']) {
          line = line.replace(' ' + suffix, '')
        }
      }
    }
    for (const source of new Set([...inline, ...explicit])) {
      line = line.replace(' [docId=' + source.doc + ']', '')
    }
    const precedingQuote = this.blockquote
    if (line.startsWith('>')) this.blockquote = (this.blockquote + ' ' + line.slice(1).trim()).trim().slice(0, 601)
    else if (line.trim()) this.blockquote = ''
    let previous = 0
    const resolved = line.replace(handles, (full, number: string, at: number) => {
      const source = this.sources[Number(number) - 1]
      const segment = line.slice(previous, at)
      const before = !previous && precedingQuote && !segment.trim() ? '"' + precedingQuote + '"' : segment
      previous = at + full.length
      if (!source || inline.has(source)) return ''
      const hit = preciseSource(this.sources, source, before, line.slice(previous))
      this.used.set(hit.href, hit)
      return markdown(hit)
    })
    const clean = resolved.replace(/\s*\(p\.\s*\d+,\s*\)/gi, '')
    // Restore the normal quote + inline link layout for a standalone
    // evidence row. A dropped duplicate handle can leave a closing **.
    return clean.replace(/^(\s*(?:(?:[-+*>]|\d+[.)])\s+)?)(?:\*\*)?(\[[^\]\n]+\]\(https?:\/\/[^\s)]+\/knowledge\/documents\/[^\s)]+\))\s*(?:\*\*)?\s*[:：—–-]\s*(?:\*\*)?\s*("[^"\n]+"|“[^”\n]+”)[ \t]*$/m,
      '$1$3 $2')
  }

  footer(answer: string, chinese: boolean): string {
    const cited = new Map<string, Source>()
    const other = new Map<string, Source>()
    for (const source of this.sources) {
      if (this.used.has(source.href) || answer.includes('](' + source.href + ')')) cited.set(source.doc, source)
      if (!other.has(source.doc) || source.research) other.set(source.doc, source)
    }
    // Prefer the precise link even when an earlier summary cited the page.
    for (const s of this.used.values()) {
      const current = cited.get(s.doc)
      if (!current || (!current.quoted && (s.quoted || s.href.includes('excerpt=')))) cited.set(s.doc, s)
    }
    for (const id of cited.keys()) other.delete(id)
    if (!cited.size && !other.size) return ''
    const lines = [chinese ? '**来源**' : '**Sources**']
    for (const [group, title] of [[cited, chinese ? '已引用' : 'Cited'], [other, chinese ? '另检索到' : 'Also retrieved']] as const) {
      if (!group.size) continue
      if (other.size) lines.push('**' + title + '**')
      lines.push([...group.values()].map(s => '- ' + markdown(s)).join('\n'))
    }
    return '\n'.repeat(Math.max(0, 2 - (answer.match(/\n+$/)?.[0].length ?? 0))) + lines.join('\n\n')
  }
}
