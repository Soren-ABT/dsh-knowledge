import { useLayoutEffect, useRef } from 'react'
import type { JSX, PointerEvent, RefObject } from 'react'
import { C } from './theme.js'

interface Drag {
  pointerId: number
  origin: number
  width: number
  frame?: number
}

/** Only the resized pane participates in a drag. Commit once to React on
 * release so the document list and forms don't reconcile for every pixel. */
export function ResizeHandle({ pane, edge, width, min, max, label, onChange }: {
  pane: RefObject<HTMLElement | null>
  edge: 'left' | 'right'
  width: number
  min: number
  max: number
  label: string
  onChange: (width: number) => void
}): JSX.Element {
  const handle = useRef<HTMLDivElement>(null)
  const drag = useRef<Drag | null>(null)
  const direction = edge === 'left' ? -1 : 1
  const clamp = (value: number) => Math.round(Math.max(min, Math.min(max, value)))
  const preview = (value: number) => {
    if (pane.current) pane.current.style.width = value + 'px'
    handle.current?.setAttribute('aria-valuenow', String(value))
  }
  const finish = (event: PointerEvent, cancel = false) => {
    const active = drag.current
    if (!active || event.pointerId !== active.pointerId) return
    drag.current = null
    if (active.frame !== undefined) cancelAnimationFrame(active.frame)
    const next = cancel ? width : clamp(width + direction * (event.clientX - active.origin))
    preview(next)
    if (next !== width) onChange(next)
  }
  useLayoutEffect(() => {
    const blur = () => {
      const active = drag.current
      if (!active) return
      drag.current = null
      if (active.frame !== undefined) cancelAnimationFrame(active.frame)
      if (handle.current?.hasPointerCapture(active.pointerId)) handle.current.releasePointerCapture(active.pointerId)
      preview(active.width)
      onChange(active.width)
    }
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('blur', blur)
      if (drag.current?.frame !== undefined) cancelAnimationFrame(drag.current.frame)
      drag.current = null
    }
  }, [onChange, pane])

  return <div
    ref={handle} className="kb-sash" role="separator" aria-orientation="vertical" tabIndex={0}
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} aria-label={label} title={label}
    style={{ width: 8, cursor: 'col-resize', flexShrink: 0, touchAction: 'none', borderRight: `1px solid ${C.border}` }}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary || drag.current) return
      event.currentTarget.setPointerCapture(event.pointerId)
      drag.current = { pointerId: event.pointerId, origin: event.clientX, width }
    }}
    onPointerMove={event => {
      const active = drag.current
      if (!active || event.pointerId !== active.pointerId) return
      const next = clamp(width + direction * (event.clientX - active.origin))
      if (next === active.width) return
      active.width = next
      active.frame ??= requestAnimationFrame(() => {
        active.frame = undefined
        preview(active.width)
      })
    }}
    onPointerUp={event => finish(event)}
    onPointerCancel={event => finish(event, true)}
    onLostPointerCapture={event => finish(event, true)}
    onKeyDown={event => {
      if (drag.current || (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight')) return
      event.preventDefault()
      onChange(clamp(width + direction * (event.key === 'ArrowLeft' ? -10 : 10)))
    }}
  />
}
