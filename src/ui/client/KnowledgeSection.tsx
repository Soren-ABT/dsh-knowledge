/**
 * Cherry Studio-style knowledge base UI: a sidebar-foot nav action plus a
 * frame-wide floating panel. Left navigator holds search + base cards; the
 * detail side has Cherry Studio's three views — 资料 (data source list),
 * 召回测试 (recall test), and 设置 (per-base rag config with 文档处理 /
 * 嵌入模型 / 重排模型 / Top K / 高级设置) — switched by the detail header.
 * Row actions ride a hover-revealed "⋯" menu; feedback rides toasts.
 * @module dsh-knowledge/client/KnowledgeSection
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import type { JSX, CSSProperties, DragEvent } from 'react'
import { RecallPanel, emptyRecallDraft } from './RecallPanel.js'
import { KnowledgeApi } from './api.js'
import { BaseNavigator } from './BaseNavigator.js'
import { OneDriveControls } from './OneDriveControls.js'
import { ResizeHandle } from './ResizeHandle.js'
import type { BaseDialog } from './BaseNavigator.js'
import { KnowledgeToggle } from './KnowledgeToggle.js'
import { getTitlebarInset, subscribeTitlebarInset } from './titlebar-safe-area.js'
import { DocumentDetailPanel } from './DocumentDetailPanel.js'
import { Checkbox, DocumentRow, isPending } from './DocumentRow.js'
import { PageControls, PAGE_SIZE } from './PageControls.js'
import { useDirectoryPage } from './use-directory-filter.js'
import { sameSet, useDocumentSnapshot } from './use-document-snapshot.js'
import { useLocalModelStatus } from './use-local-model-status.js'
import { startVisiblePoll } from './visible-poll.js'
import type {
  AuthStatus,
  BaseSourceInfo,
  BaseStats,
  BaseSummary,
  DeleteImpact,
  DirectoryScanProgress,
  DirectoryScanSnapshot,
  DirectorySyncResult,
  DirectorySyncRun,
  DocumentSummary,
  KnowledgeConfig,
} from './api.js'
import { watchSession } from './session-events.js'
import { C, PANEL_CSS, accentSoft, avatarColor, formatRelativeTime, style } from './theme.js'
import {
  IconBook,
  IconDoc,
  IconEye,
  IconFlask,
  IconLink,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconTrash,
  IconFolder,
  IconFolderInput,
  IconFolderOpen,
} from './icons.js'
import {
  ConfirmDialog,
  CreateBaseDialog,
  FILE_ACCEPT,
  MAX_FILES,
  MAX_UPLOAD_BYTES,
  PromptDialog,
  RestoreBaseDialog,
  SUPPORTED_IMPORT_EXTENSIONS,
  TextDocumentDialog,
  Toasts,
  readFileAsBase64,
} from './dialogs.js'
import type { RestoreEmbeddingConfig, Toast } from './dialogs.js'
import { ContextMenu, PopoverMenu } from './popover.js'
import type { MenuEntry } from './popover.js'
import { RagConfigPanel } from './rag-config.js'
import { DirectoryScanStatus } from './DirectorySyncControls.js'
import { SourceSummary } from './SourceSummary.js'
import { ModelRuntimeStatus } from './ModelRuntimeStatus.js'
import type { Translate } from './locales.js'
import type { KnowledgePanelStore } from './panel-store.js'
import { listenForEscape } from './panel-escape.js'

export type { Translate } from './locales.js'

// Shared styles (panel + sidebar-entry hover) must exist before the sidebar
// button first renders — the panel itself injects nothing until it opens.
if (typeof document !== 'undefined' && document.getElementById('kb-panel-styles') === null) {
  const el = document.createElement('style')
  el.id = 'kb-panel-styles'
  el.textContent = PANEL_CSS
  document.head.appendChild(el)
}

// ── sidebar action ───────────────────────────────────────────────────────────

/** The sidebar-foot entry beside Settings: opens the knowledge panel.
 *  Styled to match the shell's Settings trigger (same 34px row / 36px rail
 *  geometry and tokens) so the footer reads as one unit. */
export function SidebarKnowledgeAction(props: {
  store: KnowledgePanelStore
  t: Translate
  wide: boolean
}): JSX.Element {
  const open = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot)
  return (
    <button
      type="button"
      className="kb-sidebar-action"
      data-wide={props.wide}
      style={{
        ...style.sidebarAction,
        ...(props.wide ? {} : style.sidebarActionRail),
        ...(open ? style.sidebarActionActive : {}),
      }}
      onClick={() => props.store.toggle()}
      title={props.t('nav')}
      aria-label={props.t('nav')}
    >
      <IconBook size={props.wide ? 16 : 18} />
      {props.wide ? <span>{props.t('nav')}</span> : null}
    </button>
  )
}

// ── the panel ────────────────────────────────────────────────────────────────

/** Frame-wide Cherry Studio-style knowledge base page. */
export function KnowledgePanel(props: {
  store: KnowledgePanelStore
  api: KnowledgeApi
  t: Translate
}): JSX.Element | null {
  const open = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot)
  if (!open) return null
  // Electron composes native drag rectangles in DOM order. A body portal
  // places the panel after the host frame's drag rows and stacking contexts.
  return createPortal(<PanelBody api={props.api} t={props.t} onClose={() => props.store.close()} />, document.body)
}

type DialogState =
  | BaseDialog
  | { kind: 'restoreBase' }
  | { kind: 'confirmDeleteDoc'; doc: DocumentSummary }
  | { kind: 'confirmCascadeDelete'; doc: DocumentSummary; impact: DeleteImpact }
  | { kind: 'confirmBulkDelete'; ids: string[] }
  | { kind: 'confirmCascadeBulkDelete'; ids: string[]; impacts: DeleteImpact[] }
  | { kind: 'renameDoc'; doc: DocumentSummary }
  | { kind: 'addUrl' }
  | { kind: 'addPath' }
  | { kind: 'editSourcePath'; sourceId: string; initial: string }
  | { kind: 'addText' }
  | null

const TRUSTED_LOCAL_AUTH: AuthStatus = {
  mode: 'none',
  signedIn: true,
  canConfigure: true,
  bootstrap: false,
}

/** Authentication gate: checks deployment auth status before mounting the
 *  workspace so unauthenticated sessions render SignInScreen instead of firing
 *  authenticated `/knowledge/*` calls. */
function PanelBody(props: { api: KnowledgeApi; t: Translate; onClose: () => void }): JSX.Element {
  const { api, t, onClose } = props
  const titlebarInset = useSyncExternalStore(subscribeTitlebarInset, getTitlebarInset, () => 0)
  const pendingPanel = useRef<HTMLDivElement>(null)
  const [auth, setAuth] = useState<AuthStatus | null>(() =>
    typeof api.authStatus === 'function' ? null : TRUSTED_LOCAL_AUTH,
  )
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    if (typeof api.authStatus !== 'function') {
      setAuth(TRUSTED_LOCAL_AUTH)
      return
    }
    let cancelled = false
    let generation = 0
    let active: AbortController | null = null
    const refresh = (): void => {
      active?.abort()
      const controller = new AbortController()
      active = controller
      const current = ++generation
      void api.authStatus(controller.signal).then(status => {
        if (!cancelled && current === generation) {
          setError(null)
          setAuth(status)
        }
      }).catch((failure: unknown) => {
        if (!cancelled && !controller.signal.aborted && current === generation) {
          setError(failure instanceof Error ? failure.message : String(failure))
        }
      })
    }
    const unwatch = watchSession(() => {
      setAuth(null)
      setError(null)
      refresh()
    })
    refresh()
    return () => {
      cancelled = true
      active?.abort()
      unwatch()
    }
  }, [api])
  const needsRead = auth !== null && auth.mode !== 'none' && auth.signedIn && !auth.user?.permissions.includes('read')
  useEffect(() => {
    if (auth !== null && !needsRead) return
    return listenForEscape(pendingPanel.current, onClose)
  }, [auth, needsRead, onClose])
  if (auth === null || needsRead) {
    return (
      <div ref={pendingPanel} role="dialog" aria-modal="true" aria-label={t('nav')} tabIndex={-1}
        style={{ ...style.panel, '--kb-titlebar-inset': `${titlebarInset}px` } as CSSProperties} className="kb-panel-in">
        <div className="kb-titlebar-band" style={style.titlebarBand} data-window-drag="" aria-hidden="true" />
        <div className="kb-panel-header" style={style.header}>
          <div style={style.headerLeft}><IconBook size={20} color={C.accent} /><span style={style.headerTitle}>{t('nav')}</span></div>
          <button style={style.closeButton} onClick={onClose} title={t('close')} aria-label={t('close')}>✕</button>
        </div>
        <div style={{ ...style.empty, flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
          {needsRead ? (
            <>
              <span role="alert">{t('panelNeedsRead')}</span>
              <button type="button" style={style.button} onClick={() => void api.logout().catch(failure => setError(failure instanceof Error ? failure.message : String(failure)))}>
                {t('signOut')}
              </button>
              {error !== null && <span role="alert" style={{ color: C.danger }}>{error}</span>}
            </>
          ) : error !== null ? (
            <span role="alert" style={{ color: C.danger }}>{error}</span>
          ) : (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
              <span className="kb-spinner" style={style.spinner} />{t('authLoading')}
            </span>
          )}
        </div>
      </div>
    )
  }
  if (auth.mode !== 'none' && !auth.signedIn) {
    return <SignInScreen api={api} t={t} status={auth} onClose={onClose} onSignedIn={setAuth} />
  }
  const signOut = async (): Promise<void> => {
    try {
      await api.logout()
    } catch (failure) {
      setAuth(null)
      setError(failure instanceof Error ? failure.message : String(failure))
    }
  }
  return <KnowledgeWorkspace api={api} t={t} onClose={onClose} auth={auth} onSignOut={() => void signOut()} />
}

/** Local-password / Active Directory sign-in and first-run admin bootstrap. */
function SignInScreen(props: {
  api: KnowledgeApi
  t: Translate
  status: AuthStatus
  onClose: () => void
  onSignedIn: (status: AuthStatus) => void
}): JSX.Element {
  const { api, t, status, onClose, onSignedIn } = props
  const titlebarInset = useSyncExternalStore(subscribeTitlebarInset, getTitlebarInset, () => 0)
  const signInPanel = useRef<HTMLDivElement>(null)
  useEffect(() => listenForEscape(signInPanel.current, onClose), [onClose])
  const bootstrap = status.mode === 'local' && status.bootstrap
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [setupToken, setSetupToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (): Promise<void> => {
    if (password.length === 0 || busy) return
    if (bootstrap && password !== confirmPassword) {
      setError(t('passwordMismatch'))
      return
    }
    setBusy(true)
    setError('')
    try {
      const next = bootstrap
        ? await api.setAdminPassword(password, setupToken)
        : await api.login(status.mode === 'ad' ? { username, password } : { password })
      if (!next.signedIn) throw new Error(t('signInFailed'))
      setPassword('')
      setConfirmPassword('')
      onSignedIn(next)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div ref={signInPanel} role="dialog" aria-modal="true" aria-label={t('signIn')} tabIndex={-1}
      style={{ ...style.panel, '--kb-titlebar-inset': `${titlebarInset}px` } as CSSProperties} className="kb-panel-in">
      <div className="kb-titlebar-band" style={style.titlebarBand} data-window-drag="" aria-hidden="true" />
      <div className="kb-panel-header" style={style.header}>
        <div style={style.headerLeft}><IconBook size={20} color={C.accent} /><span style={style.headerTitle}>{t('nav')}</span></div>
        <button style={style.closeButton} onClick={onClose} title={t('close')} aria-label={t('close')}>✕</button>
      </div>
      <div style={{ flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', padding: 24, overflowY: 'auto' }}>
        <form
          style={{ width: 'min(360px, 100%)', display: 'flex', flexDirection: 'column', gap: 10 }}
          onSubmit={event => { event.preventDefault(); void submit() }}
        >
          <div style={{ fontSize: 20, fontWeight: 700 }}>{t('signIn')}</div>
          <div style={{ fontSize: 12.5, color: C.muted, lineHeight: 1.5 }}>
            {bootstrap ? t('signInHintSetup') : status.mode === 'ad' ? t('signInHintAd') : t('signInHintLocal')}
          </div>
          {status.mode === 'ad' && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: C.muted }}>
              {t('username')}
              <input
                style={style.input}
                value={username}
                autoComplete="username"
                autoFocus
                onChange={event => setUsername(event.target.value)}
              />
            </label>
          )}
          <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: C.muted }}>
            {bootstrap ? t('setAdminPassword') : t('password')}
            <input
              style={style.input}
              type="password"
              value={password}
              autoComplete={bootstrap ? 'new-password' : 'current-password'}
              autoFocus={status.mode !== 'ad'}
              onChange={event => setPassword(event.target.value)}
            />
          </label>
          {bootstrap && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: C.muted }}>
              {t('confirmPassword')}
              <input
                style={style.input}
                type="password"
                value={confirmPassword}
                autoComplete="new-password"
                onChange={event => setConfirmPassword(event.target.value)}
              />
            </label>
          )}
          {bootstrap && (
            <label style={{ display: 'flex', flexDirection: 'column', gap: 5, fontSize: 12, color: C.muted }}>
              {t('setupToken')}
              <input
                style={style.input}
                type="password"
                value={setupToken}
                autoComplete="one-time-code"
                spellCheck={false}
                onChange={event => setSetupToken(event.target.value)}
              />
            </label>
          )}
          {bootstrap && <div style={{ fontSize: 11.5, color: C.muted }}>{t('adminPasswordHint')}</div>}
          {bootstrap && <div style={{ fontSize: 11.5, color: C.muted }}>{t('setupTokenHint')}</div>}
          {error !== '' && <div role="alert" style={{ fontSize: 12, color: C.danger, lineHeight: 1.45 }}>{error}</div>}
          <button type="submit" style={{ ...style.primary, justifyContent: 'center', padding: '8px 14px' }} disabled={busy || password.length === 0}>
            {busy ? t('authLoading') : bootstrap ? t('setAdminPassword') : t('signIn')}
          </button>
          {status.mode === 'ad' && <div style={{ fontSize: 11, color: C.muted }}>{t('adSignInHint')}</div>}
        </form>
      </div>
    </div>
  )
}

