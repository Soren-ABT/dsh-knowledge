import type { Context } from '@deepseek-ai/cordis'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type JSX } from 'react'
import { isSourceReference, MAX_SOURCE_REFS, type SourceReference } from '../../knowledge/source-reference.js'
import type { KnowledgeApi } from './api.js'
import type { Translate } from './locales.js'
import { CompactReader, SourceReader, type TurnLinks, type ReaderInput } from './source-reader.js'
import { C, accentSoft } from './theme.js'
import { turnSources, literalMatches, readerDocuments, readerItems, sourceKey, type Call, type Background, type Closing } from './source-records.js'

type Data<T> = { subscribe(fn: () => void): () => void; getSnapshot(): readonly T[] }
interface Nodes {
  turnDataSource(turn: number, kind: 'tool-call'): Data<Call>
  turnDataSource(turn: number, kind: 'context'): Data<Background>
  turnDataSource(turn: number, kind: 'turn-tail'): Data<Closing>
}
interface TailProps {
  inputActions?: ReaderInput
  turn: { turn: number }
  useChat<T>(select: (snapshot: { nodes: Nodes }) => T): T
}
interface TabProps {
  inputActions?: ReaderInput
  useTabInfo(): { tab: {
    visible?: boolean
    navigation: { params?: { source?: SourceReference; serial?: number } }
    actions?: { close(): void }
  } }
}
interface Slots {
  inject(name: string, callback: () => void): void
  register(options: Record<string, unknown>, component: unknown): unknown
}
type Open = (source: SourceReference, button: HTMLButtonElement, links: WeakRef<TurnLinks>) => boolean
const TAB = 'knowledge-sources'

const tailCss = `
.kb-turn-sources { container:kb-source-tail / inline-size; width:100% }
.kb-quote-caption { display:flex; flex-wrap:wrap; gap:2px 8px; line-height:1.5 }
.kb-turn-sources > button { color:${C.text}; min-width:0; min-height:32px; outline-offset:2px; cursor:pointer; font:inherit }
.kb-turn-sources > button:focus-visible { outline:2px solid ${C.accent} }
.kb-turn-sources > .kb-source-open {
  padding:5px 9px; max-width:min(100%,260px); display:inline-flex; gap:6px; align-items:center;
  background:${C.surface}; border:1px solid ${C.border}; border-radius:7px;
}
.kb-turn-sources > .kb-source-open:hover { background:${C.surface2}; border-color:${C.borderStrong} }
.kb-turn-sources > .kb-source-open[aria-current=true] { background:${accentSoft}; border-color:${C.accent}; font-weight:600 }
.kb-turn-sources > .kb-source-open[aria-current=true] svg { color:${C.accent} }
.kb-turn-sources > .kb-quote-open { max-width:100%; width:100%; text-align:start; padding:7px 10px }
.kb-quote-open .kb-literal { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; flex:1; min-width:0; font-size:13px }
.kb-quote-open .kb-literal-doc { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:35%; color:${C.muted} }
@container kb-source-tail (max-width:480px) {
  .kb-turn-sources > .kb-quote-open {
    display:grid; grid-template-columns:15px minmax(0,1fr); gap:3px 7px; align-items:start; padding:8px 10px
  }
  .kb-quote-open svg { margin-top:2px }
  .kb-quote-open .kb-literal {
    display:-webkit-box; -webkit-box-orient:vertical; -webkit-line-clamp:2; white-space:normal; overflow-wrap:anywhere; line-height:1.45
  }
  .kb-quote-open .kb-literal-doc { grid-column:2; max-width:100%; font-size:12px; text-align:start }
}
@media (pointer:coarse), (max-width:600px) { .kb-turn-sources > button { min-height:44px } }
`

function origin(button: HTMLButtonElement) {
  const turn = button.closest<HTMLElement>('.kb-turn-sources')
  return { button: new WeakRef(button), turn: turn && new WeakRef(turn) }
}

