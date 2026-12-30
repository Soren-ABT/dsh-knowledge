import { readingHtml } from '../../knowledge/reading-html.js'

export function renderHtmlBlock(markup: string): string {
  const template = document.createElement('template')
  template.innerHTML = markup
  return readingHtml(template.content)
}

/** Accept only the escaped Markdown renderer or the readingHtml allowlist
 * output here. The template below parses HTML and is not a sanitizer.
 * Keep the layout for an exact, unambiguous passage in a rendered block.
 * If the text moved or was hidden by markup, use the original source range. */
export function markRenderedPassage(html: string, source: string, start: number, end: number): string | undefined {
  const quote = source.slice(start, end)
  if (!quote.trim() || source.indexOf(quote) !== start || source.lastIndexOf(quote) !== start) return undefined
  const template = document.createElement('template')
  template.innerHTML = html
  const walker = document.createTreeWalker(template.content, NodeFilter.SHOW_TEXT)
  let found: Text | undefined
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node as Text
    const at = text.data.indexOf(quote)
    if (at < 0) continue
    if (found || at !== text.data.lastIndexOf(quote)) return undefined
    found = text
  }
  if (!found) return undefined
  const match = found.splitText(found.data.indexOf(quote))
  match.splitText(quote.length)
  const mark = document.createElement('mark')
  mark.className = 'kb-cited'
  match.replaceWith(mark)
  mark.append(match)
  return template.innerHTML
}
