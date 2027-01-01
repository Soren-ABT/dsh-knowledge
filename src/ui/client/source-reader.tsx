import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type JSX } from 'react'
import { MarkdownPreview, SelectionActions, richMarkdown, type ReaderInput } from './reader-tools.js'
import { ReaderMenu, ReaderTabs } from './reader-tabs.js'
import { DocumentReader, PdfLayer, readingStyle, type TextPlace } from './reader-document.js'
export type { ReaderInput } from './reader-tools.js'
import type { SourcePage, SourceReference, SourceWindow } from '../../knowledge/source-reference.js'
import { MAX_SOURCE_REFS } from '../../knowledge/source-reference.js'
import { type KnowledgeApi, SourceReadError } from './api.js'
import type { KnowledgeKey, Translate } from './locales.js'
import { C } from './theme.js'
import { pageChoices, type Paragraph } from './reader-paragraphs.js'
import { readerDocuments, sourceKey } from './source-records.js'

export interface TurnLinks {
  reveal?(source: SourceReference): void
  items: readonly SourceReference[]
  quotes: readonly SourceReference[]
  select(source?: SourceReference): void
}

export interface ReaderProps {
  docked?: boolean
  openFile?(source: SourceReference): void
  input?: ReaderInput
  accepted?(): void
  api: KnowledgeApi
  t: Translate
  source: SourceReference
  links?: WeakRef<TurnLinks>
  back(): void
}

