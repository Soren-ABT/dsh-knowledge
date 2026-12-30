/**
 * Minimal popover menu (Cherry Studio's row "⋯" / toolbar menus). A click
 * toggle with outside-click dismissal; entries may be separators, danger
 * items, or submenus (hover or click to open).
 * @module dsh-knowledge/client/popover
 */

import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { JSX, ReactNode } from 'react'
import { placePopover, placeSubmenu } from './popover-placement.js'
import type { ViewportPosition } from './popover-placement.js'
import { style } from './theme.js'
import { listenForEscape } from './panel-escape.js'

const MENU_WIDTH = 220

export interface MenuEntry {
  key: string
  /** Omit the label to render a separator. */
  label?: string
  icon?: JSX.Element
  danger?: boolean
  onSelect?: () => void
  children?: readonly MenuEntry[]
}

export function PopoverMenu(props: {
  trigger: ReactNode | ((expanded: boolean) => ReactNode)
  entries: readonly MenuEntry[] | (() => readonly MenuEntry[])
  align?: 'start' | 'end'
  width?: number
}): JSX.Element {
  const width = props.width ?? MENU_WIDTH
  const entries = (): readonly MenuEntry[] => typeof props.entries === 'function' ? props.entries() : props.entries
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  // The menu renders in a body-level portal, OUTSIDE ref — track it too so
  // clicks on menu items are not treated as outside-clicks (otherwise the
  // mousedown dismissal unmounts the menu before the item's click fires and
  // every menu action silently dies).
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<ViewportPosition | null>(null)
  const focusOnOpen = useRef(false)
  useEffect(() => listenForEscape(menuRef.current, () => {
    setOpen(false)
    ref.current?.querySelector('button')?.focus({ preventScroll: true })
  }), [open])

  useEffect(() => {
    if (!open) return
    const onDocumentClick = (event: MouseEvent): void => {
      const target = event.target as Node
      if (ref.current !== null && ref.current.contains(target)) return
      if (menuRef.current !== null && menuRef.current.contains(target)) return
      setOpen(false)
    }
    const onScroll = (): void => setOpen(false)
    const onResize = (): void => setOpen(false)
    document.addEventListener('mousedown', onDocumentClick)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      document.removeEventListener('mousedown', onDocumentClick)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open])

  // Correct the initial estimate with the rendered menu's actual dimensions.
  useLayoutEffect(() => {
    if (!open || ref.current === null || menuRef.current === null) return
    const trigger = ref.current.getBoundingClientRect()
    const menu = menuRef.current.getBoundingClientRect()
    const next = placePopover(
      trigger,
      { width: menu.width, height: menu.height },
      { width: window.innerWidth, height: window.innerHeight },
      props.align,
    )
    setPos(current => current?.top === next.top && current.left === next.left ? current : next)
    if (focusOnOpen.current) {
      focusOnOpen.current = false
      menuRef.current.querySelector('button')?.focus({ preventScroll: true })
    }
  }, [open, props.align, props.entries, width])

  const toggle = (): void => {
    const next = !open
    setOpen(next)
    if (next && ref.current !== null) {
      const rect = ref.current.getBoundingClientRect()
      setPos(placePopover(
        rect,
        { width, height: estimateMenuHeight(entries()) },
        { width: window.innerWidth, height: window.innerHeight },
        props.align,
      ))
    }
  }

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-flex' }}>
      <span
        style={{ display: 'inline-flex' }}
        onClick={(e) => {
          e.stopPropagation()
          if (ref.current?.querySelector('button')?.disabled) return
          focusOnOpen.current = !open && e.detail === 0
          toggle()
        }}
      >
        {typeof props.trigger === 'function' ? props.trigger(open) : props.trigger}
      </span>
      {open && pos !== null && createPortal(
        <div
          ref={menuRef}
          data-kb-popup=""
          style={{
            ...style.menu,
            position: 'fixed',
            top: pos.top,
            left: pos.left,
            width,
            maxWidth: 'calc(100vw - 16px)',
            // Body-level portal: sit above the whole panel (zIndex 300) so the
            // menu can never be buried by list rows or clipped by a scrollable
            // sidebar's overflow.
            zIndex: 1000,
          }}
          onClick={(e) => e.stopPropagation()}
          onKeyDown={event => {
            if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
            const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>(':scope > div > button'))
            const from = buttons.indexOf(event.target as HTMLButtonElement)
            if (from < 0) return
            event.preventDefault()
            const step = event.key === 'ArrowDown' ? 1 : -1
            buttons[(from + step + buttons.length) % buttons.length].focus({ preventScroll: true })
          }}
        >
          <MenuItems entries={entries()} onCloseAll={() => setOpen(false)} />
        </div>,
        document.body,
      )}
    </div>
  )
}

