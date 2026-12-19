import { escapeHtml } from '../../knowledge/reading-html.js'
import { sourceChart } from './source-chart.js'
import { lineBreaks } from '../../knowledge/line-breaks.mjs'
import { nextFence, type MarkdownFence } from '../../knowledge/markdown-fence.js'

/** Markdown rendering for the source viewer. Pure, no DOM or React imports. */
export interface MarkdownBlock { html: string; start: number; end: number }

export { escapeHtml } from '../../knowledge/reading-html.js'

function emphasis(text: string): string {
  // Require paired, inward-facing delimiters. Keep intraword asterisks
  // and multiplication signs literal in both prose and table cells.
  return escapeHtml(text)
    .replace(/(?<![\\*A-Za-z0-9])(\*{1,2})(?![\s*])([^*]+)(?<![\s\\])\1(?![*A-Za-z0-9])/gu,
      (_, marks: string, body: string) => marks.length === 2 ? `<strong>${body}</strong>` : `<em>${body}</em>`)
    .replace(/\\\*/g, '*')
}

/** Read a destination separately so markup never changes the target URL. */
function destinationEnd(text: string, start: number): number {
  let depth = 0
  for (let i = start; i < text.length; i++) {
    const ch = text[i]!
    if (/\s/.test(ch)) break
    if (ch === '\\' && /[()\\]/.test(text[i + 1] ?? '')) i++
    else if (ch === '(') depth++
    else if (ch === ')' && depth-- === 0) return i
  }
  return -1
}

