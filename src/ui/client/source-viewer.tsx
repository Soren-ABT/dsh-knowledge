/**
 * Right-sidebar source viewer: a citation click opens the cited document,
 * scrolls to the passage and keeps the highlight attached to its source.
 * @module dsh-knowledge/client/source-viewer
 */

import { en, type Translate } from './locales.js'
import { Capacity } from '../../knowledge/shared-work.js'
import { citationFragmentIndex, citationReasons, parseOriginalSourceUrl } from '../../knowledge/citations.js'
import { checkSession, sessionChanged, watchSession } from './session-events.js'
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import { markRenderedPassage, renderHtmlBlock } from './source-highlight.js'
import { renderMarkdown } from './source-markdown.js'
import { sourceLists } from './source-list.js'
import { quoteBefore, savedQuote } from './citation-quote.js'
import { STRIP_EXTENT, stripOrigin, citationTop, pageAtOffset, pageStripLayout, pageWindow, restorePageMarker, visiblePages } from './source-window.js'
import { citationFormat, type CitationOriginal, type CitationTextWindow, type TextRange } from '../../knowledge/citation-text.js'
import { lineBreaks } from '../../knowledge/line-breaks.mjs'

const TAB_ID = 'dsh-knowledge-source'
const ORIGINAL_TAB_ID = 'dsh-knowledge-original'

export const SOURCE_CSS = `@keyframes kb-cite-pulse{0%,45%{background:#f5cb5588}100%{background:#f5cb5528}}
[data-kb-reference-row="folded"]{display:none!important}
[data-kb-reference-row="open"]{padding-inline-start:1.5em}
.kb-cited{animation:kb-cite-pulse 1.8s ease-out;background:#f5cb5528;border-left:3px solid #ce9b13}
mark.kb-cited{color:inherit;color:light-dark(MarkText,#fff)}
.kb-md-block :is(h1,h2,h3,h4,h5,h6){font-weight:650;letter-spacing:-.015em;line-height:1.3;margin:1em 0 .4em}
.kb-md-block h1{font-size:1.7em}.kb-md-block h2{font-size:1.4em}
.kb-html-block{overflow:auto;margin:.75em 0}
.kb-html-block table{border-collapse:collapse;width:100%}
.kb-html-block :is(td,th){padding:.4em .7em;border:1px solid #8884;text-align:start}
.kb-md-block table{font-variant-numeric:tabular-nums}
.kb-md-block thead,.kb-md-block tbody tr:nth-child(even){background:#8881}
.kb-md-block ul{list-style:disc}.kb-md-block ol{list-style:decimal}
.kb-md-block a{color:var(--dsw-alias-brand-primary,#3976ce);text-decoration:underline;text-underline-offset:2px}
.kb-source-chart{width:100%;border-spacing:0 6px;border-collapse:separate;margin:1rem 0;font-size:13px}
.kb-source-chart caption{text-align:start;font-weight:650;font-size:15px;margin-bottom:6px}
.kb-source-chart th{text-align:start;font-weight:500;max-width:14em;padding-inline-end:1em}
.kb-source-chart td:nth-child(2){width:52%;background:#8882;border-radius:4px}
.kb-source-chart td:last-child{text-align:end;padding-inline-start:1em}
.kb-source-chart span{display:block;background:#3976ce;height:12px;border-radius:4px}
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
.kb-retrieved-toggle:not([hidden]){display:inline-flex;align-items:center;gap:8px;padding:4px 0;border:none;border-radius:4px;background:none;color:var(--dsw-alias-label-secondary,currentColor);font:500 var(--dsh-content-font-size-secondary,13px)/1.55 system-ui;cursor:pointer}
.kb-retrieved-toggle:hover{color:var(--dsw-alias-label-primary,currentColor)}
.kb-retrieved-toggle:before{content:"";width:6px;height:6px;border-right:1.5px solid;border-bottom:1.5px solid;transform:rotate(-45deg);margin:0 3px}
.kb-retrieved-toggle[aria-expanded=true]:before{transform:rotate(45deg) translateY(-2px)}
.kb-retrieved-toggle+[hidden],.kb-retrieved-toggle+[hidden]+[hidden]{display:none!important}
.kb-setup-banner button{margin-top:8px;padding:3px 10px;border:1px solid #2563eb66;border-radius:6px;background:#2563eb;color:#fff;font:11px/1.6 system-ui,sans-serif;cursor:pointer}
.kb-setup-banner button:disabled{opacity:.6;cursor:default}
.kb-original-page{position:relative;margin:0 auto 14px;background:#fff;box-shadow:0 1px 4px #0002;overflow:hidden}
.kb-original-page .kb-page-select{position:absolute;inset:0;width:100%;height:100%;padding:0;border:0;background:transparent;cursor:pointer}
.kb-original-page .kb-page-select:focus-visible{outline:2px solid #2563eb;outline-offset:-2px}
.kb-original-page img{position:absolute;inset:0;display:block;width:100%;height:100%}
.kb-original-scroll{overflow:auto;flex:1;min-height:0;padding:12px 12px 24px;overflow-anchor:none;overscroll-behavior:contain;scrollbar-gutter:stable;background:#f4f4f5}
.kb-original-placeholder{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:#94a3b8;font:12px/1.6 system-ui,sans-serif;background:#fff}
.kb-original-box{position:absolute;box-sizing:border-box;background:#f5cb5566;border:1px solid #ce9b13;pointer-events:none}
.kb-original-note{margin:10px 14px;padding:8px 10px;border-radius:6px;background:#fef3c7;border:1px solid #f59e0b;color:#92400e;font:12px/1.6 system-ui,sans-serif}
.kb-original-bar{display:flex;flex-wrap:wrap;flex:none;align-items:center;gap:8px;padding:8px 14px;font:12px/1.6 system-ui,sans-serif;border-bottom:1px solid #8882}
.kb-original-bar button{padding:2px 8px;border:1px solid #8884;border-radius:4px;background:#8881;cursor:pointer}
.kb-original-bar button:disabled{opacity:.5;cursor:default}
.kb-line-badge{position:absolute;right:100%;white-space:nowrap;top:3px;font:11px/1.4 ui-monospace,monospace;color:#777;background:#fff;padding:1px 5px;border-radius:4px;border:1px solid #ddd;pointer-events:none}
.kb-research{display:flex;flex-direction:column}
.kb-research:not([data-expanded]){contain:size layout;height:calc(24px + var(--dsh-content-font-delta,0px))}
.kb-research[data-expanded] [data-open] [data-disclosure-header]:not(.kb-research-body *){position:sticky;top:0;z-index:1;background:var(--dsw-alias-bg-base)}
.kb-research-row{overflow:hidden}
.kb-research-icon{flex-shrink:0}
.kb-research-title{font-weight:400}
.kb-research-dot{flex:none;width:2px;height:2px;margin:0 8px;border-radius:1px;background:var(--dsw-alias-label-caption)}
.kb-research-preview,.kb-research-body{min-width:0;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(20px + var(--dsh-content-font-delta-secondary,0px));color:var(--dsw-alias-label-secondary)}
.kb-research-preview{white-space:nowrap;overflow:hidden;flex:1 1 auto;mask-image:linear-gradient(to right,black calc(100% - 48px),transparent)}
.kb-research-time{flex:none;font-size:var(--dsh-content-font-size-secondary,13px);line-height:calc(24px + var(--dsh-content-font-delta,0px));font-variant-numeric:tabular-nums;margin-right:10px}
.kb-research-summary{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:var(--dsh-content-font-size-secondary,13px)}
.kb-research-io{display:flex;flex-direction:column;margin:4px 0 4px 4px;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg);background:var(--dsw-alias-markdown-code-block);font:var(--dsw-font-markdown-code-block-small);color:var(--dsw-alias-label-primary)}
.kb-research-io>div{display:grid;grid-template-columns:max-content minmax(0,1fr);column-gap:14px;align-items:baseline;padding:12px 16px;max-height:240px;overflow-y:auto}
.kb-research-io>div+div{border-top:.5px solid var(--dsw-alias-border-l1)}
.kb-research-io>div>span{color:var(--dsw-alias-label-caption);position:sticky;top:0}
.kb-research-passage{margin-top:10px;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,10px);background:var(--dsw-alias-bg-base);overflow-wrap:anywhere;font:inherit}
.kb-research-passage>div{margin-top:6px;font:normal var(--dsh-content-font-size-secondary,13px)/1.55 system-ui;color:var(--dsw-alias-label-primary)}
.kb-research-passage>a,.kb-research-passage>strong{font:600 var(--dsh-content-font-size-secondary,13px)/1.45 system-ui}
.kb-credit{margin:6px var(--dsh-composer-side-padding,12px) 12px;padding:16px;border:1px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-lg,12px);background:var(--dsw-alias-markdown-code-block);font-size:14px;color:var(--dsw-alias-label-primary)}
.kb-credit-detail{margin-top:6px;color:var(--dsw-alias-label-secondary);line-height:1.45;overflow-wrap:anywhere;max-height:6em;overflow-y:auto}
.kb-credit-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:12px}
.kb-research-body{padding:4px 0 4px calc(22px + var(--dsh-content-font-delta,0px));white-space:pre-wrap;overflow-wrap:anywhere}
.kb-setup-banner progress{display:block;width:100%;height:3px;accent-color:#518eef;margin:5px 0 0;border:0;border-radius:2px;overflow:hidden}
.kb-setup-banner progress::-webkit-progress-bar{background:#8b98b044}
.kb-setup-banner progress::-webkit-progress-value{background:#518eef}
.kb-setup-host:empty{display:none}
.kb-setup-host{width:100%;min-width:0;-webkit-app-region:no-drag}
.kb-setup-banner{box-sizing:border-box;max-height:26vh;overflow:auto;overflow-wrap:anywhere;padding:5px 10px;color:inherit;font:12px/1.5 system-ui,sans-serif}
.kb-setup-banner summary{cursor:pointer;list-style:none;padding-bottom:4px}
.kb-setup-banner summary span{float:right;font-variant-numeric:tabular-nums;opacity:.8}
.kb-setup-triangle{display:none}
.kb-setup-host[data-wide=false] .kb-setup-banner{padding:0;background:none;border:0;display:grid;place-items:center;height:36px}
.kb-setup-host[data-wide=false] .kb-setup-banner>:not(.kb-setup-triangle){display:none}
.kb-setup-host[data-wide=false] .kb-setup-triangle{display:block;color:#dc9411;font-size:20px}
`