/** Rough menu height for deciding whether to open below vs above the trigger. */
function estimateMenuHeight(entries: readonly MenuEntry[]): number {
  let h = 8 // menu vertical padding
  for (const e of entries) h += e.label === undefined ? 9 : 36 // separator vs item
  return h
}

function MenuItems(props: { entries: readonly MenuEntry[]; onCloseAll: () => void }): JSX.Element {
  const [openSub, setOpenSub] = useState<{ key: string; position: ViewportPosition } | null>(null)
  const closeTimer = useRef<number | null>(null)
  const cancelClose = (): void => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }
  const scheduleClose = (): void => {
    cancelClose()
    closeTimer.current = window.setTimeout(() => setOpenSub(null), 150)
  }
  useEffect(() => () => {
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current)
  }, [])
  const openChildren = (entry: MenuEntry, element: HTMLElement): void => {
    if (entry.children === undefined) return
    const rect = element.getBoundingClientRect()
    setOpenSub({
      key: entry.key,
      position: placeSubmenu(
        rect,
        { width: MENU_WIDTH, height: estimateMenuHeight(entry.children) },
        { width: window.innerWidth, height: window.innerHeight },
      ),
    })
  }
  return (
    <>
      {props.entries.map(entry =>
        entry.label === undefined
          ? <div key={entry.key} style={style.menuSeparator} />
          : (
              <div key={entry.key} style={{ position: 'relative' }}
                onMouseEnter={(event) => { if (entry.children !== undefined) { cancelClose(); openChildren(entry, event.currentTarget) } }}
                onMouseLeave={() => { if (openSub?.key === entry.key) scheduleClose() }}
              >
                <button
                  className="kb-row kb-menuitem"
                  style={{ ...style.menuItem, ...(entry.danger === true ? style.menuItemDanger : {}) }}
                  onClick={(event) => {
                    if (entry.children !== undefined) {
                      if (openSub?.key === entry.key) setOpenSub(null)
                      else openChildren(entry, event.currentTarget.parentElement ?? event.currentTarget)
                      return
                    }
                    props.onCloseAll()
                    entry.onSelect?.()
                  }}
                >
                  <span style={{ flex: 1, display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                    {entry.icon ?? null}
                    {entry.label}
                  </span>
                  {entry.children !== undefined && <span style={{ color: 'inherit', opacity: 0.55, fontSize: 10 }}>▸</span>}
                </button>
                {entry.children !== undefined && openSub?.key === entry.key && (
                  <div style={{
                    ...style.menu,
                    position: 'fixed',
                    top: openSub.position.top,
                    left: openSub.position.left,
                    width: MENU_WIDTH,
                    maxWidth: 'calc(100vw - 16px)',
                    zIndex: 1001,
                  }}
                    onMouseEnter={cancelClose}
                    onMouseLeave={scheduleClose}
                  >
                    <MenuItems
                      entries={entry.children}
                      onCloseAll={() => { cancelClose(); setOpenSub(null); props.onCloseAll() }}
                    />
                  </div>
                )}
              </div>
            )
      )}
    </>
  )
}

/** Fixed-position context menu (right-click), sharing the same entry shape. */
export function ContextMenu(props: {
  x: number
  y: number
  anchor?: HTMLButtonElement
  entries: readonly MenuEntry[]
  onClose: () => void
}): JSX.Element {
  const ref = useRef<HTMLDivElement>(null)
  const [position, setPosition] = useState<ViewportPosition>({ left: props.x, top: props.y })
  useLayoutEffect(() => {
    const popup = ref.current
    if (!popup) return
    const rect = props.anchor?.getBoundingClientRect() ?? { top: props.y, bottom: props.y, left: props.x, right: props.x }
    setPosition(placePopover(rect, popup.getBoundingClientRect(),
      { width: window.innerWidth, height: window.innerHeight }, props.anchor ? 'end' : 'start'))
    popup.querySelector('button')?.focus({ preventScroll: true })
  }, [props.x, props.y, props.anchor])
  useEffect(() => listenForEscape(ref.current, () => {
    props.onClose()
    props.anchor?.focus({ preventScroll: true })
  }), [props.onClose, props.anchor])
  useEffect(() => {
    const onDown = (event: MouseEvent): void => {
      if (props.anchor?.contains(event.target as Node)) return
      if (ref.current !== null && !ref.current.contains(event.target as Node)) props.onClose()
    }
    const onScroll = (event: Event): void => {
      if (event.target !== ref.current) props.onClose()
    }
    document.addEventListener('mousedown', onDown)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      document.removeEventListener('mousedown', onDown)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [props.onClose, props.anchor])
  return (
    <div ref={ref} data-kb-popup="" style={{ ...style.menu, position: 'fixed', ...position, zIndex: 300,
      maxHeight: 'calc(100vh - 16px)', overflowY: 'auto', width: MENU_WIDTH, maxWidth: 'calc(100vw - 16px)' }}>
      <MenuItems entries={props.entries} onCloseAll={props.onClose} />
    </div>
  )
}
