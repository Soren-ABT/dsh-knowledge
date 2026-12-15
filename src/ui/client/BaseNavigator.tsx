import { memo, useMemo, useState } from 'react'
import { C, avatarColor, formatSize, style } from './theme.js'
import type { Translate } from './locales.js'
import { IconMore, IconPlus } from './icons.js'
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
  navWidth: number
  setDialog: (dialog: BaseDialog) => void
  selectBase: (id: string) => Promise<void>
  moveBase: (base: BaseSummary, group?: string) => Promise<void>
}

// Keep the base filter and group collapse state local. Editing the search
// field does not disturb the current directory, live progress or preview.
export const BaseNavigator = memo(function BaseNavigator({
  t, bases, groups, selectedBaseId, busy, navWidth, setDialog, selectBase, moveBase,
}: NavigatorProps): JSX.Element {
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const filterText = filter.trim().toLowerCase()
  const hasGroups = groups.length > 0
  const { filteredBases, sectionKeys, basesBySection } = useMemo(() => {
    const filteredBases = !filterText ? bases : bases.filter(base => base.name.toLowerCase().includes(filterText))
    const sectionKeys = hasGroups || filterText ? ['', ...groups] : []
    const basesBySection = new Map(sectionKeys.map(key => [key, [] as BaseSummary[]]))
    if (sectionKeys.length) {
      for (const base of filteredBases) {
        // A stale group belongs in the ungrouped section until the next sync.
        const items = basesBySection.get(base.group ?? '') ?? basesBySection.get('')!
        items.push(base)
      }
    }
    return { filteredBases, sectionKeys, basesBySection }
  }, [bases, groups, hasGroups, filterText])

  const toggleCollapse = (key: string): void => {
    setCollapsedGroups(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
  }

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

  const renderBaseRow = (base: BaseSummary): JSX.Element => (
    <div
      key={base.id}
      className="kb-row kb-card"
      style={{ ...style.baseCard, ...(base.id === selectedBaseId ? style.baseCardActive : {}) }}
      onClick={() => void selectBase(base.id)}
    >
      <button type="button" className="kb-open-base" aria-current={base.id === selectedBaseId} title={base.name}>
        <span style={{ ...style.baseAvatar, background: avatarColor(base.name) }}>
          {base.name.trim().charAt(0).toUpperCase() || '?'}
        </span>
        <span style={{ minWidth: 0, flex: 1 }}>
          <span style={{ ...style.baseName, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {base.name}
          </span>
          <span style={style.baseMeta}>
            {base.documentCount}{t('docCount')} · {formatSize(base.charCount)}
          </span>
        </span>
      </button>
      <PopoverMenu
        align="end"
        trigger={<button type="button" aria-label={`${t('rowActions')} · ${base.name}`} className="kb-iconbtn" style={style.iconOnlyButton}><IconMore /></button>}
        entries={() => baseRowMenu(base)}
      />
    </div>
  )

  return (
    <aside style={{ ...style.sidebar, width: navWidth }} className="kb-scroll kb-base-list">
      <input
        style={style.input} aria-label={t('searchBases')}
        placeholder={t('searchBases')}
        value={filter}
        onChange={(e) => setFilter(e.target.value)}
      />
      <button style={style.newBaseButton} onClick={() => setDialog({ kind: 'createBase' })} disabled={busy}>
        <IconPlus />{t('newBase')}
      </button>
      <button style={style.newBaseButton} onClick={() => setDialog({ kind: 'createGroup' })} disabled={busy}>
        <IconPlus />{t('newGroup')}
      </button>
      {filteredBases.length === 0 && (!hasGroups || filterText !== '')
        ? <div style={style.empty}>{t(bases.length > 0 ? 'noMatchingBases' : 'noBases')}</div>
        : !hasGroups && filterText === ''
          ? filteredBases.map(renderBaseRow)
          : sectionKeys.map(key => {
              const items = basesBySection.get(key) ?? []
              if (filterText !== '' && items.length === 0) return null
              const collapsed = collapsedGroups.includes(key)
              const isGroup = key !== ''
              return (
                <div key={key} style={{ marginBottom: 2 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 2, padding: '2px 6px' }}>
                    <button
                      style={{
                        display: 'flex', alignItems: 'center', gap: 6, flex: 1, minWidth: 0,
                        border: 'none', background: 'transparent', padding: '4px 6px', cursor: 'pointer',
                        fontSize: 11, fontWeight: 700, color: C.muted, textAlign: 'left',
                        letterSpacing: 0.4, textTransform: 'uppercase',
                      }}
                      aria-expanded={!collapsed}
                      onClick={() => toggleCollapse(key)}
                    >
                      <span style={{ fontSize: 9 }}>{collapsed ? '▸' : '▾'}</span>
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                        {isGroup ? key : t('ungrouped')}
                      </span>
                      <span style={{ fontSize: 10, fontWeight: 600, opacity: 0.75 }}>{items.length}</span>
                    </button>
                    {isGroup && (
                      <PopoverMenu
                        align="end"
                        trigger={<button aria-label={`${t('rowActions')} · ${key}`} type="button" className="kb-iconbtn" style={{ ...style.iconOnlyButton, width: 22, height: 22 }}><IconMore /></button>}
                        entries={() => groupRowMenu(key)}
                      />
                    )}
                  </div>
                  {!collapsed && <div>{items.map(renderBaseRow)}</div>}
                </div>
              )
            })}
    </aside>
  )
})