export function inlineMarkdown(value: string): string {
  const tokens = /`([^`]+)`|\[([^\[\]\n]+)\]\((https?:\/\/)/gi
  const parts: string[] = []
  let from = 0
  for (let match; (match = tokens.exec(value));) {
    if (match[1] !== undefined) {
      parts.push(emphasis(value.slice(from, match.index)),
        `<code style="background:#8881;padding:1px 4px;border-radius:4px;font-size:.92em">` + escapeHtml(match[1]) + '</code>')
    } else {
      const end = destinationEnd(value, tokens.lastIndex)
      if (end <= tokens.lastIndex) continue
      const url = value.slice(tokens.lastIndex - match[3]!.length, end).replace(/\\([()\\])/g, '$1')
      parts.push(emphasis(value.slice(from, match.index)),
        '<a href="' + escapeHtml(url) + '" target="_blank" rel="noreferrer">' + emphasis(match[2]!) + '</a>')
      tokens.lastIndex = end + 1
    }
    from = tokens.lastIndex
  }
  return parts.join('') + emphasis(value.slice(from))
}

function cells(row: string): string[] {
  const text = row.trim()
  const result: string[] = []
  let value = ''
  for (let i = text.startsWith('|') ? 1 : 0; i < text.length; i++) {
    const ch = text[i]!
    if (ch === '\\' && text[i + 1] === '|') {
      value += '|'
      i++
    } else if (ch === '|') {
      result.push(value.trim())
      value = ''
    } else value += ch
  }
  if (value || result.length === 0) result.push(value.trim())
  return result
}

export function renderMarkdown(text: string, inFence = false,
  edges: { partialFirst?: boolean; partialLast?: boolean; fence?: MarkdownFence } = {},
  htmlBlock?: (markup: string) => string): MarkdownBlock[] {
  let fence = edges.fence ?? (inFence ? { marker: '`' as const, width: 3 } : undefined)
  const lines = text.split(lineBreaks)
  // A split physical line is literal source. Formatting an arbitrary suffix
  // could consume it as a fence delimiter and hide the cited passage.
  if (edges.partialFirst || edges.partialLast) {
    const fragment = (line: string, n: number) => ({
      html: `<div style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(line)}</div>`, start: n, end: n,
    })
    const offset = edges.partialFirst ? 1 : 0
    const end = lines.length - (edges.partialLast ? 1 : 0)
    const result = offset ? [fragment(lines[0]!, 1)] : []
    if (end > offset) {
      for (const block of renderMarkdown(lines.slice(offset, end).join('\n'), inFence, { fence }, htmlBlock)) {
        result.push({ ...block, start: block.start + offset, end: block.end + offset })
      }
    }
    if (edges.partialLast && end >= offset) result.push(fragment(lines[end]!, end + 1))
    return result
  }
  const blocks: MarkdownBlock[] = []
  const push = (html: string, start: number, end: number): void => { blocks.push({ html, start, end }) }
  let index = 0
  const isBlockStart = (line: string): boolean =>
    /^#{1,6}\s/.test(line) || nextFence(line, 0) !== undefined || /^>\s?/.test(line) || /^(?:[-*+]|\d+\.)\s/.test(line) || /^---+$/.test(line.trim()) || /^\s*<(?:table|figure|blockquote|details|h[1-6]|p|ul|ol|pre)\b/i.test(line) || line.includes('|')
  while (index < lines.length) {
    const line = lines[index]!
    if (!fence && line.trim() === '') { index += 1; continue }
    const start = index + 1
    const opening = fence ?? nextFence(line, 0)
    if (opening) {
      const body: string[] = []
      const language = !fence ? /^ {0,3}(?:`{3,}|~{3,})\s*(chart|mermaid)\s*$/i.exec(line)?.[1]?.toLowerCase() : undefined
      if (!fence) index += 1
      fence = undefined
      while (index < lines.length && nextFence(lines[index]!, 0, opening)) { body.push(lines[index]!); index += 1 }
      const chart = language && index < lines.length ? sourceChart(language, body.join('\n'), escapeHtml) : undefined
      if (index < lines.length) index += 1
      push(chart ?? `<pre style="background:#0f172a;color:#e2e8f0;padding:12px 14px;border-radius:8px;overflow:auto;font-size:12.5px;line-height:1.6"><code>${escapeHtml(body.join('\n'))}</code></pre>`, start, Math.min(index, lines.length))
      continue
    }
    // Only format complete HTML blocks. Leave split tags and fenced
    // examples literal so a partial window never hides evidence.
    const tag = htmlBlock && /^\s*<(table|figure|blockquote|details|h[1-6]|p|ul|ol|pre)\b/i.exec(line)?.[1]?.toLowerCase()
    if (tag && htmlBlock) {
      const last = new RegExp('</' + tag + '>\\s*$', 'i')
      let close = index
      while (close < lines.length && close - index < 512 && !last.test(lines[close]!) && !nextFence(lines[close]!, 0)) close++
      if (close < lines.length && last.test(lines[close]!)) {
        const html = htmlBlock(lines.slice(index, close + 1).join('\n'))
        if (html.trim()) {
          index = close + 1
          push(`<div class="kb-html-block">${html}</div>`, start, index)
          continue
        }
      }
    }
    if (index + 1 < lines.length && /^(?:=+|-+)\s*$/.test(lines[index + 1]!) && !isBlockStart(line)) {
      const level = lines[index + 1]!.startsWith('=') ? 1 : 2
      push(`<h${level}>${inlineMarkdown(line)}</h${level}>`, start, start + 1)
      index += 2
      continue
    }
    const heading = /^(#{1,6})\s+(.*)$/.exec(line)
    if (heading !== null) {
      const size = [24, 21, 18, 16, 15, 14][heading[1]!.length - 1] ?? 14
      push(`<h${heading[1]!.length} style="font-size:${size}px;line-height:1.35;margin:14px 0 6px">${inlineMarkdown(heading[2]!)}</h${heading[1]!.length}>`, start, start)
      index += 1
      continue
    }
    if (/^---+$/.test(line.trim())) { push('<hr style="border:none;border-top:1px solid #8883;margin:14px 0">', start, start); index += 1; continue }
    if (/^>\s?/.test(line)) {
      const quoted: string[] = []
      while (index < lines.length && /^>\s?/.test(lines[index]!)) { quoted.push(lines[index]!.replace(/^>\s?/, '')); index += 1 }
      push(`<blockquote style="margin:12px 0;padding:8px 14px;border-left:3px solid #ce9b13;background:#ce9b1310;color:inherit">${quoted.map(q => `<p style="margin:4px 0">${inlineMarkdown(q)}</p>`).join('')}</blockquote>`, start, index)
      continue
    }
    const header = line.includes('|') && index + 1 < lines.length ? cells(line) : undefined
    const divider = header ? cells(lines[index + 1]!) : undefined
    if (header && divider?.length === header.length && divider.every(cell => /^:?-{3,}:?$/.test(cell))) {
      index += 2
      const rows: string[][] = []
      while (index < lines.length && !nextFence(lines[index]!, 0) && lines[index]!.includes('|') && lines[index]!.trim() !== '') { rows.push(cells(lines[index]!)); index += 1 }
      const alignment = divider.map(cell => cell.endsWith(':') ? (cell.startsWith(':') ? 'center' : 'right') : 'left')
      push(`<div style="overflow:auto;margin:12px 0"><table style="border-collapse:collapse;width:100%;font-size:13px"><thead><tr>${header.map((cell, i) => `<th style="text-align:${alignment[i]};padding:6px 10px;border-bottom:2px solid #8883">${inlineMarkdown(cell)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${row.map((cell, i) => `<td style="text-align:${alignment[i] ?? 'left'};padding:6px 10px;border-bottom:1px solid #8882;vertical-align:top">${inlineMarkdown(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`, start, index)
      continue
    }
    if (/^(?:[-*+]|\d+\.)\s/.test(line)) {
      const ordinal = /^(\d+)\.\s/.exec(line)?.[1]
      const tag = ordinal ? 'ol' : 'ul'
      const marker = ordinal ? /^\d+\.\s/ : /^[-*+]\s/
      const items: string[] = []
      while (index < lines.length && marker.test(lines[index]!)) {
        const source = lines[index]!
        const value = ordinal ? ` value="${/^\d+/.exec(source)![0]}"` : ''
        items.push(`<li${value} style="margin:4px 0">${inlineMarkdown(source.replace(marker, ''))}</li>`)
        index += 1
      }
      const numbering = ordinal ? ` start="${ordinal}"` : ''
      push(`<${tag}${numbering} style="margin:8px 0 8px 22px;padding:0">${items.join('')}</${tag}>`, start, index)
      continue
    }
    const paragraph: string[] = [line]
    index += 1
    while (index < lines.length && lines[index]!.trim() !== '' && !isBlockStart(lines[index]!)) { paragraph.push(lines[index]!); index += 1 }
    push(`<p style="margin:10px 0">${paragraph.map(inlineMarkdown).join(' ')}</p>`, start, index)
  }
  return blocks
}

