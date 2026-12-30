import { type JSX, memo, useEffect, useMemo, useRef, useState } from 'react'
import { nextBaseScope } from './base-scope.js'
import type { BaseSummary } from './api.js'
import { C } from './theme.js'
import type { Translate } from './locales.js'
import { listenForEscape } from './panel-escape.js'

/** Master on/off switch plus per-base scope, mirroring Cherry's composer KB toggle. */
export const KnowledgeToggle = memo(function KnowledgeToggle(props: {
  enabled: boolean
  enabledBaseIds: string[] | null
  bases: BaseSummary[]
  t: Translate
  onChange: (next: { enabled: boolean; enabledBaseIds: string[] | null }) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const scopeRef = useRef<HTMLDivElement>(null)
  const allRef = useRef<HTMLInputElement>(null)

  const ids = props.enabledBaseIds
  // `[]`/absent = every base; `null` = explicitly none; a non-empty array = allow-list.
  const dynamicAll = ids !== null && ids.length === 0
  const selected = useMemo(() => new Set(ids), [ids])
  const selectedCount = useMemo(() => dynamicAll ? props.bases.length
    : props.bases.reduce((count, base) => count + Number(selected.has(base.id)), 0), [dynamicAll, props.bases, selected])
  const allChecked = dynamicAll || (selectedCount > 0 && selectedCount === props.bases.length)
  const noneChecked = selectedCount === 0 && !dynamicAll
  const someChecked = selectedCount > 0 && !allChecked

  useEffect(() => listenForEscape(scopeRef.current, () => setOpen(false)), [open])
  useEffect(() => {
    if (allRef.current) allRef.current.indeterminate = someChecked
  }, [someChecked, open])
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (ref.current !== null && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const toggleBase = (id: string): void => {
    props.onChange({ enabled: props.enabled, enabledBaseIds: nextBaseScope(ids, props.bases.map(b => b.id), id) })
  }

  // All -> none; none/some -> all.
  const toggleAll = (): void => {
    props.onChange({ enabled: props.enabled, enabledBaseIds: allChecked ? null : [] })
  }

  const baseChecked = (id: string): boolean => allChecked || selected.has(id)

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <button
        className="kb-row"
        onClick={() => { setOpen(false); props.onChange({ enabled: !props.enabled, enabledBaseIds: ids }) }}
        aria-pressed={props.enabled}
        title={props.enabled ? props.t('kbOff') : props.t('kbOn')}
        style={{
          display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 12, fontWeight: 600,
          color: props.enabled ? C.success : C.muted,
          border: `1px solid ${props.enabled ? C.success : C.border}`, borderRadius: 999,
          padding: '3px 10px', background: props.enabled ? 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #30a46c) 12%, transparent)' : 'transparent',
          cursor: 'pointer',
        }}
      >
        <span style={{ width: 8, height: 8, borderRadius: 999, background: props.enabled ? C.success : C.muted }} />
        {props.t('kbInvocation')} {props.enabled ? props.t('kbOn') : props.t('kbOff')}
      </button>
      {props.enabled && (
        <button
          className="kb-row"
          aria-expanded={open}
          onClick={() => setOpen(v => !v)}
          style={{
            fontSize: 11, color: C.muted, border: `1px solid ${C.border}`, borderRadius: 999,
            padding: '3px 8px', background: 'transparent', cursor: 'pointer', whiteSpace: 'nowrap',
          }}
        >
          {dynamicAll ? props.t('kbAll') : noneChecked ? props.t('kbNone') : props.t('kbSelectedCount').replace('{count}', String(selectedCount))} ▾
        </button>
      )}
      {props.enabled && open && (
        <div ref={scopeRef} data-kb-popup="" style={{
          position: 'absolute', top: 'calc(100% + 6px)', right: 0, zIndex: 300, minWidth: 220, maxHeight: 280,
          overflowY: 'auto', background: C.overlay, border: `1px solid ${C.border}`, borderRadius: 10,
          boxShadow: '0 10px 32px rgba(0,0,0,0.18)', padding: 6,
        }}>
          <div style={{ fontSize: 11, color: C.muted, padding: '4px 8px' }}>{props.t('kbScopeHint')}</div>
          <label className="kb-row" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 7, cursor: 'pointer', fontSize: 13 }}>
            <input ref={allRef} type="checkbox" checked={allChecked} onChange={toggleAll} />
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{props.t('kbAll')}</span>
          </label>
          {props.bases.map(base => (
            <label key={base.id} className="kb-row" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 7, cursor: 'pointer', fontSize: 13 }}>
              <input type="checkbox" checked={baseChecked(base.id)} onChange={() => toggleBase(base.id)} />
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{base.name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
})