const english: Translate = key => en[key]
export const ViewerLocale = React.createContext<Translate>(english)

const reasonKeys = Object.keys(citationReasons) as Array<keyof typeof citationReasons>
function viewerReason(reason: string, t: Translate): string {
  const key = reasonKeys.find(key => citationReasons[key] === reason)
  return key ? t(key) : reason
}

interface TabInfo { tab: { navigation: { params?: { href?: string; title?: string } } } }
interface SourceProps { useTabInfo: () => TabInfo }

interface CitationTarget { docId: string; processingRevision?: string; chunkId?: string; page?: number; invalidPage?: boolean; quote?: string; quoteHint?: string; excerpt?: string; href: string }

function webLink(value?: string): string | undefined {
  if (!value) return undefined
  try {
    const url = new URL(value)
    if (/^https?:$/.test(url.protocol) && !url.username && !url.password) return url.href
  } catch { /* Keep the indexed copy available. */ }
  return undefined
}

function publishedOriginal(target: CitationTarget, publication: string, page?: number): string {
  const url = new URL(target.href)
  url.searchParams.set('publication', publication)
  if (page !== undefined) url.hash = 'page=' + (page + 1)
  return url.href
}

function parseTarget(href: string): CitationTarget | undefined {
  try {
    const { origin, hostname, protocol, port } = window.location
    // Some earlier responses copied the loopback port separator as
    // a dot. This is an invalid IPv4 URL. Recover only an exact citation
    // for this listener, without accepting any alternate origin.
    if (hostname === '127.0.0.1' && port && href.startsWith(`${protocol}//127.0.0.1.${port}/knowledge/documents/`)) {
      const local = origin + href.slice(origin.length)
      const source = parseOriginalSourceUrl(local, origin)
      if (!source?.chunkId || !source.processingRevision) return undefined
      href = local
    }
    const url = new URL(href, origin)
    const match = /^\/knowledge\/documents\/([A-Za-z0-9_-]+)\/raw$/.exec(url.pathname)
    if (match === null || url.origin !== window.location.origin) return undefined
    // Copied Open file links lose the DOM opt-out. Let the raw endpoint
    // enforce their publication even after they have been pasted into chat.
    if (url.searchParams.has('publication')) return undefined
    const chunkId = url.searchParams.get('chunk') ?? undefined
    const processingRevision = url.searchParams.get('processingRevision') ?? undefined
    // An explicitly blank exact quote opts out of highlighting, even with an excerpt.
    const quote = url.searchParams.get('quote') ?? undefined
    const quoteHint = url.searchParams.get('quoteHint')?.trim() || undefined
    const page = citationFragmentIndex(url.hash)
    const invalidPage = url.hash.startsWith('#page=') && page === undefined
      && (!/^#page=[1-9][0-9]*$/.test(url.hash) || (!chunkId && !quote && !quoteHint))
    return { docId: match[1]!, processingRevision, quoteHint, excerpt: url.searchParams.get('excerpt') ?? undefined, invalidPage, ...(chunkId !== undefined ? { chunkId } : {}), ...(page !== undefined ? { page } : {}), ...(quote !== undefined ? { quote } : {}), href: url.href }
  } catch {
    return undefined
  }
}

class SupersededCitation extends Error {}
class HighlightBusy extends Error {}

function citationFailure(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error))
}

