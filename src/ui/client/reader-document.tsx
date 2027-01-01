import { memo, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { PdfTextLine, SourceReference, SourceTextRequest, SourceTextSlice } from '../../knowledge/source-reference.js'
import { type KnowledgeApi, SourceReadError } from './api.js'
import { MarkdownPreview, MarkdownSection, richMarkdown, SelectionActions, type ReaderInput } from './reader-tools.js'
import type { Translate } from './locales.js'

type Actions = { title: string; t: Translate; input?: ReaderInput; accepted?(): void }
export type TextPlace = { from?: number; y?: number }

export function PdfLayer({lines, ...actions}: Actions & {lines: PdfTextLine[]}) {
  const root = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => {
    const el = root.current!
    const spans = Array.from(el.children) as HTMLSpanElement[]
    const widths = spans.map(span => span.offsetWidth)
    // Measure at a fixed em once, then update only transforms on fit, resize or zoom.
    function fit() {
      const {clientWidth:w, clientHeight:h} = el
      if (!w || !h) return
      spans.forEach((span,i) => {
        const [x,y,right,bottom] = lines[i].bounds
        span.style.transform = 'scale(' + ((right-x)*w/Math.max(1,widths[i])) + ',' + ((bottom-y)*h/100) + ')'
      })
    }
    fit()
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(fit)
    observer?.observe(el)
    return () => observer?.disconnect()
  },[lines])
  return <>
    <div className="kb-pdf-text" ref={root}>
      {lines.map(({bounds,text},i) => <span key={i} style={{left:bounds[0]*100+'%',top:bounds[1]*100+'%'}}>{text}</span>)}
    </div>
    <SelectionActions {...actions} root={root}/>
  </>
}

type Props = Actions & {
  source: SourceReference
  api: KnowledgeApi
  previous: string
  find: number
  close(): void
  onInvalid(): void
  place(): TextPlace | undefined
}
type Edge = 'before' | 'after'
type WindowState = { parts: SourceTextSlice[]; initial: SourceTextSlice; searching: boolean; unplaced: boolean }

const TextSection = memo(function TextSection({slice, rich, t, title}: {
  slice: SourceTextSlice; rich: boolean; title: string; t: Translate
}) {
  const [unplaced, setUnplaced] = useState<SourceTextSlice>()
  const exact = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    if (unplaced === slice) exact.current?.scrollIntoView({ block:'center', inline:'nearest' })
  }, [slice, unplaced])
  const { text, highlight } = slice
  if (!highlight) return rich ? <MarkdownSection text={text} t={t}/> : <>{text}</>
  const [lo,hi] = highlight
  const before = text.slice(0,lo), passage = text.slice(lo,hi), after = text.slice(hi)
  // Use the exact raw offset when a Markdown renderer folds or repeats the selected text.
  return rich && unplaced !== slice ? <MarkdownPreview t={t} onUnplaced={() => setUnplaced(slice)}
    view={{before, passage, after, title, index:0, pages:[],
    clippedBefore:false, clippedAfter:false, hasPdf:false, partial:false}}/>
    : <>{before}<mark ref={exact}>{passage}</mark>{after}</>
})

