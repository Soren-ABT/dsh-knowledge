// Saved answers can have clickable claims but plain "[filename] — …" entries.
// Reuse an unambiguous link from this same answer only. Never construct a
// destination from model output or change the stored conversation.
interface Decoration {
  label: HTMLAnchorElement
  text: Text
  before: string
  after: string
}

export function sourceLists(parse: (href: string) => { href: string; chunkId?: string; docId: string } | undefined) {
  const owned = new Map<HTMLLIElement, Decoration>()
  const markers = new Map<Text, { before: string; after: string }>()

  // A few saved local answers have an unmatched Markdown closing marker
  // between the filename and the quote. Adjust the display only.
  function cleanMarkers() {
    const active = new Set<Text>()
    for (const anchor of document.querySelectorAll<HTMLAnchorElement>('li a[href*="chunk="]')) {
      if (!parse(anchor.href)?.chunkId) continue
      const other = anchor.nextElementSibling
      const node = (other?.matches('a.kb-original-link') ? other : anchor).nextSibling
      if (!(node instanceof Text)) continue
      active.add(node)
      const before = node.data
      const after = before.replace(/^\s*\*\*:\s*(?=["“])/, ' — ')
      if (before === after) continue
      markers.set(node, { before, after })
      node.data = after
    }
    for (const [node, value] of markers) {
      if (active.has(node) && node.data === value.after) continue
      if (node.data === value.after) node.data = value.before
      markers.delete(node)
    }
  }
  function restore(item: HTMLLIElement) {
    const row = owned.get(item)
    if (!row) return
    owned.delete(item)
    row.label.remove()
    if (row.text.parentNode === item && row.text.data === row.after) row.text.data = row.before
  }

  function refresh() {
    cleanMarkers()
    const keep = new Set<HTMLLIElement>()
    for (const list of document.querySelectorAll('ul,ol')) {
      const heading = list.previousElementSibling
      if (!heading || !/^(?:sources|citations|references|参考资料|来源|引用)[:：]?$/i.test(heading.textContent?.trim() ?? '')) continue
      const answer = list.parentElement
      if (!answer || !heading.matches('p,h1,h2,h3,h4,h5,h6')) continue
      const targets = new Map<string, string | null>()
      for (const anchor of answer.querySelectorAll<HTMLAnchorElement>('a[href*="/knowledge/documents/"][href*="chunk="]')) {
        if (anchor.hasAttribute('data-knowledge-source-external') || !(anchor.compareDocumentPosition(heading) & Node.DOCUMENT_POSITION_FOLLOWING)) continue
        const target = parse(anchor.href)
        const name = anchor.textContent?.trim()
        if (!name || !target?.chunkId) continue
        const prior = targets.get(name)
        targets.set(name, prior === undefined || prior === target.href ? target.href : null)
      }
      for (const item of list.querySelectorAll<HTMLLIElement>(':scope > li')) {
        const old = owned.get(item)
        if (old && (old.label.parentNode !== item || old.text.parentNode !== item || old.text.data !== old.after)) {
          restore(item)
          continue
        }
        if (!old && (item.childNodes.length !== 1 || !(item.firstChild instanceof Text))) continue
        const text = old?.text ?? item.firstChild as Text
        const before = old?.before ?? text.data
        const entry = /^\[([^\]\n]{1,200})\](?!\()([\s\S]*)$/.exec(before)
        const href = entry && targets.get(entry[1]!)
        if (!entry || !href) continue
        const target = parse(href)
        const ids = entry[2]!.matchAll(/\b((?:doc|chunk)?id)\s*=\s*([^\s;,\])]+)/gi)
        if (!target || [...ids].some(([, key, value]) =>
          value !== (key!.toLowerCase() === 'chunkid' ? target.chunkId : target.docId))) continue
        keep.add(item)
        if (old && old.label.href === href && old.label.textContent === entry[1]) continue
        restore(item)
        const label = document.createElement('a')
        label.href = href
        label.textContent = entry[1]!
        const after = entry[2]!.replace(/\s*\(\[source:[^\]\n]*\bid=[\w-]+[^\]\n]*\]\)\s*$/i, '')
        text.data = after
        item.insertBefore(label, text)
        owned.set(item, { label, text, before, after })
      }
    }
    for (const item of owned.keys()) if (!keep.has(item)) restore(item)
  }

  return { refresh, dispose() {
    for (const item of owned.keys()) restore(item)
    for (const [node, value] of markers) if (node.data === value.after) node.data = value.before
    markers.clear()
  } }
}
