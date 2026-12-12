/**
 * Recover the quoted passage that precedes a citation link.
 *
 * The tool renders a citation as a blockquote containing the quote, a source
 * line, and both links as descendants. Older chat layouts put the link in a
 * paragraph after the blockquote. Both are handled here, with the link labels
 * stripped so the quote sent to the viewer contains only source text.
 * @module dsh-knowledge/client/citation-quote
 */

import { foldCitationWhitespace } from '../../../shared/quantity-boundaries.mjs'

/** Source metadata that marks the line after the quote. */
const SOURCE_LABEL = /[（(]\s*(?:baseId|docId|chunkId)\s*=|\[source:/i

function normalized(text: string): string {
  return foldCitationWhitespace(text).trim()
}

function withoutLinks(root: Element): Element {
  const clone = root.cloneNode(true) as Element
  for (const link of Array.from(clone.querySelectorAll('a'))) link.remove()
  // textContent drops line breaks and can turn separate totals into a
  // different number. Add separators only on this detached copy.
  for (const row of Array.from(clone.querySelectorAll('br, p, tr'))) {
    row.parentNode?.insertBefore(clone.ownerDocument.createTextNode('\n'), row)
  }
  return clone
}

function textWithoutLinks(root: Element): string {
  return normalized(withoutLinks(root).textContent ?? '')
}

function looksLikeSourceLine(element: Element): boolean {
  return SOURCE_LABEL.test(element.textContent ?? '')
}

function quoteText(raw: string): string | undefined {
  const text = normalized(raw)
  return text.length >= 8 ? text.slice(0, 1_000) : undefined
}

/**
 * Flattened fallback: drop the source metadata and the `— title` run that
 * precedes it. Used when the quote and source line are not separate blocks.
 */
function stripSourceLabel(text: string): string {
  const metadata = text.search(SOURCE_LABEL)
  if (metadata < 0) return text
  let before = text.slice(0, metadata)
  const dash = Math.max(before.lastIndexOf('—'), before.lastIndexOf('–'), before.lastIndexOf(' - '))
  if (dash > 0) before = before.slice(0, dash)
  return normalized(before.replace(/[—–:\-,\s]+$/u, ''))
}

/** Quote text from a blockquote that contains the citation's source line. */
export function quoteFromBlockquote(blockquote: Element): string | undefined {
  const clone = withoutLinks(blockquote)
  const children = Array.from(clone.children)
  // Normal tool layout: quote paragraph(s) followed by one source paragraph.
  // Scan backward and stop at the first source-like child (the LAST one in
  // document order). Continuing to the earliest match let source-like text
  // inside an earlier quoted paragraph truncate the quote before the real
  // source line.
  let sourceIndex = children.length
  for (let index = children.length - 1; index >= 0; index -= 1) {
    if (looksLikeSourceLine(children[index]!)) {
      sourceIndex = index
      break
    }
  }
  if (sourceIndex > 0) {
    const quote = quoteText(children.slice(0, sourceIndex).map(child => child.textContent ?? '').join('\n'))
    if (quote !== undefined) return quote
  }
  // Compact layout: one paragraph with the source line after a <br>. Take the
  // text before the last break; link labels were already removed above.
  const breaks = Array.from(clone.querySelectorAll('br'))
  const lastBreak = breaks[breaks.length - 1]
  if (lastBreak !== undefined) {
    try {
      const range = clone.ownerDocument?.createRange()
      if (range !== undefined) {
        range.setStart(clone, 0)
        range.setEndBefore(lastBreak)
        const quote = quoteText(range.toString())
        if (quote !== undefined) return quote
      }
    } catch {
      // Fall through to the flattened form.
    }
  }
  return quoteText(stripSourceLabel(normalized(clone.textContent ?? '')))
}

/**
 * Quote that precedes `anchor`. Checks the containing blockquote first (the
 * tool citation layout) and then falls back to the previous-sibling layout used
 * by older renderers.
 */
export function quoteBefore(anchor: HTMLAnchorElement): string | undefined {
  const blockquote = anchor.closest('blockquote')
  if (blockquote !== null) {
    const quote = quoteFromBlockquote(blockquote)
    if (quote !== undefined) return quote
  }
  let node: Element | null = anchor.parentElement
  for (let depth = 0; node !== null && depth < 4; depth += 1) {
    let sibling: Element | null = node.previousElementSibling
    for (let step = 0; sibling !== null && step < 6; step += 1) {
      if (sibling.tagName === 'BLOCKQUOTE') {
        const quote = quoteText(textWithoutLinks(sibling))
        if (quote !== undefined) return quote
      }
      sibling = sibling.previousElementSibling
    }
    node = node.parentElement
  }
  return undefined
}
