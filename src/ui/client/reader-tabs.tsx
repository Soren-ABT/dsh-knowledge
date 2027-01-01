import { useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { createPortal } from 'react-dom'
import type { Translate } from './locales.js'
import type { SourceReference } from '../../knowledge/source-reference.js'
import type { readerDocuments } from './source-records.js'

type Documents = ReturnType<typeof readerDocuments>
type Group = Documents['groups'][number]

interface Nav {
  documents: Documents
  items: readonly {source: SourceReference}[]
  hidden: ReadonlySet<number>
  t: Translate
  index: number
  jump(i: number): void
}

function visible({documents, hidden}: Nav) {
  return documents.groups.map(group => ({
    ...group, positions: group.positions.filter(n => !hidden.has(n)),
  })).filter(group => group.positions.length)
}

function move(event: KeyboardEvent, selector: string) {
  const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>(selector)]
  const current = buttons.indexOf(event.target as HTMLButtonElement)
  if (current < 0) return
  const delta = ['ArrowDown','ArrowRight'].includes(event.key) ? 1 : ['ArrowUp','ArrowLeft'].includes(event.key) ? -1 : 0
  const i = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
    delta ? (current + buttons.length + delta) % buttons.length : -1
  if (i < 0) return
  event.preventDefault()
  buttons[i].focus()
  return buttons[i]
}

export function ReaderTabs(props: Nav & { panelId: string }) {
  const { index, jump, t, panelId } = props
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set())
  const recent = useRef(new Map<string, number>())
  const list = useRef<HTMLDivElement>(null)
  const key = (group: Group) => {
    const ref = props.items[group.positions[0]].source
    return ref.baseId + '/' + ref.docId
  }
  const groups = visible(props)
  const current = groups.find(g => g.positions.includes(index))
  const active = current && key(current)
  const tabs = groups.filter(g => !closed.has(key(g)) || key(g) === active)
  useLayoutEffect(() => {
    if (active === undefined) return
    recent.current.set(active, index)
    setClosed(prev => {
      if (!prev.has(active)) return prev
      const next = new Set(prev)
      next.delete(active)
      return next
    })
    const el = list.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')
    if (el && list.current) {
      const strip = list.current.getBoundingClientRect(), item = el.parentElement!.getBoundingClientRect()
      if (item.left < strip.left) list.current.scrollLeft += item.left - strip.left
      else if (item.right > strip.right) list.current.scrollLeft += item.right - strip.right
    }
  }, [index, active])
  if (groups.length < 2 || !current) return null
  const open = (group: Group) => {
    const last = recent.current.get(key(group))
    jump(last !== undefined && group.positions.includes(last) ? last : group.positions[0])
  }
  const close = (group: Group, n: number) => {
    if (tabs.length < 2) return
    const id = key(group)
    if (id === active) open(tabs[n + 1] ?? tabs[n - 1])
    setClosed(prev => new Set(prev).add(id))
    requestAnimationFrame(() => list.current?.querySelector<HTMLButtonElement>('[aria-selected=true]')?.focus())
  }
  return <div ref={list} role="tablist" aria-label={t('readerTabs')} className="kb-reader-tabs"
    onKeyDown={e => { move(e, '[role=tab]')?.click() }}>
    {tabs.map((group,n) => <div className="kb-reader-tab" key={key(group)} data-current={group===current}>
      <button role="tab" type="button" aria-selected={group===current} aria-controls={panelId}
        tabIndex={group===current ? 0 : -1} onClick={() => open(group)} title={group.title}
        onKeyDown={e => { if (e.key === 'Delete') { e.preventDefault(); close(group, n) } }}>
        <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.25" aria-hidden="true">
          <path d="M9 1.5H3v13h10v-9L9 1.5ZM9 2v4h4" strokeLinejoin="round"/>
        </svg><bdi>{group.title}</bdi>
      </button>
      {tabs.length > 1 && <button type="button" className="kb-reader-close" onClick={() => close(group,n)}
        aria-label={t('readerCloseTab').replace('{title}',()=>group.title)}>
        <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
          <path d="M4 4l8 8m0-8-8 8" strokeLinecap="round"/>
        </svg>
      </button>}
    </div>)}
  </div>
}

