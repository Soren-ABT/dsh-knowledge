/**
 * Conversation-side "Collapse working details".
 *
 * When the global `collapseWorking` knowledge setting is on (the default), each
 * turn's metadata rows — context injections, reasoning, tool calls and the
 * process/progress lines — are hidden and replaced by one small, inert
 * `Working` row. The observer only ever touches rows that DSH itself marks as
 * conversation metadata; answer content is never hidden. An unknown DOM simply
 * produces no matches, so the feature degrades to doing nothing.
 *
 * The DSH chat client styles its rows with hashed CSS-module class names, so
 * this module deliberately matches the stable `data-*` contract instead:
 * - `[data-chat-flow]` / `[data-chat-turn]` — turn grouping,
 * - `[data-chat-flow-kind="context"|"tool-call"|"turn-process"]` — metadata rows,
 * - `[data-variant="think"]` — reasoning disclosures,
 * - `[data-tool]` — tool row fallback,
 * - `[data-chat-running]` — the live "Deep diving" progress line,
 * - `[data-disclosure-header]` — text fallback for a disclosure title.
 *
 * The per-conversation opt-out is exposed as a `Show working details` entry in
 * the chat header's More-actions menu and persisted under localStorage keyed by
 * the conversation/session id.
 * @module dsh-knowledge/client/working-collapse
 */

import type { Context } from '@deepseek-ai/cordis'
import { KnowledgeApi } from './api.js'
import type { Translate } from './locales.js'
import {
  THREAD_WORKING_STORAGE_PREFIX,
  WORKING_CONFIG_EVENT,
  isWorkingMetadataLabel,
  shouldCollapseWorking,
  type WorkingConfigEventDetail,
} from './working-collapse-model.js'

const STYLE_ID = 'dsh-knowledge-working-styles'
const ROW_ATTR = 'data-kb-working-row'
const GROUP_ATTR = 'data-kb-working-group'
const HIDDEN_ATTR = 'data-kb-working-hidden'
const START_ATTR = 'data-kb-working-start'

/** Metadata rows the Chat client renders as top-level conversation nodes. */
const CANDIDATE_SELECTOR = [
  '[data-chat-flow-kind="context"]',
  '[data-chat-flow-kind="tool-call"]',
  '[data-chat-flow-kind="turn-process"]',
  '[data-variant="think"]',
].join(', ')

/** Rows that may own a disclosure header naming working details. */
const METADATA_CONTAINER_SELECTOR = [
  '[data-chat-flow-kind="context"]',
  '[data-chat-flow-kind="tool-call"]',
  '[data-chat-flow-kind="turn-process"]',
  '[data-variant="think"]',
  '[data-tool]',
].join(', ')

/** Attributes whose changes can alter row grouping or visibility. */
const OBSERVED_ATTRIBUTES = [
  'hidden',
  'data-chat-turn',
  'data-chat-flow-kind',
  'data-turn-process-hidden',
  'data-holding',
]

const WORKING_CSS = `
[${HIDDEN_ATTR}] { display: none !important; }
[${START_ATTR}] {
  display: flex !important;
  align-items: center;
  min-height: 20px;
  margin: 2px 0;
  color: var(--dsw-alias-label-tertiary, #8a8a8a);
  font-family: inherit;
  font-size: 12px;
  font-weight: 400;
  line-height: 20px;
  user-select: none;
  pointer-events: none;
}
[${START_ATTR}] > * { display: none !important; }
[${START_ATTR}]::before { content: 'Working'; display: block; }
[${ROW_ATTR}] {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  width: 100%;
  min-height: 20px;
  margin: 2px 0;
  padding: 0;
  color: var(--dsw-alias-label-tertiary, #8a8a8a);
  font-family: inherit;
  font-size: 12px;
  font-weight: 400;
  line-height: 20px;
  text-align: left;
  user-select: none;
  pointer-events: none;
  cursor: default;
}
@media (prefers-reduced-motion: reduce) {
  [${ROW_ATTR}] { transition: none !important; animation: none !important; }
}
`

interface ContextMenuAction {
  readonly id: string
  readonly label: string
  readonly separatorBefore?: boolean
  readonly run: () => void
}

interface ContextMenuContribution {
  readonly id: string
  readonly target: string
  readonly order: number
  readonly resolve: (target: { readonly sessionId?: string }) => readonly ContextMenuAction[]
}

interface ContextMenusLike {
  register(contribution: ContextMenuContribution): () => void
}

interface Candidate {
  readonly element: HTMLElement
  readonly group: string
}

/** Whether an element is a metadata row this pass should consider. */
function isElement(node: unknown): node is HTMLElement {
  return typeof HTMLElement !== 'undefined' && node instanceof HTMLElement
}