/** A bounded rolling range. The explicit edge buttons remain usable without a wheel or touch gesture. */
export function DocumentReader({source, api, t, title, find, previous, close, onInvalid, input, accepted, place}: Props) {
  const body = useRef<HTMLDivElement>(null)
  const root = useRef<HTMLDivElement>(null)
  const field = useRef<HTMLInputElement>(null)
  const request = useRef<AbortController | undefined>(undefined)
  const debounce = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const pending = useRef<{ start?: number; top?: number; y?: number }>({})
  const [data,setData] = useState<WindowState>()
  const [busy,setBusy] = useState(false)
  const [retry,setRetry] = useState<{args: SourceTextRequest; edge?: Edge}>()
  const [search,setSearch] = useState(find > 0)
  const [value,setValue] = useState('')
  const [query,setQuery] = useState('')
  const [serial,setSerial] = useState(0)
  const [initial] = useState(() => ({...place()}))
  const resume = useRef(initial)
  const first = data?.parts[0]
  const last = data?.parts.at(-1)
  const earlier = first && first.start > 0
  const end = last ? last.start + last.text.length : 0
  const later = last && end < last.total
  const count = data?.initial.matches
  const current = data?.initial.occurrence ?? 0
  const rich = richMarkdown && /\.(md|markdown)$/i.test(title)
  function remember() {
    const position = place()
    const el = body.current
    if (!el || !position || data?.searching || !data || request.current) return
    const top = el.getBoundingClientRect().top
    const part = [...root.current!.children].find(node => node.getBoundingClientRect().bottom > top) as HTMLElement | undefined
    if (part) {
      position.from = Number(part.dataset.start)
      position.y = top - part.getBoundingClientRect().top
    }
  }
  async function load(args: SourceTextRequest, edge?: Edge, y?: number) {
    if (edge && (request.current || !data)) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    setBusy(true)
    setRetry(undefined)
    try {
      const slice = await api.sourceText(source,args,controller.signal)
      if (controller.signal.aborted) return
      if (edge && data) {
        if (slice.total !== data.initial.total || !slice.text ||
          (edge === 'before' ? slice.start + slice.text.length !== first!.start : slice.start !== end)) {
          onInvalid()
          return
        }
        const node = edge === 'before' ? root.current!.firstElementChild : root.current!.lastElementChild
        pending.current = {start: Number((node as HTMLElement).dataset.start), top:node!.getBoundingClientRect().top}
        const parts = edge === 'before' ? [slice,...data.parts].slice(0,5) : [...data.parts,slice].slice(-5)
        setData({...data,parts})
      } else {
        pending.current = { y }
        const unplaced = !args.query && args.from === undefined && !slice.highlight
        setData({parts:[slice],initial:slice,searching:!!args.query,unplaced})
      }
    } catch (error) {
      if (controller.signal.aborted) return
      if (error instanceof SourceReadError && [403,404,409].includes(error.status)) {
        setData(undefined)
        onInvalid()
      } else setRetry({args,edge})
    } finally {
      if (request.current === controller) { request.current = undefined; setBusy(false) }
    }
  }
  function more(edge: Edge) {
    if (edge === 'before' && earlier) void load({before:first.start},edge)
    if (edge === 'after' && later) void load({from:end},edge)
  }
  useEffect(() => () => request.current?.abort(), [])
  useEffect(() => {
    if (find) setSearch(true)
  },[find])
  useEffect(() => {
    if (search) { field.current?.focus(); field.current?.select() }
    else body.current?.focus({preventScroll:true})
  },[search,find])
  useEffect(() => {
    if (!search || !value.trim()) {
      const saved = resume.current
      void load({from:saved.from},undefined,saved.y)
      return
    }
    if (!data?.searching) resume.current = {...place()}
    request.current?.abort()
    request.current = undefined
    setBusy(true)
    debounce.current = setTimeout(() => {
      setQuery(value)
      void load({query:value})
    },180)
    return () => clearTimeout(debounce.current)
  }, [value, serial])
  useLayoutEffect(() => {
    if (!data) return
    const viewport = body.current!
    const {start,top,y} = pending.current
    const old = start === undefined ? null : root.current?.querySelector('[data-start="' + start + '"]')
    if (old && top !== undefined) viewport.scrollTop += old.getBoundingClientRect().top - top
    else if (y !== undefined) viewport.scrollTop += root.current!.firstElementChild!.getBoundingClientRect().top - viewport.getBoundingClientRect().top + y
    else {
      const mark = root.current?.querySelector('mark')
      if (mark) viewport.scrollTop += mark.getBoundingClientRect().top - viewport.getBoundingClientRect().top - viewport.clientHeight*.3
      else if (!rich || !data.initial.highlight) viewport.scrollTop = 0
    }
    pending.current = {}
    remember()
  },[data])
  function move(delta:number) {
    if (!value.trim()) return
    clearTimeout(debounce.current)
    if (value !== query || !count) { setQuery(value); void load({query:value}) }
    else void load({query:value,occurrence:current+delta})
  }
  function reset(toPassage = false) {
    if (toPassage) resume.current = {}
    setValue('')
    setQuery('')
    setSerial(s=>s+1)
    setSearch(false)
  }
  return <>
    <div className="kb-document-bar" onKeyDown={e=>{
      if (e.key === 'Escape' && search) { e.stopPropagation(); e.preventDefault(); reset() }
    }}>
      {search ? <>
        <input type="search" ref={field} maxLength={160} value={value} placeholder={t('readerFind')} aria-label={t('readerFind')}
          onChange={e=>setValue(e.currentTarget.value)}
          onKeyDown={e=>{
            if (e.key==='Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); move(e.shiftKey ? -1 : 1) }
          }}/>
        <span role="status">{busy ? '…' : count ? (current+1)+' / '+count : count===0 ? t('readerNoResults') : ''}</span>
        <button type="button" disabled={!count || busy} aria-label={t('readerPrevMatch')} onClick={()=>move(-1)}>↑</button>
        <button type="button" disabled={!count || busy} aria-label={t('readerNextMatch')} onClick={()=>move(1)}>↓</button>
        <button type="button" onClick={()=>reset()} aria-label={t('close')}>×</button>
      </> : <>
        <button type="button" className="kb-document-back" onClick={close}>← {previous}</button>
        <button type="button" onClick={()=>reset(true)}>{t('readerBackToPassage')}</button>
        <button type="button" onClick={()=>setSearch(true)}>{t('readerFind')}</button>
      </>}
    </div>
    {retry && <div role="alert" className="kb-source-meta">{t('readerFailed')}
      <button type="button" onClick={()=>void load(retry.args,retry.edge)}>{t('readerRetry')}</button></div>}
    {data && (data.initial.reconstructed || data.initial.partial || data.unplaced) &&
      <div className="kb-source-meta kb-document-notice">
        {data.initial.partial && t('readerPartial')} {data.initial.reconstructed && t('readerRebuilt')}
        {data.unplaced && t('readerUnplaced')}
      </div>}
    <div className="kb-source-body kb-document-body" ref={body} tabIndex={0} aria-busy={busy}
      onKeyDown={e=>{
        if (e.key === 'Escape' && search) { e.stopPropagation(); e.preventDefault(); reset() }
      }}
      onScroll={e=>{
        remember()
        if (busy || retry) return
        const el = e.currentTarget
        if (el.scrollTop<360 && earlier) more('before')
        else if (el.scrollHeight-el.scrollTop-el.clientHeight<360 && later) more('after')
      }}>
      {!data && busy && <p role="status" className="kb-source-state">{t('readerLoading')}</p>}
      {earlier && <button type="button" className="kb-document-edge" onClick={()=>more('before')}>{t('readerEarlierText')}</button>}
      <div ref={root} className="kb-source-article kb-source-text">
        {data?.parts.map(slice=><div key={slice.start} data-start={slice.start} dir="auto">
          <TextSection slice={slice} rich={rich} title={title} t={t}/>
        </div>)}
      </div>
      {later ? <button type="button" className="kb-document-edge" onClick={()=>more('after')}>{t('readerLaterText')}</button>
        : data && <p className="kb-source-meta kb-document-edge">{t('readerEnd')}</p>}
    </div>
    <SelectionActions root={root} t={t} title={title} input={input} accepted={accepted}/>
  </>
}

export const readingStyle = `
.kb-source-viewer .kb-document-bar {
  display:flex; flex:none; align-items:center; flex-wrap:wrap; gap:3px; padding:6px 10px; border-bottom:1px solid var(--line);
}
.kb-source-viewer .kb-document-bar button { font-size:12px; padding-inline:8px; min-width:var(--target) }
.kb-source-viewer .kb-document-bar input {
  flex:1; width:0; min-height:var(--target); border:1px solid var(--line); border-radius:10px; background:var(--hover);
  font:inherit; color:var(--ink); padding-inline:10px;
}
.kb-source-viewer .kb-document-bar input::-webkit-search-cancel-button { display:none }
.kb-source-viewer .kb-document-bar input~button { font-size:17px; color:var(--ink) }
.kb-source-viewer .kb-document-bar span { color:var(--sub); font-size:12px; font-variant-numeric:tabular-nums }
.kb-source-viewer .kb-document-back { margin-inline-end:auto }
.kb-source-viewer .kb-document-body { overflow-anchor:none; outline:none }
.kb-source-viewer .kb-document-body:focus-visible { box-shadow:inset 0 0 0 1px var(--line) }
.kb-source-viewer .kb-document-body .kb-source-text { margin:16px 0 8px; padding-bottom:0; color:var(--ink) }
.kb-source-viewer .kb-document-body .kb-document-edge { display:flex; margin:8px auto; justify-content:center; color:var(--sub); font-size:12px }
.kb-source-viewer .kb-document-notice { padding:6px 12px; background:var(--hover) }
.kb-source-viewer .kb-source-page img { user-select:none; -webkit-user-drag:none }
.kb-source-viewer .kb-pdf-text { position:absolute; inset:0; overflow:hidden; user-select:text; cursor:text }
.kb-source-viewer .kb-pdf-text span {
  position:absolute; display:block; transform-origin:top left; white-space:pre; width:max-content;
  font:76px/100px Arial,sans-serif; user-select:text; cursor:text; color:transparent;
}
.kb-source-viewer .kb-pdf-text span::selection { color:transparent; background:rgba(57,135,235,.38) }
.kb-source-viewer .kb-reader-actions .kb-find-toggle { padding:0 }
@container reader (max-width:530px) {
  .kb-source-viewer .kb-source-switches:has(.kb-reader-actions) { justify-content:start }
  .kb-source-viewer .kb-reader-actions { margin-inline-start:auto }
}
`