async function fetchJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(90_000)
  const response = await fetch(path, {
    credentials: 'same-origin',
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
  signal?.throwIfAborted()
  checkSession(response)
  const body = await response.json() as { ok?: boolean; value?: T; error?: { message?: string; reason?: string; code?: string } }
  if ((response.status === 429 || response.status === 503) && body.error?.code === 'ocr_busy') throw new HighlightBusy(body.error.message)
  if (response.status === 409 && body.error?.reason === 'superseded_citation') {
    throw new SupersededCitation()
  }
  if (!response.ok || body.ok !== true) throw new Error(body.error?.message ?? `HTTP ${response.status}`)
  return body.value as T
}

function applyCitationHint(url: URL, anchor: HTMLAnchorElement, opening = false): void {
  if (url.searchParams.has('excerpt') || url.searchParams.has('quote') || url.searchParams.get('quoteHint')?.trim()) return
  const hint = (opening ? savedQuote(anchor) : undefined) ?? quoteBefore(anchor)
  if (hint) url.searchParams.set('quoteHint', hint)
}

/** Retain a small strip of rendered Markdown regardless of the source size. */
const MAX_TEXT_WINDOWS = 5
const TextSegment = React.memo(function TextSegment({ part, focus }: {
  part: CitationTextWindow; focus?: TextRange
}): React.ReactElement {
  const t = React.useContext(ViewerLocale)
  const offsets = useMemo(() => {
    const offsets = [0]
    for (const match of part.text.matchAll(lineBreaks)) offsets.push(match.index! + match[0].length)
    return offsets
  }, [part])
  const blocks = useMemo(() => {
    // Plain text and worksheet rows use whitespace as data. Keep it in
    // every window, including those above and below the cited passage.
    // Older services sent extensionless Markdown windows without a format.
    const format = part.format ?? (part.title.includes('.') ? citationFormat(part.title) : 'markdown')
    if (format === 'text') {
      return [{ start: 1, end: offsets.length, html: undefined, left: part.start, right: part.end }]
    }
    return renderMarkdown(part.text, part.inFence, part, renderHtmlBlock).map(block => ({
      ...block, left: part.start + offsets[block.start - 1]!,
      right: part.start + (offsets[block.end] ?? part.text.length),
    })).map(block => {
      if (!focus || focus.start < block.left || focus.end > block.right) return block
      const source = part.text.slice(block.left - part.start, block.right - part.start)
      const marked = markRenderedPassage(block.html, source, focus.start - block.left, focus.end - block.left)
      return marked ? { ...block, html: marked, marked: true } : block
    })
  }, [part, offsets, focus])
  // A 64 KiB Markdown window can render as a single short heading. Give
  // multi-window sources a scroll range even when every window is sparse.
  const segmented = part.start > 0 || part.end < part.total
  const [hover, setHover] = useState<{ block: number; line: number; top: number }>()
  // Keep a single text run even for tens of thousands of short lines.
  // A precise highlight can split it into several nodes, so resolve the
  // caret relative to the content (excluding the badge) before looking up its row.
  const hoverText = (event: React.MouseEvent<HTMLDivElement>, block: number, left: number) => {
    const container = event.currentTarget
    const content = container.lastElementChild
    if (!content) return
    const doc = container.ownerDocument
    const { clientX, clientY } = event
    const caret = doc.caretPositionFromPoint?.(clientX, clientY)
    const legacy = caret ? null : doc.caretRangeFromPoint?.(clientX, clientY)
    const node = caret?.offsetNode ?? legacy?.startContainer
    const offset = caret?.offset ?? legacy?.startOffset
    if (!node || offset === undefined || !content.contains(node)) return
    const range = doc.createRange()
    range.setStart(content, 0)
    range.setEnd(node, offset)
    const index = left - part.start + range.toString().length
    const line = part.line + pageAtOffset(offsets, index)
    const top = Math.max(0, clientY - container.getBoundingClientRect().top - 9)
    setHover(previous => previous?.line === line && Math.abs(previous.top - top) < 10 ? previous : { block, line, top })
  }
  return (
    <div data-text-start={part.start} style={{ display: 'flow-root', overflowWrap: 'anywhere', minHeight: segmented ? '65%' : undefined }}>
      {blocks.map(block => {
        const { start, end, html, left, right } = block
        const marked = 'marked' in block && block.marked
        const cited = focus && left < focus.end && right > focus.start
        const line = part.line + start - 1
        // A single unbroken paragraph can fill the entire window. Center the
        // real passage inside it instead of scrolling to the block's middle.
        const precise = cited && !marked && (left < focus.start || right > focus.end)
        // Rendered Markdown can collapse or reorder source characters.
        // Report the block range rather than guessing a single source row.
        const range = html !== undefined && !precise && end > start
        const follow = (event: React.MouseEvent<HTMLDivElement>): void => {
          if (html === undefined || precise) return hoverText(event, line, left)
          const top = Math.max(0, event.clientY - event.currentTarget.getBoundingClientRect().top - 9)
          setHover(old => old?.block === line && Math.abs(old.top - top) < 10 ? old : { block: line, line, top })
        }
        return (
          <div key={start} className={`kb-md-block${cited && !precise && !marked ? ' kb-cited' : ''}`}
            data-line-start={line} data-line-end={part.line + end - 1}
            onMouseEnter={follow}
            onMouseMove={follow}
            onMouseLeave={() => setHover(undefined)}
            style={{ position: 'relative', padding: '2px 8px', borderRadius: 6 }}>
            {hover?.block === line && <span className="kb-line-badge" style={{
              top: hover.top, ...(range ? { right: 'auto', left: -58, zIndex: 1 } : {}),
            }}>{range ? t('viewerLines').replace('{from}', String(line)).replace('{to}', String(part.line + end - 1)) : t('viewerLine').replace('{line}', String(hover.line))}</span>}
            {precise ? <div style={{ whiteSpace: 'pre-wrap' }}>
              {part.text.slice(left - part.start, Math.max(left, focus.start) - part.start)}
              <mark className="kb-cited">{part.text.slice(Math.max(left, focus.start) - part.start, Math.min(right, focus.end) - part.start)}</mark>
              {part.text.slice(Math.min(right, focus.end) - part.start, right - part.start)}
            </div> : html === undefined ? <div style={{ whiteSpace: 'pre-wrap' }}>{part.text}</div>
              : <div dangerouslySetInnerHTML={{ __html: html }} />}
          </div>
        )
      })}
    </div>
  )
})

// Unmount the old document, including image and text caches, on 401 or
// logout. A different signed-in account must fetch its own authorized copy.
function useViewerSession(): number {
  const [revision, setRevision] = useState(1)
  useLayoutEffect(() => watchSession(change => {
    setRevision(value => change === 'clear' ? 0 : value + 1)
  }), [])
  return revision
}

export function KnowledgeSource(props: SourceProps & { revision?: string; onReload?: () => void; onReturn?: () => void }): React.ReactElement {
  const t = React.useContext(ViewerLocale)
  const params = props.useTabInfo().tab.navigation.params
  const href = params?.href ?? ''
  const [attempt, setAttempt] = useState(0)
  const target = useMemo(() => parseTarget(href), [href])
  const session = useViewerSession()
  if (!session) return <p><a href="/knowledge/" target="_blank" rel="noreferrer">{t('viewerLogin')}</a></p>
  if (!target) return <p>{t('viewerNotDocument')}</p>
  return <TextDocument key={JSON.stringify([session, href, props.revision, attempt])}
    target={target} title={params?.title} revision={props.revision} onReturn={props.onReturn}
    reload={props.onReload ?? (() => setAttempt(value => value + 1))} />
}

// A short final window can share the viewport with the preceding one.
// Keep every visible window mounted even if a fetch finishes after reversal.
function retainedTextAnchor(panel: HTMLElement, up: boolean): Element | undefined {
  const top = panel.getBoundingClientRect().top + panel.clientTop
  const bottom = top + panel.clientHeight
  const nodes = [...panel.querySelectorAll('[data-text-start]')]
  const inView = (node: Element) => {
    const bounds = node.getBoundingClientRect()
    return bounds.bottom > top && bounds.top < bottom
  }
  if (nodes.length >= MAX_TEXT_WINDOWS && inView(up ? nodes.at(-1)! : nodes[0]!)) return undefined
  return nodes.find(inView)
}

// A window or paragraph may span hundreds of wrapped lines. Capture one
// character near the top of the reading area before the next width change.
function textReadingPosition(panel: HTMLElement): { range: Range; top: number } | undefined {
  const doc = panel.ownerDocument
  const bounds = panel.getBoundingClientRect()
  const x = bounds.left + panel.clientWidth / 2
  const y = bounds.top + panel.clientHeight / 3
  const caret = doc.caretPositionFromPoint?.(x, y)
  const range = caret ? doc.createRange() : doc.caretRangeFromPoint?.(x, y)
  if (!range) return
  if (caret) range.setStart(caret.offsetNode, caret.offset)
  range.collapse(true)
  if (!panel.contains(range.startContainer)) return
  return { range, top: range.getBoundingClientRect().top - bounds.top }
}

function TextDocument({ target, title, revision, reload, onReturn }: {
  target: CitationTarget; title?: string; revision?: string; reload: () => void; onReturn?: () => void
}): React.ReactElement {
  const t = React.useContext(ViewerLocale)
  const [parts, setParts] = useState<CitationTextWindow[]>([])
  const [error, setError] = useState<Error>()
  const [loading, setLoading] = useState(true)
  const initial = useRef<CitationTextWindow>()
  const active = useRef<AbortController>()
  const scroller = useRef<HTMLDivElement>(null)
  const anchor = useRef<{ element: Element; top: number }>()
  const center = useRef(true)
  const followCitation = useRef(true)
  const reading = useRef<ReturnType<typeof textReadingPosition>>()
  const position = useRef({ width: 0, height: 0, top: 0 })
  const movedWhileLoading = useRef(false)
  const [edgeRetry, setEdgeRetry] = useState(0)
  const path = `/knowledge/documents/${encodeURIComponent(target.docId)}/text-window`
  const first = parts[0]
  const last = parts.at(-1)
  const focus = initial.current?.focus
  const website = webLink(first?.webUrl)

  useEffect(() => {
    const request = new AbortController()
    active.current = request
    const query = new URLSearchParams()
    if (target.processingRevision !== undefined) query.set('processingRevision', target.processingRevision)
    if (target.page !== undefined) query.set('page', String(target.page))
    if (target.chunkId) {
      query.set('chunkId', target.chunkId)
      query.set('quoteOnly', '1')
    }
    if (target.excerpt) query.set('excerpt', target.excerpt)
    if (target.quote !== undefined) query.set('quote', target.quote)
    else if (target.quoteHint) query.set('quoteHint', target.quoteHint)
    if (revision) query.set('revision', revision)
    void fetchJson<CitationTextWindow>(`${path}?${query}`, request.signal).then(part => {
      if (request.signal.aborted) return
      initial.current = part
      setParts([part])
    }).catch((failure: unknown) => {
      if (!request.signal.aborted) setError(citationFailure(failure))
    }).finally(() => {
      if (active.current === request) { active.current = undefined; setLoading(false) }
    })
    return () => { active.current?.abort(); active.current = undefined }
  }, [target, revision, path])

  const loadAtEdge = useCallback((fromScroll = false) => {
    const panel = scroller.current
    if (!panel || !panel.clientHeight || !first || !last || error) return
    if (active.current || loading) {
      if (fromScroll) movedWhileLoading.current = true
      return
    }
    // Mounting zero-height Markdown must never evict and immediately
    // refetch the opposite edge. Once full, require actual reader movement.
    if (!fromScroll && parts.length >= MAX_TEXT_WINDOWS) return
    // Leave a dead zone between opposite edges even after shifting one
    // sparse window. Restoring the anchor itself dispatches a scroll event.
    const margin = panel.clientHeight * (parts.length >= MAX_TEXT_WINDOWS ? 0.45 : 1)
    const up = first.start > 0 && panel.scrollTop < margin
    if (!up && (last.end >= last.total || panel.scrollHeight - panel.clientHeight - panel.scrollTop > margin)) return
    if (parts.length >= MAX_TEXT_WINDOWS && !retainedTextAnchor(panel, up)) return
    const request = new AbortController()
    active.current = request
    setLoading(true)
    const query = new URLSearchParams({ revision: first.revision, [up ? 'before' : 'after']: String(up ? first.start : last.end) })
    void fetchJson<CitationTextWindow>(`${path}?${query}`, request.signal).then(part => {
      if (request.signal.aborted) return
      if (part.revision !== first.revision || part.end <= part.start || (up ? part.end !== first.start : part.start !== last.end)) {
        throw new Error(t('viewerChanged'))
      }
      // Anchor a retained element just before committing. This also works when
      // the user moves or resizes the sidebar while a request is in flight.
      const visible = retainedTextAnchor(panel, up)
      if (parts.length >= MAX_TEXT_WINDOWS && !visible) return
      if (visible) anchor.current = { element: visible, top: visible.getBoundingClientRect().top }
      setParts(up ? [part, ...parts].slice(0, MAX_TEXT_WINDOWS) : [...parts, part].slice(-MAX_TEXT_WINDOWS))
    }).catch((failure: unknown) => {
      if (!request.signal.aborted) setError(citationFailure(failure))
    }).finally(() => {
      if (active.current === request) {
        active.current = undefined
        setLoading(false)
        // Fast responses can batch both loading transitions into one render.
        if (movedWhileLoading.current) setEdgeRetry(value => value + 1)
      }
    })
  }, [error, first, last, loading, parts, path, t])

  useLayoutEffect(() => {
    const panel = scroller.current
    if (!panel || !panel.clientHeight || !first) return
    const resized = position.current.width !== panel.clientWidth || position.current.height !== panel.clientHeight
    const saved = reading.current
    if (center.current || (resized && followCitation.current)) {
      center.current = false
      const cited = panel.querySelector('.kb-cited')
      followCitation.current = !!cited
      cited?.scrollIntoView({ block: 'center' })
      if (!cited && initial.current?.pageOffset !== undefined) panel.scrollTop = 0
    } else if (resized && saved && panel.contains(saved.range.startContainer)) {
      panel.scrollTop += saved.range.getBoundingClientRect().top - panel.getBoundingClientRect().top - saved.top
    } else if (anchor.current?.element.isConnected) {
      panel.scrollTop += anchor.current.element.getBoundingClientRect().top - anchor.current.top
    }
    position.current = { width: panel.clientWidth, height: panel.clientHeight, top: panel.scrollTop }
    if (!followCitation.current && !saved) reading.current = textReadingPosition(panel)
    anchor.current = undefined
    // A reader can reverse direction all the way to an edge during a slow
    // request. At scrollTop zero the next wheel tick emits no scroll event.
    // Recheck the actual position once, independently of anchor restoration.
    const moved = movedWhileLoading.current
    if (!active.current && !loading) movedWhileLoading.current = false
    loadAtEdge(moved)
  }, [first, parts, loadAtEdge, edgeRetry])

  useLayoutEffect(() => {
    const panel = scroller.current
    if (!panel || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => {
      if (panel.clientHeight) setEdgeRetry(value => value + 1)
    })
    observer.observe(panel)
    return () => observer.disconnect()
  }, [])

  const onTextScroll = (event: React.UIEvent<HTMLDivElement>) => {
    const panel = event.currentTarget
    const last = position.current
    // Scroll events from centering, edge insertion or reflow do not count
    // as a reader leaving the citation.
    if (last.width === panel.clientWidth && last.height === panel.clientHeight && panel.scrollTop !== last.top) {
      followCitation.current = false
      reading.current = textReadingPosition(panel)
      last.top = panel.scrollTop
    }
    loadAtEdge(true)
  }
  const back = (): void => {
    active.current?.abort()
    active.current = undefined
    setLoading(false)
    center.current = true
    reading.current = undefined
    movedWhileLoading.current = false
    setParts([initial.current!])
  }
  return (
    <section style={{ display: 'flex', flexDirection: 'column', flex: 1, height: '100%', minHeight: 0 }}>
      <header className="kb-original-bar">
        <strong style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{first?.title ?? title ?? t('viewerSource')}</strong>
        {first?.approximate && <span>{t('viewerApproximate')}</span>}
        {(onReturn || focus || initial.current?.pageOffset !== undefined) && <button type="button" onClick={onReturn ?? back}>{t('viewerReturn')}</button>}
        {loading && <span role="status">{t('viewerLoadingText')}</span>}
        {website && <a href={website} target="_blank" rel="noreferrer" data-knowledge-source-external>{t('viewerOpenWeb')}</a>}
        {first?.publication && <a href={publishedOriginal(target, first.publication)} target="_blank" rel="noreferrer" data-knowledge-source-external style={{ marginLeft: 'auto' }}>{t(first.isWeb ? 'viewerSnapshot' : 'viewerOpenOriginal')}</a>}
      </header>
      {error && <p role="alert" className="kb-original-note">{error instanceof SupersededCitation ? t('viewerSuperseded') : error.message} {!(error instanceof SupersededCitation) && <button type="button" onClick={reload}>{t('viewerReload')}</button>}</p>}
      {first && first.total === 0 && <p>{t('viewerEmpty')}</p>}
      {first && first.total > 0 && (target.chunkId || target.quote) && !focus &&
        (initial.current?.pageOffset === undefined || target.quote || target.excerpt) &&
        <p className="kb-original-note">{t('viewerMissing')}</p>}
      {first && first.total > 0 && !target.chunkId && !target.quote && target.page !== undefined && initial.current?.pageOffset === undefined &&
        <p className="kb-original-note">{t('viewerMissingPage').replace('{page}', String(target.page + 1))}</p>}
      <div ref={scroller} onScroll={onTextScroll} role="region" aria-label={t('viewerText')} tabIndex={0}
        style={{ overflow: 'auto', overflowAnchor: 'none', padding: '14px 18px 32px 64px', flex: 1, minHeight: 0, font: '14px/1.7 system-ui,sans-serif' }}>
        {parts.map(part => <TextSegment key={part.start} part={part} focus={focus} />)}
      </div>
    </section>
  )
}

interface CitationViewResponse {
  locating?: boolean
  original?: CitationOriginal
  kind: 'pdf' | 'scan' | 'no-match' | 'unsupported' | 'original'
  page: number
  pageCount: number
  width: number
  height: number
  boxes: Array<{ x: number; y: number; w: number; h: number; tilt?: number }>
  reason?: string
  retryable?: boolean
  imageUrl?: string
  revision?: string
  publication?: string
}

interface OriginalParams { href?: string; title?: string; chunkId?: string; page?: number }

interface OriginalPageProps {
  docId: string
  revision: string
  onReload: () => void
  page: number
  active: boolean
  boxes: CitationViewResponse['boxes']
  title: string
  onRatio: (page: number, ratio: number) => void
  onSelect: (page: number) => void
  selected: boolean
}

/** Shared empty array so inactive pages keep a referentially stable prop and
 *  React.memo can skip them when the window moves. */
// Bound page requests across open viewers. Reserve the remaining server
// queue for other readers and citation lookups. Only mounted pages wait.
const pageRequests = new Capacity(4)
const NO_BOXES: CitationViewResponse['boxes'] = []

/**
 * One page image. Memoized because moving the mounted window used to re-render
 * every page in the strip on each scroll event; now only the pages entering or
 * leaving the window change. The image reports its natural aspect ratio so a
 * mixed-size PDF does not stretch other pages to the cited page's dimensions.
 */
const OriginalPage = React.memo(function OriginalPage({ docId, page, revision, onReload, active, boxes, title, onRatio, onSelect, selected }: OriginalPageProps): React.ReactElement {
  const t = React.useContext(ViewerLocale)
  const [status, setStatus] = useState<'waiting' | 'loading' | 'ready' | 'error'>('waiting')
  const [attempt, setAttempt] = useState(0)
  // A late match can move the citation to a loaded neighbor. Its image
  // URL is unchanged, so the browser won't emit a second load event.
  const initiallyCited = useRef(active)
  const release = useRef<() => void>(() => {})
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    const start = async () => {
      // Let the cited page claim a slot before speculative neighbors.
      if (!initiallyCited.current && !attempt) await Promise.resolve()
      const free = await pageRequests.acquire(1, signal)
      if (signal.aborted) { free(); return }
      const timeout = window.setTimeout(() => { free(); setStatus('error') }, 75_000)
      release.current = () => { window.clearTimeout(timeout); free() }
      setStatus('loading')
    }
    void start().catch(() => { if (!signal.aborted) setStatus('error') })
    return () => { controller.abort(); release.current() }
  }, [docId, revision, page, attempt])
  return (
    <>
      {(status === 'loading' || status === 'ready') && <img
        key={attempt}
        src={`/knowledge/documents/${encodeURIComponent(docId)}/page-image?page=${String(page)}&revision=${revision}`}
        alt={t('viewerPageTitle').replace('{page}', String(page + 1)).replace('{title}', () => title)}
        onError={() => { release.current(); setStatus('error') }}
        onLoad={event => {
          release.current()
          const image = event.currentTarget
          if (image.naturalWidth <= 0 || image.naturalHeight <= 0) { setStatus('error'); return }
          onRatio(page, image.naturalWidth / image.naturalHeight)
          setStatus('ready')
        }}
      />}
      {(status === 'waiting' || status === 'loading') && <span className="kb-original-placeholder">{t('viewerLoadingPage').replace('{page}', String(page + 1))}</span>}
      {status !== 'error' && <button type="button" className="kb-page-select"
        aria-label={t('viewerPage').replace('{page}', String(page + 1))}
        aria-pressed={selected} onClick={() => onSelect(page)} />}
      {status === 'error' && <div className="kb-original-placeholder" role="alert">
        <span>{t('viewerFailedPage').replace('{page}', String(page + 1))} <button type="button" onClick={() => {
          setStatus('waiting')
          setAttempt(value => value + 1)
        }}>{t('viewerRetryPage')}</button>{' '}<button type="button" onClick={onReload}>{t('viewerReload')}</button></span>
      </div>}
      {status === 'ready' && active && boxes.map((box, index) => (
        <span
          key={index}
          className="kb-original-box"
          style={{ left: `${box.x * 100}%`, top: `${box.y * 100}%`, width: `${box.w * 100}%`, height: `${box.h * 100}%`,
            clipPath: highlightClip(box.tilt) }}
        />
      ))}
    </>
  )
})

