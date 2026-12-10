/**
 * Right-sidebar source viewer: a citation click opens the cited document,
 * scrolls to the passage and pulses a highlight. The upstream plugin has no
 * markdown-snapshot endpoint, so the viewer talks to the document detail and
 * chunk list routes that already exist.
 * @module dsh-knowledge/client/source-viewer
 */
import React, { useEffect, useMemo, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'

const TAB_ID = 'dsh-knowledge-source'
const ORIGINAL_TAB_ID = 'dsh-knowledge-original'
const WINDOW_LINES = 60

export const SOURCE_CSS = `@keyframes kb-cite-pulse{0%,45%{background:#f5cb5588}100%{background:#f5cb5528}}
.kb-cited{animation:kb-cite-pulse 1.8s ease-out;background:#f5cb5528;border-left:3px solid #ce9b13}
.kb-source-line{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.7 ui-monospace,monospace;padding:1px 8px}
.kb-source-line-number{display:inline-block;min-width:3.5em;opacity:.55;user-select:none}
@media (prefers-reduced-motion:reduce){.kb-cited{animation:none;background:#f5cb5544}}
a[href*="/knowledge/documents/"][href*="chunk="] svg{display:none}
a[href*="/knowledge/documents/"][href*="chunk="]{display:inline-block;padding:.08em .45em;margin:0 .18em;border:1px solid #8884;border-radius:.4em;background:#8882;color:inherit;font-size:.78em;line-height:1.5;text-decoration:none}
a[href*="/knowledge/documents/"][href*="chunk="]:hover{text-decoration:underline}
a[href*="/knowledge/documents/"][href*="raw?"]:not([href*="chunk="]){display:inline-block;padding:.08em .4em;margin:0 .18em;border:1px solid #2563eb44;border-radius:.4em;color:#1d4ed8;background:#2563eb12;font-size:.78em;line-height:1.5;text-decoration:none}
a[href*="/knowledge/documents/"][href*="raw?"]:not([href*="chunk="]):hover{text-decoration:underline}
a.kb-original-link{display:inline-block;padding:.08em .4em;margin:0 .18em;border:1px solid #2563eb44;border-radius:.4em;color:#1d4ed8;background:#2563eb12;font-size:.78em;line-height:1.5;text-decoration:none}
a.kb-original-link:hover{text-decoration:underline}
.kb-setup-banner button{margin-top:8px;padding:3px 10px;border:1px solid #2563eb66;border-radius:6px;background:#2563eb;color:#fff;font:11px/1.6 system-ui,sans-serif;cursor:pointer}
.kb-setup-banner button:disabled{opacity:.6;cursor:default}
.kb-original-page{position:relative;margin:0 auto;background:#fff;box-shadow:0 1px 4px #0002}
.kb-original-page img{display:block;width:100%;height:auto}
.kb-original-box{position:absolute;background:#f5cb5566;border:1px solid #ce9b13;pointer-events:none}
.kb-original-note{margin:10px 14px;padding:8px 10px;border-radius:6px;background:#fef3c7;border:1px solid #f59e0b;color:#92400e;font:12px/1.6 system-ui,sans-serif}
.kb-original-bar{display:flex;align-items:center;gap:8px;padding:8px 14px;font:12px/1.6 system-ui,sans-serif;border-bottom:1px solid #8882}
.kb-original-bar button{padding:2px 8px;border:1px solid #8884;border-radius:4px;background:#8881;cursor:pointer}
.kb-original-bar button:disabled{opacity:.5;cursor:default}
.kb-line-badge{position:absolute;left:-44px;top:3px;font:11px/1.4 ui-monospace,monospace;color:#777;background:#fff;padding:1px 5px;border-radius:4px;border:1px solid #ddd;pointer-events:none}
.kb-setup-banner{position:fixed;right:16px;bottom:16px;z-index:9999;max-width:340px;padding:10px 12px;border:1px solid #2563eb44;border-radius:10px;background:#ffffffee;box-shadow:0 8px 24px #0002;color:#111;font:12px/1.6 system-ui,sans-serif}
`

interface TabInfo { tab: { navigation: { params?: { href?: string; title?: string } } } }
interface SourceProps { useTabInfo: () => TabInfo }

interface DocumentResponse {
  title?: string
  fileName?: string
  rawText?: string
  sourceType?: string
  processing?: { revision?: string }
}
interface ChunkResponse { id: string; text: string; index?: number }

interface CitationTarget { docId: string; chunkId?: string; page?: number; quote?: string; href: string }

function parseTarget(href: string): CitationTarget | undefined {
  try {
    const url = new URL(href, window.location.origin)
    const match = /^\/knowledge\/documents\/([A-Za-z0-9_-]+)\/raw$/.exec(url.pathname)
    if (match === null || url.origin !== window.location.origin) return undefined
    const chunkId = url.searchParams.get('chunk') ?? undefined
    const quote = url.searchParams.get('quote')?.trim() || undefined
    const pageParam = /#page=(\d+)/.exec(url.hash)?.[1]
    // Citation fragments are one-based; the viewer and service take zero-based pages.
    const page = pageParam === undefined ? undefined : Math.max(0, Number(pageParam) - 1)
    return { docId: match[1]!, ...(chunkId !== undefined ? { chunkId } : {}), ...(page !== undefined ? { page } : {}), ...(quote !== undefined ? { quote } : {}), href: url.href }
  } catch {
    return undefined
  }
}

async function fetchJson<T>(path: string): Promise<T> {
  const response = await fetch(path, { credentials: 'same-origin' })
  const body = await response.json() as { ok?: boolean; value?: T; error?: { message?: string } }
  if (!response.ok || body.ok !== true) throw new Error(body.error?.message ?? `HTTP ${response.status}`)
  return body.value as T
}

function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim()
}