function restore(from?: ReturnType<typeof origin>) {
  if (!from) return
  requestAnimationFrame(() => {
    const button = from.button.deref()
    const turn = from.turn?.deref()
    // A long list can have been collapsed while its dock was open.
    const target = button?.isConnected ? button : turn?.querySelector<HTMLButtonElement>('.kb-source-more')
      ?? turn?.querySelector<HTMLButtonElement>('.kb-source-open')
    if (!target?.isConnected || target.ownerDocument.activeElement?.closest('.kb-source-viewer,.kb-source-dialog[open]')) return
    target.focus({ preventScroll: true })
    target.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  })
}

function Book(): JSX.Element {
  return <svg viewBox="0 0 20 20" width="15" height="15" fill="none" stroke="currentColor"
    strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden style={{ flexShrink: 0 }}>
    <path d="M10 5c-2-1.7-5.6-2-8-1v12c2.4-1 6-.7 8 1 2-1.7 5.6-2 8-1V4c-2.4-1-6-.7-8 1Zm0 0v12"/>
  </svg>
}

interface Actions { open: Open; api: KnowledgeApi; t: Translate }

function Tail({ turn, useChat, open, api, t, inputActions }: TailProps & Actions): JSX.Element | null {
  const nodes = useChat(s => s.nodes)
  const tools = nodes.turnDataSource(turn.turn, 'tool-call')
  const context = nodes.turnDataSource(turn.turn, 'context')
  const calls = useSyncExternalStore(tools.subscribe, tools.getSnapshot, tools.getSnapshot)
  const injected = useSyncExternalStore(context.subscribe, context.getSnapshot, context.getSnapshot)
  const retrieved = useMemo(() => calls.length + injected.length ? turnSources(calls, injected) : [], [calls, injected])
  if (!retrieved.length) return null
  return <Controls tail={nodes.turnDataSource(turn.turn, 'turn-tail')} calls={calls} injected={injected}
    retrieved={retrieved} open={open} api={api} t={t} inputActions={inputActions}/>
}