function highlightClip(tilt?: number) {
  if (!tilt || !Number.isFinite(tilt) || Math.abs(tilt) >= 1) return
  const left = Math.max(0, -tilt * 100), right = Math.max(0, tilt * 100)
  return `polygon(0 ${left}%, 100% ${right}%, 100% ${100 - left}%, 0 ${100 - right}%)`
}

export function KnowledgeOriginal({ useTabInfo }: SourceProps): React.ReactElement {
  const t = React.useContext(ViewerLocale)
  const info = useTabInfo()
  const params = (info.tab.navigation.params ?? {}) as OriginalParams
  const session = useViewerSession()
  if (!session) return <p><a href="/knowledge/" target="_blank" rel="noreferrer">{t('viewerLogin')}</a></p>
  return <CitationDocument key={JSON.stringify([session, params.href, params.page, params.chunkId])} params={params} />
}

// Live pages are an inert reading copy from the indexer. No third-party
// scripts, tracking images or page styles run in the Harness.
function webFrame(body: string): string {
  return `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
    <meta name="color-scheme" content="light dark"><style>
    body{font:16px/1.65 system-ui,sans-serif;max-width:72ch;margin:auto;padding:1.5rem;overflow-wrap:anywhere}
    h1,h2,h3{line-height:1.25}table{border-collapse:collapse}th,td{border:1px solid #8886;padding:.35rem .65rem;text-align:start}
    blockquote{margin-inline:0;padding-inline-start:1em;border-inline-start:3px solid #8888}pre{overflow:auto}
    </style><body>${body}</body>`
}

