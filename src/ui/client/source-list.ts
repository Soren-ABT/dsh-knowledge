import { isRetrieved, legacyFooters } from './legacy-footers.js'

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
  const legacy = legacyFooters(parse)
  const markers = new Map<Text, { before: string; after: string }>()
  const disclosures = new Map<Element, { button: HTMLButtonElement; title: HTMLElement; dispose: () => void }>()
  let nextList = 0
  const grouped = new Set<HTMLElement>()

  // DSH owns both React trees. Link their disclosure states in place
  // without moving the original nodes or changing the conversation log.
  function groupReferenceKeys() {
    const active = new Set<HTMLElement>()
    for (const flow of document.querySelectorAll('[data-chat-flow]')) {
      let prior: HTMLElement | undefined
      for (const row of flow.querySelectorAll<HTMLElement>('[data-chat-flow-kind][data-chat-turn]')) {
        if (row.closest('[data-chat-flow]') !== flow) continue
        const source = row.dataset.chatFlowKind === 'context' && row.querySelector('[data-context-source]')
        if (source && source.textContent?.trim() === 'dsh-knowledge' && prior?.dataset.chatTurn === row.dataset.chatTurn) {
          const tool = prior?.querySelector('[data-tool^="knowledge_"]')
          if (tool && (tool.querySelector('[aria-expanded]') || tool.getAttribute('data-tool') === 'knowledge_research')) {
            const open = tool.hasAttribute('data-expanded') || !!tool.querySelector('[data-open], [aria-expanded="true"]')
            row.dataset.kbReferenceRow = open ? 'open' : 'folded'
            active.add(row)
            grouped.add(row)
          }
        }
        prior = row
      }
    }
    for (const row of grouped) if (!active.has(row)) {
      delete row.dataset.kbReferenceRow
      grouped.delete(row)
    }
  }

  // Keep the original nodes in the Markdown tree so incremental rendering,
  // quote resolution and saved conversations all keep their link targets.
  function refreshDisclosures() {
    // Streaming can replace just the list. Restore its old heading before
    // the replacement snapshots visibility for its own cleanup.
    for (const [list, state] of disclosures) {
      if (list.isConnected && state.title.nextElementSibling === list) continue
      state.dispose()
      disclosures.delete(list)
    }
    const active = new Set<Element>()
    for (const list of document.querySelectorAll<HTMLElement>('ul,ol')) {
      const title = list.previousElementSibling
      if (!(title instanceof HTMLElement) || !title.matches('p,h1,h2,h3,h4,h5,h6')) continue
      if (!isRetrieved(title.textContent ?? '')) continue
      const rows = Array.from(list.children)
      if (!rows.length || !rows.every(row => {
        const link = row.querySelector<HTMLAnchorElement>('a[href*="/knowledge/documents/"][href*="chunk="]')
        return row.matches('li') && link && parse(link.href)?.chunkId
      })) continue
      let item = disclosures.get(list)
      if (item && item.button.nextElementSibling !== title) {
        item.dispose()
        item = undefined
      }
      if (!item) {
        const button = document.createElement('button')
        button.type = 'button'
        button.className = 'kb-retrieved-toggle'
        const headingHidden = title.hidden
        const listHidden = list.hidden
        const id = list.id
        if (!id) {
          let candidate: string
          do { candidate = 'kb-retrieved-' + ++nextList }
          while (document.getElementById(candidate))
          list.id = candidate
        }
        button.setAttribute('aria-controls', list.id)
        const show = (open: boolean) => {
          list.hidden = !open
          button.setAttribute('aria-expanded', String(open))
        }
        button.onclick = () => show(list.hidden)
        title.before(button)
        title.hidden = true
        show(false)
        item = { title, button, dispose() {
          button.remove()
          title.hidden = headingHidden
          list.hidden = listHidden
          if (!id) list.removeAttribute('id')
        } }
        disclosures.set(list, item)
      }
      active.add(list)
    }
    for (const [list, item] of disclosures) if (!active.has(list)) {
      item.dispose()
      disclosures.delete(list)
    }
    legacy.refresh()
    for (const [list, { title, button }] of disclosures) {
      const count = list.querySelectorAll(':scope > li:not([hidden])').length
      const text = title.textContent?.trim() + ' (' + count + ')'
      if (button.textContent !== text) button.textContent = text
    }
  }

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
    groupReferenceKeys()
    refreshDisclosures()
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
    legacy.dispose()
    for (const row of grouped) delete row.dataset.kbReferenceRow
    grouped.clear()
    for (const item of disclosures.values()) item.dispose()
    disclosures.clear()
    for (const item of owned.keys()) restore(item)
    for (const [node, value] of markers) if (node.data === value.after) node.data = value.before
    markers.clear()
  } }
}