// The host can resize the right dock independently of the browser viewport.
const css = `
.kb-source-viewer {
  --ink:${C.text}; --paper:${C.surface}; --sub:${C.muted};
  --line:color-mix(in srgb,var(--ink) 10%,transparent);
  --hover:color-mix(in srgb,var(--ink) 5%,transparent);
  --selected:color-mix(in srgb,var(--ink) 8%,transparent);
  --gutter:clamp(14px,3cqi,24px); --target:34px;
  display:flex; flex-direction:column; container:reader / inline-size; box-sizing:border-box;
  width:100%; height:100%; max-height:100dvh; min-width:0; overflow:hidden;
  background:var(--paper); color:var(--ink); text-align:start; font:inherit; font-size:13px;
  line-height:1.5; -webkit-user-select:text; user-select:text;
}
.kb-source-viewer * { box-sizing:border-box; min-width:0 }
.kb-source-viewer svg { display:block; flex:none }
.kb-source-viewer :is(button,summary) {
  display:inline-flex; align-items:center; justify-content:center; gap:6px; min-height:var(--target);
  padding:0 10px; border-radius:999px; cursor:pointer; color:var(--sub); font:inherit; font-weight:500;
  background:transparent; border:0; user-select:none; overflow-wrap:anywhere; -webkit-tap-highlight-color:transparent;
}
.kb-source-viewer button:disabled { opacity:.36; cursor:default }
.kb-source-viewer :is(button,summary):hover:not(:disabled) { background:var(--hover); color:var(--ink) }
.kb-source-viewer button[aria-pressed=true] { background:var(--selected); color:var(--ink); font-weight:600 }
.kb-source-viewer :is(button,summary,input,.kb-source-viewport):focus-visible { outline:2px solid ${C.accent}; outline-offset:-2px }
.kb-source-viewer .kb-source-icon { padding:0; flex:none; width:var(--target); height:var(--target) }
.kb-source-viewer header {
  flex:none; max-height:45%; padding:8px 10px; overflow:auto; border-bottom:1px solid var(--line);
  display:flex; align-items:center; flex-wrap:wrap; gap:7px 8px; overscroll-behavior:contain;
}
.kb-source-viewer .kb-source-inline { display:flex; align-items:center; gap:4px; flex-wrap:wrap }
.kb-source-viewer .kb-source-pill {
  display:flex; align-items:center; gap:1px; padding:1px; max-width:100%;
  background:var(--paper); border:1px solid var(--line); border-radius:22px;
  box-shadow:0 2px 7px #00000006,0 1px 2px #00000003;
}
.kb-source-viewer .kb-source-identity { display:flex; align-items:center; flex:1 1 230px; gap:7px }
.kb-source-viewer button.kb-source-return { border:1px solid var(--line); color:var(--ink); box-sizing:border-box }
.kb-source-viewer .kb-source-path {
  position:relative; min-height:calc(var(--target) + 2px); padding-inline:12px; gap:7px; color:var(--sub); max-width:100%;
}
.kb-source-viewer { position:relative }
.kb-source-viewer .kb-source-path:has(.kb-source-jump:hover,.kb-source-jump[aria-expanded=true]) { background:var(--hover) }
.kb-source-viewer .kb-source-path:has(.kb-source-jump:focus-visible) { outline:2px solid ${C.accent}; outline-offset:-2px }
.kb-source-viewer button.kb-source-jump { position:static; display:flex; flex:none; padding:0; min-height:0; outline:none }
.kb-source-viewer .kb-source-path button.kb-source-jump:focus-visible { outline:none }
.kb-source-viewer .kb-source-jump::after { position:absolute; inset:0; content:''; border-radius:22px }
.kb-source-viewer .kb-reader-tabs {
  flex:none; display:flex; align-items:center; gap:4px; padding:6px 8px; overflow:auto; scrollbar-width:thin;
  border-bottom:1px solid var(--line); background:var(--paper); overscroll-behavior:contain;
}
.kb-source-viewer .kb-reader-tab { display:flex; flex:none; align-items:center; border-radius:9px; max-width:min(210px,66cqi) }
.kb-source-viewer .kb-reader-tab:is([data-current=true],:hover) { background:var(--hover) }
.kb-source-viewer .kb-reader-tab button { padding:0 6px 0 10px; min-height:30px; font-size:12.5px; border-radius:8px }
.kb-source-viewer .kb-reader-tab [role=tab]:hover { background:transparent }
.kb-source-viewer .kb-reader-tab [aria-selected=true] { color:var(--ink); font-weight:600 }
.kb-source-viewer .kb-reader-tab bdi { overflow:hidden; text-overflow:ellipsis; white-space:nowrap }
.kb-source-viewer button.kb-reader-close { flex:none; width:24px; min-height:24px; margin-right:3px; padding:0 }
.kb-source-viewer :is(.kb-reader-menu,.kb-reader-selection,.kb-reader-feedback) {
  position:absolute; z-index:4; background:var(--paper); color:var(--ink); padding:5px; border:1px solid var(--line);
  border-radius:15px; box-shadow:0 8px 28px #00000016,0 2px 5px #00000008; font-size:13px;
}
.kb-source-viewer .kb-reader-menu { width:min(306px,calc(100% - 12px)); overflow:auto; scrollbar-width:thin; overscroll-behavior:contain }
.kb-source-viewer .kb-reader-menu [role=group]+[role=group] { border-top:1px solid var(--line); margin-top:4px; padding-top:4px }
.kb-source-viewer .kb-reader-group { padding:6px 10px 3px; font-size:12px; color:var(--sub); overflow-wrap:anywhere }
.kb-source-viewer .kb-reader-menu button { border-radius:9px; width:100%; justify-content:space-between; text-align:start; color:var(--ink) }
.kb-source-viewer .kb-reader-menu button:is([aria-checked=true],:focus-visible) { background:var(--hover); outline-offset:-2px }
.kb-source-viewer .kb-reader-selection { display:flex; max-width:calc(100% - 16px); padding:3px; border-radius:22px }
.kb-source-viewer .kb-reader-selection .kb-reader-ask { color:var(--ink); font-weight:600 }
.kb-source-viewer .kb-reader-feedback { bottom:12px; inset-inline:10px; margin:auto; width:fit-content; padding:8px 14px }
.kb-source-viewer .kb-reader-markdown { white-space:normal; color:var(--ink); line-height:1.75 }
.kb-source-viewer .kb-reader-markdown :is(h1,h2,h3,h4,h5,h6) {
  display:block; white-space:normal; overflow:visible; font-weight:600; line-height:1.4; margin:1.45em 0 .7em; font-size:17px;
}
.kb-source-viewer .kb-reader-markdown h1 { font-size:24px; letter-spacing:-.02em; margin-top:0 }
.kb-source-viewer .kb-reader-markdown h2 { font-size:20px }
.kb-source-viewer .kb-reader-markdown :is(pre,table) { max-width:100%; overflow:auto }
.kb-source-viewer .kb-reader-markdown table { display:block; border-collapse:collapse }
.kb-source-viewer .kb-reader-markdown :is(th,td) { text-align:start; padding:7px 12px; border-bottom:1px solid var(--line) }
.kb-source-viewer .kb-reader-markdown ::highlight(kb-reader-excerpt) {
  color:var(--ink); background-color:color-mix(in srgb,#f8c44b 32%,var(--paper));
}
.kb-source-viewer .kb-reader-exact { white-space:pre-wrap; margin:8px 0 16px }
.kb-source-viewer .kb-reader-exact small { display:block; color:var(--sub); margin-bottom:4px }
@media (pointer:coarse) {
  .kb-source-viewer .kb-reader-tab button { min-height:44px }
  .kb-source-viewer button.kb-reader-close { width:40px; margin:0 }
}
.kb-source-viewer h3 {
  margin:0; color:var(--ink); font-size:13px; line-height:1.5; font-weight:600;
  text-overflow:ellipsis; white-space:nowrap; overflow:hidden;
}
.kb-source-viewer .kb-source-root { flex:none; font-size:12px }
.kb-source-viewer .kb-source-root::after { content:'/'; margin-inline-start:7px; opacity:.5 }
.kb-source-viewer .kb-source-steps { flex:none; font-variant-numeric:tabular-nums; color:var(--sub) }
.kb-source-viewer .kb-source-steps span { font-size:12px; white-space:nowrap }
.kb-source-viewer .kb-source-steps span[aria-hidden] { display:none }
.kb-source-viewer .kb-source-switches { display:flex; align-items:center; justify-content:space-between; flex-wrap:wrap; gap:6px }
.kb-source-viewer .kb-source-switches button { font-size:12px; min-height:calc(var(--target) - 2px) }
.kb-source-viewer .kb-source-switches .kb-source-pill { flex-wrap:wrap }
.kb-source-viewer .kb-source-scopes { font-variant-numeric:tabular-nums }
.kb-source-viewer .kb-source-body {
  flex:1; min-height:0; overflow:auto; overflow-wrap:anywhere; overscroll-behavior:contain;
  scrollbar-width:thin; scrollbar-color:color-mix(in srgb,var(--ink) 22%,transparent) transparent;
}
.kb-source-viewer .kb-source-meta { margin:0; color:var(--sub); font-size:12px; overflow-wrap:anywhere }
.kb-source-viewer .kb-source-provenance {
  display:flex; align-items:center; gap:4px; margin:7px var(--gutter) 0;
  color:var(--sub); font-size:12px; font-variant-numeric:tabular-nums;
}
.kb-source-viewer .kb-source-reveal { padding-inline:6px; margin-inline-start:-6px; gap:3px }
.kb-source-viewer .kb-source-reveal svg { width:13px; height:13px }
.kb-source-viewer .kb-source-copy { margin-inline-start:auto; flex:none }
.kb-source-viewer .kb-recorded-pages { flex:1 }
.kb-source-viewer .kb-recorded-pages summary { justify-content:start }
.kb-source-viewer .kb-recorded-pages summary svg,.kb-source-viewer .kb-source-find summary svg { transform:rotate(90deg) }
.kb-source-viewer details[open]>summary svg { transform:rotate(270deg) }
.kb-source-viewer .kb-source-article {
  width:min(100%,76ch); padding:0 var(--gutter) 24px; font-size:15px; line-height:1.75;
}
.kb-source-viewer .kb-source-text {
  margin:10px 0 22px; white-space:pre-wrap; color:color-mix(in srgb,var(--ink) 86%,var(--paper)); overflow-wrap:anywhere;
}
.kb-source-viewer mark {
  display:inline; color:var(--ink); background:color-mix(in srgb,#f8c44b 28%,var(--paper));
  -webkit-box-decoration-break:clone; box-decoration-break:clone; padding:2px 0; border-radius:3px;
}
.kb-source-viewer .kb-source-meta[data-copy=done] {
  position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%);
}
.kb-source-viewer .kb-source-text[data-format=raw] { font:13px/1.7 ui-monospace,Consolas,monospace; tab-size:4 }
.kb-source-viewer .kb-source-heading { color:var(--ink); font-size:17px; line-height:1.5; font-weight:600 }
.kb-source-viewer .kb-source-heading[aria-level="1"] { font-size:24px; letter-spacing:-.02em }
.kb-source-viewer .kb-source-heading[aria-level="2"] { font-size:20px; letter-spacing:-.01em }
.kb-source-viewer .kb-source-hint {
  display:flex; align-items:flex-start; gap:8px; margin-top:10px; padding:13px 0; line-height:1.7;
  border-top:1px solid var(--line); font-size:12px; color:var(--sub);
}
.kb-source-viewer .kb-source-hint svg { margin-top:3px }
.kb-source-viewer .kb-source-find { margin:0 var(--gutter) 16px }
.kb-source-viewer .kb-source-find summary { justify-content:flex-start; padding-inline:5px 10px; font-size:13px }
.kb-source-viewer .kb-source-find button {
  display:flex; width:100%; align-items:baseline; justify-content:start;
  gap:10px; padding:8px; border-radius:9px; font-size:13px; text-align:start; color:var(--ink);
}
.kb-source-viewer .kb-source-find b { flex:none; color:var(--sub); font-variant-numeric:tabular-nums }
.kb-source-viewer .kb-source-state { display:flex; flex-direction:column; align-items:center; text-align:center; gap:12px; padding:14% var(--gutter); color:var(--sub) }
.kb-source-viewer .kb-source-state p { margin:0; max-width:35ch }
.kb-source-viewer .kb-source-state button { background:var(--hover); color:var(--ink) }
.kb-source-viewer .kb-source-body:has(.kb-source-page) { display:flex; flex-direction:column }
.kb-source-viewer .kb-source-pdf-tools {
  flex:none; display:flex; align-items:center; flex-wrap:wrap; justify-content:space-between;
  padding:5px 10px; gap:4px; background:var(--paper); font-size:12px; border-bottom:1px solid var(--line);
}
.kb-source-viewer .kb-source-paginator { display:flex; align-items:center; color:var(--sub); gap:4px; font-variant-numeric:tabular-nums }
.kb-source-viewer .kb-source-paginator input {
  width:clamp(34px,5ch,68px); min-height:28px; border:1px solid var(--line); border-radius:7px; padding:0 3px;
  background:var(--hover); font:inherit; color:var(--ink); text-align:center; appearance:textfield;
}
.kb-source-viewer .kb-source-paginator input::-webkit-inner-spin-button { appearance:none }
.kb-source-viewer .kb-source-status { display:flex; align-items:center; gap:7px; flex:none; padding:9px 14px; border-top:1px solid var(--line) }
.kb-source-viewer .kb-source-viewport {
  flex:1; min-height:110px; overflow:auto; overscroll-behavior:contain; padding:clamp(8px,2.6cqi,24px);
  background:color-mix(in srgb,var(--ink) 4%,var(--paper)); scrollbar-width:thin;
}
.kb-source-viewer .kb-source-page { position:relative; box-shadow:0 0 0 1px var(--line),0 2px 8px #0000000a; background:white }
.kb-source-viewer .kb-source-page img { display:block; width:100%; max-width:none; height:auto }
.kb-source-viewer .kb-source-box {
  position:absolute; pointer-events:none; background:rgba(255,205,57,.39); mix-blend-mode:multiply;
  box-shadow:0 1px #bb8518; border-radius:2px;
}
.kb-source-viewer .kb-source-page[data-match=block] .kb-source-box { outline:2px dashed #997121; background:rgba(255,201,38,.1); box-shadow:none }
.kb-source-dialog {
  padding:0; width:min(580px,96vw); height:min(800px,94dvh); max-width:96vw; max-height:94dvh; margin:auto;
  border:1px solid ${C.border}; border-radius:16px; background:${C.surface}; box-shadow:0 18px 60px #11182730; overflow:hidden;
}
.kb-source-dialog::backdrop { background:#0b112646 }
@container reader (max-width:860px) {
  .kb-source-viewer .kb-source-switches:has(.kb-source-scopes) { flex-basis:100% }
  .kb-source-viewer .kb-source-root { display:none }
}
@container reader (max-width:530px) {
  .kb-source-viewer .kb-source-switches { flex-basis:100% }
}
@container reader (max-width:470px) {
  .kb-source-viewer header { padding:6px; gap:6px }
  .kb-source-viewer .kb-source-identity { flex:1 1 80px; gap:4px }
  .kb-source-viewer .kb-source-path { padding-inline:8px; gap:5px }
  .kb-source-viewer h3 {
    display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; line-height:1.3; white-space:normal; overflow-wrap:anywhere;
  }
  .kb-source-viewer .kb-source-steps span[aria-live] { position:absolute; width:1px; height:1px; overflow:hidden; clip-path:inset(50%) }
  .kb-source-viewer .kb-source-steps span[aria-hidden] { display:inline }
  .kb-source-viewer .kb-source-switches button { padding-inline:8px }
  .kb-source-viewer .kb-source-modes:has(+ .kb-source-scopes) span,.kb-source-viewer .kb-source-zoom span { display:none }
  .kb-source-viewer .kb-source-modes:has(+ .kb-source-scopes) button,.kb-source-viewer .kb-source-zoom { width:var(--target); padding:0 }
  .kb-source-viewer .kb-source-pdf-tools { padding-inline:6px }
  .kb-source-viewer .kb-source-article { line-height:1.8 }
}
@container reader (max-width:380px) {
  .kb-source-viewer .kb-source-path>svg { display:none }
  .kb-source-viewer .kb-source-scopes button { padding-inline:5px; max-width:80px; line-height:1.25 }
}
@container reader (max-width:355px) {
  .kb-source-viewer .kb-source-relocate span { display:none }
  .kb-source-viewer .kb-source-relocate { min-width:var(--target) }
}
@media (pointer:coarse), (max-width:600px) {
  .kb-source-viewer { --target:44px }
  .kb-source-viewer .kb-source-switches button,.kb-source-viewer .kb-source-paginator input { min-height:44px; min-width:44px }
}
@media (prefers-reduced-motion:no-preference) {
  .kb-source-viewer button { transition:background-color 110ms ease,color 110ms ease }
}
@media (forced-colors:active) {
  .kb-source-viewer mark,.kb-source-viewer button[aria-pressed=true],.kb-source-viewer .kb-source-box { outline:1px solid Highlight }
}
`

