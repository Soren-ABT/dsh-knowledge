import { type JSX, memo, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { avatarColor, formatSize, style } from './theme.js'
import type { Translate } from './locales.js'
import { IconBook, IconFolder, IconPlus, IconSearch, IconX } from './icons.js'
import type { BaseSummary } from './api.js'
import { PopoverMenu } from './popover.js'
import type { MenuEntry } from './popover.js'

export type BaseDialog =
  | { kind: 'createBase'; initialGroup?: string }
  | { kind: 'renameBase'; base: BaseSummary }
  | { kind: 'confirmDeleteBase'; base: BaseSummary }
  | { kind: 'createGroup'; forBaseId?: string }
  | { kind: 'renameGroup'; group: string }
  | { kind: 'confirmDeleteGroup'; group: string }

interface NavigatorProps {
  t: Translate
  bases: BaseSummary[]
  groups: string[]
  selectedBaseId: string | null
  busy: boolean
  canManage?: boolean
  navWidth: number
  paneRef: React.RefObject<HTMLElement | null>
  setDialog: (dialog: BaseDialog) => void
  selectBase: (id: string) => Promise<void>
  moveBase: (base: BaseSummary, group?: string) => Promise<void>
}

// Headers and bases share a fixed stride. Overscan by a block in each
// direction so a wheel or a Tab traversal can continue between renders.
const STRIDE = 38
const BLOCK = 12
type Line = { base: BaseSummary } | { group: string; count: number; collapsed: boolean }

// Keep the base filter and group collapse state local. Editing the search
// field does not disturb the current directory, live progress or preview.
export const BaseNavigator = memo(function BaseNavigator({
  t, bases, groups, selectedBaseId, busy, canManage = true, navWidth, paneRef, setDialog, selectBase, moveBase,
}: NavigatorProps): JSX.Element {
  const [filter, setFilter] = useState('')
  const [collapsed, setCollapsed] = useState<string[]>([])
  const [hiddenMatches, setHiddenMatches] = useState<string[]>([])
  const [block, setBlock] = useState(0)
  const [capacity, setCapacity] = useState(24)
  const scrollRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLInputElement>(null)
  const searchOrigin = useRef<{ top: number; id: string | null } | null>(null)
  const pendingFocus = useRef<number | null>(null)
  const term = filter.trim().toLowerCase()
  const hidden = term ? hiddenMatches : collapsed

  const sections = useMemo(() => {
    const map = new Map(['', ...groups].map(key => [key, [] as { base: BaseSummary; name: string }[]]))
    for (const base of bases) {
      const items = map.get(base.group ?? '') ?? map.get('')!
      items.push({ base, name: base.name.toLowerCase() })
    }
    return map
  }, [bases, groups])
  const lines = useMemo(() => {
    const result: Line[] = []
    const folded = new Set(hidden)
    for (const [group, members] of sections) {
      const items = term ? members.filter(item => item.name.includes(term)) : members
      if (!items.length && (term || !group)) continue
      const closed = groups.length > 0 && folded.has(group)
      if (groups.length) result.push({ group, count: items.length, collapsed: closed })
      if (!closed) for (const item of items) result.push(item)
    }
    return result
  }, [sections, groups, term, hidden])

  useLayoutEffect(() => {
    const pane = scrollRef.current!
    const measure = (): void => {
      if (pane.clientHeight) setCapacity(Math.ceil(pane.clientHeight / STRIDE))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(pane)
    return () => observer.disconnect()
  }, [])

  const changeFilter = (value: string): void => {
    if (!term && value.trim()) searchOrigin.current = { top: scrollRef.current?.scrollTop ?? 0, id: selectedBaseId }
    // A selected search result can belong to a previously folded group.
    // Reveal only that group before restoring the unfiltered scroll position.
    if (term && !value.trim() && collapsed.length && selectedBaseId && searchOrigin.current?.id !== selectedBaseId) {
      const group = bases.find(base => base.id === selectedBaseId)?.group ?? ''
      if (collapsed.includes(group)) setCollapsed(prev => prev.filter(name => name !== group))
    }
    setFilter(value)
    setHiddenMatches([])
    if (scrollRef.current) scrollRef.current.scrollTop = 0
    setBlock(0)
  }
  const toggleCollapse = (name: string): void => {
    const update = term ? setHiddenMatches : setCollapsed
    update(prev => prev.includes(name) ? prev.filter(key => key !== name) : [...prev, name])
  }
  const anchor = Math.min(block * BLOCK, Math.max(0, lines.length - capacity))
  const start = Math.max(0, anchor - BLOCK)
  const end = anchor + capacity + BLOCK * 2

  // Restore only after the unfiltered scroll height has been committed.
  useLayoutEffect(() => {
    const origin = searchOrigin.current
    const pane = scrollRef.current
    if (!origin || term || !pane) return
    searchOrigin.current = null
    const chosen = origin.id !== selectedBaseId
      ? lines.findIndex(line => 'base' in line && line.base.id === selectedBaseId)
      : -1
    pane.scrollTop = chosen < 0 ? origin.top : Math.max(0, chosen * STRIDE - pane.clientHeight / 2)
    setBlock(Math.floor(pane.scrollTop / (STRIDE * BLOCK)))
  }, [term, lines, selectedBaseId])

  const focusLine = (index: number): void => {
    const pane = scrollRef.current
    if (!pane || index < 0 || index >= lines.length) return
    const top = index * STRIDE
    if (top < pane.scrollTop) pane.scrollTop = top
    else if (top + STRIDE > pane.scrollTop + pane.clientHeight) pane.scrollTop = top + STRIDE - pane.clientHeight
    const button = pane.querySelector<HTMLButtonElement>(`[aria-posinset="${index + 1}"] > button`)
    if (button) button.focus({ preventScroll: true })
    else pendingFocus.current = index
    setBlock(Math.floor(pane.scrollTop / (STRIDE * BLOCK)))
  }
  useLayoutEffect(() => {
    const index = pendingFocus.current
    if (index === null) return
    pendingFocus.current = null
    scrollRef.current?.querySelector<HTMLButtonElement>(`[aria-posinset="${index + 1}"] > button`)?.focus({ preventScroll: true })
  }, [block])

  const baseRowMenu = (base: BaseSummary): MenuEntry[] => [
    { key: 'rename', label: t('rename'), onSelect: () => setDialog({ kind: 'renameBase', base }) },
    {
      key: 'move',
      label: t('moveToGroup'),
      children: [
        { key: 'ungrouped', label: t('ungrouped'), onSelect: () => void moveBase(base) },
        ...groups.map(group => ({ key: group, label: group, onSelect: () => void moveBase(base, group) })),
      ],
    },
    { key: 'create-group', label: t('newGroup'), onSelect: () => setDialog({ kind: 'createGroup', forBaseId: base.id }) },
    { key: 'sep' },
    { key: 'delete', label: t('delete'), danger: true, onSelect: () => setDialog({ kind: 'confirmDeleteBase', base }) },
  ]

  const groupRowMenu = (group: string): MenuEntry[] => [
    { key: 'rename', label: t('rename'), onSelect: () => setDialog({ kind: 'renameGroup', group }) },
    { key: 'create-base', label: t('newBase'), onSelect: () => setDialog({ kind: 'createBase', initialGroup: group }) },
    { key: 'sep' },
    { key: 'delete', label: t('delete'), danger: true, onSelect: () => setDialog({ kind: 'confirmDeleteGroup', group }) },
  ]

  const actions = (name: string, entries: () => MenuEntry[]): JSX.Element => (
    <PopoverMenu align="end" entries={entries} trigger={expanded => (
      <button type="button" className="kb-iconbtn kb-more" aria-expanded={expanded}
        aria-label={`${t('rowActions')} · ${name}`} title={t('rowActions')} />
    )} />
  )

  return (
    <aside ref={paneRef} style={{ ...style.sidebar, width: navWidth }} className="kb-base-list">
      <div className="kb-filter kb-base-search">
        <IconSearch size={15} />
        <input ref={inputRef} type="search" aria-label={t('searchBases')} placeholder={t('searchBases')}
          value={filter} onChange={event => changeFilter(event.currentTarget.value)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return
            if (event.key === 'ArrowDown' && lines.length) {
              event.preventDefault()
              focusLine(0)
              return
            }
            if (!filter || event.key !== 'Escape') return
            event.preventDefault()
            event.stopPropagation()
            changeFilter('')
          }} />
        {filter && <button type="button" className="kb-row" aria-label={t('clearBaseFilter')}
          onClick={() => { changeFilter(''); inputRef.current?.focus() }}><IconX size={12} /></button>}
      </div>
      {canManage && (
        <div className="kb-base-actions">
          <button type="button" className="kb-row" onClick={() => setDialog({ kind: 'createBase' })} disabled={busy}>
            <IconPlus size={15} />{t('newBase')}
          </button>
          <button type="button" className="kb-row" onClick={() => setDialog({ kind: 'createGroup' })} disabled={busy}>
            <IconFolder size={14} />{t('newGroup')}
          </button>
        </div>
      )}
      <div ref={scrollRef} className="kb-scroll kb-library-scroll"
        onKeyDown={event => {
          const target = event.target as HTMLElement
          if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey ||
              !target.matches('.kb-open-base, .kb-group-toggle')) return
          const index = Number(target.parentElement?.getAttribute('aria-posinset')) - 1
          switch (event.key) {
            case 'Home': focusLine(0); break
            case 'End': focusLine(lines.length - 1); break
            case 'ArrowDown': focusLine(index + 1); break
            case 'ArrowUp': if (index === 0) inputRef.current?.focus(); else focusLine(index - 1); break
            default: return
          }
          event.preventDefault()
        }}
        onScroll={event => {
          const next = Math.floor(event.currentTarget.scrollTop / (STRIDE * BLOCK))
          if (next !== block) setBlock(next)
        }}>
        {lines.length === 0 ? (
          <div style={style.empty}>{t(bases.length > 0 ? 'noMatchingBases' : 'noBases')}</div>
        ) : (
          <div role="list" style={{ position: 'relative', height: lines.length * STRIDE }}>
            {lines.slice(start, end).map((entry, offset) => {
              const index = start + offset
              const position = { top: index * STRIDE, height: STRIDE - 2 }
              if ('group' in entry) {
                const { group, count, collapsed: closed } = entry
                return (
                  <div key={'group:' + group} role="listitem" aria-posinset={index + 1} aria-setsize={lines.length}
                    className="kb-nav-line kb-section" style={position}>
                    <button type="button" className="kb-row kb-group-toggle" aria-expanded={!closed} onClick={() => toggleCollapse(group)}>
                      <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
                        <path d="m3 4.5 3 3 3-3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
                      </svg>
                      <span className="kb-nav-name">{group || t('ungrouped')}</span>
                      <span className="kb-nav-count">{count.toLocaleString()}</span>
                    </button>
                    {canManage && group && actions(group, () => groupRowMenu(group))}
                  </div>
                )
              }
              const { base } = entry
              const selected = base.id === selectedBaseId
              const count = base.documentCount.toLocaleString()
              const meta = `${count}${t('docCount')} · ${formatSize(base.charCount)}`
              return (
                <div key={'base:' + base.id} role="listitem" aria-posinset={index + 1} aria-setsize={lines.length}
                  className="kb-nav-line kb-row kb-card" data-active={selected || undefined} style={position}
                  onClick={() => void selectBase(base.id)}>
                  <button type="button" className="kb-open-base" aria-current={selected} title={base.name}
                    aria-label={base.name} aria-description={meta}>
                    <IconBook size={16} color={avatarColor(base.name)} />
                    <span className="kb-nav-name">{base.name}</span>
                    <span className="kb-nav-count" title={meta}>{count}</span>
                  </button>
                  {canManage && actions(base.name, () => baseRowMenu(base))}
                </div>
              )
            })}
          </div>
        )}
      </div>
    </aside>
  )
})