export function ReaderMenu(props: Nav & {title: string}) {
  const {title,t,index,items,jump,documents} = props
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const menu = useRef<HTMLDivElement>(null)
  const [at,setAt] = useState<{left:number;top:number}>()
  const groups = visible(props)
  const show = () => {
    const button = trigger.current!
    const viewer = button.closest('.kb-source-viewer')!.getBoundingClientRect()
    const bounds = button.closest('.kb-source-path')!.getBoundingClientRect()
    setAt({left:Math.max(6, Math.min(bounds.left-viewer.left,viewer.width-312)),top:bounds.bottom-viewer.top+5})
  }
  const dismiss = () => { setAt(undefined); trigger.current?.focus({preventScroll:true}) }
  useLayoutEffect(() => {
    if (!at || !menu.current) return
    const el = menu.current
    const outside = (e: Event) => {
      if (!el.contains(e.target as Node) && !trigger.current?.contains(e.target as Node)) setAt(undefined)
    }
    const doc = el.ownerDocument
    doc.addEventListener('pointerdown', outside, true)
    doc.addEventListener('focusin', outside)
    const item = el.querySelector<HTMLButtonElement>('[aria-checked=true]') ?? el.querySelector('button')
    item?.focus()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(() => {
      if (trigger.current) {
        const pane = trigger.current.closest('.kb-source-viewer')!.getBoundingClientRect()
        const path = trigger.current.closest('.kb-source-path')!.getBoundingClientRect()
        const left = Math.max(6, Math.min(path.left - pane.left, pane.width - 312))
        if (Math.abs(path.bottom - pane.top + 5 - at.top) > 1 || Math.abs(left - at.left) > 1) setAt(undefined)
      }
    }) : undefined
    observer?.observe(el.closest('.kb-source-viewer')!)
    return () => {
      observer?.disconnect()
      doc.removeEventListener('pointerdown', outside, true)
      doc.removeEventListener('focusin', outside)
    }
  },[at])
  return <>
    <button ref={trigger} className="kb-source-jump" type="button" title={t('readerJump')+' · '+title}
      aria-label={t('readerJump')+' · '+title} aria-haspopup="menu" aria-controls={at ? id : undefined} aria-expanded={!!at}
      onClick={() => at ? dismiss() : show()} onKeyDown={event => {
        if (event.key==='ArrowDown' || event.key==='ArrowUp') { event.preventDefault(); show() }
      }}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" aria-hidden="true">
        <path d="m4 6 4 4 4-4" strokeLinecap="round" strokeLinejoin="round"/>
      </svg>
    </button>
    {at && createPortal(<div ref={menu} className="kb-reader-menu" id={id} role="menu" aria-label={t('readerJump')}
      style={{...at, maxHeight:'min(360px, calc(100% - '+(at.top+8)+'px))'}}
      onKeyDown={e=>{
        if(e.key==='Escape') { e.preventDefault(); e.stopPropagation(); dismiss() }
        else move(e,'[role=menuitemradio]')
      }}>
      {groups.map(group => <div role="group" aria-label={group.title} key={group.positions[0]}>
        <div className="kb-reader-group" dir="auto">{group.title}</div>
        {group.positions.map(i => {
          const ref = items[i].source
          const label = documents.labels.get(ref.fingerprint)!
          const detail = t('readerChunk').replace('{n}',String(ref.index+1)) + label.part + ' · ' +
            t(ref.focus ? 'readerLiteral' : 'readerPassage')
          return <button key={i} type="button" role="menuitemradio" aria-label={label.title+' · '+detail}
            aria-checked={i===index} tabIndex={-1} data-position={i} onClick={()=>{ dismiss(); jump(i) }}>
            <span>{detail}</span>
            {i===index && <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true">
              <path d="m3 8 3 3 7-7" strokeLinecap="round" strokeLinejoin="round"/>
            </svg>}
          </button>
        })}
      </div>)}
    </div>, trigger.current!.closest('.kb-source-viewer')!)}
  </>
}