/** Locate the chunk inside the document text (exact first, whitespace-normalized second). */
export function locateChunk(text: string, chunkText: string): { start: number; end: number } | undefined {
  if (chunkText.length === 0) return undefined
  const exact = text.indexOf(chunkText)
  if (exact >= 0) return { start: exact, end: exact + chunkText.length }
  const needle = normalizeText(chunkText)
  if (needle.length === 0) return undefined
  // Walk whitespace-normalized text while mapping back to raw offsets.
  const normalized: string[] = []
  const rawIndex: number[] = []
  let pendingSpace = false
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!
    if (/\s/.test(char)) { pendingSpace = true; continue }
    if (pendingSpace && normalized.length > 0) { normalized.push(' '); rawIndex.push(index) }
    pendingSpace = false
    normalized.push(char); rawIndex.push(index)
  }
  const haystack = normalized.join('')
  const found = haystack.indexOf(needle)
  if (found < 0) return undefined
  const start = rawIndex[found]!
  const end = rawIndex[found + needle.length - 1]! + 1
  return { start, end }
}

import { renderMarkdown } from './source-markdown.js'

export function KnowledgeSource(props: SourceProps): React.ReactElement {
  const info = props.useTabInfo()
  const href = info.tab.navigation.params?.href ?? ''
  const target = useMemo(() => parseTarget(href), [href])
  const [doc, setDoc] = useState<DocumentResponse | undefined>()
  const [chunk, setChunk] = useState<ChunkResponse | undefined>()
  const [error, setError] = useState<string | undefined>()
  const [hoverLine, setHoverLine] = useState<number | undefined>()

  useEffect(() => {
    setDoc(undefined)
    setChunk(undefined)
    setError(undefined)
    if (target === undefined) { setError('This citation is not a document source.'); return }
    let cancelled = false
    void (async () => {
      try {
        const document = await fetchJson<DocumentResponse>(`/knowledge/documents/${encodeURIComponent(target.docId)}?includeChunks=false&rawTextLimit=5000000`)
        const chunks = await fetchJson<ChunkResponse[]>(`/knowledge/documents/${encodeURIComponent(target.docId)}/chunks?includeEmbeddings=false&limit=2000`)
        if (cancelled) return
        setDoc(document)
        setChunk(chunks.find(entry => entry.id === target.chunkId))
        setError(undefined)
      } catch (failure) {
        if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure))
      }
    })()
    return () => { cancelled = true }
  }, [target])

  const view = useMemo(() => {
    if (doc?.rawText === undefined) return undefined
    const text = doc.rawText
    const located = chunk === undefined ? undefined : locateChunk(text, chunk.text)
    let lineStart = 1
    let lineEnd = 1
    if (located !== undefined) {
      lineStart = text.slice(0, located.start).split('\n').length
      lineEnd = text.slice(0, located.end).split('\n').length
    }
    const blocks = renderMarkdown(text)
    const citedBlocks = blocks.filter(block => block.end >= lineStart && block.start <= lineEnd)
    if (citedBlocks.length > 0) {
      lineStart = citedBlocks[0]!.start
      lineEnd = citedBlocks[citedBlocks.length - 1]!.end
    }
    return { text, lineStart, lineEnd, blocks, located: located !== undefined }
  }, [doc, chunk])

  const citedRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    citedRef.current?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [view])

  const title = doc?.fileName ?? doc?.title ?? info.tab.navigation.params?.title ?? 'Source'

  return (
    <section style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <header style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '10px 12px', borderBottom: '1px solid #8883' }}>
        <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</strong>
        {view !== undefined && <small style={{ opacity: .65 }}>Lines {view.lineStart}–{view.lineEnd}</small>}
        <a href={href} target="_blank" rel="noreferrer" data-knowledge-source-external style={{ marginLeft: 'auto', fontSize: 12 }}>Open original</a>
      </header>
      {error !== undefined && <p style={{ padding: 12, color: '#b91c1c' }}>{error}</p>}
      {doc === undefined && error === undefined && <p style={{ padding: 12, opacity: .7 }}>Loading source…</p>}
      {doc !== undefined && view === undefined && <p style={{ padding: 12, opacity: .7 }}>This document has no stored text to preview.</p>}
      {view !== undefined && (
        <div style={{ overflow: 'auto', padding: '14px 18px 32px 64px', flex: 1, minHeight: 0, font: '14px/1.7 system-ui,sans-serif', color: '#111' }}>
          {view.blocks.map((block, index) => {
            const cited = block.end >= view.lineStart && block.start <= view.lineEnd
            const first = cited && (index === 0 || !(view.blocks[index - 1]!.end >= view.lineStart && view.blocks[index - 1]!.start <= view.lineEnd))
            return (
              <div
                key={`${block.start}-${index}`}
                ref={first ? citedRef : undefined}
                className={`kb-md-block${cited ? ' kb-cited' : ''}`}
                data-line-start={block.start}
                data-line-end={block.end}
                onMouseEnter={() => setHoverLine(block.start)}
                onMouseLeave={() => setHoverLine(current => current === block.start ? undefined : current)}
                style={{ position: 'relative', padding: '2px 8px', borderRadius: 6 }}
              >
                {hoverLine === block.start && <span className="kb-line-badge">L{block.start}</span>}
                <div dangerouslySetInnerHTML={{ __html: block.html }} />
              </div>
            )
          })}
        </div>
      )}
      {chunk !== undefined && view !== undefined && !view.located && (
        <p style={{ padding: 12, fontSize: 12, opacity: .7 }}>The cited passage could not be located; showing the document from the top.</p>
      )}
    </section>
  )
}