function CitationDocument({ params }: { params: OriginalParams }): React.ReactElement {
  const t = React.useContext(ViewerLocale)
  const target = params.href === undefined ? undefined : parseTarget(params.href)
  const docId = target?.docId
  const requestedPage = params.page ?? target?.page
  const chunkId = params.chunkId ?? target?.chunkId
  const [view, setView] = useState<CitationViewResponse | undefined>()
  const [displayPage, setDisplayPageState] = useState(0)
  const [mounted, setMounted] = useState({ start: 0, end: 0, origin: 0 })
  const origin = useRef(0)
  const [reload, setReload] = useState(0)
  const retry = useCallback(() => setReload(current => current + 1), [])
  const [showText, setShowText] = useState(false)
  const [ratios, setRatios] = useState<Record<number, number>>({})
  const [pageWidth, setPageWidth] = useState(0)
  const [error, setError] = useState<Error>()
  const scroller = useRef<HTMLDivElement | null>(null)
  // Image error events hide HTTP status. Coalesce failures from adjacent
  // pages and discard the result if the document or session changes.
  const checkingSession = useRef<AbortController | undefined>(undefined)
  useLayoutEffect(() => () => checkingSession.current?.abort(), [])
  const verifySession = (): void => {
    if (checkingSession.current) return
    const owner = new AbortController()
    checkingSession.current = owner
    const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(10_000)])
    void fetch('/knowledge/auth/status', { credentials: 'same-origin', cache: 'no-store', signal })
      .then(async response => {
        const expired = response.status === 401 || (response.ok && (await response.json()).value?.signedIn === false)
        if (!signal.aborted && expired) sessionChanged('clear')
      })
      .catch(() => { /* A network error leaves the page retry available. */ })
      .finally(() => { checkingSession.current = undefined })
  }
  const displayPageRef = useRef(0)
  const retryPage = useRef<{ href?: string; page: CitationViewResponse } | undefined>(undefined)
  const pendingScroll = useRef<'citation' | 'reading' | undefined>(undefined)
  useEffect(() => {
    if (docId === undefined) { setError(new Error(t('viewerNoDocument'))); return }
    if (target?.invalidPage) { setError(new Error(t('viewerInvalidPage'))); return }
    const request = new AbortController()
    const query = new URLSearchParams()
    if (target?.processingRevision !== undefined) query.set('processingRevision', target.processingRevision)
    query.set('original', '1')
    // A page-sized search result is a navigation target, not a quotation.
    if (chunkId !== undefined) query.set('quoteOnly', '1')
    if (requestedPage !== undefined) query.set(chunkId || target?.quote || target?.quoteHint ? 'hint' : 'page', String(requestedPage))
    if (chunkId !== undefined) query.set('chunkId', chunkId)
    if (target?.excerpt) query.set('excerpt', target.excerpt)
    if (target?.quote !== undefined) query.set('quote', target.quote)
    else if (target?.quoteHint) query.set('quoteHint', target.quoteHint)
    const prior = retryPage.current
    retryPage.current = undefined
    let first = prior && prior.href === params.href && prior.page.page === requestedPage ? prior.page : undefined
    if (first) {
      setView({ ...first, locating: true, retryable: false })
    } else {
      setView(undefined)
      setDisplayPageState(0)
      displayPageRef.current = 0
      setRatios({})
      setPageWidth(0)
    }
    setError(undefined)
    const endpoint = `/knowledge/documents/${encodeURIComponent(docId)}/citation-view?`
    const preview = new AbortController()
    const show = (next: CitationViewResponse) => {
      setView(next)
      if (first && first.page === next.page && first.revision === next.revision) {
        if (anchor.current === 'citation') pendingScroll.current = 'citation'
        return
      }
      displayPageRef.current = next.page
      setDisplayPageState(next.page)
      origin.current = 0
      setMounted({ ...pageWindow(next.page, next.pageCount), origin: 0 })
      pendingScroll.current = 'citation'
    }
    // Most text PDFs finish immediately. While a scan is being recognized,
    // request only navigation metadata with the same publication and chunk.
    // Never show speculative highlight boxes or let a late preview win.
    let timer: number | undefined
    let navigationRequest: Promise<CitationViewResponse> | undefined
    const canPreview = chunkId && target?.processingRevision && requestedPage !== undefined &&
      (target.quote || target.quoteHint || target.excerpt)
    const navigate = () => {
      const navigation = new URLSearchParams(query)
      for (const key of ['quote', 'quoteHint', 'excerpt']) navigation.delete(key)
      return navigationRequest ??= fetchJson<CitationViewResponse>(endpoint + navigation, preview.signal)
    }
    if (canPreview && !first) {
      timer = window.setTimeout(() => {
        void navigate().then(page => {
          if (preview.signal.aborted || !page.imageUrl || !page.revision || page.page !== requestedPage) return
          show({ ...page, boxes: NO_BOXES, reason: undefined, locating: true })
          first = page
        }).catch(() => { /* The full request owns error reporting. */ })
      }, 175)
    }
    const stopPreview = () => { window.clearTimeout(timer); preview.abort() }
    void fetchJson<CitationViewResponse>(endpoint + query, request.signal)
      .then(next => {
        stopPreview()
        if (!request.signal.aborted) show(next)
      })
      .catch(async (failure: unknown) => {
        window.clearTimeout(timer)
        if (request.signal.aborted) return
        if (canPreview && (failure instanceof HighlightBusy || (failure instanceof Error && failure.name === 'TimeoutError'))) {
          // A warm PDF can reach a saturated OCR queue before the delayed
          // preview begins. Request navigation once, or join it in flight.
          try {
            const page = first ?? await navigate()
            if (request.signal.aborted) return
            if (page.imageUrl && page.revision && page.page === requestedPage) {
              show({ ...page, boxes: NO_BOXES, reason: undefined, locating: false, retryable: true })
              return
            }
          } catch (error) { failure = error }
        }
        stopPreview()
        if (!request.signal.aborted) setError(citationFailure(failure))
      })
    return () => { stopPreview(); request.abort() }
  }, [docId, chunkId, requestedPage, target?.processingRevision, target?.quote, target?.quoteHint, target?.excerpt, target?.invalidPage, reload, t])

  const pageCount = Math.max(1, view?.pageCount ?? 0)
  const fallbackRatio = view !== undefined && view.width > 0 && view.height > 0 ? view.width / view.height : 1
  const layout = useMemo(
    () => pageStripLayout(pageCount, pageWidth, page => ratios[page] ?? fallbackRatio),
    [pageCount, pageWidth, ratios, fallbackRatio],
  )
  const layoutRef = useRef(layout)
  // A narrower page strip can clamp scrollTop as soon as React replaces
  // its spacers. Retain the last position observed with the old geometry.
  const position = useRef({ top: 0, height: 0, width: 0 })
  const anchor = useRef<'citation' | number | undefined>('citation')
  const settling = useRef(false)
  const readerInput = (): void => { settling.current = false }
  useLayoutEffect(() => {
    // The dialog can reset scrollTop after the OCR note changes its height.
    // Keep the citation anchored through layout and the ensuing scroll event,
    // but let an explicit reader gesture take over immediately.
    if ((!view?.locating && view?.kind !== 'scan') || typeof requestAnimationFrame === 'undefined') return
    settling.current = true
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => { settling.current = false })
    })
    return () => { cancelAnimationFrame(frame); settling.current = false }
  }, [view])
  const selectPage = useCallback((page: number, source: 'reader' | 'citation' = 'reader') => {
    anchor.current = source === 'citation' ? 'citation' : page
    displayPageRef.current = page
    setDisplayPageState(page)
  }, [])
  const moveStrip = useCallback((container: HTMLDivElement, logical: number): void => {
    origin.current = stripOrigin(layoutRef.current.total, logical, origin.current)
    container.scrollTop = logical - origin.current
  }, [])
  const onScroll = useCallback((): void => {
    const container = scroller.current
    if (container === null) return
    const width = container.clientWidth - 24
    if (position.current.width && width !== position.current.width) return
    const current = layoutRef.current
    const height = container.clientHeight
    if (current.total > STRIP_EXTENT) {
      // Home, End and dragging the scrollbar to an edge address the entire
      // document. Ordinary scrolling re-centers before a local edge.
      const y = container.scrollTop
      const logical = y <= 0 ? 0 : y + height >= container.scrollHeight - 1
        ? current.total + 36 - height : y + origin.current
      moveStrip(container, logical)
    }
    const offset = origin.current
    const top = offset + container.scrollTop - 12 // strip padding
    position.current = { top: top + 12, height, width }
    const range = visiblePages(current, top, height)
    setMounted(old => old.start === range.start && old.end === range.end && old.origin === offset
      ? old : { ...range, origin: offset })
    // A tall pane can show several entire slides. Keep an explicit
    // selection while visible, and let either scroll boundary reach its page.
    const selected = anchor.current
    const atEnd = container.scrollTop > 0 && container.scrollHeight > height &&
      container.scrollTop + height >= container.scrollHeight - 1
    const next = selected === 'citation' && view ? view.page
      : typeof selected === 'number' && current.offsets[selected]! < top + height &&
        current.offsets[selected]! + current.heights[selected]! > top ? selected
      : top <= -11 ? 0 : atEnd ? current.offsets.length - 1
      : pageAtOffset(current.offsets, top + height * 0.35)
    if (next === displayPageRef.current) return
    displayPageRef.current = next
    setDisplayPageState(next)
  }, [view, moveStrip])

  const toCitation = useCallback((): void => {
    const container = scroller.current
    if (container === null || view === undefined) return
    anchor.current = 'citation'
    moveStrip(container, citationTop(layoutRef.current, view.page, container.clientHeight, view.boxes) + (view.boxes.length ? 12 : 0))
    onScroll()
  }, [view, onScroll, moveStrip])

  useLayoutEffect(() => {
    const container = scroller.current
    if (container === null || view === undefined) return
    const measure = (): void => {
      const measured = Math.max(0, container.clientWidth - 24)
      setPageWidth(measured)
      if (!pendingScroll.current && measured === pageWidth && pageWidth > 0) {
        if (anchor.current === 'citation' && (settling.current || container.clientHeight !== position.current.height)) toCitation()
        else onScroll()
      }
    }
    measure()
    if (typeof ResizeObserver === 'undefined') {
      window.addEventListener('resize', measure)
      return () => window.removeEventListener('resize', measure)
    }
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [view, pageWidth, onScroll, showText, toCitation])

  useLayoutEffect(() => {
    const container = scroller.current
    if (container === null || view === undefined || pageWidth <= 0) return
    // A remounted strip starts at zero. Wait for the actual panel width
    // before mapping the saved page and offset onto the current geometry.
    if (container.clientWidth - 24 !== pageWidth) return
    const pending = pendingScroll.current
    pendingScroll.current = undefined
    const previous = layoutRef.current
    layoutRef.current = layout
    const saved = position.current
    position.current = { ...saved, width: pageWidth }
    if (pending === 'citation' || (anchor.current === 'citation' && (pending || previous !== layout))) {
      toCitation()
    } else if (pending === 'reading' || previous !== layout) {
      if (saved.top > 0) {
        const marker = saved.top + saved.height * 0.35 - 12
        moveStrip(container, restorePageMarker(previous, layout, marker) - container.clientHeight * 0.35 + 12)
      }
      onScroll()
    }
  }, [layout, view, pageWidth, toCitation, onScroll, showText, moveStrip])

  const onRatio = useCallback((page: number, ratio: number): void => {
    if (!Number.isFinite(ratio) || ratio <= 0) return
    setRatios(current => current[page] === ratio ? current : { ...current, [page]: ratio })
  }, [])

  if (error !== undefined) {
    return <section style={{ padding: 14, font: '13px/1.6 system-ui,sans-serif' }}><p>{error instanceof SupersededCitation ? t('viewerSuperseded') : error.message}</p>{!(error instanceof SupersededCitation) && <button type="button" onClick={retry}>{t('viewerReload')}</button>}</section>
  }
  if (view === undefined) {
    return <section style={{ padding: 14, font: '13px/1.6 system-ui,sans-serif', opacity: .7 }}>{t('viewerLoadingOriginal')}</section>
  }
  const web = view.original?.kind === 'web' ? view.original : undefined
  const website = webLink(web?.webUrl)
  if (!showText && target && view.publication && (view.original?.kind === 'html-file' || web?.text?.trim())) {
    const url = new URL(publishedOriginal(target, view.publication))
    url.searchParams.set('inline', '1')
    const destination = web ? website : url.href
    return (
      <section style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        <header className="kb-original-bar">
          <strong>{params.title ?? t('viewerOriginal')}</strong>
          <button type="button" onClick={() => setShowText(true)}>{t('viewerText')}</button>
          {destination && <a href={destination} target="_blank" rel="noreferrer" data-knowledge-source-external>{t(web ? 'viewerOpenWeb' : 'viewerOpenFile')}</a>}
        </header>
        {web && <div className="kb-original-bar">{t('viewerLiveWeb')}</div>}
        {web?.format === 'markdown'
          ? <pre style={{ overflow: 'auto', whiteSpace: 'pre-wrap', padding: 18 }}>{web.text}</pre>
          : <iframe title={t('viewerOriginal')} sandbox="" referrerPolicy="no-referrer"
              style={{ border: 0, flex: 1, width: '100%', background: '#fff' }}
              src={web ? undefined : url.href} srcDoc={web ? webFrame(web.text!) : undefined} />}
      </section>
    )
  }
  if (view.kind === 'unsupported' || view.imageUrl === undefined || !view.revision || showText) {
    const url = new URL(params.href!, window.location.origin)
    const readingAnotherPage = showText && view.kind !== 'unsupported' && view.kind !== 'original' && displayPage !== view.page
    if (readingAnotherPage) {
      // A chunk or quote takes precedence over the page in the transcript.
      for (const key of ['chunk', 'quote', 'quoteHint', 'excerpt']) url.searchParams.delete(key)
    } else if (chunkId !== undefined) url.searchParams.set('chunk', chunkId)
    if (view.kind !== 'unsupported' && view.kind !== 'original' && (showText || target?.page !== undefined)) {
      url.hash = 'page=' + ((showText ? displayPage : view.page) + 1)
    }
    return (
      <section style={{ height: '100%', display: 'flex', flexDirection: 'column', minHeight: 0 }}>
        {web && !showText && <div className="kb-original-bar" role="status">
          {t('viewerWebFailed')} <button type="button" onClick={retry}>{t('viewerRetryOriginal')}</button>
        </div>}
        {view.kind === 'unsupported' && view.reason && <div className="kb-original-bar" role={view.retryable ? 'alert' : 'status'}>
          <span>{viewerReason(view.reason, t)}</span>
          {view.retryable && <button type="button" onClick={retry}>{t('viewerRetryOriginal')}</button>}
        </div>}
        {showText && <div className="kb-original-bar"><button type="button" onClick={() => {
          pendingScroll.current = 'reading'
          setShowText(false)
        }}>{t('viewerBack')}</button></div>}
        <KnowledgeSource revision={view.revision}
          onReturn={readingAnotherPage ? () => selectPage(view.page, 'citation') : undefined}
          onReload={view.revision ? () => { setShowText(false); retry() } : undefined}
          useTabInfo={() => ({ tab: { navigation: { params: { ...params, href: url.href } } } })} />
      </section>
    )
  }
  const mountedStart = layout.offsets[mounted.start] ?? 0
  const mountedEnd = (layout.offsets[mounted.end] ?? 0) + (layout.heights[mounted.end] ?? 0)
  const spare = Math.max(0, Math.min(STRIP_EXTENT, layout.total) - (mountedEnd - mountedStart))
  const topSpacer = Math.min(spare, Math.max(0, mountedStart - mounted.origin))
  const bottomSpacer = spare - topSpacer
  return (
    <section style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}>
      <div className="kb-original-bar">
        <span style={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{(params.title ?? t('viewerOriginal')).replace(/,\s*p\.\s*\d+$/i, '')}</span>
        <span style={{ opacity: .7 }}>{t('viewerPageOf').replace('{page}', String(displayPage + 1)).replace('{total}', String(Math.max(1, view.pageCount)))}</span>
        <button type="button" onClick={toCitation}>{t('viewerReturn')}</button>
        {view.locating && <span role="status">{t('viewerLocating')}</span>}
        {view.retryable && <button type="button" onClick={() => {
          retryPage.current = { href: params.href, page: view }
          retry()
        }}>{t('viewerRetryHighlight')}</button>}
        <button type="button" onClick={() => setShowText(true)}>{t('viewerText')}</button>
        {target && view.publication && <a href={publishedOriginal(target, view.publication, displayPage)} target="_blank" rel="noreferrer" data-knowledge-source-external>{t('viewerOpenFile')}</a>}
      </div>
      {(view.kind === 'scan' || view.kind === 'no-match') && view.reason !== undefined && (
        <p className="kb-original-note">{viewerReason(view.reason, t)}</p>
      )}
      <div ref={scroller} className="kb-original-scroll" role="region" aria-label={t('viewerDocument')} tabIndex={0} onErrorCapture={verifySession}
        onWheel={readerInput} onPointerDown={readerInput} onKeyDown={readerInput} onScroll={event => {
        // Programmatic jumps record the actual scrollTop synchronously.
        // Only a subsequent move by the reader releases the citation anchor.
        const panel = event.currentTarget
        const moved = panel.clientWidth - 24 === position.current.width && Math.abs(panel.scrollTop + origin.current - position.current.top) > 0.5
        if (anchor.current === 'citation' && (panel.clientHeight !== position.current.height || (settling.current && moved))) {
          toCitation()
          return
        }
        if (moved) anchor.current = undefined
        onScroll()
      }}>
          {topSpacer > 0 && <div style={{ height: topSpacer }} aria-hidden />}
          {Array.from({ length: mounted.end - mounted.start + 1 }, (_, offset) => {
            const page = mounted.start + offset
            const ratio = ratios[page] ?? fallbackRatio
            return (
              <div
                key={`${view.revision}:${page}`}
                className="kb-original-page"
                style={{ aspectRatio: String(ratio) }}
                data-kb-page={page}
                aria-label={t('viewerPage').replace('{page}', String(page + 1))}
              >
                <OriginalPage
                  docId={docId ?? ''}
                  revision={view.revision!}
                  onReload={retry}
                  page={page}
                  active={page === view.page}
                  boxes={page === view.page ? view.boxes : NO_BOXES}
                  title={params.title ?? t('viewerPageTitleFallback')}
                  onRatio={onRatio}
                  onSelect={selectPage}
                  selected={page === displayPage}
                />
              </div>
            )
          })}
          {bottomSpacer > 0 && <div style={{ height: bottomSpacer }} aria-hidden />}
      </div>
    </section>
  )
}

