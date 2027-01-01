import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentType, type RefObject } from 'react'
import type { SourceWindow } from '../../knowledge/source-reference.js'
import { createPortal } from 'react-dom'
import type { Translate } from './locales.js'

export interface ReaderInput {
  insertQuote(text: string): boolean
  focus?(): void
}

// Supplied by DSH's client module loader. A standalone host may omit the primitives.
interface MarkdownKit {
  MarkdownText: ComponentType<{text: string; labels: {code: {copyLabel: string; copiedLabel: string}; footnotes: string}}>
  extractMarkdownPlainText(text: string): string
}
function primitives(): MarkdownKit | undefined {
  try { return require('@deepseek-ai/dsh-client-ui-primitives') as MarkdownKit } catch { return undefined }
}
const kit = primitives()
export const richMarkdown = !!kit?.MarkdownText && !!kit.extractMarkdownPlainText

export function MarkdownSection({text, t}: {text: string; t: Translate}) {
  const Markdown = kit!.MarkdownText
  const labels = useMemo(() => ({ code: {copyLabel:t('readerCopy'), copiedLabel:t('readerCopied')},
    footnotes:t('readerFootnotes') }), [t])
  return <div className="kb-reader-markdown"><Markdown text={offlineMarkdown(text)} labels={labels}/></div>
}

// GFM images would fetch external URLs on render. Keep the image descriptions
// available without fetching the destination. Raw mode retains exact bytes.
export function offlineMarkdown(text: string) {
  return text.replace(/!\[/gu, '\u200b[')
}

type Marks = { get(key: string): Set<Range> | undefined; set(key: string, value: Set<Range>): void; delete(key: string): void }
const compact = (text: string) => text.replace(/\s/gu, '')

// Do not guess the location of repeated phrases or edit DSH's React-owned DOM.
// Source marks are painted only when the visible passage can be identified.
function findMark(root: HTMLElement, passage: string): Range | undefined {
  const walk = root.ownerDocument.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes: {node: Text; offset: number}[] = []
  let full = ''
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    if (node.parentElement?.closest('button,style,script,[aria-hidden=true],annotation')) continue
    const data = (node as Text).data
    for (let i = 0; i < data.length; i++) {
      if (/\s/u.test(data[i])) continue
      full += data[i]
      nodes.push({ node: node as Text, offset: i })
    }
  }
  for (const value of [compact(passage), compact(kit!.extractMarkdownPlainText(passage))]) {
    const index = full.indexOf(value)
    if (!value || index < 0 || full.indexOf(value, index + 1) >= 0) continue
    const start = nodes[index], end = nodes[index + value.length - 1]
    const range = root.ownerDocument.createRange()
    range.setStart(start.node, start.offset)
    range.setEnd(end.node, end.offset + 1)
    return range
  }
}

export function MarkdownPreview({ view, t, saved, onUnplaced }: {
  view: SourceWindow; t: Translate; saved?: number; onUnplaced?(): void
}) {
  const root = useRef<HTMLDivElement>(null)
  const [separate, setSeparate] = useState(false)
  const labels = useMemo(() => ({ code: { copyLabel: t('readerCopy'), copiedLabel: t('readerCopied') },
    footnotes: t('readerFootnotes') }), [t])
  const Markdown = kit!.MarkdownText
  const text = useMemo(() => offlineMarkdown(view.before + view.passage + view.after), [view])
  useLayoutEffect(() => {
    const el = root.current!
    const parent = el.closest<HTMLElement>('.kb-source-body')!
    const win = el.ownerDocument.defaultView as unknown as { CSS?: {highlights?: Marks}; Highlight?: new () => Set<Range> }
    const registry = win.CSS?.highlights
    const range = registry && win.Highlight && findMark(el, view.passage)
    if (!range || !registry || !win.Highlight) {
      if (onUnplaced) return onUnplaced()
      setSeparate(true)
      return
    }
    setSeparate(false)
    const name = 'kb-reader-excerpt'
    const mark = registry.get(name) ?? new win.Highlight()
    mark.add(range)
    registry.set(name, mark)
    if (saved === undefined) {
      const bounds = parent.getBoundingClientRect()
      const target = range.getBoundingClientRect()
      if (target.top < bounds.top || target.bottom > bounds.bottom) {
        const margin = parent.classList.contains('kb-document-body') ? parent.clientHeight * .3 : 24
        parent.scrollTop += target.top - bounds.top - margin
      }
    }
    return () => {
      mark.delete(range)
      if (!mark.size && registry.get(name) === mark) registry.delete(name)
    }
  }, [view])
  return <>
    {separate && <div className="kb-reader-exact"><small>{t('readerExact')}</small><mark>{view.passage}</mark></div>}
    <div ref={root} className="kb-reader-markdown">
      {view.clippedBefore && '…'}<Markdown text={text} labels={labels}/>{view.clippedAfter && '…'}
    </div>
  </>
}

