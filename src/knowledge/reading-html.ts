const structure = /^(?:article|section|main|aside|header|footer|div|span|p|h[1-6]|ol|ul|li|dl|dt|dd|table|caption|thead|tbody|tfoot|tr|th|td|blockquote|pre|code|em|i|strong|b|small|sub|sup|s|u|figure|figcaption|br|hr|time|abbr|details|summary)$/
const omit = /^(?:script|style|template|noscript|iframe|object|embed|form|textarea|select|button|input|svg|canvas|audio|video|head)$/

export function escapeHtml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
}

/** Project an inert DOM to a static reading copy. Emit only known tags and
 * escaped text. Neither source attributes nor hidden controls are copied. */
export function readingHtml(root: Node): string {
  const output: string[] = []
  const stack: Array<Node | string> = [root]
  while (stack.length) {
    const node = stack.pop()!
    if (typeof node === 'string') { output.push(node); continue }
    if (node.nodeType === 3) { output.push(escapeHtml(node.nodeValue ?? '')); continue }
    if (node.nodeType === 1) {
      const element = node as Element
      const name = element.localName
      if (element.hasAttribute('hidden') || omit.test(name)) continue
      if (name === 'img') output.push(escapeHtml(element.getAttribute('alt') ?? ''))
      if (structure.test(name)) {
        let attrs = ''
        for (const key of ['rowspan', 'colspan', 'start', 'value']) {
          const value = element.getAttribute(key)
          if (value && /^\d{1,4}$/.test(value)) attrs += ` ${key}="${value}"`
        }
        output.push('<' + name + attrs + '>')
        if (name !== 'br' && name !== 'hr') stack.push('</' + name + '>')
      }
    }
    for (let child = node.lastChild; child; child = child.previousSibling) stack.push(child)
  }
  return output.join('')
}