const paths = {
  back: 'M17 10H3m6-6-6 6 6 6',
  previous: 'm12 5-5 5 5 5',
  next: 'm8 5 5 5-5 5',
  file: 'M11.5 2H5a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7.5L11.5 2Zm0 0v4a1.5 1.5 0 0 0 1.5 1.5h4',
  code: 'm6 5-4 5 4 5m8-10 4 5-4 5M12 3l-4 14',
  excerpt: 'M3 4h14M3 8h10M3 12h14M3 16h8',
  page: 'M4 2h12a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1ZM7 6h6m-6 4h6m-6 4h3',
  jump: 'M5 15 15 5M6 5h9v9',
  copy: 'M6 8a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2ZM12 3V2H4a2 2 0 0 0-2 2v8h1',
  ok: 'm3 10 4.5 4.5L17 5',
  info: 'M18 10a8 8 0 1 1-16 0 8 8 0 1 1 16 0ZM10 9v5m0-8v.3',
  locate: 'M16.5 10a6.5 6.5 0 1 1-13 0 6.5 6.5 0 1 1 13 0ZM10 1v4m0 10v4M1 10h4m10 0h4M10 10h.1',
  zoom: 'M14.5 8.5a6 6 0 1 1-12 0 6 6 0 1 1 12 0ZM13 13l4.5 4.5M6 8.5h5m-2.5-2.5v5',
  fit: 'M2 4v12M18 4v12M5 10h10M8 7l-3 3 3 3m4-6 3 3-3 3',
}

