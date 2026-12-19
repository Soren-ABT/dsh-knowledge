export interface MarkdownFence { marker: '`' | '~'; width: number }

/** Advance at one physical line start. A closing fence must match the
 * opener, be at least as wide and have no language tag or other content. */
export function nextFence(text: string, start: number, open?: MarkdownFence): MarkdownFence | undefined {
  let at = start
  while (at - start < 3 && text[at] === ' ') at++
  const marker = text[at]
  if (marker !== '`' && marker !== '~') return open
  if (open && marker !== open.marker) return open
  let end = at + 1
  while (text[end] === marker) end++
  const width = end - at
  if (width < (open?.width ?? 3)) return open
  if (open) {
    while (text[end] === ' ' || text[end] === '\t') end++
    return end === text.length || text[end] === '\n' || text[end] === '\r' ? undefined : open
  }
  if (marker === '`') {
    for (; end < text.length && text[end] !== '\n' && text[end] !== '\r'; end++) {
      if (text[end] === marker) return undefined
    }
  }
  return { marker, width }
}

export function matchHeading(line: string): { level: number; title: string } | undefined {
  const match = /^ {0,3}(#{1,6})[ \t]+(\S.*)$/.exec(line)
  if (match === null) return undefined
  return { level: match[1].length, title: match[2].trim() }
}

/** Standalone markup. Leave arguments that could contain authored text intact. */
const SYNTAX_ONLY_LINE: readonly RegExp[] = [
  /^(?:-[ \t]*){3,}$/, /^(?:\*[ \t]*){3,}$/, /^(?:_[ \t]*){3,}$/, // Markdown thematic breaks
  /^<hr(?:[ \t][^<>]*)?\/?>$/i,
  /^([=\-~^"'`#*+_])\1{3,}$/,           // RST transitions / Org rules repeat one character
  /^'{3,}$/, /^\|={3,}$/,                // AsciiDoc horizontal rule / table delimiter
  /^\$\$$/, /^\\\[$/, /^\\\]$/,          // LaTeX display math
  /^\\(?:begin|end)\{[a-zA-Z][a-zA-Z0-9@*-]*\}$/,
  /^\\begin\{(?:tabular|array)\}(?:\[[tbc]\])?\{[lcr| \t]+\}$/,
  /^\\(?:hline|toprule|midrule|bottomrule)$/, /^\\cline\{\d+-\d+\}$/,
  /^\.\.\s+[A-Za-z0-9_-]+::$/,          // RST directive without arguments
]

export const CODE_INDENT = /^(?: {4}| {0,3}\t)/

export function isSyntaxOnlyBlock(text: string): boolean {
  return text.split('\n').every(line => {
    const trimmed = line.trim()
    return !trimmed || (!CODE_INDENT.test(line) && SYNTAX_ONLY_LINE.some(pattern => pattern.test(trimmed)))
  })
}
