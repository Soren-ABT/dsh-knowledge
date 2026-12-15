import { useLayoutEffect, useRef } from 'react'
import type { Translate } from './locales.js'
import { C, style } from './theme.js'

export const PAGE_SIZE = 100

export function lastPage(count: number): number {
  return Math.max(0, Math.ceil(count / PAGE_SIZE) - 1)
}

export function PageControls({ count, page, onPage, t }: {
  count: number
  page: number
  onPage: (page: number) => void
  t: Translate
}): JSX.Element | null {
  const inputRef = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (inputRef.current !== null) inputRef.current.value = String(page + 1)
  }, [page])
  if (count <= PAGE_SIZE) return null
  const last = lastPage(count)
  const button = (to: number, label: string, glyph: string) => (
    <button type="button" className="kb-row" style={{ ...style.button, padding: '3px 7px', minWidth: 28 }}
      title={label} aria-label={label} disabled={page === to} onClick={() => onPage(to)}>{glyph}</button>
  )
  return (
    <nav aria-label={t('pageNavigation')} style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: 4, color: C.muted, fontSize: 12 }}>
      <span aria-live="polite" aria-atomic="true" style={{ fontVariantNumeric: 'tabular-nums', marginRight: 4 }}>
        {page * PAGE_SIZE + 1}–{Math.min(count, (page + 1) * PAGE_SIZE)} / {count}
      </span>
      {button(0, t('pageFirst'), '«')}
      {button(Math.max(0, page - 1), t('pagePrevious'), '‹')}
      <form style={{ display: 'flex', alignItems: 'center', gap: 4 }} onSubmit={event => {
        event.preventDefault()
        const input = event.currentTarget.elements.namedItem('page') as HTMLInputElement
        const value = input.valueAsNumber
        if (input.validity.valid && Number.isInteger(value) && value > 0 && value <= last + 1 && value !== page + 1) onPage(value - 1)
      }}>
        <input ref={inputRef} type="number" name="page" min={1} max={last + 1} required aria-label={t('pageJump')} title={t('pageJump')}
          style={{ ...style.input, padding: '3px 4px', width: 58, fontSize: 12, textAlign: 'center' }}
          defaultValue={page + 1} onBlur={event => { event.currentTarget.value = String(page + 1) }} />
        <span style={{ marginRight: 2 }}>/ {last + 1}</span>
      </form>
      {button(Math.min(last, page + 1), t('pageNext'), '›')}
      {button(last, t('pageLast'), '»')}
    </nav>
  )
}