export function installKnowledgeSource(ctx: Context, t: Translate = english): void {
  ctx.inject(['sidebarRight', 'sidebarRightTabs'], scope => {
    const sidebar = (scope as unknown as { sidebarRight: { mounted: { getSnapshot(): unknown }; openTab(kind: string, options: { params: { href: string; title: string } }): void } }).sidebarRight
    const tabs = (scope as unknown as { sidebarRightTabs: { register(value: unknown): () => void } }).sidebarRightTabs
    const slots = (scope as unknown as { slots: { inject(name: string, callback: () => void): void; register(options: unknown, component: unknown): unknown } }).slots
    function registerViewer(key: string, title: () => string, Viewer: React.ComponentType<SourceProps>): void {
      scope.effect(() => tabs.register({ id: key, kind: key, title, guide: [] }))
      slots.inject('sidebar.right.pane.tab', () => slots.register({ name: 'sidebar.right.pane.tab', key },
        (props: SourceProps) => <ViewerLocale.Provider value={t}><Viewer {...props} /></ViewerLocale.Provider>))
    }
    registerViewer(TAB_ID, () => t('viewerSource'), KnowledgeSource)
    registerViewer(ORIGINAL_TAB_ID, () => t('viewerOriginal'), KnowledgeOriginal)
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
          const adjacent = chunkAnchor === null ? undefined : parseTarget(chunkAnchor.getAttribute('href') ?? '')
          const chunkTarget = adjacent?.docId === target.docId && adjacent.processingRevision === target.processingRevision
            && adjacent.page === target.page && !adjacent.invalidPage && !target.invalidPage ? adjacent : undefined
          const href = new URL(target.href)
          if (chunkTarget && chunkAnchor instanceof HTMLAnchorElement) applyCitationHint(href, chunkAnchor, true)
          try {
            sidebar.openTab(ORIGINAL_TAB_ID, {
              params: {
                href: href.href,
                title: ((chunkTarget && chunkAnchor?.textContent) ?? anchor.textContent ?? t('viewerOriginal')).trim() || t('viewerOriginal'),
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
          const href = new URL(target.href)
          applyCitationHint(href, anchor as HTMLAnchorElement, true)
          sidebar.openTab(TAB_ID, { params: { href: href.href, title: anchor.textContent ?? t('viewerKnowledgeSource') } })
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
      let disposed = false
      // Track the citation that owns each injected link or temporary quote
      // hint. The renderer may replace a node, its href or just its text.
      const originals = new Map<HTMLAnchorElement, { link: HTMLAnchorElement; supplied?: string; plain: string; href: string }>()
      const release = (owner: HTMLAnchorElement): void => {
        const entry = originals.get(owner)
        if (!entry) return
        originals.delete(owner)
        if (entry.supplied === undefined) entry.link.remove()
        else if (entry.link.href === entry.href && entry.link.getAttribute('href') !== entry.supplied) {
          entry.link.setAttribute('href', entry.supplied)
        }
      }
      const lists = sourceLists(parseTarget)
      const ensureOriginalLinks = (): void => {
        if (disposed) return
        lists.refresh()
        const active = new Set<HTMLAnchorElement>()
        for (const anchor of document.querySelectorAll<HTMLAnchorElement>('a[href*="/knowledge/documents/"][href*="chunk="]')) {
          if (!(anchor instanceof HTMLAnchorElement) || anchor.hasAttribute('data-knowledge-source-external')) continue
          const target = parseTarget(anchor.href)
          if (!target?.chunkId) continue
          const url = new URL(target.href)
          url.searchParams.delete('chunk')
          url.searchParams.sort()
          // Narrowing the inline citation may add or shorten its excerpt
          // while the supplied original still points to the whole page.
          const identity = new URL(url.href)
          identity.searchParams.delete('excerpt')
          const plain = identity.href
          applyCitationHint(url, anchor)
          url.searchParams.sort()
          const expected = url.href
          active.add(anchor)
          const previous = originals.get(anchor)
          if (previous && (anchor.nextElementSibling !== previous.link || previous.link.href !== previous.href)) release(anchor)
          const owned = originals.get(anchor)
          const next = owned && owned.supplied === undefined ? owned.link.nextElementSibling : anchor.nextElementSibling
          // Updating searchParams canonicalizes escapes (including %20 to +).
          // Compare both sides in that form and keep the supplied href intact.
          const adjacent = next instanceof HTMLAnchorElement ? parseTarget(next.href) : undefined
          const candidate = adjacent && new URL(adjacent.href)
          candidate?.searchParams.sort()
          const currentHref = candidate?.href
          candidate?.searchParams.delete('excerpt')
          const supplied = next instanceof HTMLAnchorElement && (candidate?.href === plain || currentHref === expected ||
            (next === owned?.link && owned.supplied !== undefined && owned.plain === plain))
          if (supplied) {
            if (owned && owned.link !== next) release(anchor)
            const original = owned?.link === next ? owned.supplied : next.getAttribute('href')!
            if (currentHref !== expected) next.href = expected
            originals.set(anchor, { link: next, supplied: original, plain, href: next.href })
            continue
          }
          if (owned?.supplied !== undefined) release(anchor)
          let link = originals.get(anchor)?.link
          if (!link) {
            link = document.createElement('a')
            link.className = 'kb-original-link'
            link.target = '_blank'
            link.rel = 'noreferrer'
            link.textContent = t('viewerLink')
            anchor.after(link)
          }
          if (link.href !== expected) link.href = expected
          originals.set(anchor, { link, plain, href: expected })
        }
        for (const owner of originals.keys()) if (!active.has(owner)) release(owner)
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
      observer.observe(document.body, { childList: true, characterData: true, attributes: true,
        attributeFilter: ['href', 'data-knowledge-source-external', 'data-expanded', 'aria-expanded', 'data-open', 'data-chat-turn'], subtree: true })

      // First-run onboarding: show download/loading progress until every
      // required step reports ready, with one action that starts all missing
      // downloads.
      let banner: HTMLDivElement | undefined
      const mountSetup = () => {
        const host = document.querySelector('.kb-setup-host')
        if (host && banner && banner.parentElement !== host) host.append(banner)
      }
      document.addEventListener('knowledge-setup-mount', mountSetup)
      let timer: ReturnType<typeof setInterval> | undefined
      const stopPolling = (): void => {
        if (timer !== undefined) { clearInterval(timer); timer = undefined }
      }
      let starting: AbortController | undefined
      let feedback = ''
      const renderSetup = (value: { canStart?: boolean; ready: boolean; steps: Array<{ label: string; state: string; progress: number; optional?: boolean; unregistered?: boolean; manualRepair?: boolean; detail?: string }> }): void => {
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
          mountSetup()
        }
        const previous = banner.querySelector('details')
        const details = document.createElement('details')
        details.open = previous?.open ?? false
        const title = document.createElement('summary')
        const downloading = required.some(step => step.state === 'downloading')
        title.textContent = t(downloading ? 'viewerDownloading' : starting ? 'viewerSetup' : 'viewerSetupIncomplete')
        const progress = document.createElement('progress')
        progress.setAttribute('aria-label', title.textContent)
        progress.max = 100
        // Stages have different sizes and may include validation or compilation.
        // Never display 100% until all the required stages have been verified.
        const percent = (step: typeof required[number]) => step.state === 'ready' ? 100
          : Number.isFinite(step.progress) ? Math.max(0, Math.min(99, Math.round(step.progress))) : 0
        progress.value = Math.floor(required.reduce((total, step) => total + percent(step), 0) / required.length)
        const triangle = document.createElement('span')
        triangle.className = 'kb-setup-triangle'
        triangle.textContent = '⚠'
        triangle.title = title.textContent
        triangle.setAttribute('role', 'img')
        triangle.setAttribute('aria-label', title.textContent)
        const pct = document.createElement('span')
        pct.textContent = progress.value + '%'
        title.prepend(pct)
        title.append(progress)
        details.append(title)
        banner.replaceChildren(triangle, details)
        for (const step of required) {
          const row = document.createElement('div')
          row.textContent = `${step.state === 'ready' ? '✓' : step.state === 'downloading' ? `${percent(step)}%` : step.state === 'error' ? '!' : '…'} ${step.label}`
          details.append(row)
          if (step.manualRepair && step.detail) {
            details.append(document.createElement('br'), document.createTextNode(step.detail))
          }
        }
        if (value.canStart && required.some(step => step.unregistered)) {
          details.append(document.createElement('br'), t('viewerChooseModel'))
        }
        if (!value.canStart || required.every(step => step.unregistered || step.manualRepair || step.state === 'ready' || step.state === 'downloading')) {
          feedback = ''
          return
        }
        const action = document.createElement('button')
        action.type = 'button'
        action.disabled = !!starting
        action.textContent = starting ? t('viewerStarting') : t('viewerSetupModels')
        action.addEventListener('click', async () => {
          if (starting || disposed) return
          const owner = starting = new AbortController()
          const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(30_000)])
          feedback = ''
          renderSetup(value)
          try {
            const response = await fetch('/knowledge/setup-ensure', {
              method: 'POST', credentials: 'same-origin', signal,
              headers: { 'x-dsh-knowledge-management': '1' },
            })
            signal.throwIfAborted()
            if (response.status === 401) return checkSession(response)
            if (response.status === 403) feedback = t('viewerSettings')
            else if (response.status === 409) feedback = t('viewerPaused')
            else if (!response.ok) feedback = t('viewerSetupFailed')
            else {
              const body = await response.json() as { ok?: boolean; value?: { ready: boolean; started: string[] } }
              signal.throwIfAborted()
              if (!body.ok || !body.value || (!body.value.ready && !body.value.started.length)) feedback = t('viewerSetupFailed')
              await pollSetup()
            }
          } catch {
            if (!owner.signal.aborted) feedback = t('viewerSetupFailed')
          } finally {
            if (starting === owner) {
              starting = undefined
              if (latest && banner) renderSetup(latest)
            }
          }
        })
        details.append(action)
        if (feedback) details.append(document.createElement('br'), document.createTextNode(feedback))
      }
      let lastSetup = ''
      let latest: Parameters<typeof renderSetup>[0] | undefined
      let poll: AbortController | undefined
      const resetSetup = (): void => {
        stopPolling()
        starting?.abort()
        starting = undefined
        feedback = ''
        latest = undefined
        lastSetup = ''
        poll?.abort()
        poll = undefined
        banner?.remove()
        banner = undefined
      }
      const pollSetup = async (): Promise<void> => {
        if (disposed || poll) return
        const owner = new AbortController()
        poll = owner
        const signal = AbortSignal.any([owner.signal, AbortSignal.timeout(10_000)])
        try {
          const response = await fetch('/knowledge/setup-status', { credentials: 'same-origin', signal })
          signal.throwIfAborted()
          checkSession(response)
          if (response.status === 403) resetSetup()
          if (!response.ok) return
          const body = await response.json() as { ok?: boolean; value?: Parameters<typeof renderSetup>[0] }
          if (!signal.aborted && body.ok === true && body.value !== undefined &&
            JSON.stringify(body.value) !== lastSetup) {
            lastSetup = JSON.stringify(body.value)
            renderSetup(latest = body.value)
          }
        } catch {
          // Keep polling through temporary service interruptions.
        } finally {
          if (poll === owner) poll = undefined
        }
      }
      const startSetup = (): void => {
        if (timer === undefined) timer = setInterval(() => { void pollSetup() }, 3000)
        void pollSetup()
      }
      const refreshSetup = (): void => {
        // Readiness stops the timer. Reopening the library or removing a
        // model can invalidate it. Ignore older in-flight status responses.
        poll?.abort()
        poll = undefined
        lastSetup = ''
        startSetup()
      }
      document.addEventListener('knowledge-setup-refresh', refreshSetup)
      const unwatch = watchSession(change => {
        resetSetup()
        if (change === 'refresh') startSetup()
      })
      startSetup()
      return () => {
        disposed = true
        unwatch()
        document.removeEventListener('knowledge-setup-mount', mountSetup)
        document.removeEventListener('knowledge-setup-refresh', refreshSetup)
        resetSetup()
        observer.disconnect()
        lists.dispose()
        for (const owner of originals.keys()) release(owner)
        style.remove(); document.removeEventListener('click', onClick, true)
      }
    })
  })
}
