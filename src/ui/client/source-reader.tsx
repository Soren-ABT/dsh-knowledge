import { useEffect, useRef, useState, type JSX } from 'react'
import type { SourcePage, SourceReference, SourceWindow } from '../../knowledge/source-reference.js'
import { MAX_SOURCE_REFS } from '../../knowledge/source-reference.js'
import { type KnowledgeApi, SourceReadError } from './api.js'
import type { KnowledgeKey, Translate } from './locales.js'
import { C, accentSoft } from './theme.js'
import { pageChoices, type Paragraph } from './reader-paragraphs.js'
import { sourceKey } from './source-records.js'

export interface TurnLinks {
  items: readonly SourceReference[]
  quotes: readonly SourceReference[]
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
.kb-source-viewer .kb-recorded-pages { margin-top:8px; font-size:12px; font-variant-numeric:tabular-nums }
.kb-source-viewer .kb-recorded-pages summary { cursor:pointer; padding:4px 0 }
.kb-source-viewer .kb-recorded-pages summary:focus-visible { outline:2px solid ${C.accent} }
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

/** These are the overlapping page spans of the live excerpt. They do not establish a unique text match. */
function RecordedPages({ view, t, open }: { view: SourceWindow; t: Translate; open(n: number): void }): JSX.Element | null {
  if (!Array.isArray(view.pages)) return null
  const pages = [...new Set(view.pages.slice(0, 64).filter(n => Number.isSafeInteger(n) && n >= 0 && n < Number.MAX_SAFE_INTEGER))]
  if (!pages.length) return null
  const label = t('readerRecordedPages').replace('{count}', String(pages.length))
  const list = <div className="kb-source-inline" role="group" aria-label={label}>
    {pages.map(n => {
      const page = t('sourcePage').replace('{page}', String(n + 1))
      return view.hasPdf
        ? <button type="button" key={n} onClick={() => open(n)}>{page}</button>
        : <span className="kb-source-meta" key={n}>{page}</span>
    })}
  </div>
  return pages.length > 3
    ? <details className="kb-recorded-pages"><summary>{label}</summary>{list}</details>
    : <div className="kb-recorded-pages">{list}</div>
}

function Page({ page, t, select, zoom, setZoom, manual, literal }: {
  page: SourcePage; t: Translate; select(n?: number): void
  zoom: boolean; setZoom(value: boolean): void; manual: boolean; literal: boolean
}): JSX.Element {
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
      {(manual || page.boxes.length > 0) && <button type="button" className="kb-source-relocate"
        onClick={() => manual ? select() : locate()}>{t(literal ? 'readerBackToQuote' : 'readerBackToPassage')}</button>}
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
  const [turn, setTurn] = useState(() => {
    const live = links?.deref()
    if (!live || live.items.length > MAX_SOURCE_REFS || !live.items.some(ref => ref.fingerprint === initial.fingerprint)) {
      return [{ source: initial, quotes: [] as SourceReference[] }]
    }
    return live.items.map(ref => ({
      source: ref.fingerprint === initial.fingerprint ? initial : ref,
      quotes: live.quotes.filter(q => q.fingerprint === ref.fingerprint),
    }))
  })
  const [index, setIndex] = useState(() => turn.findIndex(item => item.source === initial))
  const { source, quotes } = turn[index]
  const [request, setRequest] = useState<Request>({ mode: 'excerpt' })
  const [response, setResponse] = useState<View>()
  const [zoom, setZoom] = useState(false)
  const [header, setHeader] = useState({ title: source.title, hasPdf: false })
  const close = useRef<HTMLButtonElement>(null)
  const original = useRef<HTMLButtonElement>(null)
  const view = response?.request === request ? response : undefined
  const read = (next: Request) => {
    // Discard the previous page bytes as soon as the next selection starts.
    setResponse(undefined)
    setRequest(next)
  }
  const showPage = (page?: number, piece?: Paragraph) => {
    // The triggering control may unmount. Keep keyboard focus inside the reader.
    original.current?.focus({ preventScroll: true })
    read({ mode: 'pdf', page, piece })
  }
  const showExcerpt = (ref: SourceReference) => {
    setHeader({ title: ref.title, hasPdf: false })
    setZoom(false)
    read({ mode: 'excerpt' })
  }
  const move = (delta: number) => {
    const next = (index + turn.length + delta) % turn.length
    setIndex(next)
    showExcerpt(turn[next].source)
  }
  // Keep one navigation stop per retrieved passage, retaining only the selected
  // locator when switching away. Every range is re-read through the scoped API.
  const chooseScope = (quote?: SourceReference) => {
    const { focus, ...passage } = source
    if (quote ? sourceKey(quote) === sourceKey(source) : !focus) return
    const next = quote ?? passage
    setTurn(items => items.map((item, i) => i === index ? { ...item, source: next } : item))
    showExcerpt(next)
  }
  useEffect(() => { close.current?.focus({ preventScroll: true }) }, [])
  useEffect(() => {
    links?.deref()?.select(source)
    return () => links?.deref()?.select()
  }, [links, source])
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    function unavailable(error: 'readerMissing' | 'readerStale') {
      if (close.current?.closest('.kb-source-viewer')?.matches(':focus-within')) close.current.focus({ preventScroll: true })
      setHeader({ title: '', hasPdf: false })
      setZoom(false)
      setResponse({ request, error })
    }
    const unwatch = api.watchSource(source.baseId, () => {
      if (signal.aborted) return
      controller.abort()
      unavailable('readerMissing')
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
        if (key === 'readerMissing' || key === 'readerStale') unavailable(key)
        else setResponse({ request, error: key })
      }
    }
    void load()
    return () => { unwatch(); controller.abort() }
  }, [api, source, request])

  const choices = view?.window?.hasPdf ? pageChoices(source, view.window.passage) : []
  const hasScopes = quotes.length > 1 || quotes.some(q => q.focus && (q.focus.start !== source.start || q.focus.end !== source.end))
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
      {hasScopes && view?.error !== 'readerMissing' && view?.error !== 'readerStale' &&
        <div className="kb-source-inline kb-source-scopes" style={{ marginTop: 8 }} role="group" aria-label={t('readerScope')}>
          <button type="button" aria-pressed={!source.focus} onClick={() => chooseScope()}>{t('readerPassage')}</button>
          {quotes.map((quote, i) => <button type="button" key={sourceKey(quote)}
            aria-pressed={sourceKey(quote) === sourceKey(source)} onClick={() => chooseScope(quote)}>
            {quotes.length === 1 ? t('readerLiteral') : t('readerQuoteNumber').replace('{n}', String(i + 1))}
          </button>)}
        </div>}
      {header.hasPdf && <div className="kb-source-inline" style={{ marginTop: 12 }}>
        <button type="button" className="kb-source-excerpt" aria-pressed={request.mode === 'excerpt'}
          onClick={() => { if (request.mode !== 'excerpt') read({ mode: 'excerpt' }) }}>{t('readerExcerpt')}</button>
        <button ref={original} type="button" className="kb-source-original" aria-pressed={request.mode === 'pdf'}
          onClick={() => { if (request.mode !== 'pdf') showPage() }}>{t('readerPdf')}</button>
      </div>}
      {view?.window && <RecordedPages view={view.window} t={t} open={showPage}/>}
    </header>
    <div className="kb-source-body" key={sourceKey(source) + '-' + request.mode} aria-busy={!view}>
      {!view && <p role="status">{t('readerLoading')}</p>}
      {view?.error && <div className="kb-source-error" role="alert">
        <p>{t(view.error)}</p>
        {!['readerMissing', 'readerLimit', 'readerStale'].includes(view.error)
          && <button type="button" onClick={() => {
            close.current?.focus({ preventScroll: true })
            read({ ...request })
          }}>{t('readerRetry')}</button>}
      </div>}
      {view?.window && <Excerpt view={view.window} t={t} literal={!!source.focus}/>}
      {choices.length > 0 && <details className="kb-source-find">
        <summary>{t('readerFindPart')}</summary>
        {choices.map(piece => <button type="button" key={piece.start} onClick={() => showPage(undefined, piece)}>
          <b>{piece.n}</b> <bdi>{piece.label}</bdi>
        </button>)}
      </details>}
      {view?.page && request.piece && <p className="kb-source-meta">{t('readerFindingPart').replace('{n}', String(request.piece.n))}</p>}
      {view?.page && <Page page={view.page} t={t} zoom={zoom} setZoom={setZoom}
        manual={request.page !== undefined} literal={!!source.focus}
        select={page => showPage(page, request.piece)}/>}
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