// Turns with no sources never subscribe to answer text or allocate reader state.
// A late tool result or injected background can still mount these controls.
function Controls({ tail, calls, injected, retrieved, open, api, t, inputActions }: Actions & {
  inputActions?: ReaderInput
  tail: Data<Closing>; calls: readonly Call[]; injected: readonly Background[]; retrieved: SourceReference[]
}): JSX.Element {
  const settled = useSyncExternalStore(tail.subscribe, tail.getSnapshot, tail.getSnapshot)
  const quotes = useMemo(() => literalMatches(calls, injected, settled)
    .filter(q => retrieved.some(r => r.fingerprint === q.source.fingerprint)), [calls, injected, settled, retrieved])
  const [expanded, setExpanded] = useState(false)
  const [local, setLocal] = useState<{ source: SourceReference; from: ReturnType<typeof origin> }>()
  const [active, setActive] = useState<SourceReference>()
  const anchors = useRef(new Map<string, HTMLButtonElement>())
  const bind = (source: SourceReference) => (button: HTMLButtonElement | null) => {
    if (button) anchors.current.set(sourceKey(source), button)
    else anchors.current.delete(sourceKey(source))
  }
  const { labels } = useMemo(() => readerDocuments(retrieved, t), [retrieved, t])
  const refs = useMemo(() => retrieved.filter(item => !quotes.some(q =>
    q.source.fingerprint === item.fingerprint)), [retrieved, quotes])
  const turn = useMemo<TurnLinks>(() => ({
    items: readerItems(retrieved, quotes),
    quotes: quotes.map(q => q.source),
    reveal(source) {
      if (refs.findIndex(ref => ref.fingerprint === source.fingerprint) >= 3) setExpanded(true)
      requestAnimationFrame(() => {
        const button = anchors.current.get(sourceKey(source)) ?? anchors.current.get(source.fingerprint)
          ?? quotes.filter(q => q.source.fingerprint === source.fingerprint)
            .map(q => anchors.current.get(sourceKey(q.source))).find(Boolean)
        if (!button?.isConnected) return
        button.focus({preventScroll:true})
        button.scrollIntoView({ block: 'center', inline: 'nearest' })
        if (!window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
          button.animate?.([{ backgroundColor: 'rgba(249,193,48,.48)' }, { backgroundColor: 'transparent' }], 1100)
        }
      })
    },
    select(next) {
      setActive(next)
      if (next && refs.findIndex(ref => ref.fingerprint === next.fingerprint) >= 3) setExpanded(true)
    },
  }), [retrieved, quotes, refs])
  const links = useMemo(() => new WeakRef(turn), [turn])
  const show = (source: SourceReference, button: HTMLButtonElement) => {
    if (!open(source, button, links)) setLocal({ source, from: origin(button) })
  }
  const activeKey = active && sourceKey(active)
  const extra = refs.length - 3
  const caption = retrieved.length === MAX_SOURCE_REFS ? t('readerBound').replace('{n}', String(MAX_SOURCE_REFS)) : t('readerHint')
  return <section className="kb-turn-sources" aria-label={t('retrievedPassages')}
    style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', minWidth: 0, fontSize: 12, color: C.text }}>
    {quotes.length > 0 && <span className="kb-quote-caption">
      <strong>{t('readerLiteral')}</strong>
      <span style={{ color: C.muted }}>{t('readerLiteralHint')}</span>
    </span>}
    {quotes.map(({ text, source }) => {
      const { title, part } = labels.get(source.fingerprint)!
      const label = t('openPassage').replace('{n}', String(source.index + 1)).replace('{title}', () => title) + part + ' · ' + text
      return <button type="button" ref={bind(source)} className="kb-source-open kb-quote-open" key={sourceKey(source)}
        data-doc-id={source.docId} data-chunk-id={source.chunkId} title={label} aria-label={label}
        aria-current={activeKey === sourceKey(source) ? true : undefined}
        onClick={e => show(source, e.currentTarget)}>
        <Book/><bdi className="kb-literal">“{text}”</bdi><bdi className="kb-literal-doc">{title}</bdi>
      </button>
    })}
    {refs.length > 0 && <span style={{ color: C.muted, marginRight: 3 }} title={caption}>
      {t(quotes.length ? 'readerOthers' : 'retrievedPassages')}
    </span>}
    {(expanded ? refs : refs.slice(0, 3)).map(source => {
      const { title, detail, part } = labels.get(source.fingerprint)!
      const n = String(source.index + 1)
      const label = t('openPassage').replace('{n}', n).replace('{title}', () => title) + part
      return <button type="button" ref={bind(source)} key={source.fingerprint} className="kb-source-open"
        data-doc-id={source.docId} data-chunk-id={source.chunkId} title={label} aria-label={label}
        aria-current={active?.fingerprint === source.fingerprint ? true : undefined}
        onClick={e => show(source, e.currentTarget)}>
        <Book/>
        <bdi style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</bdi>
        {detail && <span aria-hidden style={{ flexShrink: 0, color: C.muted, fontVariantNumeric: 'tabular-nums' }}>{detail}</span>}
      </button>
    })}
    {extra > 0 && <button className="kb-source-more" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}
      style={{ background: 'transparent', color: C.text, cursor: 'pointer', border: 0, font: 'inherit', padding: 6, minHeight: 32 }}>
      {expanded ? t('fewerPassages') : t('morePassages').replace('{n}', String(extra))}
    </button>}
    {expanded && retrieved.length === MAX_SOURCE_REFS && <span style={{ color: C.muted }}>{caption}</span>}
    {local && <CompactReader api={api} t={t} source={local.source} links={links} input={inputActions}
      accepted={() => { setLocal(undefined); requestAnimationFrame(() => inputActions?.focus?.()) }}
      back={() => { setLocal(undefined); restore(local.from) }}/>}
  </section>
}