/** The conversation id DSH stamps on the content root, when present. */
function sessionIdOf(flow: Element): string | undefined {
  const holder = flow.closest('[data-conversation-session]')
  const value = holder?.getAttribute('data-conversation-session')
  return value === null || value === undefined || value === '' || value === 'undefined' || value === 'null'
    ? undefined
    : value
}

/** The owning turn of a row, if DSH exposes it. */
function turnKeyOf(element: Element): string | undefined {
  const holder = element.closest('[data-chat-turn]')
  const value = holder?.getAttribute('data-chat-turn')
  return value === null || value === undefined || value === '' ? undefined : value
}

/**
 * The turn a running-status row follows. The status is a sibling of the turn
 * rows, so walk previous siblings to find the most recent turn marker.
 */
function precedingTurnKey(element: Element): string | undefined {
  const flow = element.closest('[data-chat-flow]')
  let previous = element.previousElementSibling
  while (previous !== null) {
    const own = previous.getAttribute('data-chat-turn')
    if (own !== null && own !== '') return own
    const nested = [...previous.querySelectorAll('[data-chat-turn]')]
      .filter(node => node.closest('[data-chat-flow]') === flow)
    const last = nested[nested.length - 1]
    if (last !== undefined) {
      const value = last.getAttribute('data-chat-turn')
      return value === null || value === '' ? undefined : value
    }
    previous = previous.previousElementSibling
  }
  return undefined
}

/** Whether the browser currently paints the row (and none of its ancestors hide it). */
function isVisible(element: Element): boolean {
  if (!isElement(element)) return false
  if (element.hasAttribute('hidden') || element.closest('[hidden]') !== null) return false
  const view = element.ownerDocument.defaultView
  const style = view?.getComputedStyle(element)
  if (style?.display === 'none' || style?.visibility === 'hidden') return false
  return element.getClientRects().length > 0
}

/** Whether `outer` contains `inner` (excluding identity). */
function containsOther(rows: readonly HTMLElement[], outer: HTMLElement): boolean {
  return rows.some(other => other !== outer && outer.contains(other))
}

/** The direct child of the flow that contains a (possibly nested) row. */
function flowChildOf(flow: Element, element: Element): Element | undefined {
  let node: Element | null = element
  while (node !== null && node.parentElement !== null && node.parentElement !== flow) {
    node = node.parentElement
  }
  return node?.parentElement === flow ? node : undefined
}

/**
 * The element that actually owns the turn rows. The slot renderer wraps
 * `conversation.chat.flow` in a `display:contents` `[data-slot]` anchor, so
 * appending to the `[data-chat-flow]` column would place every `Working` row
 * after the whole transcript. Fall back to the column when no anchor exists.
 */
function rowsContainerOf(flow: Element): Element {
  for (const child of [...flow.children]) {
    if (child.getAttribute('data-slot') === 'conversation.chat.flow') return child
  }
  return flow
}

/** Whether `row` sits directly before `anchor`, ignoring other `Working` rows. */
function precedesAnchorThroughRows(row: HTMLElement, anchor: Element): boolean {
  let next = row.nextElementSibling
  while (next !== null && next.hasAttribute(ROW_ATTR)) next = next.nextElementSibling
  return next === anchor
}

/**
 * Collect metadata rows for one flow and assign each a turn group. A running
 * status joins the latest preceding turn so a live turn still gets exactly one
 * `Working` row.
 */
function collectCandidates(flow: Element): Candidate[] {
  const rows = new Set<HTMLElement>()
  // A subagent/tool-card conversation can nest its own flow inside this one;
  // its rows belong to that inner flow, never to the outer turn group.
  const ownedByThisFlow = (element: Element): boolean => element.closest('[data-chat-flow]') === flow
  for (const element of flow.querySelectorAll(CANDIDATE_SELECTOR)) {
    if (isElement(element) && ownedByThisFlow(element)) rows.add(element)
  }
  // Older/newer tool presentations still mark their root with `data-tool`.
  for (const element of flow.querySelectorAll('[data-tool]')) {
    if (isElement(element) && ownedByThisFlow(element)) rows.add(element)
  }
  // Text fallback: only for a disclosure header that already sits inside a
  // metadata container, so an answer that happens to say "Working" is ignored.
  for (const header of flow.querySelectorAll('[data-disclosure-header]')) {
    if (!isWorkingMetadataLabel(header.textContent ?? '')) continue
    const container = header.closest(METADATA_CONTAINER_SELECTOR)
    if (container !== null && isElement(container) && ownedByThisFlow(container)) rows.add(container)
  }
  for (const status of flow.querySelectorAll('[data-chat-running]')) {
    // `data-holding` is the invisible placeholder kept for layout after a run
    // stops; there is no progress line to collapse in that state.
    if (status.hasAttribute('data-holding')) continue
    if (isElement(status) && ownedByThisFlow(status)) rows.add(status)
  }
  const all = [...rows]
  const topLevel = all.filter(element => !containsOther(all, element))
  const candidates: Candidate[] = []
  for (const element of topLevel) {
    const group = element.matches('[data-chat-running]')
      ? precedingTurnKey(element) ?? '__running__'
      : turnKeyOf(element)
    const text = (element.textContent ?? '').trim().toLowerCase()
    if (text.startsWith('completed in ') || text.startsWith('已完成，用时')) continue
    if (group === undefined) continue
    candidates.push({ element, group })
  }
  return candidates
}