function KnowledgeWorkspace(props: {
  api: KnowledgeApi
  t: Translate
  onClose: () => void
  auth: AuthStatus
  onSignOut: () => void
}): JSX.Element {
  const titlebarInset = useSyncExternalStore(subscribeTitlebarInset, getTitlebarInset, () => 0)
  const { api, t, onClose, auth, onSignOut } = props
  const canConfigure = auth.mode === 'none' || auth.user?.permissions.includes('settings') === true
  const canSync = auth.mode === 'none' || auth.user?.permissions.includes('sync') === true
  const panelRef = useRef<HTMLDivElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  const tableRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const returnPoint = useRef<{ id: string; top: number } | null>(null)
  useLayoutEffect(() => {
    const panel = panelRef.current!
    const doc = panel.ownerDocument
    const opener = doc.activeElement
    panel.focus({ preventScroll: true })
    return () => {
      if (opener instanceof HTMLElement && opener.isConnected
          && (doc.activeElement === doc.body || panel.contains(doc.activeElement))) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [])
  useEffect(() => listenForEscape(panelRef.current, onClose), [onClose])
  const [bases, setBases] = useState<BaseSummary[]>([])
  const [groups, setGroups] = useState<string[]>([])
  const [selectedBaseId, setSelectedBaseId] = useState<string | null>(null)
  const selectedBaseRef = useRef<string | null>(null)
  const [directoryScans, setDirectoryScans] = useState<DirectoryScanProgress[]>([])
  const watchScan = useCallback((scan: DirectoryScanProgress): void => {
    setDirectoryScans(current => current.some(item => item.sourceId === scan.sourceId && item.runId === scan.runId)
      ? current : [...current.filter(item => item.sourceId !== scan.sourceId), scan])
  }, [])
  const [ragOpen, setRagOpen] = useState(false)
  const [recallOpen, setRecallOpen] = useState(false)
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null)
  const [currentDirectoryId, setCurrentDirectoryId] = useState<string | null>(null)
  const [detailMode, setDetailMode] = useState<'preview' | 'chunks'>('preview')
  const [checkedDocIds, setCheckedDocIds] = useState<Set<string>>(new Set())
  const [globalConfig, setGlobalConfig] = useState<KnowledgeConfig | null>(null)
  type InvocationToggle = Awaited<ReturnType<KnowledgeApi['getKnowledgeToggle']>>
  const [toggle, setToggle] = useState<InvocationToggle | null>(null)
  const confirmedToggle = useRef<InvocationToggle | null>(null)
  const toggleWrites = useRef(Promise.resolve())
  const toggleRevision = useRef(0)
  const [recall, setRecall] = useState(emptyRecallDraft)
  const [pendingActions, setPendingActions] = useState(0)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [dialog, setDialog] = useState<DialogState>(null)
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; doc: DocumentSummary; anchor?: HTMLButtonElement } | null>(null)
  // Optimistic processing marks: rows flip to 解析中 the moment a reindex is
  // requested, WITHOUT waiting for the poll — a fast reindex (small folder,
  // hash-reused embeddings) can finish before the first poll observes it,
  // while Cherry's asynchronous job keeps its preparing state visible. The
  // marks clear when the request settles.
  const [optimisticProcessing, setOptimisticProcessing] = useState<Set<string>>(new Set())
  const [requestedPage, setPage] = useState(0)
  const [docFilter, setDocFilter] = useState('')
  const [navWidth, setNavWidth] = useState(272)
  const navRef = useRef<HTMLElement>(null)
  // Sliding side panels (settings / recall test) are resizable too; the width
  // is shared between them so the user's preference sticks while the panel is
  // open.
  const [sidePanelWidth, setSidePanelWidth] = useState(460)
  const [dragOver, setDragOver] = useState(false)
  const dragDepth = useRef(0)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)

  // Relative timestamps (formatRelativeTime) recompute on render; with the
  // poll stopped while idle there is nothing forcing a re-render, so "3 分钟前"
  // would freeze. A minute tick keeps every relative time fresh.
  const [nowTick, setNowTick] = useState(0)
  useEffect(() => startVisiblePoll(async () => { setNowTick(t => t + 1); return 60_000 }, 60_000), [])

  const toastTimers = useRef(new Map<number, number>())
  const mounted = useRef(true)
  useEffect(() => {
    mounted.current = true
    const timers = toastTimers.current
    return () => {
      mounted.current = false
      selectedBaseRef.current = null
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  const notify = useCallback((kind: Toast['kind'], text: string): void => {
    if (!mounted.current) return
    const id = Date.now() + Math.random()
    setToasts(prev => [...prev, { id, kind, text }])
    // Errors/warnings carry codes the user may need to copy, so they stay
    // until dismissed manually; success/info auto-clear after a short delay.
    if (kind === 'error' || kind === 'warning') return
    toastTimers.current.set(id, window.setTimeout(() => {
      toastTimers.current.delete(id)
      setToasts(prev => prev.filter(toast => toast.id !== id))
    }, 3200))
  }, [])

  const dismissToast = useCallback((id: number): void => {
    window.clearTimeout(toastTimers.current.get(id))
    toastTimers.current.delete(id)
    setToasts(prev => prev.filter(toast => toast.id !== id))
  }, [])

  const run = useCallback(async (fn: () => Promise<void>): Promise<void> => {
    setPendingActions(count => count + 1)
    try {
      await fn()
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err))
    } finally {
      setPendingActions(count => count - 1)
    }
  }, [notify])

  const baseRequest = useRef<AbortController | null>(null)
  const summaryRevision = useRef(0)
  const refreshSummaries = useCallback(async (signal: AbortSignal): Promise<void> => {
    const revision = ++summaryRevision.current
    const summaries = await api.listBases(signal)
    if (revision === summaryRevision.current && !signal.aborted) setBases(summaries)
  }, [api])

  const { documentIndex, stats, listError, progress, resetSnapshot, loadBase, reloadDocuments, setPollKick,
    remote, navigate, changingPage } =
    useDocumentSnapshot(api, selectedBaseId, selectedBaseRef, refreshSummaries, watchScan, canSync)
  const busy = pendingActions > 0 || (selectedBaseId !== null && stats === null && listError === null)

  const refreshBases = useCallback(async (): Promise<void> => {
    if (!mounted.current) return
    baseRequest.current?.abort()
    const request = new AbortController()
    baseRequest.current = request
    const { signal } = request
    const summaries = ++summaryRevision.current
    const revision = toggleRevision.current
    try {
      const [nextBases, nextConfig, nextGroups, nextToggle] = await Promise.all([
        api.listBases(signal),
        canConfigure ? api.getConfig(signal) : Promise.resolve(null),
        api.listGroups(signal),
        toggleWrites.current.then(() => api.getKnowledgeToggle(signal)),
      ])
      if (signal.aborted) return
      if (summaries === summaryRevision.current) setBases(nextBases)
      setGlobalConfig(nextConfig)
      setGroups(nextGroups)
      if (revision === toggleRevision.current) {
        confirmedToggle.current = nextToggle
        setToggle(nextToggle)
      }
    } catch (error) {
      if (signal.aborted) return
      request.abort()
      throw error
    } finally {
      if (baseRequest.current === request) baseRequest.current = null
    }
  }, [api, canConfigure])

  useEffect(() => {
    void run(refreshBases)
    return () => baseRequest.current?.abort()
  }, [run, refreshBases])

  const updateToggle = useCallback((next: InvocationToggle): void => {
    const revision = ++toggleRevision.current
    setToggle(next)
    toggleWrites.current = toggleWrites.current.then(async () => {
      try {
        const saved = await api.setKnowledgeToggle(next)
        confirmedToggle.current = saved
        if (revision === toggleRevision.current) {
          setToggle(saved)
          notify('success', t('save'))
        }
      } catch (error) {
        if (revision === toggleRevision.current) {
          setToggle(confirmedToggle.current)
          notify('error', error instanceof Error ? error.message : String(error))
        }
      }
    })
  }, [api, notify, t])

  const importTargetSeq = useRef(0)

  const selectBase = useCallback(async (id: string): Promise<void> => {
    if (!mounted.current) return
    ++importTargetSeq.current
    selectedBaseRef.current = id
    returnPoint.current = null
    setDirectoryScans([])
    setContextMenu(null)
    setSelectedBaseId(id)
    setSelectedDocId(null)
    setCurrentDirectoryId(null)
    setCheckedDocIds(new Set())
    setRecall(emptyRecallDraft)
    setRagOpen(false)
    setRecallOpen(false)
    setPage(0)
    setDocFilter('')
    await loadBase(id)
  }, [loadBase])

  const openDocument = useCallback((id: string, mode: 'preview' | 'chunks'): void => {
    returnPoint.current = { id, top: mainRef.current?.scrollTop ?? 0 }
    setSelectedDocId(id)
    setDetailMode(mode)
  }, [])

  const drillIntoDirectory = useCallback((directoryId: string): void => {
    ++importTargetSeq.current
    navigate(directoryId, '', 0)
    setSelectedDocId(null)
    setCurrentDirectoryId(directoryId)
    setCheckedDocIds(new Set())
    setPage(0)
    setDocFilter('')
  }, [navigate])

  const navigateUp = useCallback((): void => {
    ++importTargetSeq.current
    const current = currentDirectoryId !== null ? documentIndex.byId.get(currentDirectoryId) : undefined
    navigate(current?.parentDirectoryId ?? null, '', 0)
    setCurrentDirectoryId(current?.parentDirectoryId ?? null)
    setCheckedDocIds(new Set())
    setPage(0)
    setDocFilter('')
  }, [currentDirectoryId, documentIndex, navigate])

  // ── base actions ────────────────────────────────────────────────────────

  const createBase = useCallback(async (name: string, description: string, group?: string): Promise<void> => {
    await run(async () => {
      const created = await api.createBase(name, description, group ?? '')
      notify('success', `${t('newBase')}: ${name}`)
      setDialog(null)
      await refreshBases()
      await selectBase(created.id)
    })
  }, [api, run, refreshBases, selectBase, notify, t])

  const renameBase = useCallback(async (base: BaseSummary, name: string): Promise<void> => {
    await run(async () => {
      await api.updateBase(base.id, { name, description: base.description })
      notify('success', t('save'))
      setDialog(null)
      await refreshBases()
    })
  }, [api, run, refreshBases, notify, t])

  // ── group actions ────────────────────────────────────────────────────────

  const createGroup = useCallback(async (name: string, forBaseId?: string): Promise<void> => {
    await run(async () => {
      const next = await api.createGroup(name)
      setGroups(next)
      if (forBaseId !== undefined) await api.updateBase(forBaseId, { group: name })
      notify('success', `${t('newGroup')}: ${name}`)
      setDialog(null)
      await refreshBases()
    })
  }, [api, run, refreshBases, notify, t])

  const renameGroup = useCallback(async (from: string, to: string): Promise<void> => {
    await run(async () => {
      setGroups(await api.renameGroup(from, to))
      notify('success', t('save'))
      setDialog(null)
      await refreshBases()
    })
  }, [api, run, refreshBases, notify, t])

  const deleteGroup = useCallback(async (name: string): Promise<void> => {
    await run(async () => {
      await api.deleteGroup(name)
      notify('success', `${t('delete')}: ${name}`)
      setDialog(null)
      await refreshBases()
    })
  }, [api, run, refreshBases, notify, t])

  const moveBase = useCallback(async (base: BaseSummary, group?: string): Promise<void> => {
    await run(async () => {
      // `group: ''` (not undefined) so the server clears the group: an
      // undefined field is dropped by JSON serialization and would leave a
      // base stuck in its old group when moving to 未分组.
      await api.updateBase(base.id, { group: group ?? '' })
      await refreshBases()
    })
  }, [api, run, refreshBases])

  const removeBase = useCallback(async (base: BaseSummary): Promise<void> => {
    await run(async () => {
      await api.deleteBase(base.id)
      notify('success', `${t('delete')}: ${base.name}`)
      if (selectedBaseRef.current === base.id) {
        ++importTargetSeq.current
        selectedBaseRef.current = null
        setDirectoryScans([])
        setSelectedBaseId(null)
        resetSnapshot()
        setRecall(emptyRecallDraft)
      }
      setDialog(null)
      await refreshBases()
    })
  }, [api, run, refreshBases, resetSnapshot, notify, t])

  const saveBaseConfig = useCallback(async (): Promise<void> => {
    notify('success', t('save'))
    await Promise.all([reloadDocuments(), api.getConfig().then(setGlobalConfig)])
  }, [api, notify, reloadDocuments, t])

  // ── document actions ─────────────────────────────────────────────────────

  const onImported = useCallback((label: string): void => {
    notify('success', `${label} ${t('uploaded')}`)
    setDialog(null)
    void run(reloadDocuments)
  }, [notify, run, reloadDocuments, t])

  const promptForUrl = useCallback((): void => {
    if (selectedBaseId === null) return
    setDialog({ kind: 'addUrl' })
  }, [selectedBaseId])

  const addUrl = useCallback((url: string): void => {
    if (selectedBaseId === null) return
    const trimmed = url.trim()
    if (trimmed === '') return
    void run(async () => {
      try {
        await api.addUrlDocument(selectedBaseId, trimmed, currentDirectoryId ?? undefined)
        onImported(trimmed)
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err))
      }
    })
  }, [api, run, onImported, notify, selectedBaseId, currentDirectoryId])

  const promptForPath = useCallback((): void => {
    if (selectedBaseId === null) return
    setDialog({ kind: 'addPath' })
  }, [selectedBaseId])

  /** Report a directory sync truthfully. A re-import of an unchanged directory
   *  has nothing to create, so presenting only the created count told the user
   *  "0 documents" for a sync that confirmed every file — and a sync with per-file
   *  failures presented the successes as an overall success. */
  const notifySync = useCallback((label: string, sync: DirectorySyncResult | DirectorySyncRun): void => {
    const parts: string[] = []
    if (sync.created > 0) parts.push(`${t('syncCreated')} ${sync.created}`)
    if (sync.updated > 0) parts.push(`${t('syncUpdated')} ${sync.updated}`)
    if (sync.deleted > 0) parts.push(`${t('syncDeleted')} ${sync.deleted}`)
    if (sync.unchanged > 0) parts.push(`${t('syncUnchanged')} ${sync.unchanged}`)
    if (sync.failed > 0) parts.push(`${t('syncFailed')} ${sync.failed}`)
    const summary = parts.join(' · ')
    if (sync.failed > 0 || sync.status === 'failed') {
      let reason: string | undefined
      if ('items' in sync) {
        const first = sync.items.find(item => item.action === 'failed' && item.error !== undefined)
        if (first?.error) reason = `${first.relativePath}: ${first.error.message}`
      } else reason = sync.error
      notify(sync.status === 'failed' ? 'error' : 'warning', `${label} · ${summary}${reason ? ` — ${reason}` : ''}`)
      return
    }
    if (sync.created + sync.updated + sync.deleted === 0) {
      notify('info', `${label} · ${t('syncNoChanges')}${sync.unchanged > 0 ? ` (${t('syncUnchanged')} ${sync.unchanged})` : ''}`)
      return
    }
    notify('success', `${label} · ${summary}`)
  }, [notify, t])

  const finishScan = useCallback((scan: DirectoryScanProgress, snapshot: DirectoryScanSnapshot): void => {
    if (selectedBaseRef.current !== selectedBaseId) return
    setDirectoryScans(current => current.filter(item => item.runId !== scan.runId || item.sourceId !== scan.sourceId))
    if (snapshot.active) watchScan(snapshot.active)
    if (snapshot.last?.runId === scan.runId) notifySync(scan.title, snapshot.last)
    else if (!snapshot.active) notify('warning', `${scan.title} · ${t('directoryScanUnconfirmed')}`)
    void run(() => reloadDocuments())
  }, [selectedBaseId, watchScan, notifySync, notify, t, run, reloadDocuments])

  const requestDirectoryRescan = useCallback(async (doc: DocumentSummary): Promise<void> => {
    const runId = globalThis.crypto.randomUUID?.() ?? Array.from(globalThis.crypto.getRandomValues(new Uint32Array(4))).join('-')
    const scan = { runId, sourceId: doc.id, title: doc.title, processed: 0 }
    let snapshot: DirectoryScanSnapshot
    try {
      snapshot = await api.startDirectoryRescan(doc.id, runId)
    } catch (startError) {
      // A lost acknowledgement can arrive after the host accepted the scan.
      // Reconcile through GET; repeating POST could enqueue a second pass.
      try { snapshot = await api.getDirectoryRescan(doc.id) }
      catch {
        if (selectedBaseRef.current === doc.baseId) watchScan(scan)
        return
      }
      if (!snapshot.active && snapshot.last?.runId !== runId) throw startError
    }
    if (selectedBaseRef.current !== doc.baseId) return
    if (snapshot.active) watchScan(snapshot.active)
    else finishScan(scan, snapshot)
  }, [api, watchScan, finishScan])

  const addPath = useCallback((path: string): void => {
    if (selectedBaseId === null) return
    const trimmed = path.trim()
    if (trimmed === '') return
    void run(async () => {
      try {
        const result = await api.importFromPath(selectedBaseId, trimmed)
        setDialog(null)
        if (result.sync !== undefined) {
          notifySync(t('tabPath'), result.sync)
        } else if (result.errors.length > 0) {
          notify('warning', t('pathImportPartial')
            .replace('{count}', String(result.imported))
            .replace('{errors}', String(result.errors.length)))
        } else {
          notify('success', `${t('tabPath')}: ${result.imported}`)
        }
        await reloadDocuments()
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err))
      }
    })
  }, [api, run, reloadDocuments, notify, notifySync, selectedBaseId, t])

  const promptForSourcePath = useCallback((source: BaseSourceInfo): void => {
    if (selectedBaseId === null) return
    setDialog({ kind: 'editSourcePath', sourceId: source.sourceId, initial: source.sourcePath ?? '' })
  }, [selectedBaseId])

  const editSourcePath = useCallback((sourceId: string, path: string): void => {
    if (selectedBaseId === null) return
    const trimmed = path.trim()
    if (trimmed === '') return
    void run(async () => {
      try {
        const result = await api.setBaseSourcePath(selectedBaseId, sourceId, trimmed)
        setDialog(null)
        notify('success', `${t('sourcePathEdit')}: ${result.set}`)
        await reloadDocuments()
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err))
      }
    })
  }, [api, run, reloadDocuments, notify, selectedBaseId, t])

  const addText = useCallback((title: string, content: string): void => {
    if (selectedBaseId === null) return
    void run(async () => {
      try {
        await api.addTextDocument(selectedBaseId, title, content, currentDirectoryId ?? undefined)
        setDialog(null)
        notify('success', `${t('tabText')}: ${title}`)
        // Every sibling import path reloads; without this the note was created
        // but invisible in the table (nothing else refreshes while idle), so the
        // user's natural reaction was to add it a second time.
        await reloadDocuments()
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err))
      }
    })
  }, [api, run, notify, reloadDocuments, selectedBaseId, currentDirectoryId, t])

  // Cherry Studio parity: every picked file becomes a row immediately (parsing
  // status) and the per-base worker pool processes them in the background; the
  // 800ms status poll keeps the list live. Failures stay visible in the list
  // as red failed rows (hover shows the reason), like Cherry's failed items.
  // A batch with same-name files opens the conflict dialog (Cherry's
  // KnowledgeAddConflictDialog) before anything is submitted; the chosen
  // resolution then applies to the whole batch.
  const [pendingConflict, setPendingConflict] = useState<{ files: File[]; conflicts?: string[]; target: number } | null>(null)
  /** Conflict resolution in flight — buttons show loading and the dialog cannot be closed mid-resolution. */
  const [pendingResolution, setPendingResolution] = useState<'rename' | 'replace' | null>(null)

  /** Somewhere to land a rejected file import. Both entry points invoke the
   *  runner with a bare `void`, and its detect/submit rounds sit outside the
   *  per-file try, so a rejected batch (host down, unsupported type, offline)
   *  used to produce NO feedback at all plus an unhandled rejection. */
  const reportImportFailure = useCallback((err: unknown): void => {
    notify('error', err instanceof Error ? err.message : String(err))
  }, [notify])

  const runFileImport = useCallback(async (files: File[], conflict?: 'rename' | 'replace'): Promise<void> => {
    if (selectedBaseId === null || files.length === 0) return
    // The upload API caps the JSON body at 32MB (base64 → ~24MB of file).
    // Reject oversized files up front with a clear message instead of a
    // server-side 500.
    const oversized = files.filter(file => file.size > MAX_UPLOAD_BYTES)
    const accepted = files.filter(file => file.size <= MAX_UPLOAD_BYTES)
    for (const file of oversized) notify('warning', t('fileTooLarge').replace('{name}', file.name))
    if (accepted.length === 0) return
    const nameOf = (file: File): string => file.webkitRelativePath || file.name
    // Cherry's server-authoritative detect: one round reports every collision
    // (existing documents AND batch-internal duplicates) without adding
    // anything, so the conflict dialog is authoritative and never stale.
    if (conflict === undefined) {
      const target = importTargetSeq.current
      const detect = await api.addFiles(
        selectedBaseId,
        accepted.map(file => ({ fileName: nameOf(file) })),
        'detect',
        currentDirectoryId ?? undefined,
      )
      if (detect.status === 'conflicts') {
        // The follow-up request uses the active directory. Never offer to
        // replace files there based on conflicts detected in a previous one.
        if (target !== importTargetSeq.current) {
          notify('warning', t('importTargetChanged'))
          return
        }
        setPendingConflict({ files: accepted, conflicts: detect.conflicts, target })
        return
      }
      // Base64 expansion applies to the combined payload. Keep the same
      // headroom as a single upload and send larger batches one file at a time.
      if (detect.status !== 'clean') return
      if (accepted.reduce((sum, file) => sum + file.size, 0) <= MAX_UPLOAD_BYTES) {
        const result = await api.addFiles(
          selectedBaseId,
          await Promise.all(accepted.map(async file => ({
            fileName: nameOf(file),
            mimeType: file.type || 'application/octet-stream',
            contentBase64: await readFileAsBase64(file),
          }))),
          'rename',
          currentDirectoryId ?? undefined,
        )
        await reloadDocuments()
        if (result.status === 'added') {
          const skipped = result.accepted.filter(doc => doc.skipped === true).length
          const imported = result.accepted.length - skipped
          if (skipped > 0) notify('info', `${t('uploaded')} ${imported} · ${t('conflictSkipped')} ${skipped}`)
          else notify('success', `${accepted.length} ${t('uploaded')}`)
        }
        return
      }
    }
    const effective = conflict ?? 'rename'
    notify('info', `${accepted.length} ${t('uploaded')}…`)
    // Resolved strategy: submit the batch under it. Per-file failure isolation:
    // one bad file must not abort the rest silently — failures are collected
    // and surfaced in a single error toast, successes counted separately.
    let failed = 0
    let skipped = 0
    let firstError = ''
    for (const file of accepted) {
      try {
        const contentBase64 = await readFileAsBase64(file)
        // Files added while inside a directory land IN that directory
        // (Cherry disables adding inside directories; carrying the parent id
        // keeps the drill-down consistent instead of silently dropping the
        // file at the base root).
        const result = await api.addFileDocument(selectedBaseId, nameOf(file), file.type || 'application/octet-stream', contentBase64, effective, currentDirectoryId ?? undefined)
        if (result.skipped === true) skipped += 1
      } catch (err) {
        failed += 1
        if (firstError === '') firstError = err instanceof Error ? err.message : String(err)
      }
    }
    await reloadDocuments()
    const imported = accepted.length - failed - skipped
    if (failed === 0 && skipped === 0) {
      notify('success', `${accepted.length} ${t('uploaded')}`)
    } else {
      if (imported > 0) notify('success', `${imported}/${accepted.length} ${t('uploaded')}`)
      if (skipped > 0) notify('warning', `${skipped} ${t('conflictSkipped')}`)
      if (failed > 0) notify('error', `${failed} ${t('importFailed')}: ${firstError}`)
    }
  }, [api, notify, reloadDocuments, selectedBaseId, currentDirectoryId, t])

  const resolveConflict = useCallback((resolution: 'rename' | 'replace' | 'cancel'): void => {
    if (pendingConflict === null || pendingResolution !== null) return
    const { files } = pendingConflict
    setPendingConflict(null)
    if (resolution !== 'cancel') {
      if (pendingConflict.target !== importTargetSeq.current) {
        notify('warning', t('importTargetChanged'))
        return
      }
      setPendingResolution(resolution)
      void runFileImport(files, resolution).finally(() => setPendingResolution(null)).catch(reportImportFailure)
    }
  }, [pendingConflict, pendingResolution, runFileImport, reportImportFailure, notify, t])

  const conflictRef = useRef<HTMLDivElement>(null)
  useEffect(() => listenForEscape(conflictRef.current, () => resolveConflict('cancel')), [resolveConflict])

  // ── drag & drop upload (Cherry Studio drops files onto the knowledge list) ──

  const dragCarriesFiles = (event: DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes('Files')

  const handleDragEnter = useCallback((event: DragEvent): void => {
    if (!dragCarriesFiles(event)) return
    event.preventDefault()
    dragDepth.current += 1
    setDragOver(true)
  }, [])

  const handleDragOver = useCallback((event: DragEvent): void => {
    if (dragCarriesFiles(event)) event.preventDefault()
  }, [])

  const handleDragLeave = useCallback((): void => {
    dragDepth.current = Math.max(0, dragDepth.current - 1)
    if (dragDepth.current === 0) setDragOver(false)
  }, [])

  const handleDrop = useCallback((event: DragEvent): void => {
    if (!dragCarriesFiles(event)) return
    event.preventDefault()
    dragDepth.current = 0
    setDragOver(false)
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length === 0) return
    // The drop path bypasses the file picker's accept filter — filter to
    // supported extensions (Cherry's unsupported-files skip) and cap the
    // batch like a picked selection instead of shipping binaries to the API.
    if (files.length > MAX_FILES) {
      notify('warning', t('tooManyFiles').replace('{count}', String(MAX_FILES)))
      return
    }
    const supported = files.filter(file => {
      const dot = file.name.lastIndexOf('.')
      const ext = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : ''
      return SUPPORTED_IMPORT_EXTENSIONS.has(ext)
    })
    if (supported.length === 0) {
      notify('warning', t('noSupportedFiles'))
      return
    }
    if (supported.length < files.length) {
      notify('warning', t('unsupportedFilesSkipped').replace('{count}', String(files.length - supported.length)))
    }
    void runFileImport(supported).catch(reportImportFailure)
  }, [runFileImport, notify, t])

  const runDirectoryImport = useCallback(async (files: File[]): Promise<void> => {
    if (selectedBaseId === null || files.length === 0) return
    // Cherry's directory scan only picks up supported files and skips hidden
    // entries — mirror that here so a folder of mixed content imports
    // cleanly instead of shipping unsupported binaries to the parser.
    const supported = files.filter(file => {
      const rel = file.webkitRelativePath || file.name
      if (rel.split('/').some(segment => segment.startsWith('.'))) return false
      const dot = file.name.lastIndexOf('.')
      const ext = dot >= 0 ? file.name.slice(dot + 1).toLowerCase() : ''
      return SUPPORTED_IMPORT_EXTENSIONS.has(ext)
    })
    const skippedCount = files.length - supported.length
    if (supported.length === 0) {
      notify('warning', t('noSupportedFiles'))
      return
    }
    const rel = (file: File): string => file.webkitRelativePath || file.name
    const segments = (file: File): string[] => rel(file).split('/')
    const rootName = segments(supported[0])[0] ?? 'folder'
    notify('info', `${t('tabDir')}: ${supported.length} ${t('uploaded')}…`)
    // Counters live OUTSIDE the try so the success toast below can read them
    // even when the per-file loop never ran (whole-batch failure).
    let oversizedCount = 0
    let submitted = 0
    let failed = 0
    let firstError = ''
    try {
      // 1. collect unique directory paths (excluding the root) sorted by depth
      const dirPaths = new Set<string>()
      for (const file of supported) {
        const parts = segments(file)
        for (let i = 1; i < parts.length - 1; i += 1) dirPaths.add(parts.slice(0, i + 1).join('/'))
      }
      const sortedDirs = [...dirPaths].sort((a, b) => a.split('/').length - b.split('/').length)
      // 2. create the root directory container, then nested directories
      const dirId = new Map<string, string>()
      const root = await api.createDirectory(selectedBaseId, rootName, currentDirectoryId ?? undefined)
      dirId.set(rootName, root.id)
      for (const dirPath of sortedDirs) {
        const parts = dirPath.split('/')
        const parentPath = parts.slice(0, -1).join('/')
        const created = await api.createDirectory(selectedBaseId, parts[parts.length - 1], dirId.get(parentPath))
        dirId.set(dirPath, created.id)
      }
      // 3. submit every file under its directory — rows land immediately and
      //    the background pool processes them (Cherry: whole directory, no cap)
      for (const file of supported) {
        if (file.size > MAX_UPLOAD_BYTES) {
          oversizedCount += 1
          notify('warning', t('fileTooLarge').replace('{name}', file.name))
          continue
        }
        const parts = segments(file)
        const dirPath = parts.slice(0, -1).join('/')
        const parentId = dirPath === rootName || dirPath === '' ? root.id : dirId.get(dirPath)
        try {
          const contentBase64 = await readFileAsBase64(file)
          await api.addFileDocument(selectedBaseId, file.name, file.type || 'application/octet-stream', contentBase64, undefined, parentId)
          submitted += 1
        } catch (err) {
          // One bad file must not abort the whole directory import.
          failed += 1
          if (firstError === '') firstError = err instanceof Error ? err.message : String(err)
        }
      }
      if (oversizedCount > 0) {
        notify('warning', t('fileTooLarge').replace('{name}', `${oversizedCount} files`))
      }
      if (failed > 0) {
        notify('warning', `${submitted}/${supported.length - oversizedCount} ${t('uploaded')}`)
        notify('error', `${failed} ${t('importFailed')}: ${firstError}`)
      }
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err))
    }
    await reloadDocuments()
    // Only claim success for work that happened: the toast used to fire outside
    // the try, so a failed directory import showed the error AND "0 uploaded".
    if (submitted > 0) notify('success', `${submitted} ${t('uploaded')}`)
    if (skippedCount > 0) notify('info', t('skippedFiles').replace('{count}', String(skippedCount)))
  }, [api, notify, reloadDocuments, selectedBaseId, currentDirectoryId, t])

  const renameDocument = useCallback(async (doc: DocumentSummary, title: string): Promise<void> => {
    await run(async () => {
      await api.renameDocument(doc.id, title)
      notify('success', t('save'))
      setDialog(null)
      await reloadDocuments()
    })
  }, [api, run, reloadDocuments, notify, t])

  const removeDocument = useCallback(async (doc: DocumentSummary, recursive = false): Promise<void> => {
    await run(async () => {
      // A non-empty directory takes its whole subtree with it, so the exact
      // scope is fetched and confirmed before any destructive call is issued.
      if (!recursive) {
        const impact = await api.getDeleteImpact(doc.id)
        if (impact.requiresRecursive) {
          setDialog({ kind: 'confirmCascadeDelete', doc, impact })
          return
        }
      }
      await api.deleteDocument(doc.id, recursive)
      notify('success', `${t('delete')}: ${doc.title}`)
      if (selectedDocId === doc.id) { setSelectedDocId(null) }
      setDialog(null)
      await reloadDocuments()
    })
  }, [api, run, reloadDocuments, notify, selectedDocId, t])

  // Walk a batch in one pass. Set iteration visits appended descendants and
  // terminates even for cyclic legacy metadata, without recursive stack growth.
  const collectSubtreeIds = useCallback((roots: readonly string[]): Set<string> => {
    const ids = new Set(roots)
    for (const id of ids) {
      for (const child of documentIndex.children.get(id) ?? []) ids.add(child.id)
    }
    return ids
  }, [documentIndex])

  // The host folds a delete selection to its outermost roots before writing, so
  // the impact preview has to fold it the same way or a directory would be
  // counted twice — once as itself and once as its parent's descendant.
  const outermostSelectedIds = useCallback((ids: readonly string[]): string[] => {
    const selected = new Set(ids)
    const { byId } = documentIndex
    return ids.filter(id => {
      let parentId = byId.get(id)?.parentDirectoryId
      const visited = new Set<string>()
      while (parentId !== undefined && !visited.has(parentId)) {
        if (selected.has(parentId)) return false
        visited.add(parentId)
        parentId = byId.get(parentId)?.parentDirectoryId
      }
      return true
    })
  }, [documentIndex])

  // Impact lines for the cascading-delete confirmation, summed over the roots
  // the host reported so the dialog names the exact scope being destroyed.
  const cascadeImpactDetails = useCallback((impacts: readonly DeleteImpact[]): string[] => {
    const sum = (pick: (impact: DeleteImpact) => number): number => impacts.reduce((total, impact) => total + pick(impact), 0)
    return [
      `${t('cascadeImpactDirectories')}: ${sum(impact => impact.directories)}`,
      `${t('cascadeImpactFiles')}: ${sum(impact => impact.files)}`,
      `${t('cascadeImpactChunks')}: ${sum(impact => impact.chunks)}`,
      `${t('cascadeImpactSnapshots')}: ${sum(impact => impact.rawSnapshots)}`,
    ]
  }, [t])

  const reindexDoc = useCallback(async (doc: DocumentSummary, mode?: 'reparse' | 'rechunk'): Promise<void> => {
    const isBound = Boolean(doc.bound ?? doc.sourcePath !== undefined)
    let effectiveMode = mode
    if (isBound && effectiveMode === undefined) {
      if (doc.sourceType === 'directory' && canConfigure) {
        await run(() => requestDirectoryRescan(doc))
        return
      }
      if (!canConfigure) effectiveMode = 'reparse'
    }
    // Optimistic: mark the folder and its WHOLE subtree (all nesting levels)
    // as processing immediately — a fast reindex would otherwise finish
    // before any poll observes it, leaving deep folders/files on 'ready'.
    const optimisticIds = collectSubtreeIds([doc.id])
    setOptimisticProcessing(prev => new Set([...prev, ...optimisticIds]))
    // Kick the poll BEFORE the request: the host reindexes synchronously and
    // rows flip parsing → embedding NN% server-side while the request is in
    // flight — the poll must be running to surface that live state (Cherry's
    // reindex job reports progress continuously).
    setPollKick(kick => kick + 1)
    await run(async () => {
      const result = await api.reindexDocument(doc.id, effectiveMode)
      // A directory rescan reports per-file outcomes: without them a rescan whose
      // files all failed still showed the green "reindexed" toast (issue #20).
      if (result.sync !== undefined) notifySync(`${t('reindexDone')}: ${doc.title}`, result.sync)
      else notify('success', `${t('reindexDone')}: ${doc.title}`)
      await reloadDocuments()
    })
    setOptimisticProcessing(prev => {
      const next = new Set(prev)
      for (const id of optimisticIds) next.delete(id)
      return next
    })
  }, [api, canConfigure, run, reloadDocuments, notify, notifySync, t, collectSubtreeIds, requestDirectoryRescan])

  const refreshUrlDoc = useCallback(async (doc: DocumentSummary): Promise<void> => {
    await run(async () => {
      const result = await api.refreshUrlDocument(doc.id)
      notify('success', result.changed
        ? `${t('urlRefreshed')}: ${doc.title}`
        : `${t('urlUnchanged')}: ${doc.title}`)
      if (selectedDocId === doc.id) { setSelectedDocId(null) }
      await reloadDocuments()
    })
  }, [api, run, reloadDocuments, notify, selectedDocId, t])

  const cancelProcessing = useCallback(async (doc: DocumentSummary): Promise<void> => {
    try {
      const result = await api.cancelProcessing(doc.id)
      if (result.cancelled) notify('info', `${t('cancel')}: ${doc.title}`)
      await reloadDocuments()
    } catch (error) {
      notify('error', error instanceof Error ? error.message : String(error))
    }
  }, [api, notify, reloadDocuments, t])

  // ── bulk selection ────────────────────────────────────────────────────────

  const directory = documentIndex.children.get(currentDirectoryId)
  const { page, count, renderedDocuments, rowGroups } = useDirectoryPage(directory, docFilter, requestedPage, remote)
  const hasRows = (remote?.total ?? directory?.length ?? 0) > 0
  const listRef = useCallback((node: HTMLDivElement | null) => {
    if (node) node.inert = changingPage
  }, [changingPage])
  // A checkbox belongs only to the current, filtered page. A snapshot that
  // removes a row must also drop its check, even if the ID later returns.
  const checkedDocs = useMemo(() =>
    renderedDocuments.filter(doc => checkedDocIds.has(doc.id)), [renderedDocuments, checkedDocIds])
  const allChecked = renderedDocuments.length > 0 && checkedDocs.length === renderedDocuments.length
  const someChecked = checkedDocs.length > 0 && !allChecked
  const currentSelection = useRef(new Set<string>())
  useLayoutEffect(() => {
    const selected = new Set(checkedDocs.map(doc => doc.id))
    currentSelection.current = selected
    if (selected.size !== checkedDocIds.size) setCheckedDocIds(selected)
    return () => { currentSelection.current = new Set() }
  }, [checkedDocs, checkedDocIds.size])
  useLayoutEffect(() => {
    if (!changingPage && page !== requestedPage) setPage(page)
  }, [page, requestedPage, changingPage])
  useLayoutEffect(() => {
    returnPoint.current = null
    if (mainRef.current) mainRef.current.scrollTop = 0
  }, [selectedBaseId, currentDirectoryId])
  useLayoutEffect(() => {
    const main = mainRef.current
    if (!main) return
    if (selectedDocId !== null) {
      main.scrollTop = 0
      main.querySelector<HTMLButtonElement>('.kb-detail-back')?.focus({ preventScroll: true })
    } else if (returnPoint.current) {
      const { top, id } = returnPoint.current
      returnPoint.current = null
      main.scrollTop = top
      const opener = Array.from(main.querySelectorAll<HTMLButtonElement>('.kb-doc-open'))
        .find(button => button.dataset.docId === id)
      opener?.focus({ preventScroll: true })
    }
  }, [selectedDocId])
  // Keep the toolbar in place while typing. Only scroll this pane, and
  // only if the start of the result set is already above the viewport.
  const showResultsStart = (): void => {
    const main = mainRef.current
    const table = tableRef.current
    if (!main || !table || main.scrollTop === 0) return
    const delta = table.getBoundingClientRect().top - main.getBoundingClientRect().top
    if (delta < -1) main.scrollTop += delta
  }
  const changePage = (next: number): void => {
    showResultsStart()
    setCheckedDocIds(new Set())
    setContextMenu(null)
    navigate(currentDirectoryId, docFilter, next)
    setPage(next)
  }
  const changeFilter = (next: string): void => {
    showResultsStart()
    setCheckedDocIds(new Set())
    setContextMenu(null)
    navigate(currentDirectoryId, next, 0)
    setPage(0)
    setDocFilter(next)
  }

  const toggleDoc = useCallback((id: string, next: boolean): void => {
    setCheckedDocIds(prev => {
      const nextSet = new Set(prev)
      if (next) nextSet.add(id)
      else nextSet.delete(id)
      return nextSet
    })
  }, [])

  const toggleAll = useCallback((): void => {
    setCheckedDocIds(allChecked ? new Set() : new Set(renderedDocuments.map(doc => doc.id)))
  }, [allChecked, renderedDocuments])

  const bulkReindex = useCallback(async (): Promise<void> => {
    // Skip rows still processing up front (Cherry's bulk gate: only
    // completed/failed items are reindexable) so the batch is never rejected.
    const reindexable = checkedDocs.filter(doc => doc.status !== 'processing')
    const skipped = checkedDocs.length - reindexable.length
    if (reindexable.length === 0) {
      notify('warning', t('bulkReindexNone'))
      return
    }
    const rootIds = new Set(outermostSelectedIds(reindexable.map(doc => doc.id)))
    const roots = reindexable.filter(doc => rootIds.has(doc.id))
    const bound = canConfigure ? roots.filter(doc => doc.sourceType === 'directory' && Boolean(doc.bound ?? doc.sourcePath !== undefined)) : []
    const queuedIds = new Set(bound.map(doc => doc.id))
    const ordinary = roots.filter(doc => !queuedIds.has(doc.id))
    const optimisticIds = collectSubtreeIds(ordinary.map(doc => doc.id))
    setOptimisticProcessing(prev => new Set([...prev, ...optimisticIds]))
    setPollKick(kick => kick + 1)
    await run(async () => {
      for (const doc of bound) {
        try { await requestDirectoryRescan(doc) }
        catch (error) { notify('error', `${doc.title} · ${error instanceof Error ? error.message : String(error)}`) }
      }
      if (ordinary.length === 0) {
        if (skipped > 0) notify('info', `${t('bulkReindexSkipped')} ${skipped}`)
        setCheckedDocIds(new Set())
        return
      }
      const result = await api.reindexDocuments(ordinary.map(doc => doc.id), !canConfigure ? 'reparse' : undefined)
      const totalSkipped = skipped + (result.skipped ?? 0)
      const failed = result.failed ?? 0
      const summary = `${t('reindexDone')} ${result.reindexed}${totalSkipped > 0 ? ` · ${t('bulkReindexSkipped')} ${totalSkipped}` : ''}${failed > 0 ? ` · ${t('syncFailed')} ${failed}` : ''}`
      // A batch with failures must not report plain success (issue #20).
      if (failed > 0) {
        const first = result.items.find(item => item.action === 'failed' && item.error !== undefined)
        notify('warning', `${summary}${first?.error !== undefined ? ` — ${first.relativePath}: ${first.error.message}` : ''}`)
      } else {
        notify('success', summary)
      }
      setCheckedDocIds(new Set())
      await reloadDocuments()
    })
    setOptimisticProcessing(prev => {
      const next = new Set(prev)
      for (const id of optimisticIds) next.delete(id)
      return next
    })
  }, [api, canConfigure, run, reloadDocuments, notify, checkedDocs, t, collectSubtreeIds, outermostSelectedIds, requestDirectoryRescan])

  const bulkDelete = useCallback(async (ids: string[], recursive = false): Promise<void> => {
    // Keep the exact IDs the user confirmed. Selection may change while the
    // host computes impacts or before the second, recursive confirmation.
    const confirmed = new Set(ids)
    const stillSelected = (): boolean => {
      if (ids.length > 0 && sameSet(confirmed, currentSelection.current)) return true
      setDialog(current => current?.kind === 'confirmCascadeBulkDelete' ? null : current)
      notify('warning', t('selectionChanged'))
      return false
    }
    if (!stillSelected()) return
    await run(async () => {
      if (!recursive) {
        // Fold to the outermost roots first: the host deletes exactly that set,
        // so the preview must report the same scope instead of double-counting
        // a directory together with its own descendants.
        const roots = outermostSelectedIds(ids)
        const impacts = new Array<DeleteImpact>(roots.length)
        // Bound simultaneous impact requests and stop dequeuing on a context
        // change. Preserve input order for confirmation even on slow storage.
        let cursor = 0
        const worker = async (): Promise<void> => {
          while (cursor < roots.length && sameSet(confirmed, currentSelection.current)) {
            const i = cursor++
            try {
              impacts[i] = await api.getDeleteImpact(roots[i]!)
            } catch (error) {
              cursor = roots.length
              throw error
            }
          }
        }
        await Promise.all(Array.from({ length: Math.min(6, roots.length) }, worker))
        if (!stillSelected()) return
        if (impacts.some(impact => impact.requiresRecursive)) {
          setDialog({ kind: 'confirmCascadeBulkDelete', ids, impacts })
          return
        }
      }
      const result = await api.deleteDocuments(ids, recursive)
      notify('success', `${t('delete')}: ${result.deleted}`)
      setCheckedDocIds(new Set())
      setDialog(null)
      await reloadDocuments()
    })
  }, [api, run, reloadDocuments, notify, t, outermostSelectedIds])

  const restoreBase = useCallback(async (name: string, config?: RestoreEmbeddingConfig): Promise<void> => {
    if (selectedBaseId === null) return
    await run(async () => {
      // Cherry's restore flow probes the new embedding model's dimension
      // before committing — a wrong-dimension/unavailable model fails the
      // restore up front instead of mid-rebuild.
      if (config !== undefined) {
        try {
          await api.probeEmbeddingDimensions({
            provider: config.provider,
            baseUrl: config.baseUrl,
            model: config.model,
            apiKey: config.apiKey,
          })
        } catch (error) {
          notify('error', `${t('dimensionProbeFailed')}: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
      }
      const created = await api.restoreBase(selectedBaseId, name, config !== undefined
        ? {
            embeddingProvider: config.provider,
            embeddingBaseUrl: config.baseUrl,
            embeddingModel: config.model,
            embeddingApiKey: config.apiKey,
          }
        : undefined)
      notify('success', `${t('rebuildBase')}: ${created.name}`)
      setDialog(null)
      await refreshBases()
      await selectBase(created.id)
    })
  }, [api, run, refreshBases, selectBase, notify, selectedBaseId, t])

  const selectedBase = bases.find(b => b.id === selectedBaseId) ?? null
  const setSyncInterval = useCallback((sourceId: string, minutes: number): void => {
    void run(async () => {
      await api.setDirectorySyncInterval(sourceId, minutes)
      await reloadDocuments()
      notify('success', t('save'))
    })
  }, [api, run, reloadDocuments, notify, t])

  const scanSource = (sourceId: string): void => {
    const doc = documentIndex.byId.get(sourceId)
    if (doc !== undefined) void reindexDoc(doc)
  }

  // The selected base's effective local embedding model (per-base config wins).
  const selectedBaseLocalModel = useMemo<string | null>(() => {
    if (selectedBase === null || globalConfig === null) return null
    const provider = selectedBase.config?.embeddingProvider ?? globalConfig.embeddingProvider
    if (provider !== 'local') return null
    const model = (selectedBase.config?.embeddingModel ?? globalConfig.embeddingModel).trim()
    return model === '' ? 'onnx-community/Qwen3-Embedding-0.6B-ONNX' : model
  }, [selectedBase, globalConfig])

  const localModelStatus = useLocalModelStatus(api, selectedBaseLocalModel)
  const selectedDoc = selectedDocId === null ? null : documentIndex.byId.get(selectedDocId) ?? null
  const lexicalOnly = (selectedBase?.config?.embeddingProvider ?? globalConfig?.embeddingProvider) === 'none'
  const currentDirectoryTitle = currentDirectoryId !== null ? documentIndex.byId.get(currentDirectoryId)?.title ?? '' : ''
  const addSourceMenu: MenuEntry[] = [
    { key: 'file', label: t('tabFile'), icon: <IconDoc size={15} />, onSelect: () => fileInputRef.current?.click() },
    { key: 'dir', label: t('tabDir'), icon: <IconFolder size={15} />, onSelect: () => dirInputRef.current?.click() },
    ...(canConfigure ? [{ key: 'path', label: t('tabPath'), icon: <IconFolderInput size={15} />, onSelect: () => promptForPath() }] : []),
    { key: 'url', label: t('tabUrl'), icon: <IconLink size={15} />, onSelect: () => promptForUrl() },
    { key: 'text', label: t('tabText'), icon: <IconPencil size={15} />, onSelect: () => setDialog({ kind: 'addText' }) },
  ]
  const addSourceTrigger = (expanded: boolean): JSX.Element => (
    <button type="button" className="kb-primary kb-add-source" style={style.primary} disabled={busy} aria-expanded={expanded}>
      <IconPlus size={15} />{t('addSource')}
    </button>
  )

  const docRowMenu = useCallback((doc: DocumentSummary): MenuEntry[] => {
    if (doc.sourceType === 'directory') {
      // Cherry's directory row menu: drill into it, reindex its subtree,
      // delete it (Cherry also shows view-chunks on a completed directory;
      // dsh directories carry no chunks of their own, so that entry is N/A).
      const isBound = Boolean(doc.bound ?? doc.sourcePath !== undefined)
      return [
        { key: 'open', label: t('openFolder'), icon: <IconFolderOpen size={14} />, onSelect: () => drillIntoDirectory(doc.id) },
        ...(canSync ? [
          { key: 'reindex', label: t(isBound && canConfigure ? 'directoryRescan' : 'reindexButton'), icon: <IconRefresh size={14} />, onSelect: () => void reindexDoc(doc) },
        ] : []),
        ...(canConfigure && doc.parentDirectoryId === undefined ? [{ key: 'bind-source', label: t(isBound ? 'sourcePathEdit' : 'directoryBind'),
          onSelect: () => promptForSourcePath({ sourceId: doc.id, kind: 'directory', text: doc.title, sourcePath: doc.sourcePath, ...(isBound ? { bound: true } : {}) }) }] : []),
        ...(canConfigure && doc.parentDirectoryId === undefined && isBound ? [{ key: 'sync-interval', label: t('directorySyncInterval'), children: [0, 5, 15, 60].map(minutes => ({
          key: `sync-${minutes}`, label: `${minutes === 0 ? t('directorySyncManual') : `${minutes} ${t('directorySyncMinutes')}`}${(doc.syncIntervalMinutes ?? 0) === minutes ? ' ✓' : ''}`,
          onSelect: () => setSyncInterval(doc.id, minutes),
        })) }] : []),
        ...(canSync ? [
          { key: 'sep' as const },
          { key: 'delete', label: t('delete'), danger: true, onSelect: () => setDialog({ kind: 'confirmDeleteDoc', doc }) },
        ] : []),
      ]
    }
    return [
      { key: 'preview', label: t('viewSource'), icon: <IconEye size={14} />, onSelect: () => void openDocument(doc.id, 'preview') },
      { key: 'chunks', label: t('viewChunks'), icon: <IconEye size={14} />, onSelect: () => void openDocument(doc.id, 'chunks') },
      ...(canSync ? [
        ...(doc.status === 'processing' || isPending(doc, lexicalOnly) || optimisticProcessing.has(doc.id)
          ? [{ key: 'cancel-processing', label: t('cancel'), onSelect: () => void cancelProcessing(doc) }] : []),
        { key: 'reindex', label: t('reindexButton'), icon: <IconRefresh size={14} />, onSelect: () => void reindexDoc(doc) },
        { key: 'reparse', label: t('reparseDocument'), icon: <IconRefresh size={14} />, onSelect: () => void reindexDoc(doc, 'reparse') },
        ...(doc.processing ? [{ key: 'rechunk', label: t('rechunkDocument'), icon: <IconRefresh size={14} />, onSelect: () => void reindexDoc(doc, 'rechunk') }] : []),
        ...(doc.sourceType === 'url'
          ? [{ key: 'refresh-url', label: t('refreshUrl'), icon: <IconRefresh size={14} />, onSelect: () => void refreshUrlDoc(doc) }]
          : []),
        { key: 'sep' as const },
        { key: 'delete', label: t('delete'), danger: true, onSelect: () => setDialog({ kind: 'confirmDeleteDoc', doc }) },
      ] : []),
    ]
  }, [t, canConfigure, canSync, drillIntoDirectory, reindexDoc, promptForSourcePath, setSyncInterval, openDocument, lexicalOnly,
    optimisticProcessing, cancelProcessing, refreshUrlDoc])

  return (
    <div ref={panelRef} role="dialog" aria-modal="true" aria-label={t('nav')} tabIndex={-1}
      style={{ ...style.panel, '--kb-titlebar-inset': `${titlebarInset}px` } as CSSProperties} className="kb-panel-in">
      <div className="kb-titlebar-band" style={style.titlebarBand} data-window-drag="" aria-hidden="true" />
      <div className="kb-panel-header" style={style.header}>
        <div style={style.headerLeft}>
          <IconBook size={20} color={C.accent} />
          <span style={style.headerTitle}>{t('nav')}</span>
          {busy && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 12, color: C.muted }}>
              <span className="kb-spinner" style={style.spinner} />{t('processing')}
            </span>
          )}
        </div>
        <span style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {canConfigure && toggle !== null && (
            <KnowledgeToggle
              enabled={toggle.enabled}
              enabledBaseIds={toggle.enabledBaseIds}
              bases={bases}
              t={t}
              onChange={updateToggle}
            />
          )}
          {auth.mode !== 'none' && (
            <button type="button" className="kb-row" style={style.ghostButton} onClick={onSignOut}>
              {t('signOut')}
            </button>
          )}
          <button style={style.closeButton} onClick={onClose} title={t('close')} aria-label={t('close')}>✕</button>
        </span>
      </div>

      <Toasts toasts={toasts} onDismiss={dismissToast} />

      <div style={style.body}>
        <BaseNavigator t={t} bases={bases} groups={groups} selectedBaseId={selectedBaseId} busy={busy} canManage={canConfigure}
          navWidth={navWidth} paneRef={navRef} setDialog={setDialog} selectBase={selectBase} moveBase={moveBase} />

        <ResizeHandle pane={navRef} edge="right" width={navWidth} min={220} max={360}
          label={t('dragResize')} onChange={setNavWidth} />

        <main ref={mainRef} style={style.main} className="kb-scroll">
          <OneDriveControls
            api={api}
            t={t}
            paused={false}
            refresh={refreshBases}
            select={async (baseId) => { selectBase(baseId) }}
          />
          {selectedBaseId === null || selectedBase === null ? (
            <div style={{ ...style.card, ...style.empty }}>
              <div style={{ fontSize: 30, marginBottom: 8, color: C.muted }}><IconBook size={30} color={C.muted} /></div>
              {canConfigure && globalConfig !== null && bases.length === 0 ? (
                <>
                  <div style={{ fontSize: 14, fontWeight: 600, color: C.text, marginBottom: 4 }}>{t('firstBaseTitle')}</div>
                  <div style={{ fontSize: 12, lineHeight: 1.6, marginBottom: 14 }}>{t('firstBaseHint')}</div>
                  <button className="kb-primary" style={style.primary} onClick={() => setDialog({ kind: 'createBase' })} disabled={busy}>
                    <IconPlus />{t('newBase')}
                  </button>
                </>
              ) : (
                <div style={{ fontSize: 14, fontWeight: 600, color: C.text }}>{t(canConfigure && globalConfig === null && busy ? 'processing' : 'selectBase')}</div>
              )}
            </div>
          ) : (
            <>
              {/* Detail header: name + 召回测试 / 设置 (Cherry Studio DetailHeader) */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span style={{ ...style.baseAvatar, background: avatarColor(selectedBase.name), width: 26, height: 26, fontSize: 12 }}>
                    {selectedBase.name.trim().charAt(0).toUpperCase() || '?'}
                  </span>
                  <span style={{ fontSize: 15, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {selectedBase.name}
                  </span>
                </span>
                <span style={style.actionsRow}>
                  {canConfigure && stats?.staleEmbeddings === true ? (
                    <button
                      className="kb-row"
                      style={{
                        display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 12, fontWeight: 600,
                        color: C.danger, border: `1px solid ${C.danger}`, borderRadius: 999, padding: '2px 10px',
                        background: 'transparent', cursor: 'pointer',
                      }}
                      onClick={() => setDialog({ kind: 'restoreBase' })}
                      title={t('rebuildHint')}
                    >
                      ✕ {t('rebuildBase')}
                    </button>
                  ) : (
                    <>
                      <button
                        className="kb-row"
                        style={{ ...style.ghostButton, ...(recallOpen ? { color: C.accent, background: accentSoft } : {}) }}
                        onClick={() => setRecallOpen(v => !v)}
                      >
                        <IconFlask size={14} />{t('recallTest')}
                      </button>
                      {canConfigure && (
                        <button
                          className="kb-iconbtn"
                          style={{ ...style.iconOnlyButton, ...(ragOpen ? { color: C.accent, background: accentSoft } : {}) }}
                          title={t('settings')}
                          aria-label={t('settings')}
                          onClick={() => setRagOpen(v => !v)}
                        >
                          <IconSliders size={14} />
                        </button>
                      )}
                    </>
                  )}
                </span>
              </div>

              <div className="kb-library-meta" key={selectedBase.id}>
                <SourceSummary sources={selectedBase.sourceInfo ?? []} scans={directoryScans}
                  canBind={canConfigure} canSync={canSync}
                  t={t} busy={busy} onBind={promptForSourcePath} onScan={scanSource} onInterval={setSyncInterval} />
                {selectedDoc === null && stats !== null && stats.documentCount > 0 && (
                  <BaseMetrics stats={stats} updatedAt={selectedBase.updatedAt} lexicalOnly={lexicalOnly}
                    t={t} openSettings={canConfigure ? () => setRagOpen(true) : undefined} />
                )}
              </div>

              {directoryScans.map(scan => (
                <DirectoryScanStatus key={scan.sourceId + '/' + scan.runId} initial={scan} api={api} t={t} onFinish={finishScan} />
              ))}

              {selectedBaseLocalModel !== null && localModelStatus !== null && (localModelStatus.status === 'ready' || localModelStatus.runtimeState === 'loading' || localModelStatus.runtimeState === 'error') && (
                <ModelRuntimeStatus model={localModelStatus} t={t} />
              )}

              {selectedDocId !== null && selectedDoc !== null ? (
                <DocumentDetailPanel
                  key={selectedDoc.id}
                  doc={selectedDoc}
                  api={api}
                  t={t}
                  initialMode={detailMode}
                  onBack={() => setSelectedDocId(null)}
                />
              ) : (
                <>
                  <div
                    ref={tableRef}
                    className="kb-document-table"
                    aria-busy={changingPage || undefined}
                    style={dragOver ? { outline: `2px dashed ${C.accent}`, outlineOffset: -4 } : undefined}
                    onDragEnter={canSync ? handleDragEnter : undefined}
                    onDragOver={canSync ? handleDragOver : undefined}
                    onDragLeave={canSync ? handleDragLeave : undefined}
                    onDrop={canSync ? handleDrop : undefined}
                  >
                    {dragOver && (
                      <div style={{
                        position: 'absolute', inset: 0, zIndex: 30, display: 'flex', alignItems: 'center', justifyContent: 'center',
                        background: 'color-mix(in srgb, var(--dsw-alias-brand-primary, #3b6ef6) 8%, transparent)',
                        borderRadius: 10, pointerEvents: 'none',
                      }}>
                        <span style={{ fontSize: 14, fontWeight: 600, color: C.accent, background: C.bg, padding: '8px 16px', borderRadius: 999, boxShadow: '0 2px 10px rgba(0,0,0,0.12)' }}>
                          {t('dragToUpload')}
                        </span>
                      </div>
                    )}
                    {currentDirectoryId !== null && (
                      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 8 }}>
                        <button className="kb-row" style={style.button} onClick={navigateUp}>← {t('backToParent')}</button>
                        <span style={{ fontSize: 12, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{currentDirectoryTitle}</span>
                      </div>
                    )}
                    {(hasRows || docFilter || currentDirectoryId !== null || documentIndex.byId.size > 0) ? (
                      <div className="kb-doc-tools">
                        {(hasRows || docFilter) ? (
                          <div className="kb-filter">
                            <IconSearch size={15} />
                            <input ref={searchRef} type="search" value={docFilter} aria-label={t('searchDirectory')}
                              title={t('searchDirectory')} placeholder={t('directorySearchPlaceholder')}
                              onKeyDown={event => {
                                if (event.key !== 'Escape' || !docFilter || event.nativeEvent.isComposing || event.keyCode === 229) return
                                event.preventDefault()
                                event.stopPropagation()
                                changeFilter('')
                              }}
                              onChange={event => changeFilter(event.currentTarget.value)} />
                            {docFilter.trim() && !changingPage && <span className="kb-match-count" aria-live={count <= PAGE_SIZE ? 'polite' : 'off'}>{t('directoryMatches').replace('{count}', count.toLocaleString())}</span>}
                            {docFilter && (
                              <button className="kb-row" type="button" aria-label={t('clearDirectoryFilter')} title={t('clearDirectoryFilter')}
                                onClick={() => { changeFilter(''); searchRef.current?.focus({ preventScroll: true }) }}>
                                <svg width="14" height="14" viewBox="0 0 14 14" aria-hidden="true">
                                  <path d="m4 4 6 6m0-6-6 6" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                                </svg>
                              </button>
                            )}
                          </div>
                        ) : null}
                        <PageControls t={t} count={count} page={changingPage ? requestedPage : page} onPage={changePage} />
                        {canSync && !someChecked && !allChecked && (
                          <PopoverMenu align="end" width={180} entries={addSourceMenu} trigger={addSourceTrigger} />
                        )}
                      </div>
                    ) : null}
                    {canSync && (someChecked || allChecked) ? (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ fontSize: 13, fontWeight: 600 }}>{t('selected')} {checkedDocs.length}</span>
                        <span style={style.actionsRow}>
                          <button style={style.button} disabled={busy} onClick={() => void bulkReindex()}>
                            <IconRefresh size={13} />{t('bulkReindex')}
                          </button>
                          <button
                            className="kb-danger-primary" style={style.primaryDanger}
                            disabled={busy}
                            onClick={() => setDialog({ kind: 'confirmBulkDelete', ids: checkedDocs.map(doc => doc.id) })}
                          >
                            <IconTrash size={13} />{t('bulkDelete')}
                          </button>
                        </span>
                      </div>
                    ) : null}
                    {documentIndex.byId.size > 0 && selectedBaseLocalModel !== null && localModelStatus !== null && localModelStatus.status !== 'ready' && (
                      <span
                        style={{
                          display: 'inline-flex', alignItems: 'center', gap: 4,
                          fontSize: 11, color: localModelStatus.status === 'error' ? C.danger : C.warn,
                          flexWrap: 'wrap', marginBlock: 6,
                        }}
                        title={localModelStatus.message || undefined}
                      >
                        <span style={{ width: 7, height: 7, borderRadius: 999, background: localModelStatus.status === 'error' ? C.danger : C.warn, flexShrink: 0 }} />
                        {t('localModelStatusLabel')}
                        {localModelStatus.status === 'downloading'
                          ? ` ${Math.round(localModelStatus.progress)}%`
                          : localModelStatus.status === 'error'
                            ? ` · ${t('localModelErrorTitle')}`
                            : ` · ${t('localModelNotReadyTitle')}`}
                        {canConfigure && (
                          <button
                            style={{ color: C.accent, cursor: 'pointer', background: 'none', border: 'none', fontSize: 11, padding: '0 2px', textDecoration: 'underline' }}
                            onClick={() => setRagOpen(true)}
                          >
                            {t('goToSettings')}
                          </button>
                        )}
                      </span>
                    )}
                    {count === 0
                      ? (
                          listError !== null ? (
                            <div role="alert" style={{ ...style.empty, overflowWrap: 'anywhere' }}>
                              <div style={{ marginBottom: 12, color: C.danger }}>{listError}</div>
                              <button style={style.button} onClick={() => void selectBase(selectedBase.id)}>{t('evidenceRetry')}</button>
                            </div>
                          ) : changingPage ? null : docFilter.trim() ? (
                            <div role="status" style={style.empty}>{t('noMatchingDocuments')}</div>
                          ) : currentDirectoryId !== null ? (
                            <div style={style.empty}>
                              <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 6 }}>
                                <IconFolder size={26} color={C.muted} />
                              </div>
                              <div style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{t('emptyFolder')}</div>
                            </div>
                          ) : stats === null && busy ? (
                            <div role="status" style={style.empty}>{t('processing')}</div>
                          ) : documentIndex.byId.size === 0 ? (
                            <div style={{ ...style.empty, padding: '28px 12px' }}>
                              <div style={{ fontSize: 14, fontWeight: 600, color: C.text, marginBottom: 14 }}>{t('firstUploadTitle')}</div>
                              {/* Same add-source dropdown as the table header, so
                                  the entry point is identical everywhere. */}
                              {canSync && (
                                <div style={{ display: 'flex', justifyContent: 'center' }}>
                                  <PopoverMenu align="start" width={180} entries={addSourceMenu} trigger={addSourceTrigger} />
                                </div>
                              )}
                              {selectedBaseLocalModel !== null && localModelStatus !== null && localModelStatus.status !== 'ready' && (
                                <div style={{ marginTop: 18, display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 8 }}>
                                  {localModelStatus.status === 'downloading' ? (
                                    <>
                                      <svg width={52} height={52} viewBox="0 0 52 52" aria-hidden="true">
                                        <circle cx="26" cy="26" r="22" fill="none" stroke={C.border} strokeWidth="5" />
                                        <circle
                                          cx="26" cy="26" r="22" fill="none" stroke={C.accent} strokeWidth="5"
                                          strokeLinecap="round"
                                          strokeDasharray={`${2 * Math.PI * 22}`}
                                          strokeDashoffset={`${2 * Math.PI * 22 * (1 - Math.min(1, Math.max(0, localModelStatus.progress / 100)))}`}
                                          transform="rotate(-90 26 26)"
                                        />
                                      </svg>
                                      <div style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{t('localModelDownloadingTitle')}</div>
                                      <div style={{ fontSize: 12, color: C.muted }}>
                                        {selectedBaseLocalModel} · {Math.round(localModelStatus.progress)}%
                                      </div>
                                    </>
                                  ) : (
                                    <>
                                      <div style={{ fontSize: 13, fontWeight: 600, color: localModelStatus.status === 'error' ? C.danger : C.text }}>
                                        {localModelStatus.status === 'error' ? t('localModelErrorTitle') : t('localModelNotReadyTitle')}
                                      </div>
                                      <div style={{ fontSize: 12, color: C.muted, maxWidth: 420, textAlign: 'center' }}>
                                        {localModelStatus.message || t('localModelNotReadyHint')}
                                      </div>
                                    </>
                                  )}
                                  {canConfigure && (
                                    <button style={{ ...style.button, marginTop: 4 }} onClick={() => setRagOpen(true)}>
                                      {t('goToSettings')}
                                    </button>
                                  )}
                                </div>
                              )}
                              {lexicalOnly && (
                                <div style={{ marginTop: 14, fontSize: 12, lineHeight: 1.6 }}>
                                  {t('firstUploadHint')}
                                </div>
                              )}
                            </div>
                          ) : (
                            <div style={style.empty}>
                              <div style={{ fontSize: 26, marginBottom: 6 }}>📄</div>
                              <div style={{ fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 4 }}>{t('noDocuments')}</div>
                              <div style={{ fontSize: 12 }}>{t('noDocsHint')}</div>
                            </div>
                          )
                        )
                      : (
                          <div ref={listRef} className="kb-doc-list" style={{ marginTop: 8 }}>
                            <div className="kb-doc kb-doc-head">
                              <Checkbox checked={allChecked} indeterminate={someChecked} onChange={() => toggleAll()} ariaLabel={t('selectAll')} />
                              <span className="kb-doc-name">{t('baseName')}</span>
                              <span className="kb-doc-type">{t('type')}</span>
                              <span className="kb-doc-chunks">{t('statsChunks')}</span>
                              <span className="kb-doc-size" title={t('estimatedSizeHint')}>{t('estimatedSize')}</span>
                              <span className="kb-doc-state-head">{t('status')}</span>
                              <span className="kb-doc-time">{t('updatedAtColumn')}</span>
                              <span />
                            </div>
                            {rowGroups.map(({ rows, height }, block) => (
                              <div key={block} className="kb-doc-group" style={{ containIntrinsicBlockSize: `auto ${height}px` }}>
                                {rows === null ? <div aria-hidden="true" style={{ height }} /> : rows.map(doc => (
                                  <DocumentRow key={doc.id} doc={doc} t={t} tick={nowTick}
                                    checked={checkedDocIds.has(doc.id)} lexicalOnly={lexicalOnly}
                                    importing={documentIndex.importing.has(doc.id)} progress={progress.get(doc.id)}
                                    optimistic={optimisticProcessing.has(doc.id)} toggleDoc={toggleDoc}
                                    openDocument={openDocument} drillIntoDirectory={drillIntoDirectory}
                                    setContextMenu={setContextMenu} menuOpen={contextMenu?.doc.id === doc.id} />
                                ))}
                              </div>
                            ))}
                          </div>
                        )}
                  </div>
                </>
              )}
            </>
          )}
        </main>

        {ragOpen && canConfigure && globalConfig !== null && selectedBase !== null && (
          <SidePanel title={t('baseSettings')} onClose={() => setRagOpen(false)} width={sidePanelWidth} onResizeWidth={setSidePanelWidth} resizeLabel={t('dragResize')}>
            <RagConfigPanel
              base={selectedBase}
              globalConfig={globalConfig}
              api={api}
              t={t}
              busy={busy}
              onSaved={() => void saveBaseConfig()}
            />
          </SidePanel>
        )}

        {recallOpen && selectedBase !== null && (
          <SidePanel title={t('recallTest')} onClose={() => setRecallOpen(false)} width={sidePanelWidth} onResizeWidth={setSidePanelWidth} resizeLabel={t('dragResize')}>
            <RecallPanel key={selectedBase.id} api={api} baseId={selectedBase.id} draft={recall} onChange={setRecall} t={t}
              indexed={!lexicalOnly && globalConfig?.vectorIndex === 'int8'
                && (selectedBase.config?.searchMode ?? globalConfig?.searchMode) !== 'lexical'} />
          </SidePanel>
        )}
      </div>

      {/* dialogs */}
      {dialog?.kind === 'createBase' && (
        <CreateBaseDialog
          t={t}
          groups={groups}
          initialGroup={dialog.initialGroup}
          busy={busy}
          onCreate={(name, description, group) => void createBase(name, description, group)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'createGroup' && (
        <PromptDialog
          title={t('newGroup')}
          label={t('groupName')}
          initial=""
          onOk={(value) => void createGroup(value, dialog.forBaseId)}
          busy={busy}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'renameGroup' && (
        <PromptDialog
          title={t('renameGroup')}
          label={t('groupName')}
          initial={dialog.group}
          onOk={(value) => void renameGroup(dialog.group, value)}
          busy={busy}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'confirmDeleteGroup' && (
        <ConfirmDialog
          title={t('delete')}
          message={t('confirmDeleteGroup')}
          confirmLabel={t('delete')}
          busy={busy}
          onConfirm={() => void deleteGroup(dialog.group)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'renameBase' && (
        <PromptDialog
          title={t('rename')}
          label={t('baseName')}
          initial={dialog.base.name}
          onOk={(value) => void renameBase(dialog.base, value)}
          busy={busy}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'restoreBase' && selectedBase !== null && (
        <RestoreBaseDialog
          defaultName={`${selectedBase.name} (${t('rebuildBase')})`}
          t={t}
          busy={busy}
          onRestore={(name) => void restoreBase(name)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'confirmDeleteBase' && (
        <ConfirmDialog
          title={t('delete')}
          message={t('confirmDeleteBase')}
          confirmLabel={t('delete')}
          busy={busy}
          onConfirm={() => void removeBase(dialog.base)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'confirmDeleteDoc' && (
        <ConfirmDialog
          title={t('delete')}
          message={t('confirmDeleteDoc')}
          confirmLabel={t('delete')}
          busy={busy}
          onConfirm={() => void removeDocument(dialog.doc)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'confirmCascadeDelete' && (
        <ConfirmDialog
          title={t('confirmCascadeDeleteTitle')}
          message={t('confirmCascadeDelete')}
          details={cascadeImpactDetails([dialog.impact])}
          confirmLabel={t('cascadeDeleteConfirm')}
          busy={busy}
          onConfirm={() => void removeDocument(dialog.doc, true)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'confirmCascadeBulkDelete' && (
        <ConfirmDialog
          title={t('confirmCascadeBulkDeleteTitle')}
          message={t('confirmCascadeBulkDelete')}
          details={cascadeImpactDetails(dialog.impacts)}
          confirmLabel={`${t('cascadeDeleteConfirm')} (${dialog.ids.length})`}
          busy={busy}
          onConfirm={() => void bulkDelete(dialog.ids, true)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'confirmBulkDelete' && (
        <ConfirmDialog
          title={t('delete')}
          message={t('confirmBulkDelete').replace('{count}', String(dialog.ids.length))}
          confirmLabel={t('bulkDelete')}
          busy={busy}
          onConfirm={() => { setDialog(null); void bulkDelete(dialog.ids) }}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'addUrl' && (
        <PromptDialog
          title={t('tabUrl')}
          label={t('urlDesc')}
          initial=""
          onOk={(value) => { setDialog(null); addUrl(value) }}
          busy={busy}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'addPath' && (
        <PromptDialog
          title={t('tabPath')}
          label={t('pathDesc')}
          initial=""
          onOk={(value) => { setDialog(null); addPath(value) }}
          busy={busy}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'editSourcePath' && (
        <PromptDialog
          title={t('sourcePathEdit')}
          label={t('sourcePathPrompt')}
          initial={dialog.initial}
          onOk={(value) => { setDialog(null); editSourcePath(dialog.sourceId, value) }}
          busy={busy}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'addText' && (
        <TextDocumentDialog
          t={t}
          busy={busy}
          onCreate={(title, content) => addText(title, content)}
          onClose={() => setDialog(null)}
        />
      )}
      {pendingConflict !== null && (
        <div style={style.modalBackdrop} onClick={() => pendingResolution === null && resolveConflict('cancel')}>
          <div ref={conflictRef} role="dialog" aria-modal="true" aria-label={t('conflictDialogTitle')}
            style={style.modal} onClick={(e) => e.stopPropagation()}>
            <div style={style.modalHeader}>
              <strong style={{ fontSize: 14 }}>{t('conflictDialogTitle')}</strong>
            </div>
            <p style={{ fontSize: 13, margin: '0 0 12px', lineHeight: 1.6 }}>
              {t('conflictDialogMessage').replace('{count}', String(pendingConflict.files.length))}
            </p>
            {pendingConflict.conflicts !== undefined && pendingConflict.conflicts.length > 0 && (
              <ul style={{ maxHeight: 200, overflowY: 'auto', margin: '0 0 12px', padding: 0, listStyle: 'none' }}>
                {pendingConflict.conflicts.map((name, index) => (
                  <li
                    key={`${name}-${index}`}
                    style={{
                      display: 'flex', alignItems: 'center', gap: 6,
                      fontSize: 12, color: C.text, background: C.surface2,
                      borderRadius: 6, padding: '4px 8px', marginBottom: 4,
                      overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                    }}
                  >
                    <span style={{ width: 14, height: 14, borderRadius: 3, background: 'color-mix(in srgb, var(--dsw-alias-state-warn-primary, #f5a623) 25%, transparent)', flexShrink: 0 }} />
                    {name}
                  </li>
                ))}
              </ul>
            )}
            <div style={{ ...style.actionsRow, justifyContent: 'flex-end' }}>
              <button className="kb-primary" style={style.primary} disabled={pendingResolution !== null} onClick={() => resolveConflict('rename')}>
                {pendingResolution === 'rename' ? t('resolvingConflict') : t('conflictKeepAll')}
              </button>
              <button className="kb-danger-primary" style={style.primaryDanger} disabled={pendingResolution !== null} onClick={() => resolveConflict('replace')}>
                {pendingResolution === 'replace' ? t('resolvingConflict') : t('conflictReplaceAll')}
              </button>
              <button style={style.button} disabled={pendingResolution !== null} onClick={() => resolveConflict('cancel')}>
                {t('cancel')}
              </button>
            </div>
          </div>
        </div>
      )}
      {dialog?.kind === 'renameDoc' && (
        <PromptDialog
          title={t('renameDoc')}
          label={t('baseName')}
          initial={dialog.doc.title}
          onOk={(value) => void renameDocument(dialog.doc, value)}
          busy={busy}
          onClose={() => setDialog(null)}
        />
      )}

      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={FILE_ACCEPT}
        style={{ display: 'none' }}
        onChange={(e) => {
          // Cherry parity: an interactive FILE pick is capped at 20 items — an
          // oversized selection is REJECTED whole with a friendly hint (not
          // silently truncated; directory imports are uncapped).
          const picked = Array.from(e.target.files ?? [])
          e.target.value = ''
          if (picked.length > MAX_FILES) {
            notify('warning', t('tooManyFiles').replace('{count}', String(MAX_FILES)))
            return
          }
          void runFileImport(picked).catch(reportImportFailure)
        }}
      />
      <input
        ref={dirInputRef}
        type="file"
        multiple
        webkitdirectory=""
        style={{ display: 'none' }}
        onChange={(e) => {
          // No item cap on directory imports (Cherry: a folder is one source and
          // the whole tree is processed; truncating here silently dropped files).
          const picked = Array.from(e.target.files ?? [])
          e.target.value = ''
          void runDirectoryImport(picked)
        }}
      />

      {contextMenu !== null && (
        <ContextMenu
          anchor={contextMenu.anchor}
          x={contextMenu.x}
          y={contextMenu.y}
          entries={docRowMenu(contextMenu.doc)}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  )
}

function SidePanel(props: {
  title: string
  onClose: () => void
  children: React.ReactNode
  width: number
  onResizeWidth: (width: number) => void
  resizeLabel: string
}): JSX.Element {
  const sideRef = useRef<HTMLDivElement>(null)
  useEffect(() => listenForEscape(sideRef.current, props.onClose), [props.onClose])
  return (
    <div className="kb-drawer-scrim" style={style.sidePanelScrim} onClick={props.onClose}>
      <div
        ref={sideRef} role="dialog" aria-modal="true" aria-label={props.title}
        className="kb-drawer" style={{ ...style.sidePanel, width: props.width, flexDirection: 'row' }}
        onClick={(e) => e.stopPropagation()}
      >
        <ResizeHandle pane={sideRef} edge="left" width={props.width} min={360} max={680}
          label={props.resizeLabel} onChange={props.onResizeWidth} />
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <div style={style.sidePanelHeader}>
            <span style={{ fontSize: 14, fontWeight: 600 }}>{props.title}</span>
            <button className="kb-row" style={style.closeButton} onClick={props.onClose} aria-label="close">✕</button>
          </div>
          <div style={style.sidePanelBody} className="kb-scroll">{props.children}</div>
        </div>
      </div>
    </div>
  )
}

function BaseMetrics({ stats, updatedAt, lexicalOnly, t, openSettings }: {
  stats: BaseStats
  updatedAt: number
  lexicalOnly: boolean
  t: Translate
  openSettings?: () => void
}): JSX.Element {
  const [expanded, setExpanded] = useState(false)
  return (
    <>
      <div className="kb-metrics">
        <button type="button" className="kb-row kb-metrics-toggle" title={t('baseStatistics')}
          aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
          <span title={t('statsSourceDocsTitle')}><b>{stats.documentCount.toLocaleString()}</b> {t('statsSourceDocs')}</span>
          <span aria-hidden="true">·</span>
          <span><b>{stats.chunkCount.toLocaleString()}</b> {t('statsChunks')}</span>
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" aria-hidden="true">
            <path d="m3 4.5 3 3 3-3" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
          </svg>
        </button>
        {!stats.embedded && lexicalOnly && (openSettings !== undefined ? (
          <button type="button" className="kb-row kb-lexical-settings" onClick={openSettings}
            aria-label={`${t('lexicalOnly')} · ${t('settings')}`} title={t('embeddingNotConfigured')}>{t('lexicalOnly')}</button>
        ) : (
          <span className="kb-lexical-settings" title={t('embeddingNotConfigured')}>{t('lexicalOnly')}</span>
        ))}
      </div>
      {expanded && (
        <div className="kb-metrics-detail" role="group" aria-label={t('baseStatistics')}>
          <span title={t('statsStoredDocsTitle')}>{t('statsStoredDocs')} <b>{stats.storedDocCount.toLocaleString()}</b></span>
          <span>{t('statsChars')} <b>{stats.charCount.toLocaleString()}</b></span>
          <span>{t('statsTokens')} <b>{stats.tokenCount.toLocaleString()}</b></span>
          <span>{stats.embedded ? t('embedded') : t('notEmbedded')}</span>
          {stats.embeddingDimensions !== undefined && <span>{t('statsDims')} <b>{stats.embeddingDimensions}</b></span>}
          <span>{t('updatedAtText')} {formatRelativeTime(updatedAt, t)}</span>
        </div>
      )}
    </>
  )
}
