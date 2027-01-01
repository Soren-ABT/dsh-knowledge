import { useEffect, useRef, useState, type JSX } from 'react'
import type { SourcePage, SourceReference, SourceWindow } from '../../knowledge/source-reference.js'
import { MAX_SOURCE_REFS } from '../../knowledge/source-reference.js'
import { type KnowledgeApi, SourceReadError } from './api.js'
import type { KnowledgeKey, Translate } from './locales.js'
import { C, accentSoft } from './theme.js'
import { pageChoices, type Paragraph } from './reader-paragraphs.js'

export interface TurnLinks {
  items: readonly SourceReference[]
  select(source?: SourceReference): void
}

export interface ReaderProps {
  api: KnowledgeApi
  t: Translate
  source: SourceReference
  links?: WeakRef<TurnLinks>
  back(): void
}

const css = `
.kb-source-viewer {
  display:flex; flex-direction:column; box-sizing:border-box; min-width:0; width:100%; height:100%;
  max-height:100dvh; color:${C.text}; background:${C.surface}; text-align:start;
  font-size:13px; line-height:1.55; overflow:hidden; -webkit-user-select:text; user-select:text;
}
.kb-source-viewer * { box-sizing:border-box; min-width:0 }
.kb-source-viewer header { padding:14px 16px 12px; border-bottom:1px solid ${C.border}; overflow:auto; max-height:46%; flex:none }
.kb-source-viewer h3 { font-size:17px; line-height:1.4; font-weight:600; margin:12px 0 4px; overflow-wrap:anywhere }
.kb-source-viewer .kb-source-meta { color:${C.muted}; font-size:12px; overflow-wrap:anywhere; margin:0 }
.kb-source-viewer .kb-source-inline { display:flex; align-items:center; gap:6px; flex-wrap:wrap }
.kb-source-viewer button {
  font:inherit; font-weight:500; color:${C.text}; min-height:32px; padding:4px 9px; cursor:pointer;
  background:transparent; border:1px solid ${C.border}; border-radius:7px; overflow-wrap:anywhere;
}
.kb-source-viewer button:hover:not(:disabled),.kb-source-viewer button[aria-pressed=true] {
  background:${accentSoft}; border-color:color-mix(in srgb,${C.accent} 50%,${C.border});
}
.kb-source-viewer button:focus-visible { outline:2px solid ${C.accent}; outline-offset:2px }
.kb-source-viewer button:disabled { cursor:default; opacity:0.44 }
.kb-source-viewer .kb-source-return { padding:3px 6px; margin-left:-6px; border-color:transparent }
.kb-source-viewer .kb-source-steps { display:flex; flex:none; align-items:center; gap:5px; margin-inline-start:auto }
.kb-source-viewer .kb-source-steps span { min-width:64px; text-align:center; font-size:12px; font-variant-numeric:tabular-nums }
.kb-source-viewer .kb-source-steps button { display:grid; place-items:center; min-width:32px; padding:0 }
.kb-source-viewer .kb-source-steps button:last-child svg { transform:rotate(180deg) }
.kb-source-viewer .kb-source-body { padding:16px; overflow:auto; overscroll-behavior:contain; flex:1; min-height:0; overflow-wrap:anywhere }
.kb-source-viewer .kb-source-text { font-size:15px; line-height:1.9; white-space:pre-wrap; color:${C.muted}; margin:16px 0 }
.kb-source-viewer .kb-source-find { margin-top:14px; border-top:1px solid ${C.border}; padding-top:10px }
.kb-source-viewer .kb-source-find summary { cursor:pointer; font-weight:500; padding:5px 0 }
.kb-source-viewer .kb-source-find summary:focus-visible { outline:2px solid ${C.accent}; outline-offset:1px }
.kb-source-viewer .kb-source-find button { display:block; margin-top:7px; width:100%; padding:7px 9px; text-align:start }
.kb-source-viewer .kb-source-find b { margin-inline-end:7px; font-variant-numeric:tabular-nums }
.kb-source-viewer mark {
  display:inline; color:${C.text}; background:color-mix(in srgb,#f1b948 29%,${C.surface});
  -webkit-box-decoration-break:clone; box-decoration-break:clone; padding:2px 0; border-radius:2px;
}
.kb-source-viewer .kb-source-body:has(.kb-source-page) { display:flex; flex-direction:column }
.kb-source-viewer .kb-source-viewport { overflow:auto; margin-top:12px; padding:1px; min-height:100px; overscroll-behavior:contain }
.kb-source-viewer .kb-source-page { position:relative; box-shadow:0 0 0 1px ${C.border}; background:white }
.kb-source-viewer .kb-source-page img { display:block; width:100%; max-width:none; height:auto }
.kb-source-viewer .kb-source-box { position:absolute; pointer-events:none; background:rgba(255,201,38,.38); mix-blend-mode:multiply; outline:1px solid #c68b19 }
.kb-source-page[data-match=block] .kb-source-box { outline:2px dashed #997121; background:rgba(255,201,38,.1) }
.kb-source-dialog { padding:0; width:min(540px,96vw); height:min(740px,91dvh); max-width:96vw; max-height:91dvh; margin:auto;
  border:1px solid ${C.border}; border-radius:14px; background:${C.surface}; box-shadow:0 16px 52px #10141c33; overflow:hidden }
.kb-source-dialog::backdrop { background:#0b11264d }
@media (pointer:coarse), (max-width:600px) { .kb-source-viewer button, .kb-source-viewer .kb-source-steps button { min-height:44px; min-width:44px } }
@media (forced-colors:active) { .kb-source-viewer mark { outline:1px solid Highlight } }
`