/**
 * Install the collapse behavior and its per-conversation menu entry.
 *
 * The DOM effect is installed even when the optional menu service is absent;
 * the menu contribution is only added once `contextMenus` exists.
 * @param ctx - owning client context (disposal is tied to its fiber).
 * @param translate - settings dictionary translator; English label fallbacks apply when absent.
 */
export function installWorkingCollapse(ctx: Context, translate?: Translate): void {
  const markedHidden = new Set<HTMLElement>()
  const markedStart = new Set<HTMLElement>()
  const flowIds = new WeakMap<Element, string>()
  const threadMemory = new Map<string, boolean>()
  let nextFlowId = 1
  let globalEnabled = true
  let pageShowWorking = false
  let disposed = false
  let scheduled = false
  let frame: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let style: HTMLStyleElement | undefined
  let observer: MutationObserver | undefined
  let refreshing = false

  const showLabel = (): string => translate?.('showWorkingDetails') ?? 'Show working details'
  const hideLabel = (): string => translate?.('hideWorkingDetails') ?? 'Hide working details'

  const storageKey = (sessionId: string): string => `${THREAD_WORKING_STORAGE_PREFIX}${sessionId}`

  /** Read one conversation's override; a private-mode failure falls back to memory. */
  const readThreadShow = (sessionId: string | undefined): boolean => {
    if (sessionId === undefined) return pageShowWorking
    try {
      const stored = window.localStorage.getItem(storageKey(sessionId))
      if (stored === '1') return true
      if (stored === '0') return false
    } catch {
      // Storage can be unavailable (privacy mode); the in-memory map still works.
    }
    return threadMemory.get(sessionId) === true
  }

  /** Persist one conversation's override without touching the global setting. */
  const writeThreadShow = (sessionId: string | undefined, show: boolean): void => {
    if (sessionId === undefined) {
      pageShowWorking = show
      return
    }
    threadMemory.set(sessionId, show)
    try {
      if (show) window.localStorage.setItem(storageKey(sessionId), '1')
      else window.localStorage.removeItem(storageKey(sessionId))
    } catch {
      // Memory fallback covers a storage denial.
    }
  }

  const toggleThreadShow = (sessionId: string | undefined): void => {
    writeThreadShow(sessionId, !readThreadShow(sessionId))
    schedule()
  }

  const flowIdOf = (flow: Element): string => {
    let id = flowIds.get(flow)
    if (id === undefined) {
      id = String(nextFlowId)
      nextFlowId += 1
      flowIds.set(flow, id)
    }
    return id
  }

  const createWorkingRow = (group: string): HTMLDivElement => {
    const row = document.createElement('div')
    row.setAttribute(ROW_ATTR, '')
    row.setAttribute(GROUP_ATTR, group)
    row.textContent = 'Working'
    return row
  }

  /** Remove every row this module created, or stale rows from a replaced flow. */
  const removeRows = (live: ReadonlySet<HTMLElement>): void => {
    for (const row of document.querySelectorAll(`[${ROW_ATTR}]`)) {
      if (isElement(row) && !live.has(row)) row.remove()
    }
  }

  /** Recompute the hidden set and one `Working` row per collapsed turn. */
  const reconcile = (): void => {
    if (disposed) return
    const desiredHidden = new Set<HTMLElement>()
    const desiredStart = new Set<HTMLElement>()
    // One label for the whole conversation. During a live turn the client can
    // mount several nested flows; labelling each one stacks identical rows.
    const rows: HTMLElement[] = []
    for (const flow of document.querySelectorAll('[data-chat-flow]')) {
      const sessionId = sessionIdOf(flow)
      const enabled = shouldCollapseWorking(globalEnabled, readThreadShow(sessionId))
      if (!enabled) continue
      for (const candidate of collectCandidates(flow)) rows.push(candidate.element)
    }
    const firstVisible = rows.find(isVisible)
    if (firstVisible !== undefined) {
      for (const row of rows) {
        if (row === firstVisible) {
          // Turn the first working row itself into the inert label. DOM the
          // client owns is never replaced, so a re-render cannot make the
          // label flicker in and out.
          row.removeAttribute(HIDDEN_ATTR)
          row.setAttribute(START_ATTR, '')
          desiredStart.add(row)
        } else {
          row.removeAttribute(START_ATTR)
          row.setAttribute(HIDDEN_ATTR, '')
          desiredHidden.add(row)
        }
      }
    }
    removeRows(new Set())
    for (const element of markedHidden) {
      if (!desiredHidden.has(element) || !element.isConnected) element.removeAttribute(HIDDEN_ATTR)
    }
    markedHidden.clear()
    for (const element of desiredHidden) markedHidden.add(element)
    for (const element of markedStart) {
      if (!desiredStart.has(element) || !element.isConnected) element.removeAttribute(START_ATTR)
    }
    markedStart.clear()
    for (const element of desiredStart) markedStart.add(element)
  }

  const schedule = (): void => {
    if (disposed || scheduled) return
    scheduled = true
    const run = (): void => {
      scheduled = false
      frame = undefined
      timer = undefined
      reconcile()
    }
    timer = setTimeout(run, 120)
  }

  const setGlobalEnabled = (next: boolean): void => {
    if (globalEnabled === next) return
    globalEnabled = next
    schedule()
  }

  /** Refresh the global setting without disturbing the last known value on failure. */
  const refreshGlobalConfig = async (): Promise<void> => {
    if (disposed || refreshing) return
    refreshing = true
    try {
      const config = await new KnowledgeApi().getConfig()
      if (!disposed) setGlobalEnabled(config.collapseWorking === true)
    } catch {
      // The panel may be unavailable during sign-in; keep the default/last value.
    } finally {
      refreshing = false
    }
  }

  const onStorage = (event: StorageEvent): void => {
    if (event.key === null || !event.key.startsWith(THREAD_WORKING_STORAGE_PREFIX)) return
    schedule()
  }

  const onConfigEvent = (event: Event): void => {
    const detail = (event as CustomEvent<WorkingConfigEventDetail>).detail
    if (detail !== undefined && typeof detail.collapseWorking === 'boolean') {
      globalEnabled = detail.collapseWorking
      schedule()
      return
    }
    void refreshGlobalConfig()
  }

  const onFocus = (): void => { void refreshGlobalConfig() }
  const onVisibility = (): void => {
    if (document.visibilityState === 'visible') void refreshGlobalConfig()
  }

  ctx.effect(() => {
    // HMR can leave a previous sheet behind; keep exactly one.
    document.getElementById(STYLE_ID)?.remove()
    style = document.createElement('style')
    style.id = STYLE_ID
    style.textContent = WORKING_CSS
    document.head.append(style)
    observer = new MutationObserver(() => { schedule() })
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: OBSERVED_ATTRIBUTES,
    })
    window.addEventListener('storage', onStorage)
    window.addEventListener(WORKING_CONFIG_EVENT, onConfigEvent)
    window.addEventListener('focus', onFocus)
    document.addEventListener('visibilitychange', onVisibility)
    schedule()
    void refreshGlobalConfig()
    return () => {
      disposed = true
      if (frame !== undefined) cancelAnimationFrame(frame)
      if (timer !== undefined) clearTimeout(timer)
      frame = undefined
      timer = undefined
      scheduled = false
      observer?.disconnect()
      observer = undefined
      window.removeEventListener('storage', onStorage)
      window.removeEventListener(WORKING_CONFIG_EVENT, onConfigEvent)
      window.removeEventListener('focus', onFocus)
      document.removeEventListener('visibilitychange', onVisibility)
      for (const element of markedHidden) element.removeAttribute(HIDDEN_ATTR)
      markedHidden.clear()
      removeRows(new Set())
      if (style !== undefined && document.getElementById(STYLE_ID) === style) style.remove()
      style = undefined
    }
  }, 'ui-knowledge: collapse working details')

  // The More-actions menu is optional: on DSH builds without the context-menu
  // service the DOM collapse still runs, and no per-thread entry is offered.
  ctx.inject(['contextMenus'], scope => {
    const menus = scope.get('contextMenus') as ContextMenusLike | undefined
    if (menus === undefined) return
    scope.effect(() => {
      try {
        return menus.register({
          id: 'knowledge.working-details',
          target: 'sessionHeader',
          order: 500,
          resolve: target => {
            if (!globalEnabled) return []
            const sessionId = typeof target.sessionId === 'string' && target.sessionId !== ''
              ? target.sessionId
              : undefined
            const show = readThreadShow(sessionId)
            return [{
              id: 'toggle-working-details',
              label: show ? hideLabel() : showLabel(),
              separatorBefore: true,
              run: () => { toggleThreadShow(sessionId) },
            }]
          },
        })
      } catch {
        // Unknown target families in older DSH builds: leave the menu untouched.
        return () => {}
      }
    }, 'ui-knowledge: working-details menu')
  })
}
