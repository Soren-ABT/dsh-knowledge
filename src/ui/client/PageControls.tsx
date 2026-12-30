import { type JSX, useLayoutEffect, useRef } from 'react'
import type { Translate } from './locales.js'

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
  const range = `${page * PAGE_SIZE + 1}–${Math.min(count, (page + 1) * PAGE_SIZE)} / ${count}`
  const button = (to: number, label: string, forward: boolean, edge = false) => (
    <button type="button" className="kb-row" title={label} aria-label={label} disabled={page === to} onClick={() => onPage(to)}>
      <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <g transform={forward ? 'translate(16 0) scale(-1 1)' : undefined}>
          <path d={edge ? 'M11 4 7 8l4 4M4 4v8' : 'M10 4 6 8l4 4'} />
        </g>
      </svg>
    </button>
  )
  return (
    <nav aria-label={t('pageNavigation')} className="kb-pagination" title={range}>
      <span className="kb-page-range" aria-live="polite" aria-atomic="true">{range}</span>
      {button(0, t('pageFirst'), false, true)}
      {button(Math.max(0, page - 1), t('pagePrevious'), false)}
      <form onSubmit={event => {
        event.preventDefault()
        const input = event.currentTarget.elements.namedItem('page') as HTMLInputElement
        const value = input.valueAsNumber
        if (input.validity.valid && Number.isInteger(value) && value > 0 && value <= last + 1 && value !== page + 1) onPage(value - 1)
      }}>
        <input ref={inputRef} type="number" inputMode="numeric" name="page" min={1} max={last + 1} required
          aria-label={t('pageJump')} title={t('pageJump')} style={{ width: `${Math.max(4, String(last + 1).length) + 1}ch` }}
          defaultValue={page + 1} onFocus={event => event.currentTarget.select()}
          onBlur={event => { event.currentTarget.value = String(page + 1) }} />
        <span>/</span><span>{last + 1}</span>
      </form>
      {button(Math.min(last, page + 1), t('pageNext'), true)}
      {button(last, t('pageLast'), true, true)}
    </nav>
  )
}