function failure(error: unknown): KnowledgeKey {
  if (error instanceof SourceReadError) {
    switch (error.status) {
      case 403: case 404: return 'readerMissing'
      case 409: return 'readerStale'
      case 413: return 'readerLimit'
      case 429: return 'readerBusy'
    }
  }
  return 'readerFailed'
}

// Scroll only our own pane. A host can be animating its dock while the request completes.
function reveal(element: HTMLElement | null): void {
  const viewport = element?.closest<HTMLElement>('.kb-source-viewport, .kb-source-body')
  if (!element || !viewport) return
  const region = viewport.getBoundingClientRect()
  const target = element.getBoundingClientRect()
  if (target.top < region.top || target.bottom > region.bottom) viewport.scrollTop += target.top - region.top - 22
  if (target.left < region.left || target.right > region.right) viewport.scrollLeft += target.left - region.left - 14
}

function Excerpt({ view, t, literal }: { view: SourceWindow; t: Translate; literal: boolean }): JSX.Element {
  const mark = useRef<HTMLElement>(null)
  useEffect(() => { reveal(mark.current) }, [])
  return <>
    {literal ? <p className="kb-source-meta">{t('readerLiteralHint')}</p>
      : (view.before || view.after) && <p className="kb-source-meta">{t('readerContext')}</p>}
    <div className="kb-source-text" dir="auto">
      {view.clippedBefore && '…'}{view.before}<mark ref={mark}>{view.passage}</mark>{view.after}{view.clippedAfter && '…'}
    </div>
    {view.partial && <p>{t('readerPartial')}</p>}
    <p className="kb-source-meta">{t('readerHint')}</p>
  </>
}