interface CitationViewResponse {
  kind: 'pdf' | 'scan' | 'no-match' | 'unsupported'
  page: number
  pageCount: number
  width: number
  height: number
  boxes: Array<{ x: number; y: number; w: number; h: number }>
  reason?: string
  imageUrl?: string
}

interface OriginalParams { href?: string; title?: string; chunkId?: string; page?: number }

export function KnowledgeOriginal({ useTabInfo }: SourceProps): React.ReactElement {
  const info = useTabInfo()
  const params = (info.tab.navigation.params ?? {}) as OriginalParams
  const target = params.href === undefined ? undefined : parseTarget(params.href)
  const docId = target?.docId
  const initialPage = params.page ?? target?.page
  const chunkId = params.chunkId ?? target?.chunkId
  const [page, setPage] = useState<number | undefined>(initialPage)
  const [view, setView] = useState<CitationViewResponse | undefined>()
  const [error, setError] = useState<string | undefined>()
  useEffect(() => {
    if (docId === undefined) { setError('The citation did not include a document.'); return }
    let cancelled = false
    const query = new URLSearchParams()
    // Omit page on the first load so the service locates the cited passage;
    // Prev/Next always send an explicit page and never re-locate.
    if (page !== undefined) query.set('page', String(page))
    if (chunkId !== undefined) query.set('chunkId', chunkId)
    if (target?.quote !== undefined) query.set('quote', target.quote)
    setView(undefined)
    void fetchJson<CitationViewResponse>(`/knowledge/documents/${encodeURIComponent(docId)}/citation-view?${query.toString()}`)
      .then(next => { if (!cancelled) { setView(next); setError(undefined) } })
      .catch((failure: unknown) => { if (!cancelled) setError(failure instanceof Error ? failure.message : String(failure)) })
    return () => { cancelled = true }
  }, [docId, chunkId, page])
  // A new citation in the same tab must not inherit the old page number.
  useEffect(() => {
    setPage(params.page ?? target?.page)
  }, [docId, chunkId, params.page, target?.page])
  if (error !== undefined) {
    return <section style={{ padding: 14, font: '13px/1.6 system-ui,sans-serif' }}><p>{error}</p></section>
  }
  if (view === undefined) {
    return <section style={{ padding: 14, font: '13px/1.6 system-ui,sans-serif', opacity: .7 }}>Loading original page…</section>
  }
  return (
    <section style={{ minHeight: '100%' }}>
      <div className="kb-original-bar">
        <span style={{ fontWeight: 600 }}>{params.title ?? 'Original'}</span>
        <span style={{ opacity: .7 }}>Page {view.page + 1} of {Math.max(1, view.pageCount)}</span>
        <button type="button" disabled={view.page <= 0} onClick={() => setPage(view.page - 1)}>Prev</button>
        <button type="button" disabled={view.page + 1 >= view.pageCount} onClick={() => setPage(view.page + 1)}>Next</button>
        {target !== undefined && <a href={target.href} target="_blank" rel="noreferrer" data-knowledge-source-external>Open file</a>}
      </div>
      {(view.kind === 'scan' || view.kind === 'no-match' || view.kind === 'unsupported') && view.reason !== undefined && (
        <p className="kb-original-note">{view.reason}</p>
      )}
      {view.kind === 'unsupported' || view.imageUrl === undefined ? (
        <p style={{ padding: 14, font: '13px/1.6 system-ui,sans-serif', opacity: .75 }}>
          This format has no page image. Use the cited source link to read the extracted text.
        </p>
      ) : (
        <div className="kb-original-page">
          <img src={view.imageUrl} alt={`Page ${view.page + 1} of ${params.title ?? 'the original document'}`} />
          {view.boxes.map((box, index) => (
            <span
              key={index}
              className="kb-original-box"
              style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%` }}
            />
          ))}
        </div>
      )}
    </section>
  )
}

export function installKnowledgeSource(ctx: Context): void {
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], scope => {
    const sidebar = (scope as unknown as { sidebarRight: { mounted: { getSnapshot(): unknown }; openTab(kind: string, options: { params: { href: string; title: string } }): void } }).sidebarRight
    const tabs = (scope as unknown as { sidebarRightTabs: { register(value: unknown): () => void } }).sidebarRightTabs
    const slots = (scope as unknown as { slots: { inject(name: string, callback: () => void): void; register(options: unknown, component: unknown): unknown } }).slots
    scope.effect(() => tabs.register({ id: TAB_ID, kind: TAB_ID, title: () => 'Source', guide: [] }))
    slots.inject('sidebar.right.pane.tab', () => slots.register({ name: 'sidebar.right.pane.tab', key: TAB_ID }, KnowledgeSource))
    scope.effect(() => tabs.register({ id: ORIGINAL_TAB_ID, kind: ORIGINAL_TAB_ID, title: () => 'Original', guide: [] }))
    slots.inject('sidebar.right.pane.tab', () => slots.register({ name: 'sidebar.right.pane.tab', key: ORIGINAL_TAB_ID }, KnowledgeOriginal))
    scope.effect(() => {
      const style = document.createElement('style')
      style.textContent = SOURCE_CSS
      document.head.append(style)
      const onClick = (event: MouseEvent): void => {
        if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
        const anchor = (event.target as Element)?.closest?.('a[href]')
        if (anchor === null || anchor === undefined || anchor.hasAttribute('data-knowledge-source-external')) return
        const destination = anchor.getAttribute('href') ?? ''
        const target = parseTarget(destination)
        if (target === undefined) return
        if (target.chunkId === undefined) {
          // Plain original-file link: open the page image beside the chat and
          // carry the chunk from the citation link that precedes it, so the
          // cited passage can be highlighted on the original page.
          const previous = anchor.previousElementSibling
          const chunkAnchor = previous instanceof HTMLAnchorElement ? previous.closest('a[href*="chunk="]') : null
          const chunkTarget = chunkAnchor === null ? undefined : parseTarget(chunkAnchor.getAttribute('href') ?? '')
          try {
            sidebar.openTab(ORIGINAL_TAB_ID, {
              params: {
                href: target.href,
                title: (chunkAnchor?.textContent ?? anchor.textContent ?? 'Original').trim() || 'Original',
                ...(chunkTarget?.chunkId !== undefined ? { chunkId: chunkTarget.chunkId } : {}),
                ...(target.page !== undefined ? { page: target.page } : {}),
              },
            })
          } catch {
            window.open(target.href, '_blank', 'noopener,noreferrer')
          }
          event.preventDefault()
          event.stopPropagation()
          return
        }
        try {
          sidebar.openTab(TAB_ID, { params: { href: target.href, title: anchor.textContent ?? 'Knowledge source' } })
        } catch {
          window.open(target.href, '_blank', 'noopener,noreferrer')
        }
        event.preventDefault()
        event.stopPropagation()
      }
      document.addEventListener('click', onClick, true)
      // Guarantee the little original-file link beside every citation, even
      // when the model only copied the first link from the tool output. Chat
      // streams mutate the DOM per token, so coalesce full-document scans into
      // one frame instead of running a query on every mutation record.
      let linksScheduled = false
      // The card under a quote usually sits right after a <blockquote>. Carry
      // that exact sentence to the viewer so OCR matches one row instead of
      // every row in a page-sized chunk.
      const quoteBefore = (anchor: HTMLAnchorElement): string | undefined => {
        let node: Element | null = anchor.parentElement
        for (let depth = 0; node !== null && depth < 4; depth += 1) {
          let sibling: Element | null = node.previousElementSibling
          for (let step = 0; sibling !== null && step < 6; step += 1) {
            if (sibling.tagName === 'BLOCKQUOTE') {
              const text = (sibling.textContent ?? '').replace(/\s+/g, ' ').trim()
              if (text.length >= 8) return text.slice(0, 1_000)
            }
            sibling = sibling.previousElementSibling
          }
          node = node.parentElement
        }
        return undefined
      }
      const ensureOriginalLinks = (): void => {
        for (const anchor of document.querySelectorAll('a[href*="/knowledge/documents/"][href*="chunk="]')) {
          try {
            const url = new URL((anchor as HTMLAnchorElement).href)
            url.searchParams.delete('chunk')
            const plain = url.toString()
            const quote = quoteBefore(anchor as HTMLAnchorElement)
            if (quote !== undefined) url.searchParams.set('quote', quote)
            const expected = url.toString()
            const next = anchor.nextElementSibling
            // The tool output already ships both links, but only the injected
            // one carries our class. Reuse whatever original link is already
            // there and upgrade it with the quote; never add a third link.
            if (next?.classList.contains('kb-original-link') === true) {
              if (next instanceof HTMLAnchorElement) next.href = expected
              continue
            }
            if (next instanceof HTMLAnchorElement && (next.href === plain || next.href === expected)) {
              next.href = expected
              continue
            }
            const link = document.createElement('a')
            link.className = 'kb-original-link'
            link.href = expected
            link.target = '_blank'
            link.rel = 'noreferrer'
            link.textContent = '↗ original'
            anchor.after(link)
          } catch {
            // ignore malformed anchors
          }
        }
      }
      const scheduleOriginalLinks = (): void => {
        if (linksScheduled) return
        linksScheduled = true
        const run = (): void => { linksScheduled = false; ensureOriginalLinks() }
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run)
        else setTimeout(run, 50)
      }
      ensureOriginalLinks()
      const observer = new MutationObserver(scheduleOriginalLinks)
      observer.observe(document.body, { childList: true, subtree: true })

      // First-run onboarding: show download/loading progress until every
      // required step reports ready, with one action that starts all missing
      // downloads.
      let banner: HTMLDivElement | undefined
      let timer: ReturnType<typeof setInterval> | undefined
      let disposed = false
      const stopPolling = (): void => {
        if (timer !== undefined) { clearInterval(timer); timer = undefined }
      }
      const renderSetup = (value: { ready: boolean; steps: Array<{ label: string; state: string; progress: number; optional?: boolean }> }): void => {
        if (disposed) return
        const required = value.steps.filter(step => step.optional !== true)
        if (value.ready || required.length === 0) {
          banner?.remove(); banner = undefined
          stopPolling()
          return
        }
        if (banner === undefined) {
          banner = document.createElement('div')
          banner.className = 'kb-setup-banner'
          document.body.append(banner)
        }
        banner.replaceChildren()
        const title = document.createElement('strong')
        title.textContent = 'Setting up the knowledge base…'
        banner.append(title)
        for (const step of required) {
          banner.append(document.createElement('br'))
          banner.append(document.createTextNode(
            `${step.state === 'ready' ? '✓' : step.state === 'downloading' ? `${step.progress}%` : step.state === 'error' ? '!' : '…'} ${step.label}`,
          ))
        }
        const action = document.createElement('button')
        action.type = 'button'
        action.textContent = 'Set up missing models'
        action.addEventListener('click', () => {
          action.disabled = true
          action.textContent = 'Starting…'
          void fetch('/knowledge/setup-ensure', { method: 'POST', credentials: 'same-origin' })
            .then(response => { if (!response.ok) action.textContent = 'Administrator sign-in required' })
            .catch(() => { action.disabled = false; action.textContent = 'Set up missing models' })
        })
        banner.append(document.createElement('br'), action)
      }
      const pollSetup = async (): Promise<void> => {
        if (disposed) return
        try {
          const response = await fetch('/knowledge/setup-status', { credentials: 'same-origin' })
          if (!response.ok) {
            // 401/403 means no session for this page (e.g. the sign-in screen);
            // retrying every 3s forever only adds noise. A later sign-in
            // reloads the page and starts a fresh poll.
            stopPolling()
            return
          }
          const body = await response.json() as { ok?: boolean; value?: { ready: boolean; steps: Array<{ label: string; state: string; progress: number; optional?: boolean }> } }
          if (body.ok === true && body.value !== undefined) renderSetup(body.value)
        } catch {
          // Plugin restarting or offline: keep the existing cadence.
        }
      }
      timer = setInterval(() => { void pollSetup() }, 3000)
      void pollSetup()
      return () => {
        disposed = true
        stopPolling()
        observer.disconnect(); style.remove(); document.removeEventListener('click', onClick, true)
        banner?.remove()
        banner = undefined
      }
    })
  })
}