function Glyph({ name }: { name: keyof typeof paths }): JSX.Element {
  return <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d={paths[name]}/></svg>
}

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

// Style complete Markdown headings only. Keep the original strings and mark
// boundaries in the DOM and never interpret embedded HTML, images or links.
function passageText(text: string, atStart: boolean, atEnd: boolean) {
  const lines = text.split('\n')
  return lines.map((line, i) => {
    const complete = (i > 0 || atStart) && (i + 1 < lines.length || atEnd)
    const heading = complete && /^(#{1,6})[ \t]+(?=\S)/u.exec(line)
    const end = i + 1 < lines.length ? '\n' : ''
    if (!heading) return line + end
    return <span key={i}><span role="heading" aria-level={heading[1].length} className="kb-source-heading">
      <span hidden>{heading[0]}</span>{line.slice(heading[0].length)}
    </span>{end}</span>
  })
}

function Excerpt({ view, t, literal, open, part, format, input, accepted, saved, locateAnswer }: {
  input?: ReaderInput; accepted?(): void; saved?: number; locateAnswer?(): void
  part?: string; format: 'plain' | 'markdown' | 'raw'
  view: SourceWindow; t: Translate; literal: boolean; open(n: number): void
}): JSX.Element {
  const mark = useRef<HTMLElement>(null)
  const [copy, setCopy] = useState<'idle' | 'pending' | 'done' | 'error'>('idle')
  const text = useRef<HTMLDivElement>(null)
  const rich = format === 'markdown' && richMarkdown
  useLayoutEffect(() => {
    const body = text.current?.closest<HTMLElement>('.kb-source-body')
    if (saved !== undefined && body) body.scrollTop = saved
    else if (!rich) reveal(mark.current)
  }, [format])
  useEffect(() => {
    if (copy !== 'done') return
    const timer = setTimeout(() => setCopy('idle'), 1800)
    return () => clearTimeout(timer)
  }, [copy])
  const copyPassage = async () => {
    if (copy === 'pending') return
    setCopy('pending')
    try {
      await navigator.clipboard.writeText(view.passage)
      setCopy('done')
    } catch { setCopy('error') }
  }
  const formatLine = format === 'markdown' && !/^ {0,3}(?:`{3}|~{3})/mu.test(view.before + view.passage + view.after)
    ? passageText : (text: string) => text
  const start = view.before ? view.before.endsWith('\n') : !view.clippedBefore
  const end = view.after ? view.after.startsWith('\n') : !view.clippedAfter
  const copyLabel = t(copy === 'done' ? 'readerCopied' : 'readerCopyPassage')
  const hint = literal ? t('readerLiteralHint') : view.before || view.after ? t('readerContext') : undefined
  const locator = t('readerChunk').replace('{n}', String(view.index + 1)) + (part ?? '')
  return <>
    <div className="kb-source-provenance">
      {locateAnswer ? <button type="button" className="kb-source-reveal" onClick={locateAnswer}
        title={t('readerToAnswer')} aria-label={locator + ' · ' + t('readerToAnswer')}>
        {locator}<Glyph name="jump"/>
      </button> : <span>{locator}</span>}
      <RecordedPages view={view} t={t} open={open}/>
      <button type="button" className="kb-source-copy kb-source-icon" onClick={copyPassage}
        aria-disabled={copy === 'pending'} aria-label={copyLabel} title={copyLabel}>
        <Glyph name={copy === 'done' ? 'ok' : 'copy'}/>
      </button>
    </div>
    <div className="kb-source-article">
      <div role="status" className="kb-source-meta" data-copy={copy}>
        {copy === 'error' ? t('readerCopyError') : copy === 'done' ? copyLabel : ''}
      </div>
      <div ref={text} className="kb-source-text" data-format={format} dir="auto">
        {rich ? <MarkdownPreview view={view} t={t} saved={saved}/> : <>
        {view.clippedBefore && '…'}{formatLine(view.before, !view.clippedBefore, view.passage.startsWith('\n'))}
        <mark ref={mark}>{formatLine(view.passage, start, end)}</mark>
        {formatLine(view.after, view.passage.endsWith('\n'), !view.clippedAfter)}{view.clippedAfter && '…'}
        </>}
      </div>
      <SelectionActions key={format} root={text} title={view.title} t={t} input={input} accepted={accepted}/>
      {view.partial && <p>{t('readerPartial')}</p>}
      <div className="kb-source-hint">
        <Glyph name="info"/><span>{hint && <>{hint} </>}{t('readerHint')}</span>
      </div>
    </div>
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
        ? <button type="button" key={n} onClick={() => open(n)}>{page}<Glyph name="jump"/></button>
        : <span className="kb-source-meta" key={n}>{page}</span>
    })}
  </div>
  return pages.length > 3
    ? <details className="kb-recorded-pages"><summary><Glyph name="next"/>{label}</summary>{list}</details>
    : <div className="kb-recorded-pages">{list}</div>
}

function Page({ page, t, select, zoom, setZoom, manual, literal, saved, input, accepted, title }: {
  input?: ReaderInput; accepted?(): void; title: string
  saved?: Point
  page: SourcePage; t: Translate; select(n?: number): void
  zoom: boolean; setZoom(value: boolean): void; manual: boolean; literal: boolean
}): JSX.Element {
  const numbers = t('readerPages').replace('{n}', String(page.page + 1)).replace('{count}', String(page.count))
  const status = { none: 'readerNoPage', page: 'readerPageOnly', block: 'readerBlock', text: 'readerText', heading: 'readerHeading' } as const
  const first = useRef<HTMLSpanElement>(null)
  const viewport = useRef<HTMLDivElement>(null)
  const locate = () => { reveal(first.current) }
  const initialZoom = useRef(zoom)
  const restore = () => {
    if (!saved || !viewport.current || zoom !== initialZoom.current) return locate()
    viewport.current.scrollTop = saved.y
    viewport.current.scrollLeft = saved.x
  }
  useLayoutEffect(() => { if (zoom !== initialZoom.current || !saved) locate() }, [zoom])
  const zoomLabel = t(zoom ? 'readerFit' : 'readerZoom')
  const locateLabel = t(literal ? 'readerBackToQuote' : 'readerBackToPassage')
  return <>
    <div className="kb-source-pdf-tools">
      <form className="kb-source-paginator" aria-label={numbers} onSubmit={e => {
        e.preventDefault()
        const input = e.currentTarget.elements.namedItem('page') as HTMLInputElement
        if (input.checkValidity() && input.valueAsNumber !== page.page + 1) select(input.valueAsNumber - 1)
      }}>
        <button type="button" className="kb-source-prev kb-source-icon" aria-label={t('readerPrev')} title={t('readerPrev')}
          disabled={!page.page} onClick={() => select(page.page - 1)}><Glyph name="previous"/></button>
        <input name="page" type="number" inputMode="numeric" enterKeyHint="go" required min={1} max={page.count}
          defaultValue={page.page + 1} aria-label={t('readerJumpPage')} title={t('readerJumpPage')}
          onFocus={e => e.currentTarget.select()} onBlur={e => { e.currentTarget.value = String(page.page + 1) }}
          onKeyDown={e => {
            if (e.key !== 'Escape' || e.currentTarget.valueAsNumber === page.page + 1) return
            e.stopPropagation()
            e.preventDefault()
            e.currentTarget.value = String(page.page + 1)
          }}/>
        <span aria-live="polite" aria-atomic="true" aria-label={numbers}>/ {page.count}</span>
        <button type="button" className="kb-source-next kb-source-icon" aria-label={t('readerNext')} title={t('readerNext')}
          disabled={page.page + 1 >= page.count} onClick={() => select(page.page + 1)}><Glyph name="next"/></button>
      </form>
      <div className="kb-source-inline">
        <button type="button" className="kb-source-zoom" aria-label={zoomLabel} title={zoomLabel}
          aria-pressed={zoom} onClick={() => setZoom(!zoom)}>
          <Glyph name={zoom ? 'fit' : 'zoom'}/><span>{zoomLabel}</span>
        </button>
        {(manual || page.boxes.length > 0) && <button type="button" className="kb-source-relocate"
          aria-label={locateLabel} title={locateLabel} onClick={() => manual ? select() : locate()}>
          <Glyph name="locate"/><span>{locateLabel}</span>
        </button>}
      </div>
    </div>
    <div ref={viewport} className="kb-source-viewport" role="region" aria-label={numbers} tabIndex={0}>
      <div className="kb-source-page" data-page={page.page + 1} data-match={page.match} style={{ width: zoom ? '200%' : '100%' }}>
        <img src={'data:image/png;base64,' + page.png} alt={numbers} onLoad={restore} draggable={false}/>
        {!!page.lines?.length && <PdfLayer lines={page.lines} t={t} title={title + ' · ' + numbers} input={input} accepted={accepted}/>}
        {page.boxes.map(([x0, y0, x1, y1], i) => <span key={i} aria-hidden ref={i === 0 ? first : undefined}
          className="kb-source-box" style={{ left: x0 * 100 + '%', top: y0 * 100 + '%', width: (x1 - x0) * 100 + '%', height: (y1 - y0) * 100 + '%' }}/>)}
      </div>
    </div>
    <p className="kb-source-meta kb-source-status" role="status">
      <Glyph name={page.match === 'text' ? 'ok' : 'info'}/>{t(status[page.match])}
      {page.lines?.length === 0 && ' ' + t('readerNoLayer')}
    </p>
  </>
}

type Mode = 'excerpt' | 'pdf'
type Request = { mode: Mode; page?: number; piece?: Omit<Paragraph, 'label'> }
type Point = { x: number; y: number }
type ReadingPlace = { request: Request; raw: boolean; zoom: boolean; pdf?: Point; preview?: number; code?: number; full?: TextPlace }
// Scoped to the live answer. Never store a page, document title, selection text or response.
const places = new WeakMap<TurnLinks, Map<string, ReadingPlace>>()
function memory(links?: WeakRef<TurnLinks>) {
  const owner = links?.deref()
  const map = (owner && places.get(owner)) ?? new Map<string, ReadingPlace>()
  if (owner) places.set(owner, map)
  return map
}
type View = { request: Request; window?: SourceWindow; page?: SourcePage; error?: KnowledgeKey }

/** A fresh reader mounts for every selection, including a repeated click on the same source. */
export function SourceReader({ source: initial, links, api, t, back, input, accepted, docked, openFile }: ReaderProps): JSX.Element {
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
  const documents = useMemo(() => readerDocuments(turn.map(item => item.source), t), [turn, t])
  const [hidden, setHidden] = useState<ReadonlySet<number>>(() => new Set())
  const positions = turn.map((_, i) => i).filter(i => i === index || !hidden.has(i))
  const position = positions.indexOf(index)
  const panelId = useId()
  const [history] = useState(() => memory(links))
  const key = sourceKey(source)
  const place = history.get(key)
  const [full, setFull] = useState(() => !!place?.full)
  const [find, setFind] = useState(0)
  const available = typeof api.sourceText === 'function'
  const viewer = useRef<HTMLElement>(null)
  const [request, setRequest] = useState<Request>(() => place?.request ?? { mode: 'excerpt' })
  const [response, setResponse] = useState<View>()
  const [zoom, setZoom] = useState(() => place?.zoom ?? false)
  const [raw, setRaw] = useState(() => place?.raw ?? false)
  const [header, setHeader] = useState({ title: source.title, hasPdf: request.mode === 'pdf' })
  const close = useRef<HTMLButtonElement>(null)
  const original = useRef<HTMLButtonElement>(null)
  const view = response?.request === request ? response : undefined
  function openText(search = false) {
    const saved = history.get(key)
    if (saved) saved.full ??= {}
    setFull(true)
    if (search) setFind(n => n + 1)
  }
  function closeText() {
    const saved = history.get(key)
    if (saved) delete saved.full
    setFull(false)
    setFind(0)
    requestAnimationFrame(() => viewer.current?.querySelector<HTMLButtonElement>('.kb-source-full')?.focus({preventScroll:true}))
  }
  useEffect(() => {
    if (!available || (!view?.window && !view?.page)) return
    const root = viewer.current!
    function onFind(e: KeyboardEvent) {
      if (e.key.toLowerCase() !== 'f' || !(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.isComposing) return
      if (!root.contains(root.ownerDocument.activeElement) && !root.matches(':hover')) return
      e.preventDefault()
      e.stopPropagation()
      openText(true)
    }
    root.ownerDocument.addEventListener('keydown', onFind, true)
    return () => root.ownerDocument.removeEventListener('keydown', onFind, true)
  }, [available, key, view])
  useLayoutEffect(() => {
    if (!view?.window && !view?.page) return
    const snapshot = history.get(key)
    const { mode, page, piece } = request
    const part = piece && { n: piece.n, start: piece.start, end: piece.end }
    history.set(key, { ...snapshot, request: { mode, page, piece: part }, raw, zoom })
  }, [history, key, view, request, raw, zoom])
  const read = (next: Request) => {
    // Discard the previous page bytes as soon as the next selection starts.
    setResponse(undefined)
    setRequest(next)
  }
  const showPage = (page?: number, piece?: Request['piece']) => {
    // The triggering control may unmount. Keep keyboard focus inside the reader.
    original.current?.focus({ preventScroll: true })
    if (place) place.pdf = undefined
    read({ mode: 'pdf', page, piece })
  }
  const showExcerpt = (ref: SourceReference) => {
    setHeader({ title: ref.title, hasPdf: false })
    setZoom(false)
    read({ mode: 'excerpt' })
  }
  const jump = (next: number) => {
    if (next === index || !positions.includes(next)) return
    const ref = turn[next].source
    if (openFile && (ref.docId !== source.docId || ref.baseId !== source.baseId)) {
      openFile(ref)
      return
    }
    const last = history.get(sourceKey(ref))
    setFull(!!last?.full)
    setFind(0)
    setRaw(last?.raw ?? false)
    setZoom(last?.zoom ?? false)
    setIndex(next)
    setHeader({ title: ref.title, hasPdf: last?.request.mode === 'pdf' })
    read(last?.request ?? { mode: 'excerpt' })
  }
  const move = (delta: number) => jump(positions[(position + positions.length + delta) % positions.length])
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
  // A picker exposes titles beyond the current source. Scope changes must
  // also remove inactive destinations, without requesting those excerpts.
  useEffect(() => {
    if (turn.length < 2) return
    const bases = new Set(turn.map(item => item.source.baseId))
    const stop = Array.from(bases, base => api.watchSource(base, () => {
      for (const item of turn) if (item.source.baseId === base) {
        history.delete(item.source.fingerprint)
        for (const q of item.quotes) history.delete(sourceKey(q))
      }
      setHidden(previous => {
        const removed = new Set(previous)
        turn.forEach((item, i) => { if (item.source.baseId === base) removed.add(i) })
        return removed
      })
    }))
    return () => stop.forEach(unsubscribe => unsubscribe())
  }, [api, turn])
  useEffect(() => {
    const controller = new AbortController()
    const signal = controller.signal
    function unavailable(error: 'readerMissing' | 'readerStale') {
      history.delete(key)
      if (close.current?.closest('.kb-source-viewer')?.matches(':focus-within')) close.current.focus({ preventScroll: true })
      setHidden(previous => {
        const removed = new Set(previous)
        turn.forEach(({ source: other }, i) => {
          if (other.baseId === source.baseId && other.docId === source.docId && other.revision === source.revision) removed.add(i)
        })
        return removed
      })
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
  }, [api, source, request, turn])

  const choices = view?.window?.hasPdf ? pageChoices(source, view.window.passage) : []
  const hasScopes = quotes.length > 1 || quotes.some(q => q.focus && (q.focus.start !== source.start || q.focus.end !== source.end))
  const detail = !hidden.has(index) ? documents.labels.get(source.fingerprint) : undefined
  const title = (detail?.prefix ?? '') + (header.title || t('readerUntitled'))
  const markdown = !!view?.window && !header.hasPdf && /\.(?:md|markdown)$/i.test(header.title)
  const scopes = hasScopes && view?.error !== 'readerMissing' && view?.error !== 'readerStale'
  const nav = { documents, items: turn, index, hidden, jump, t }
  const reading = available && full && !!(view?.page || view?.window)
  const answer = (!docked || !!openFile) && !!links?.deref()?.reveal
  function toAnswer() {
    const reveal = links?.deref()?.reveal
    if (!docked || !reveal) back()
    reveal?.(source)
  }
  const returnLabel = t(answer ? 'readerToAnswer' : 'backToReply')
  return <section ref={viewer} className="kb-source-viewer" aria-label={t('readerTitle')} onKeyDown={e => {
    if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); if (reading) closeText(); else back() }
  }}>
    <style>{css + readingStyle}</style>
    {!docked && documents.groups.length > 1 && <ReaderTabs {...nav} panelId={panelId}/>}
    <header>
      <div className="kb-source-identity">
        <button ref={close} type="button" onClick={answer ? toAnswer : back} className="kb-source-icon kb-source-return"
          title={returnLabel} aria-label={returnLabel}><Glyph name="back"/></button>
        <div className="kb-source-pill kb-source-path" title={title}>
          <Glyph name="file"/><span className="kb-source-root">{t('readerTitle')}</span>
          <h3 dir="auto">{title}</h3>
          {positions.length > 1 && documents.groups.length > 1 && <ReaderMenu {...nav} title={title}/>}
        </div>
      </div>
      {positions.length > 1 && <div className="kb-source-pill kb-source-steps" role="group" aria-label={t('retrievedPassages')}>
        <button type="button" className="kb-source-icon" aria-label={t('readerEarlier')} title={t('readerEarlier')} onClick={() => move(-1)}>
          <Glyph name="previous"/>
        </button>
        <span aria-live="polite" aria-atomic="true">{t('readerSetPosition').replace('{n}', String(position + 1)).replace('{count}', String(positions.length))}</span>
        <span aria-hidden="true">{position + 1} / {positions.length}</span>
        <button type="button" className="kb-source-icon" aria-label={t('readerLater')} title={t('readerLater')} onClick={() => move(1)}>
          <Glyph name="next"/>
        </button>
      </div>}
      {!reading && (header.hasPdf || markdown || scopes || available) && <div className="kb-source-switches">
        {header.hasPdf && <div className="kb-source-pill kb-source-modes" role="group" aria-label={t('readerTitle')}>
          <button type="button" className="kb-source-excerpt" aria-pressed={request.mode === 'excerpt'}
            title={t('readerExcerpt')} aria-label={t('readerExcerpt')}
            onClick={() => { if (request.mode !== 'excerpt') read({ mode: 'excerpt' }) }}>
            <Glyph name="excerpt"/><span>{t('readerExcerpt')}</span>
          </button>
          <button ref={original} type="button" className="kb-source-original" aria-pressed={request.mode === 'pdf'}
            title={t('readerPdf')} aria-label={t('readerPdf')}
            onClick={() => { if (request.mode !== 'pdf') showPage() }}>
            <Glyph name="page"/><span>{t('readerPdf')}</span>
          </button>
        </div>}
        {markdown && <div className="kb-source-pill kb-source-modes" role="group" aria-label={t('readerTitle')}>
          <button type="button" aria-pressed={!raw} title={t('preview')} aria-label={t('preview')} onClick={() => setRaw(false)}>
            <Glyph name="page"/><span>{t('preview')}</span>
          </button>
          <button type="button" aria-pressed={raw} title={t('readerRaw')} aria-label={t('readerRaw')} onClick={() => setRaw(true)}>
            <Glyph name="code"/><span>{t('readerRaw')}</span>
          </button>
        </div>}
        {scopes && <div className="kb-source-pill kb-source-scopes" role="group" aria-label={t('readerScope')}>
          <button type="button" aria-pressed={!source.focus} onClick={() => chooseScope()}>{t('readerPassage')}</button>
          {quotes.map((quote, i) => <button type="button" key={sourceKey(quote)}
            aria-pressed={sourceKey(quote) === sourceKey(source)} onClick={() => chooseScope(quote)}>
            {quotes.length === 1 ? t('readerLiteral') : t('readerQuoteNumber').replace('{n}', String(i + 1))}
          </button>)}
        </div>}
        {available && !!(view?.page || view?.window) && <div className="kb-source-pill kb-reader-actions">
          <button type="button" className="kb-source-full" onClick={() => openText()}>{t('readerFull')}</button>
          <button type="button" className="kb-source-icon kb-find-toggle" onClick={() => openText(true)}
            title={t('readerFind') + ' (Ctrl+F)'} aria-label={t('readerFind')}>
            <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <circle cx="8.5" cy="8.5" r="6"/><path d="m13 13 4 4" strokeLinecap="round"/>
            </svg>
          </button>
        </div>}
      </div>}
    </header>
    {reading && <DocumentReader key={key} source={source} api={api} t={t} title={header.title} find={find}
      input={input} accepted={accepted} close={closeText} previous={request.mode === 'pdf' ? t('readerPdf') : t('readerExcerpt')}
      place={() => history.get(key)?.full} onInvalid={() => { closeText(); read({mode:'excerpt'}) }}/>}
    <div className="kb-source-body" key={key + '-' + request.mode} id={panelId} aria-busy={!view}
      style={reading ? {display:'none'} : undefined}
      onScrollCapture={event => {
        const el = event.target as HTMLElement
        const saved = history.get(key)
        if (!saved || !view) return
        if (el.classList.contains('kb-source-viewport')) saved.pdf = { x: el.scrollLeft, y: el.scrollTop }
        else if (el === event.currentTarget && view.window) saved[raw ? 'code' : 'preview'] = el.scrollTop
      }}>
      {!view && <p className="kb-source-state" role="status">{t('readerLoading')}</p>}
      {view?.error && <div className="kb-source-state kb-source-error" role="alert">
        <Glyph name="info"/>
        <p>{t(view.error)}</p>
        {!['readerMissing', 'readerLimit', 'readerStale'].includes(view.error)
          && <button type="button" onClick={() => {
            close.current?.focus({ preventScroll: true })
            read({ ...request })
          }}>{t('readerRetry')}</button>}
      </div>}
      {view?.window && <Excerpt view={view.window} t={t} open={showPage} literal={!!source.focus} part={detail?.part}
        locateAnswer={answer ? toAnswer : undefined}
        input={input} accepted={accepted} saved={raw ? place?.code : place?.preview}
        format={markdown ? (raw ? 'raw' : 'markdown') : 'plain'}/>}
      {choices.length > 0 && <details className="kb-source-find">
        <summary><Glyph name="next"/>{t('readerFindPart')}</summary>
        {choices.map(piece => <button type="button" key={piece.start} onClick={() => showPage(undefined, piece)}>
          <b>{piece.n}</b> <bdi>{piece.label}</bdi>
        </button>)}
      </details>}
      {view?.page && request.piece && <p className="kb-source-meta">{t('readerFindingPart').replace('{n}', String(request.piece.n))}</p>}
      {view?.page && <Page page={view.page} t={t} zoom={zoom} setZoom={setZoom} saved={place?.pdf}
        input={input} accepted={accepted} title={header.title}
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