function Page({ page, t, select }: { page: SourcePage; t: Translate; select(n: number): void }): JSX.Element {
  const [zoom, setZoom] = useState(false)
  const numbers = t('readerPages').replace('{n}', String(page.page + 1)).replace('{count}', String(page.count))
  const status = { none: 'readerNoPage', page: 'readerPageOnly', block: 'readerBlock', text: 'readerText', heading: 'readerHeading' } as const
  const first = useRef<HTMLSpanElement>(null)
  const locate = () => { reveal(first.current) }
  useEffect(locate, [zoom])
  return <>
    <div className="kb-source-inline">
      <button type="button" className="kb-source-prev" aria-label={t('readerPrev')} title={t('readerPrev')}
        disabled={!page.page} onClick={() => select(page.page - 1)}>←</button>
      <span aria-live="polite" style={{ fontVariantNumeric: 'tabular-nums' }}>{numbers}</span>
      <button type="button" className="kb-source-next" aria-label={t('readerNext')} title={t('readerNext')}
        disabled={page.page + 1 >= page.count} onClick={() => select(page.page + 1)}>→</button>
      <button type="button" aria-pressed={zoom} onClick={() => setZoom(!zoom)}>{t(zoom ? 'readerFit' : 'readerZoom')}</button>
    </div>
    <p className="kb-source-meta" style={{ marginTop: 10 }} role="status">{t(status[page.match])}</p>
    <div className="kb-source-viewport" role="region" aria-label={numbers} tabIndex={0}>
      <div className="kb-source-page" data-page={page.page + 1} data-match={page.match} style={{ width: zoom ? '200%' : '100%' }}>
        <img src={'data:image/png;base64,' + page.png} alt={numbers} onLoad={locate}/>
        {page.boxes.map(([x0, y0, x1, y1], i) => <span key={i} aria-hidden ref={i === 0 ? first : undefined}
          className="kb-source-box" style={{ left: x0 * 100 + '%', top: y0 * 100 + '%', width: (x1 - x0) * 100 + '%', height: (y1 - y0) * 100 + '%' }}/>)}
      </div>
    </div>
  </>
}

type Mode = 'excerpt' | 'pdf'
type Request = { mode: Mode; page?: number; piece?: Paragraph }
type View = { request: Request; window?: SourceWindow; page?: SourcePage; error?: KnowledgeKey }