/** Native document tabs on desktop. Only the compact dialog owns its own tab strip. */
export function installTurnSources(ctx: Context, slots: Slots, api: KnowledgeApi, t: Translate): void {
  if (typeof document !== 'undefined') ctx.effect(() => {
    const style = document.createElement('style')
    style.textContent = tailCss
    document.head.append(style)
    return () => style.remove()
  }, 'knowledge: source controls')
  let dock: Open | undefined
  const open: Open = (ref, button, links) => {
    if (!dock || button.ownerDocument.documentElement.clientWidth < 900) return false
    try { return dock(ref, button, links) } catch { return false }
  }
  slots.inject('conversation.chat.turnTail', () => slots.register({ name: 'conversation.chat.turnTail', id: TAB },
    (props: TailProps) => <Tail {...props} api={api} t={t} open={open}/>))

  ctx.inject?.(['sidebarRight', 'sidebarRightTabs'], scope => {
    const { sidebarRight, sidebarRightTabs, slots: localSlots } = scope as unknown as {
      sidebarRight: {
        openTab(kind: string, options: { params: { source: SourceReference; serial: number } }): void
        openContent?(kind: string, content: { source: SourceReference; serial: number }, options: {key: string}): void
      }
      sidebarRightTabs: { register(options: unknown): () => void }
      slots: Slots
    }
    // Only the selected locator belongs to host navigation. Do not duplicate
    // a turn's metadata in the session or keep unmounted turns alive.
    const buttons = new Map<number, { from: ReturnType<typeof origin>; links: WeakRef<TurnLinks> }>()
    let serial = 0
    const nativeTabs = typeof sidebarRight.openContent === 'function'
    function present(source: SourceReference, entry: { from: ReturnType<typeof origin>; links: WeakRef<TurnLinks> }) {
      const n = ++serial
      buttons.set(n, entry)
      buttons.delete(n - 64)
      if (nativeTabs) sidebarRight.openContent!(TAB, {source, serial:n}, {key:source.baseId + '/' + source.docId})
      else sidebarRight.openTab(TAB, {params:{source, serial:n}})
    }
    scope.effect(() => sidebarRightTabs.register({ id: TAB, kind: TAB, title: () => t('readerTitle'), guide: [] }))
    if (nativeTabs) localSlots.inject('sidebar.right.pane.tab.title', () => localSlots.register(
      {name:'sidebar.right.pane.tab.title', key:TAB}, function SourceTitle({useTabInfo}: TabProps) {
        const {tab} = useTabInfo()
        const {source,serial:n} = tab.navigation.params ?? {}
        const [removed,setRemoved] = useState<SourceReference>()
        useEffect(() => {
          if (isSourceReference(source)) return api.watchSource(source.baseId, () => setRemoved(source))
        }, [source])
        if (!isSourceReference(source) || removed === source) return <>{t('readerTitle')}</>
        const items = n === undefined ? undefined : buttons.get(n)?.links.deref()?.items
        const label = items && readerDocuments(items,t).labels.get(source.fingerprint)
        return <bdi className="kb-native-filename" title={label?.title ?? source.title}>{label?.title ?? source.title}</bdi>
      }))
    localSlots.inject('sidebar.right.pane.tab', () => localSlots.register({ name: 'sidebar.right.pane.tab', key: TAB },
      function SourceTab({ useTabInfo, inputActions }: TabProps) {
        const { tab } = useTabInfo()
        const { source, serial: n } = tab.navigation.params ?? {}
        if (tab.visible === false || !isSourceReference(source)) return null
        const entry = n === undefined ? undefined : buttons.get(n)
        return <SourceReader key={n} api={api} t={t} source={source} links={entry?.links} input={inputActions}
          docked openFile={nativeTabs && entry ? next => present(next, entry) : undefined} back={() => {
          tab.actions?.close()
          if (n !== undefined) { restore(entry?.from); buttons.delete(n) }
        }}/>
      }))
    scope.effect(() => {
      dock = (source, button, links) => {
        present(source, { from: origin(button), links })
        return true
      }
      return () => { dock = undefined; buttons.clear() }
    })
  })
}