function selected(root: HTMLElement) {
  const selection = root.ownerDocument.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount !== 1) return
  const range = selection.getRangeAt(0)
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return
  if (range.cloneContents().querySelector('button,script,style')) return
  const text = selection.toString().trim()
  if (text) return { text, bounds: range.getBoundingClientRect() }
}

/** Never queue a send. Only the current session's own draft API may accept a quote. */
export function SelectionActions({ root, title, t, input, accepted }: {
  root: RefObject<HTMLDivElement | null>; title: string; t: Translate; input?: ReaderInput; accepted?(): void
}) {
  const [bar, setBar] = useState<{left: number; top: number; long: boolean}>()
  const [message, setMessage] = useState('')
  const toolbar = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = root.current!
    const doc = el.ownerDocument
    const pane = el.closest<HTMLElement>('.kb-source-viewer')!
    const body = el.closest<HTMLElement>('.kb-source-body')!
    const clear = () => { setBar(undefined); setMessage('') }
    function change() {
      const hit = selected(el)
      if (!hit) { setBar(undefined); return }
      setMessage('')
      const b = pane.getBoundingClientRect()
      const zone = body.getBoundingClientRect()
      const y = hit.bounds.top - zone.top > 48 ? hit.bounds.top - 46 : hit.bounds.bottom + 6
      setBar({ left: Math.max(8, Math.min(b.width - 226, hit.bounds.left - b.left)),
        top: Math.max(zone.top - b.top, Math.min(b.height - 60, y - b.top)), long: hit.text.length > 4096 })
    }
    function escape(event: KeyboardEvent) {
      if (event.key === 'Escape' && toolbar.current) {
        event.stopPropagation()
        event.preventDefault()
        doc.getSelection()?.removeAllRanges()
        clear()
      }
    }
    doc.addEventListener('selectionchange', change)
    pane.addEventListener('keydown', escape, true)
    body.addEventListener('scroll', clear, true)
    return () => {
      doc.removeEventListener('selectionchange', change)
      pane.removeEventListener('keydown', escape, true)
      body.removeEventListener('scroll', clear, true)
    }
  }, [root])
  useEffect(() => {
    if (!message || bar) return
    const timer = setTimeout(() => setMessage(''), 1800)
    return () => clearTimeout(timer)
  }, [message, bar])
  function ask() {
    const hit = root.current && selected(root.current)
    if (!hit || hit.text.length > 4096) return
    try {
      if (input?.insertQuote(title + '\n' + hit.text)) {
        root.current?.ownerDocument.getSelection()?.removeAllRanges()
        setBar(undefined)
        setMessage(t('readerDraftDone'))
        accepted?.()
        return
      }
    } catch { /* The draft may have been disposed while the toolbar was open. */ }
    setMessage(t('readerDraftError'))
  }
  async function copy() {
    const hit = root.current && selected(root.current)
    if (!hit) return
    try {
      await navigator.clipboard.writeText(hit.text)
      setMessage(t('readerCopied'))
    } catch { setMessage(t('readerCopyError')) }
  }
  const pane = root.current?.closest('.kb-source-viewer')
  if (!pane || (!bar && !message)) return null
  return createPortal(<>
    {bar && <div ref={toolbar} className="kb-reader-selection" style={{left:bar.left,top:bar.top}}
      onPointerDown={event => event.preventDefault()}>
      <button type="button" onClick={ask} disabled={bar.long} className="kb-reader-ask">
        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
          <path d="M3 3h14v11H9l-5 3v-3H3zM7 7h6m-6 3h3" strokeLinejoin="round" strokeLinecap="round"/>
        </svg>{t('readerAsk')}
      </button>
      <button type="button" onClick={copy}>{t('readerCopy')}</button>
    </div>}
    {(message || bar?.long) && <div role="status" className="kb-reader-feedback">{message || t('readerSelectionLong')}</div>}
  </>, pane)
}