/** A fresh reader mounts for every selection, including a repeated click on the same source. */
export function SourceReader({ source: initial, links, api, t, back }: ReaderProps): JSX.Element {
  // Snapshot only the delivered locators on open. A restored tab without the
  // live turn can still display the original selection. It cannot borrow
  // results from another turn. A quoted selection keeps its exact focus.
  const [turn] = useState(() => {
    const items = links?.deref()?.items
    if (!items || items.length < 2 || items.length > MAX_SOURCE_REFS) return [initial]
    const at = items.findIndex(ref => ref.fingerprint === initial.fingerprint)
    if (at < 0) return [initial]
    return items.map((ref, i) => i === at ? initial : ref)
  })
  const [index, setIndex] = useState(() => turn.indexOf(initial))
  const source = turn[index]
  const [request, setRequest] = useState<Request>({ mode: 'excerpt' })
  const [response, setResponse] = useState<View>()
  const [header, setHeader] = useState({ title: source.title, hasPdf: false })
  const close = useRef<HTMLButtonElement>(null)
  const original = useRef<HTMLButtonElement>(null)
  const view = response?.request === request ? response : undefined
  const move = (delta: number) => {
    const next = (index + turn.length + delta) % turn.length
    setIndex(next)
    setHeader({ title: turn[next].title, hasPdf: false })
    setResponse(undefined)
    setRequest({ mode: 'excerpt' })
  }
  useEffect(() => { close.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    links?.deref()?.select(source)
    return () => links?.deref()?.select()
  }, [links, source])
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    const unwatch = api.watchSource(source.baseId, () => {
      controller.abort()
      if (original.current?.matches(':focus')) close.current?.focus({ preventScroll: true })
      setHeader({ title: source.title, hasPdf: false })
      setResponse({ request, error: 'readerMissing' })
    })
    async function load() {
      try {
        if (request.mode === 'pdf') {
          const piece = request.piece
          const selected = piece ? { ...source, focus: { start: piece.start, end: piece.end } } : source
          const page = await api.sourcePage(selected, signal, request.page)
          if (!signal.aborted) setResponse({ request, page })
        } else {
          const window = await api.sourceWindow(source, signal)
          if (signal.aborted) return
          setHeader({ title: window.title, hasPdf: window.hasPdf })
          setResponse({ request, window })
        }
      } catch (error) {
        if (signal.aborted) return
        const key = failure(error)
        if (key === 'readerMissing' || key === 'readerStale') {
          if (original.current?.matches(':focus')) close.current?.focus({ preventScroll: true })
          setHeader({ title: source.title, hasPdf: false })
        }
        setResponse({ request, error: key })
      }
    }
    void load()
    return () => { unwatch(); controller.abort() }
  }, [api, source, request])

  const choices = view?.window?.hasPdf ? pageChoices(source, view.window.passage) : []
  return <section className="kb-source-viewer" aria-label={t('readerTitle')} onKeyDown={e => {
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); back() }
  }}>
    <style>{css}</style>
    <header>
      <div className="kb-source-inline" style={{ justifyContent: 'space-between' }}>
        <button ref={close} type="button" onClick={back} className="kb-source-return">← {t('backToReply')}</button>
        {turn.length === 1 ? <span className="kb-source-meta">{t('readerChunk').replace('{n}', String(source.index + 1))}</span>
          : <div className="kb-source-steps" role="group" aria-label={t('retrievedPassages')}>
            <button type="button" aria-label={t('readerEarlier')} title={t('readerEarlier')} onClick={() => move(-1)}>
              <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="m10 3-5 5 5 5"/></svg>
            </button>
            <span aria-live="polite" aria-atomic="true">{t('readerSetPosition').replace('{n}', String(index + 1)).replace('{count}', String(turn.length))}</span>
            <button type="button" aria-label={t('readerLater')} title={t('readerLater')} onClick={() => move(1)}>
              <svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden><path d="m10 3-5 5 5 5"/></svg>
            </button>
          </div>}
      </div>
      <h3 dir="auto">{header.title || t('readerUntitled')}</h3>
      {turn.length > 1 && <p className="kb-source-meta">{t('readerChunk').replace('{n}', String(source.index + 1))}</p>}
      {header.hasPdf && <div className="kb-source-inline" style={{ marginTop: 12 }}>
        <button type="button" className="kb-source-excerpt" aria-pressed={request.mode === 'excerpt'}
          onClick={() => setRequest({ mode: 'excerpt' })}>{t('readerExcerpt')}</button>
        <button ref={original} type="button" className="kb-source-original" aria-pressed={request.mode === 'pdf'}
          onClick={() => setRequest({ mode: 'pdf' })}>{t('readerPdf')}</button>
      </div>}
    </header>
    <div className="kb-source-body" key={index + '-' + request.mode} aria-busy={!view}>
      {!view && <p role="status">{t('readerLoading')}</p>}
      {view?.error && <div className="kb-source-error" role="alert">
        <p>{t(view.error)}</p>
        {!['readerMissing', 'readerLimit', 'readerStale'].includes(view.error)
          && <button type="button" onClick={() => {
            close.current?.focus({ preventScroll: true })
            setRequest({ ...request })
          }}>{t('readerRetry')}</button>}
      </div>}
      {view?.window && <Excerpt view={view.window} t={t} literal={!!source.focus}/>}
      {choices.length > 0 && <details className="kb-source-find">
        <summary>{t('readerFindPart')}</summary>
        {choices.map(piece => <button type="button" key={piece.start} onClick={() => {
          original.current?.focus({ preventScroll: true })
          setRequest({ mode: 'pdf', piece })
        }}><b>{piece.n}</b> <bdi>{piece.label}</bdi></button>)}
      </details>}
      {view?.page && request.piece && <p className="kb-source-meta">{t('readerFindingPart').replace('{n}', String(request.piece.n))}</p>}
      {view?.page && <Page page={view.page} t={t} select={page => {
        // The inner page controls unmount during a read. Keep the focus in
        // this pane so Escape and Tab continue to work during that time.
        original.current?.focus({ preventScroll: true })
        setRequest({ ...request, page })
      }}/>}
    </div>
  </section>
}

export function CompactReader(props: ReaderProps): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  return <dialog ref={dialog} className="kb-source-dialog" aria-label={props.t('readerTitle')}
    onCancel={e => { e.preventDefault(); props.back() }}>
    <SourceReader {...props}/>
  </dialog>
}
