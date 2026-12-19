type Parse = (href: string) => { docId: string; chunkId?: string; href: string } | undefined
type Links = Map<string, HTMLAnchorElement>
export const isRetrieved = (text?: string) => /^(also retrieved|另检索到)$/i.test(text?.trim() ?? '')

const label = (node: Element | null, pattern: RegExp) =>
  node?.matches('p,h1,h2,h3,h4,h5,h6') && pattern.test(node.textContent?.trim() ?? '')

// Only touch consecutive, link-only footers in the same Markdown root.
// Older answers can contain a model's first list and an appended catalog.
// Preserve the original DOM for React, export and plugin removal.
function links(list: Element | null, parse: Parse): Links | undefined {
  if (!list?.matches('ul,ol')) return
  const found: Links = new Map()
  for (const row of list.children) {
    if (row.hasAttribute('data-kb-merged')) continue
    const anchors = row.querySelectorAll<HTMLAnchorElement>('a[href*="chunk="]')
    const a = anchors[0]
    const target = a && parse(a.href)
    if (anchors.length !== 1 || !a || !target?.chunkId || !row.matches('li')) return
    const leftover = row.cloneNode(true) as Element
    leftover.querySelectorAll('a[href*="chunk="],a.kb-original-link,a[data-knowledge-source-external]').forEach(link => link.remove())
    if (leftover.textContent?.trim() || leftover.querySelector('img,video,button,a')) return
    const url = new URL(target.href)
    const query = url.searchParams
    // A page may contain multiple independent passages from the same chunk.
    const page = JSON.stringify([target.docId, target.chunkId, url.hash, query.get('processingRevision')])
    const detail = ['quote', 'excerpt', 'quoteHint'].map(key => query.get(key))
    const key = detail.some(value => value !== null) ? page + '\u0000' + JSON.stringify(detail) : page
    found.set(key, a)
  }
  return found.size ? found : undefined
}

export function legacyFooters(parse: Parse) {
  const hidden = new Map<HTMLElement, boolean>()
  const added = new Map<HTMLLIElement, string>()

  function refresh(dispose = false) {
    const hide = new Set<HTMLElement>()
    const keep = new Set<HTMLLIElement>()
    function supplement(list: Element, rows: Links, existing: Links) {
      for (const [key, a] of rows) {
        if (existing.has(key)) continue
        const signature = JSON.stringify([a.href, a.textContent])
        const present = [...added].find(([li, value]) => li.parentElement === list && value === signature)
        if (present) { keep.add(present[0]); continue }
        const li = document.createElement('li')
        li.dataset.kbMerged = ''
        const link = document.createElement('a')
        link.href = a.href
        link.textContent = a.textContent
        li.append(link)
        list.append(li)
        added.set(li, signature)
        keep.add(li)
      }
    }
    if (!dispose) for (const heading of document.querySelectorAll('p,h1,h2,h3,h4,h5,h6')) {
      if (!label(heading, /^(Sources|来源)$/i)) continue
      const previous = heading.previousElementSibling
      const firstTitle = previous?.previousElementSibling
      const preceding = firstTitle?.previousElementSibling
      const cited = preceding?.matches('.kb-retrieved-toggle') ? preceding.previousElementSibling : preceding
      const citedTitle = cited?.previousElementSibling
      const latestTitle = heading.nextElementSibling
      const latest = latestTitle?.nextElementSibling
      const next = latest?.nextElementSibling
      const otherTitle = next?.matches('.kb-retrieved-toggle') ? next.nextElementSibling : next
      const other = otherTitle?.nextElementSibling
      if (!cited || !latest || !other || !previous || !firstTitle || !citedTitle || !latestTitle || !otherTitle ||
        !label(citedTitle, /^(Cited|已引用)$/i) || !label(latestTitle, /^(Cited|已引用)$/i) ||
        !isRetrieved(firstTitle.textContent ?? '') || !isRetrieved(otherTitle.textContent ?? '') ||
        !preceding?.matches('.kb-retrieved-toggle') || !next?.matches('.kb-retrieved-toggle')) continue
      const oldCited = links(cited, parse), oldOther = links(previous, parse)
      const newCited = links(latest, parse), newOther = links(other, parse)
      if (!oldCited || !oldOther || !newCited || !newOther) continue
      const start = citedTitle.previousElementSibling
      if (start instanceof HTMLElement && label(start, /^(Sources|来源)$/i)) hide.add(start)
      if (citedTitle instanceof HTMLElement) hide.add(citedTitle)
      if (cited instanceof HTMLElement) hide.add(cited)
      if (preceding instanceof HTMLElement && preceding.matches('.kb-retrieved-toggle')) {
        hide.add(preceding)
        if (previous instanceof HTMLElement) hide.add(previous)
      }
      // Keep precise links in preference to generic duplicates. Move a
      // referenced passage out of the secondary group, never the reverse.
      const citedLinks = new Map([...oldCited, ...newCited])
      const otherLinks = new Map([...oldOther, ...newOther])
      for (const key of citedLinks.keys()) {
        otherLinks.delete(key)
        const page = key.split('\u0000', 1)[0]!
        if (page !== key) {
          citedLinks.delete(page)
          otherLinks.delete(page)
        }
      }
      for (const key of otherLinks.keys()) {
        const page = key.split('\u0000', 1)[0]!
        if (page !== key) otherLinks.delete(page)
      }
      const reconcile = (list: Element, wanted: Links, current: Links) => {
        for (const [id, anchor] of current) {
          const row = anchor.closest('li')
          if (row && !wanted.has(id)) hide.add(row)
        }
        supplement(list, wanted, current)
      }
      reconcile(latest, citedLinks, newCited)
      reconcile(other, otherLinks, newOther)
      if (!otherLinks.size && next instanceof HTMLElement) hide.add(next)
    }
    for (const el of hide) {
      if (!hidden.has(el)) hidden.set(el, el.hidden)
      el.hidden = true
    }
    for (const [el, was] of hidden) if (!hide.has(el)) { el.hidden = was; hidden.delete(el) }
    for (const li of added.keys()) if (!keep.has(li)) { li.remove(); added.delete(li) }
  }
  return { refresh, dispose: () => refresh(true) }
}
