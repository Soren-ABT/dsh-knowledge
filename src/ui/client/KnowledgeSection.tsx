import { checkSession, watchSession, watchWorkspace } from './session-events.js'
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
import type { CSSProperties, DragEvent } from 'react'
import { citationLabel, parseOriginalSourceUrl, withExcerpt } from '../../knowledge/citations.js'
import { recallExcerpt } from './recall-excerpt.js'
import { serializeContextWindow } from '../../knowledge/context.js'
import { watchLocalModel, KnowledgeApi, KnowledgeApiError, OperationUnconfirmed, permanentRequestFailure } from './api.js'
import { nextBaseScope } from './base-scope.js'
import { getTitlebarInset, subscribeTitlebarInset } from './titlebar-safe-area.js'
import { EvidenceInspector, ProcessingSummary, SourceReferences, processingStageLabel } from './processing-evidence.js'
import { NotificationInbox } from './NotificationInbox.js'
import { OneDriveControls } from './OneDriveControls.js'
import { BasePipelinePanel } from './BasePipelinePanel.js'
import type {
  AuthStatus,
  BaseSourceInfo,
  BaseStats,
  BaseSummary,
  ChunkView,
  DeleteImpact,
  DirectoryScanProgress,
  DirectoryScanSnapshot,
  DirectorySyncResult,
  DirectorySyncRun,
  DocumentSummary,
  KnowledgeConfig,
  KnowledgeConfigView,
  InvocationPatch,
  InvocationSettings,
  LocalModelStatus,
  SearchHit,
  SearchResult,
  SharePointSyncRun,
} from './api.js'
import { C, PANEL_CSS, avatarColor, avatarInitial, formatRelativeTime, style } from './theme.js'
import {
  chunkPreviewBodyId,
  collapseAllChunks,
  collapsedChunkExpansion,
  expandAllChunks,
  isChunkExpanded,
  toggleChunkExpansion,
} from './chunk-expansion.js'
import { useDocumentTasks } from './use-document-tasks.js'
import { MAX_BULK_ROOTS, displayParents, hasScheduledUpdates } from './document-tree.js'
import {
  IconBook,
  IconCheck,
  IconDoc,
  IconEye,
  IconFlask,
  IconHistory,
  IconLink,
  IconMore,
  IconPencil,
  IconPlus,
  IconRefresh,
  IconSearch,
  IconSliders,
  IconTrash,
  IconFolder,
  IconFolderOpen,
  docIconStyle,
  fileVisual,
} from './icons.js'
import {
  ConfirmDialog,
  CreateBaseDialog,
  FILE_ACCEPT,
  MAX_FILES,
  PromptDialog,
  RestoreBaseDialog,
  ExportBaseDialog,
  SUPPORTED_IMPORT_EXTENSIONS,
  SharePointSettingsDialog,
  TextDocumentDialog,
  Toasts,
  readFileAsBase64,
} from './dialogs.js'
import { FolderUpload } from './folder-upload.js'
import { uploadSelection, uploadBatches } from './upload-batches.js'
import type { CreateSharePointBaseOptions, RestoreEmbeddingConfig, Toast } from './dialogs.js'
import { ContextMenu, PopoverMenu } from './popover.js'
import type { MenuEntry } from './popover.js'
import { RagConfigPanel, SEARCH_MODE_LABEL } from './rag-config.js'
import { readPreviewBlob } from './pdf-preview.js'
import { DirectoryScanStatus, DirectorySyncControls, scanOutcome, unstartedFiles } from './DirectorySyncControls.js'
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

/** Cap the document-preview payload so huge files cannot wedge the panel. */
const PREVIEW_RAW_TEXT_LIMIT = 200_000
const PREVIEW_CHUNK_LIMIT = 500
/** Cherry's in-panel PDF viewer caps at 100 MB; above that we suggest the download. */
const PDF_PREVIEW_MAX_BYTES = 100 * 1024 * 1024

// ── sidebar action ───────────────────────────────────────────────────────────

/** The sidebar-foot entry beside Settings: opens the knowledge panel.
 *  Styled to match the shell's Settings trigger (same 34px row / 36px rail
 *  geometry and tokens) so the footer reads as one unit. */
export function SidebarKnowledgeAction(props: {
  store: KnowledgePanelStore
  t: Translate
  wide: boolean
  api?: KnowledgeApi
}): JSX.Element {
  const [reader, setReader] = useState('')
  useEffect(() => watchWorkspace(), [])
  useEffect(() => {
    const api = props.api
    if (!api) return
    let generation = 0
    const refresh = () => {
      const id = ++generation
      void api.authStatus().then(status => {
        if (generation === id) setReader(status.signedIn && status.mode !== 'none' ? status.user?.name ?? '' : '')
      }).catch(() => { if (generation === id) setReader('') })
    }
    const unwatch = watchSession(change => {
      generation++
      setReader('')
      if (change === 'refresh') refresh()
    })
    refresh()
    window.addEventListener('focus', refresh)
    return () => { generation++; unwatch(); window.removeEventListener('focus', refresh) }
  }, [props.api])
  const open = useSyncExternalStore(props.store.subscribe, props.store.getSnapshot)
  useLayoutEffect(() => { document.dispatchEvent(new Event('knowledge-setup-mount')) }, [props.wide])
  return (
    <div style={{ width: '100%', minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: 'center' }}>
      <div className="kb-setup-host" data-wide={props.wide} />
      <button
        type="button"
        className="kb-sidebar-action"
        data-wide={props.wide}
        style={{
          ...style.sidebarAction, flex: 'none',
          ...(props.wide ? {} : style.sidebarActionRail),
          ...(open ? style.sidebarActionActive : {}),
        }}
        onClick={() => props.store.toggle()}
        title={props.t('nav')}
        aria-label={props.t('nav')}
      >
        <IconBook size={props.wide ? 16 : 18} />
        {props.wide ? <span>{props.t('nav')}</span> : null}
        {props.wide && reader && <span title={reader} style={{ marginInlineStart: 'auto', minWidth: 0,
          overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 12, color: C.muted }}>{reader}</span>}
      </button>
    </div>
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
  useEffect(() => {
    if (open) document.dispatchEvent(new Event('knowledge-setup-refresh'))
  }, [open])
  if (!open) return null
  // Electron composes native drag rectangles in DOM order. A body portal
  // places the panel after the host frame's drag rows and stacking contexts.
  return createPortal(<PanelBody api={props.api} t={props.t} onClose={() => props.store.close()} />, document.body)
}

type DialogState =
  | { kind: 'createBase'; initialGroup?: string }
  | { kind: 'renameBase'; base: BaseSummary }
  | { kind: 'exportBase'; base: BaseSummary }
  | { kind: 'restoreBase' }
  | { kind: 'confirmDeleteBase'; base: BaseSummary }
  | { kind: 'confirmDeleteDoc'; doc: DocumentSummary }
  | { kind: 'confirmCascadeDelete'; doc: DocumentSummary; impact: DeleteImpact }
  | { kind: 'confirmBulkDelete'; ids: string[] }
  | { kind: 'confirmCascadeBulkDelete'; ids: string[]; impacts: DeleteImpact[] }
  | { kind: 'renameDoc'; doc: DocumentSummary }
  | { kind: 'createGroup'; forBaseId?: string }
  | { kind: 'renameGroup'; group: string }
  | { kind: 'confirmDeleteGroup'; group: string }
  | { kind: 'addUrl' }
  | { kind: 'addPath' }
  | { kind: 'editSourcePath'; sourceId: string; initial: string }
  | { kind: 'addText' }
  | { kind: 'sharepointSettings' }
  | null

interface RecallEntry {
  id: number
  query: string
  time: number
}

/** Authentication gate: the deployment auth status decides whether the
 *  sign-in screen or the workspace renders. `authMode: none` (the default)
 *  goes straight to the workspace, exactly as before. */
function PanelBody(props: { api: KnowledgeApi; t: Translate; onClose: () => void }): JSX.Element {
  const { api, t, onClose } = props
  const pendingPanel = useRef<HTMLDivElement>(null)
  useEffect(() => listenForEscape(pendingPanel.current, onClose))
  const [auth, setAuth] = useState<AuthStatus | null>(null)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => {
    let cancelled = false
    // Older/partial embedders may expose only the retrieval API; treat them
    // as a trusted local panel instead of blocking the whole workspace.
    if (typeof api.authStatus !== 'function') {
      setAuth({ mode: 'none', signedIn: true, canConfigure: true, bootstrap: false })
      return () => { cancelled = true }
    }
    let generation = 0
    const refresh = () => {
      const current = ++generation
      void api.authStatus().then(status => {
        if (!cancelled && current === generation) setAuth(status)
      }).catch((failure: unknown) => {
        if (!cancelled && current === generation) setError(failure instanceof Error ? failure.message : String(failure))
      })
    }
    const unwatch = watchSession(() => {
      setAuth(null)
      setError(null)
      refresh()
    })
    refresh()
    return () => { cancelled = true; unwatch() }
  }, [api])
  const needsRead = auth?.mode === 'ad' && auth.signedIn && !auth.user?.permissions.includes('read')
  if (auth === null || needsRead) {
    return (
      <div ref={pendingPanel} style={style.panel} className="kb-panel-in" role="dialog" aria-modal="true" aria-label={t('nav')}>
        <div className="kb-titlebar-band" style={style.titlebarBand} aria-hidden="true" />
        <div style={style.header}>
          <span style={style.headerLeft}><IconBook size={20} color={C.accent} /><span style={style.headerTitle}>{t('nav')}</span></span>
          <button style={style.closeButton} onClick={onClose} title={t('close')} aria-label={t('close')}>✕</button>
        </div>
        <div style={{ ...style.empty, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
          {needsRead ? <>
            <span role="alert">{t('panelNeedsRead')}</span>
            <button type="button" onClick={() => void api.logout().catch(failure => setError(String(failure)))}>{t('signOut')}</button>
            {error && <span role="alert">{error}</span>}
          </> : error ?? <><span className="kb-spinner" style={style.spinner} />{t('authLoading')}</>}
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

/** Local-password / domain sign-in (and first-run password setup). */
function SignInScreen(props: {
  api: KnowledgeApi
  t: Translate
  status: AuthStatus
  onClose: () => void
  onSignedIn: (status: AuthStatus) => void
}): JSX.Element {
  const { api, t, status, onClose, onSignedIn } = props
  const signInPanel = useRef<HTMLDivElement>(null)
  useEffect(() => listenForEscape(signInPanel.current, onClose), [onClose])
  const bootstrap = status.mode === 'local' && status.bootstrap
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [setupToken, setSetupToken] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (): Promise<void> => {
    if (password.length === 0 || busy) return
    setBusy(true)
    setError('')
    try {
      const next = bootstrap
        ? await api.setAdminPassword(password, setupToken)
        : await api.login(status.mode === 'ad' ? { username, password } : { password })
      if (!next.signedIn) throw new Error(t('signInFailed'))
      setPassword('')
      onSignedIn(next)
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div ref={signInPanel} style={style.panel} className="kb-panel-in" role="dialog" aria-modal="true" aria-label={t('signIn')}>
      <div className="kb-titlebar-band" style={style.titlebarBand} aria-hidden="true" />
      <div style={style.header}>
        <span style={style.headerLeft}><IconBook size={20} color={C.accent} /><span style={style.headerTitle}>{t('nav')}</span></span>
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
          {error !== '' && <div style={{ fontSize: 12, color: C.danger, lineHeight: 1.45 }}>{error}</div>}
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
  const panelRef = useRef<HTMLDivElement>(null)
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
  const [collapsedGroups, setCollapsedGroups] = useState<string[]>([])
  const [filter, setFilter] = useState('')
  const [processingPaused, setProcessingPaused] = useState(false)
  const pausedRef = useRef(false)
  const onPauseChange = useCallback((paused: boolean) => {
    pausedRef.current = paused
    setProcessingPaused(paused)
  }, [])
  const [selectedBaseId, setSelectedBaseId] = useState<string | null>(null)
  const selectedBaseRef = useRef<string | null>(null)
  const [directoryScans, setDirectoryScans] = useState<DirectoryScanProgress[]>([])
  const watchScan = useCallback((scan: DirectoryScanProgress): void => {
    setDirectoryScans(current => current.some(item => item.sourceId === scan.sourceId && item.runId === scan.runId)
      ? current : [...current.filter(item => item.sourceId !== scan.sourceId), scan])
  }, [])
  const [ragOpen, setRagOpen] = useState(false)
  const [recallOpen, setRecallOpen] = useState(false)
  const [documents, setDocuments] = useState<DocumentSummary[]>([])
  const [selectedDocId, setSelectedDocId] = useState<string | null>(null)
  const [directoryId, setCurrentDirectoryId] = useState<string | null>(null)
  // A rescan may remove the open folder. Derive a valid upload destination
  // immediately, then clear stale selection so it cannot reappear later.
  const parentOf = useMemo(() => displayParents(documents), [documents])
  const currentDirectoryId = directoryId && documents.some(d => d.id === directoryId && d.sourceType === 'directory') ? directoryId : null
  useEffect(() => {
    if (directoryId === currentDirectoryId) return
    setCurrentDirectoryId(null)
    setSelectedDocId(null)
    setCheckedDocIds(new Set())
    setDocLimit(100)
  }, [directoryId, currentDirectoryId])
  const [detailMode, setDetailMode] = useState<'preview' | 'chunks' | 'evidence'>('preview')
  const [checkedDocIds, setCheckedDocIds] = useState<Set<string>>(new Set())
  const [globalConfig, setGlobalConfig] = useState<KnowledgeConfigView | null>(null)
  const [toggle, setToggle] = useState<InvocationSettings | null>(null)
  const [stats, setStats] = useState<BaseStats | null>(null)
  const [searchQuery, setSearchQuery] = useState('')
  const [recallResult, setRecallResult] = useState<SearchResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [syncingBaseId, setSyncingBaseId] = useState<string | null>(null)
  const [toasts, setToasts] = useState<Toast[]>([])
  const [dialog, showDialog] = useState<DialogState>(null)
  const dialogGeneration = useRef(0)
  const setDialog = useCallback((value: DialogState) => {
    dialogGeneration.current++
    showDialog(value)
  }, [])
  useEffect(() => () => { dialogGeneration.current++ }, [])
  const searchSeq = useRef(0)
  const [searching, setSearching] = useState(false)
  const [recallHistory, setRecallHistory] = useState<RecallEntry[]>([])
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; doc: DocumentSummary } | null>(null)
  // Live status of the SELECTED base's local embedding model (Cherry's
  // DataSourcePanel full-list state view): downloading progress, not-downloaded
  // and error states get a progress ring / guidance + a "go to settings" button
  // instead of a silent lexical-only list.
  const [localModelStatus, setLocalModelStatus] = useState<LocalModelStatus | null>(null)
  const [docLimit, setDocLimit] = useState(100)
  const [navWidth, setNavWidth] = useState(272)
  // Sliding side panels (settings / recall test) are resizable too; the width
  // is shared between them so the user's preference sticks while the panel is
  // open.
  const [sidePanelWidth, setSidePanelWidth] = useState(460)
  const [dragOver, setDragOver] = useState(false)
  const dragDepth = useRef(0)
  const busyCount = useRef(0)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const dirInputRef = useRef<HTMLInputElement>(null)

  // Relative timestamps (formatRelativeTime) recompute on render; with the
  // poll stopped while idle there is nothing forcing a re-render, so "3 分钟前"
  // would freeze. A minute tick keeps every relative time fresh.
  const [, setNowTick] = useState(0)
  useEffect(() => {
    const timer = window.setInterval(() => setNowTick(t => t + 1), 60_000)
    return () => window.clearInterval(timer)
  }, [])

  const notify = useCallback((kind: Toast['kind'], text: string): void => {
    const id = Date.now() + Math.random()
    setToasts(prev => [...prev, { id, kind, text }])
    // Errors/warnings carry codes the user may need to copy, so they stay
    // until dismissed manually; success/info auto-clear after a short delay.
    if (kind === 'error' || kind === 'warning') return
    window.setTimeout(() => {
      setToasts(prev => prev.filter(toast => toast.id !== id))
    }, 3200)
  }, [])

  const dismissToast = useCallback((id: number): void => {
    setToasts(prev => prev.filter(toast => toast.id !== id))
  }, [])

  const run = useCallback(async (fn: () => Promise<void>): Promise<void> => {
    busyCount.current += 1
    setBusy(true)
    try {
      await fn()
    } catch (err) {
      notify('error', err instanceof Error ? err.message : String(err))
    } finally {
      busyCount.current = Math.max(0, busyCount.current - 1)
      setBusy(busyCount.current > 0)
    }
  }, [notify])

  // Monotonic guard for base/document navigation: a slow response from a
  // previous selection must never overwrite the current one (rapid A→B
  // switching used to end up showing A's documents under B's selection).
  const navSeq = useRef(0)
  const refreshSeq = useRef(0)
  const reloadSequence = useRef(0)

  const resetSelection = useCallback((id: string | null) => {
    const seq = ++navSeq.current
    const rows = ++reloadSequence.current
    selectedBaseRef.current = id
    setDialog(null)
    searchSeq.current++
    setSearching(false)
    setDirectoryScans([])
    setSelectedBaseId(id)
    setContextMenu(null)
    setSelectedDocId(null)
    setCurrentDirectoryId(null)
    setCheckedDocIds(new Set())
    setRecallResult(null)
    // Clear the previous base's rows before the fetch resolves so a slow
    // response cannot show A's documents and counts under B's name.
    setDocuments([])
    setStats(null)
    setRagOpen(false)
    setRecallOpen(false)
    setDocLimit(100)
    return { seq, rows }
  }, [])

  const toggleRevision = useRef(0)
  const [savingScope, setSavingScope] = useState(false)
  const refreshBases = useCallback(async (): Promise<void> => {
    const seq = ++refreshSeq.current
    const revision = toggleRevision.current
    const [nextBases, nextConfig, nextGroups, nextToggle] = await Promise.all([
      api.listBases(),
      api.getConfig(),
      api.listGroups(),
      api.getKnowledgeToggle(),
    ])
    // A slower earlier refresh must not overwrite a newer list (for example
    // after a delete, when the old response still contains the deleted base).
    if (seq !== refreshSeq.current) return
    setBases(nextBases)
    const current = selectedBaseRef.current
    if (current !== null && !nextBases.some(base => base.id === current)) resetSelection(null)
    setGlobalConfig(nextConfig)
    setGroups(nextGroups)
    if (revision === toggleRevision.current && revision % 2 === 0) setToggle(nextToggle)
  }, [api, resetSelection])

  useEffect(() => { void run(refreshBases) }, [run, refreshBases])

  const updateToggle = useCallback(async (patch: InvocationPatch): Promise<void> => {
    // Odd revisions are pending. Ignore list responses that straddle a save.
    if (toggleRevision.current % 2) return
    toggleRevision.current++
    setSavingScope(true)
    try {
      setToggle(await api.setKnowledgeToggle(patch))
      notify('success', t('save'))
    } finally {
      toggleRevision.current++
      setSavingScope(false)
    }
  }, [api, notify, t])

  const onNavResizeStart = useCallback((event: React.MouseEvent): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = navWidth
    const onMove = (ev: MouseEvent): void => {
      setNavWidth(Math.min(360, Math.max(220, startWidth + (ev.clientX - startX))))
    }
    const onUp = (): void => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [navWidth])

  const onSideResizeStart = useCallback((event: React.MouseEvent): void => {
    event.preventDefault()
    const startX = event.clientX
    const startWidth = sidePanelWidth
    const onMove = (ev: MouseEvent): void => {
      // Panel sits on the right edge; dragging left grows it, right shrinks.
      setSidePanelWidth(Math.min(680, Math.max(360, startWidth - (ev.clientX - startX))))
    }
    const onUp = (): void => {
      document.removeEventListener('mousemove', onMove)
      document.removeEventListener('mouseup', onUp)
    }
    document.addEventListener('mousemove', onMove)
    document.addEventListener('mouseup', onUp)
  }, [sidePanelWidth])

  const canModels = auth.mode === 'none' || auth.user?.permissions.includes('models') === true
  const selectBase = useCallback(async (id: string): Promise<void> => {
    const { seq, rows } = resetSelection(id)
    await run(async () => {
      const [docs, stats] = await Promise.all([api.listDocuments(id), api.stats(id)])
      if (seq !== navSeq.current || rows !== reloadSequence.current) return
      setDocuments(docs)
      if (docs.some(doc => doc.status === 'processing' || doc.indexingPhase)) setPollKick(n => n + 1)
      for (const doc of docs) if (doc.directoryScan) watchScan(doc.directoryScan)
      setStats(stats)
    })
  }, [api, run, watchScan, resetSelection])

  // The persisted default is the "drop one file" target. When the panel opens
  // (or the selected base was removed) land on it so a drop needs no manual
  // selection; with no default yet the drop itself creates one.
  useEffect(() => {
    if (selectedBaseId !== null) return
    const fallback = bases.find(base => base.isDefault === true)
    if (fallback !== undefined) void selectBase(fallback.id)
  }, [bases, selectedBaseId, selectBase])

  const openDocument = useCallback((id: string, mode: 'preview' | 'chunks'): void => {
    navSeq.current++
    setSelectedDocId(id)
    setDetailMode(mode)
  }, [])

  const drillIntoDirectory = useCallback((directoryId: string): void => {
    setSelectedDocId(null)
    setCurrentDirectoryId(directoryId)
    setCheckedDocIds(new Set())
    setDocLimit(100)
  }, [])

  const navigateUp = useCallback((): void => {
    setCurrentDirectoryId(currentDirectoryId ? parentOf.get(currentDirectoryId) ?? null : null)
    setCheckedDocIds(new Set())
    setDocLimit(100)
  }, [currentDirectoryId, parentOf])

  const reloadDocuments = useCallback(async (kickPoll = true, baseId = selectedBaseId): Promise<void> => {
    if (baseId === null || selectedBaseRef.current !== baseId) return
    const sequence = ++reloadSequence.current
    const [next, nextStats] = await Promise.all([api.listDocuments(baseId), api.stats(baseId)])
    if (sequence !== reloadSequence.current || selectedBaseRef.current !== baseId) return
    setDocuments(next)
    setStats(nextStats)
    for (const doc of next) if (doc.directoryScan) watchScan(doc.directoryScan)
    await refreshBases()
    // Cherry's data-driven polling: rows carry live status + progress from
    // listDocuments itself, so the poll only watches for state FLIPS (a
    // placeholder appearing, or processing rows settling). Kick the poll when
    // this refresh observed processing rows; it stops itself once idle.
    if (kickPoll && selectedBaseRef.current === baseId && next.some(doc => doc.status === 'processing' || doc.indexingPhase)) setPollKick(kick => kick + 1)
  }, [api, refreshBases, watchScan, selectedBaseId])

  const refreshAfterMutation = useCallback(async (baseId: string): Promise<void> => {
    if (!panelRef.current) return
    try {
      if (selectedBaseRef.current === baseId) await reloadDocuments(true, baseId)
      // Navigation can also happen during the document request itself.
      if (panelRef.current && selectedBaseRef.current !== baseId) await refreshBases()
    } catch (error) { notify('error', `${t('folderRefreshFailed')} ${error instanceof Error ? error.message : String(error)}`) }
  }, [refreshBases, reloadDocuments, notify, t])

  const { optimisticProcessing, setPollKick, runDocumentTask } = useDocumentTasks({
    api, selectedBaseId, documents, setDocuments, reloadDocuments, run, refreshAfterMutation,
    onOverlap: () => notify('warning', t('taskOverlap')),
  })

  // ── base actions ────────────────────────────────────────────────────────

  const commitGraphSettings = useCallback(async (patch: Partial<KnowledgeConfig>): Promise<void> => {
    const saved = await api.setConfig(patch)
    // A refresh started before the save must not reinstate its old baseline.
    refreshSeq.current++
    setGlobalConfig(saved)
  }, [api])

  const createBase = useCallback(async (
    name: string,
    description: string,
    group?: string,
    sharepoint?: CreateSharePointBaseOptions,
  ): Promise<void> => {
    await run(async () => {
      const request = dialogGeneration.current
      const navigation = navSeq.current
      // Persist only the Graph fields the operator changed (the secret field
      // is blank unless replaced), then resolve the target and create the base.
      if (sharepoint?.settings !== undefined && Object.keys(sharepoint.settings).length > 0) {
        await commitGraphSettings(sharepoint.settings)
        sharepoint.onSaved()
      }
      const created = await api.createBase(
        name,
        description,
        group ?? '',
        undefined,
        sharepoint !== undefined ? { target: sharepoint.target } : undefined,
      )
      notify('success', `${t('newBase')}: ${name}`)
      const owned = request === dialogGeneration.current
      if (owned) setDialog(null)
      const closed = dialogGeneration.current
      await refreshBases()
      if (owned && closed === dialogGeneration.current && navigation === navSeq.current) await selectBase(created.id)
    })
  }, [api, run, refreshBases, selectBase, notify, t, commitGraphSettings])

  const saveSharePointSettings = useCallback(async (patch: Partial<KnowledgeConfig>): Promise<void> => {
    await run(async () => {
      const request = dialogGeneration.current
      await commitGraphSettings(patch)
      if (request === dialogGeneration.current) setDialog(null)
      notify('success', t('sharePointSettingsSaved'))
    })
  }, [commitGraphSettings, run, notify, t])

  const syncSharePointBase = useCallback(async (base: BaseSummary): Promise<void> => {
    setSyncingBaseId(base.id)
    try {
      await run(async () => {
        try {
          const result = await api.syncSharePoint(base.id)
          if ('completed' in result) {
            notify('info', t('sharePointSyncReturned'))
          } else {
            const summary = graphSummary(result, t)
            const partial = result.status === 'partial' || !result.deltaCommitted || result.failed > 0 || result.truncated
            notify(partial ? 'warning' : 'success', `${t(partial ? 'sharePointSyncPartial' : 'syncNow')}: ${summary}`)
          }
        } catch (error) {
          if (error instanceof OperationUnconfirmed) notify('warning', t('operationUnconfirmed'))
          else notify('error', `${t('sharePointSyncFailed')}: ${error instanceof Error ? error.message : String(error)}`)
        }
        await refreshBases()
        if (selectedBaseRef.current === base.id) await reloadDocuments(false)
      })
    } finally {
      setSyncingBaseId(null)
    }
  }, [api, run, notify, t, refreshBases, reloadDocuments])

  const renameBase = useCallback(async (base: BaseSummary, name: string): Promise<void> => {
    await run(async () => {
      const request = dialogGeneration.current
      await api.updateBase(base.id, { name, description: base.description })
      notify('success', t('save'))
      if (request === dialogGeneration.current) setDialog(null)
      await refreshBases()
    })
  }, [api, run, refreshBases, notify, t])

  const makeDefaultBase = useCallback(async (base: BaseSummary): Promise<void> => {
    await run(async () => {
      await api.setDefaultBase(base.id)
      notify('success', t('defaultBaseSet'))
      await refreshBases()
    })
  }, [api, run, refreshBases, notify, t])

  // ── group actions ────────────────────────────────────────────────────────

  const createGroup = useCallback(async (name: string, forBaseId?: string): Promise<void> => {
    await run(async () => {
      const request = dialogGeneration.current
      const next = await api.createGroup(name)
      setGroups(next)
      if (forBaseId !== undefined) await api.updateBase(forBaseId, { group: name })
      notify('success', `${t('newGroup')}: ${name}`)
      if (request === dialogGeneration.current) setDialog(null)
      await refreshBases()
    })
  }, [api, run, refreshBases, notify, t])

  const renameGroup = useCallback(async (from: string, to: string): Promise<void> => {
    await run(async () => {
      const request = dialogGeneration.current
      setGroups(await api.renameGroup(from, to))
      notify('success', t('save'))
      if (request === dialogGeneration.current) setDialog(null)
      await refreshBases()
    })
  }, [api, run, refreshBases, notify, t])

  const deleteGroup = useCallback(async (name: string): Promise<void> => {
    await run(async () => {
      const request = dialogGeneration.current
      await api.deleteGroup(name)
      notify('success', `${t('delete')}: ${name}`)
      if (request === dialogGeneration.current) setDialog(null)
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

  // A missing receipt cannot tell us whether the server completed the delete.
  // Refresh the affected view without resubmitting or announcing success.
  const confirmDeletion = useCallback(async <T,>(pending: Promise<T>, baseId?: string): Promise<{ result: T } | undefined> => {
    const request = dialogGeneration.current
    try {
      return { result: await pending }
    } catch (error) {
      if (!(error instanceof OperationUnconfirmed)) throw error
      if (request === dialogGeneration.current) setDialog(null)
      notify('warning', t('operationUnconfirmed'))
      if (baseId) await refreshAfterMutation(baseId)
      else await refreshBases()
      return undefined
    }
  }, [refreshAfterMutation, refreshBases, notify, t])

  const removeBase = useCallback(async (base: BaseSummary): Promise<void> => {
    await run(async () => {
      const request = dialogGeneration.current
      if (!await confirmDeletion(api.deleteBase(base.id))) return
      // Drop the old default and its selection in one render. A delayed
      // or failed list refresh must never make it an upload target again.
      setBases(current => current.filter(row => row.id !== base.id))
      if (selectedBaseRef.current === base.id) resetSelection(null)
      notify('success', `${t('delete')}: ${base.name}`)
      if (request === dialogGeneration.current) setDialog(null)
      await refreshBases()
    })
  }, [api, run, confirmDeletion, refreshBases, notify, resetSelection, t])

  const saveBaseConfig = useCallback(async (): Promise<void> => {
    const results = await Promise.allSettled([refreshBases(), reloadDocuments()])
    if (results.some(result => result.status === 'rejected')) notify('warning', t('settingsRefreshFailed'))
    else notify('success', t('save'))
  }, [notify, reloadDocuments, refreshBases, t])

  // ── document actions ─────────────────────────────────────────────────────

  const importEntry = useCallback((baseId: string, label: string, submit: () => Promise<unknown>, closeOnSuccess = false): void => {
    void run(async () => {
      const request = dialogGeneration.current
      try {
        await submit()
        notify('success', `${label} ${t('uploaded')}`)
      } catch (error) {
        if (!(error instanceof OperationUnconfirmed)) throw error
        notify('warning', t('operationUnconfirmed'))
      }
      // Publication may have completed even when the response was lost.
      if (closeOnSuccess && request === dialogGeneration.current) setDialog(null)
      await refreshAfterMutation(baseId)
    })
  }, [notify, run, refreshAfterMutation, t])

  const promptForUrl = useCallback((): void => {
    if (selectedBaseId === null) return
    setDialog({ kind: 'addUrl' })
  }, [selectedBaseId])

  const addUrl = useCallback((url: string): void => {
    if (selectedBaseId === null) return
    const trimmed = url.trim()
    if (trimmed === '') return
    importEntry(selectedBaseId, trimmed, () => api.addUrlDocument(selectedBaseId, trimmed, currentDirectoryId ?? undefined))
  }, [api, importEntry, selectedBaseId, currentDirectoryId])

  const promptForPath = useCallback((): void => {
    if (selectedBaseId === null) return
    setDialog({ kind: 'addPath' })
  }, [selectedBaseId])

  /** Report a directory sync truthfully. A re-import of an unchanged directory
   *  has nothing to create, so presenting only the created count told the user
   *  "0 documents" for a sync that confirmed every file — and a sync with per-file
   *  failures presented the successes as an overall success. */
  const notifySync = useCallback((label: string, sync: DirectorySyncResult | DirectorySyncRun, diagnostic?: string): void => {
    if ('countsRedacted' in sync && sync.countsRedacted) {
      const kind = sync.status === 'failed' ? 'error' : sync.status === 'partial' ? 'warning' : sync.status === 'synced' ? 'success' : 'info'
      notify(kind, `${label} · ${scanOutcome(t, sync.status)}`)
      return
    }
    const parts: string[] = []
    if (sync.created > 0) parts.push(`${t('syncCreated')} ${sync.created}`)
    if (sync.updated > 0) parts.push(`${t('syncUpdated')} ${sync.updated}`)
    if (sync.deleted > 0) parts.push(`${t('syncDeleted')} ${sync.deleted}`)
    if (sync.unchanged > 0) parts.push(`${t('syncUnchanged')} ${sync.unchanged}`)
    if (sync.failed > 0) parts.push(`${t('syncFailed')} ${sync.failed}`)
    if (sync.unprocessed !== undefined && !diagnostic) parts.push(unstartedFiles(t, sync.unprocessed))
    const summary = parts.join(' · ')
    if (sync.failed > 0 || sync.status === 'failed' || sync.status === 'partial' || diagnostic) {
      let reason: string | undefined
      if ('items' in sync) {
        const first = sync.items.find(item => item.action === 'failed' && item.error !== undefined)
        if (first?.error) reason = `${first.relativePath}: ${first.error.message}`
      } else reason = sync.error
      const message = [reason, diagnostic].filter(Boolean).join(' · ')
      notify(sync.status === 'failed' ? 'error' : 'warning', `${label} · ${summary}${message ? ` — ${message}` : ''}`)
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
      if (permanentRequestFailure(startError)) {
        if (selectedBaseRef.current === doc.baseId) void run(() => reloadDocuments())
        throw startError
      }
      // A lost acknowledgement can arrive after the host accepted the scan.
      // Reconcile through GET; repeating POST could enqueue a second pass.
      try { snapshot = await api.getDirectoryRescan(doc.id) }
      catch (error) {
        if (selectedBaseRef.current !== doc.baseId) return
        if (permanentRequestFailure(error)) finishScan(scan, {})
        else watchScan(scan)
        return
      }
      if (!snapshot.active && snapshot.last?.runId !== runId) throw startError
    }
    if (selectedBaseRef.current !== doc.baseId) return
    if (snapshot.active) watchScan(snapshot.active)
    else finishScan(scan, snapshot)
  }, [api, watchScan, finishScan, run, reloadDocuments])

  const addPath = useCallback((path: string): void => {
    if (selectedBaseId === null) return
    const trimmed = path.trim()
    if (trimmed === '') return
    void run(async () => {
      try {
        const result = await api.importFromPath(selectedBaseId, trimmed)
        if (result.sync !== undefined) {
          notifySync(result.jobId ? `${t('tabPath')} · ${result.jobId}` : t('tabPath'), result.sync, result.errors.find(item => item.file === '.')?.error)
        } else if (result.errors.length > 0) {
          notify('warning', t('pathImportPartial')
            .replace('{count}', String(result.imported))
            .replace('{errors}', String(result.errors.length)))
        } else {
          notify('success', `${t('tabPath')}: ${result.imported}`)
        }
      } catch (err) {
        if (err instanceof OperationUnconfirmed) notify('warning', t('pathImportUnconfirmed'))
        else notify('error', err instanceof Error ? err.message : String(err))
      } finally {
        // Even an interrupted tree request may have published documents.
        await refreshBases()
        if (selectedBaseRef.current === selectedBaseId) await reloadDocuments()
      }
    })
  }, [api, run, refreshBases, reloadDocuments, notify, notifySync, selectedBaseId, t])

  const promptForSourcePath = useCallback((source: BaseSourceInfo): void => {
    if (selectedBaseId === null || pausedRef.current) return
    setDialog({ kind: 'editSourcePath', sourceId: source.sourceId, initial: source.sourcePath ?? '' })
  }, [selectedBaseId])

  const editSourcePath = useCallback((sourceId: string, path: string): void => {
    if (selectedBaseId === null) return
    const trimmed = path.trim()
    if (trimmed === '') return
    void run(async () => {
      try {
        const result = await api.setBaseSourcePath(selectedBaseId, sourceId, trimmed)
        notify('success', `${t('sourcePathEdit')}: ${result.set}`)
      } catch (err) {
        notify('error', err instanceof Error ? err.message : String(err))
      } finally {
        // A directory binding is durable even when some children failed.
        if (selectedBaseRef.current === selectedBaseId) await reloadDocuments()
        else await refreshBases()
      }
    })
  }, [api, run, refreshBases, reloadDocuments, notify, selectedBaseId, t])

  const addText = useCallback((title: string, content: string): void => {
    if (selectedBaseId === null) return
    importEntry(selectedBaseId, `${t('tabText')}: ${title}`, () =>
      api.addTextDocument(selectedBaseId, title, content, currentDirectoryId ?? undefined), true)
  }, [api, importEntry, selectedBaseId, currentDirectoryId, t])

  // Cherry Studio parity: every picked file becomes a row immediately (parsing
  // status) and the per-base worker pool processes them in the background; the
  // 800ms status poll keeps the list live. Failures stay visible in the list
  // as red failed rows (hover shows the reason), like Cherry's failed items.
  // A batch with same-name files opens the conflict dialog (Cherry's
  // KnowledgeAddConflictDialog) before anything is submitted; the chosen
  // resolution then applies to the whole batch.
  // Detection can finish out of order, even after switching libraries.
  // Keep each selection and its original destination until a decision is made.
  type FileConflict = { files: File[]; conflicts: string[]; baseId: string; directoryId: string | null; destination: string }
  const [conflicts, setConflicts] = useState<FileConflict[]>([])
  // A replacement can wait through OCR, embedding and a global pause.
  // Keep the panel accessible and show the next choice after it settles.
  const [resolvingConflict, setResolvingConflict] = useState(false)
  const pendingConflict = resolvingConflict ? null : conflicts[0] ?? null

  /** Somewhere to land a rejected file import. Both entry points invoke the
   *  runner with a bare `void`, and its detect/submit rounds sit outside the
   *  per-file try, so a rejected batch (host down, unsupported type, offline)
   *  used to produce NO feedback at all plus an unhandled rejection. */
  const reportImportFailure = useCallback((err: unknown): void => {
    notify('error', err instanceof Error ? err.message : String(err))
  }, [notify])

  const runFileImport = useCallback(async (
    files: File[],
    conflict?: 'rename' | 'replace',
    targetBaseId?: string,
    directoryId: string | null = currentDirectoryId,
  ): Promise<void> => {
    if (files.length === 0) return
    const { empty, accepted, oversized, unsupported } = uploadSelection(files, SUPPORTED_IMPORT_EXTENSIONS)
    if (empty) notify('warning', t('emptyFilesSkipped').replace('{count}', String(empty)))
    if (unsupported) notify('warning', unsupported === files.length ? t('noSupportedFiles')
      : t('unsupportedFilesSkipped').replace('{count}', String(unsupported)))
    for (const file of oversized) notify('warning', t('fileTooLarge').replace('{name}', file.name))
    if (accepted.length === 0) return
    if (pausedRef.current) {
      notify('warning', `${accepted.length} ${t('uploadPaused')}`)
      return
    }
    const nameOf = (file: File): string => file.webkitRelativePath || file.name
    let baseId = targetBaseId ?? selectedBaseId
    let destinationName = bases.find(base => base.id === baseId)?.name
    if (baseId === null || baseId === undefined) {
      // A first drop creates a private base through the normal create route.
      // The default-base ensure path creates a shared deployment default, which
      // is wrong for a personal import in an authenticated profile.
      const navigation = navSeq.current
      const created = await api.createBase(nameOf(accepted[0]!), '', '', undefined, undefined, true)
      baseId = created.id
      destinationName = created.name
      directoryId = null
      await refreshBases()
      if (navigation === navSeq.current && selectedBaseRef.current === null) await selectBase(baseId)
      notify('success', t('autoBaseCreated').replace('{name}', created.name))
    }
    // Check collisions across the entire selection, including duplicates
    // that will travel in separate HTTP requests. Read only one batch at a time.
    if (conflict === undefined) {
      const detect = await api.addFiles(
        baseId, accepted.map(file => ({ fileName: nameOf(file) })), 'detect', directoryId ?? undefined,
      )
      if (detect.status === 'conflicts') {
        const path: string[] = []
        const seen = new Set<string>()
        for (let id = directoryId; id && !seen.has(id); id = parentOf.get(id) ?? null) {
          seen.add(id)
          path.unshift(documents.find(doc => doc.id === id)?.title || id)
        }
        const destination = [destinationName || baseId, ...path].join(' / ')
        const selection = { files: accepted, conflicts: detect.conflicts, baseId, directoryId, destination }
        setConflicts(queue => [...queue, selection])
        return
      }
      if (detect.status !== 'clean') return
    }
    let submitted = 0
    let skipped = 0
    let firstError = ''
    for (const batch of uploadBatches(accepted)) {
      if (pausedRef.current) { firstError = t('uploadPaused'); break }
      try {
        const result = await api.addFiles(
          baseId,
          await Promise.all(batch.map(async file => ({
            fileName: nameOf(file),
            mimeType: file.type || 'application/octet-stream',
            contentBase64: await readFileAsBase64(file),
          }))),
          conflict ?? 'rename',
          directoryId ?? undefined,
        )
        if (result.status !== 'added' && result.status !== 'partial') throw new Error(t('importFailed'))
        submitted += result.accepted.length
        skipped += result.accepted.filter(doc => doc.skipped === true).length
        if (result.status === 'partial') {
          firstError = result.uncertainFile
          break
        }
      } catch (err) {
        // Stop on errors such as quota exhaustion or a global pause. A lost
        // response can follow a commit, so never replay a batch automatically.
        firstError = err instanceof Error ? err.message : String(err)
        break
      }
    }
    const failed = accepted.length - submitted
    const imported = accepted.length - failed - skipped
    if (failed === 0 && skipped === 0) {
      notify('success', `${accepted.length} ${t('uploadAccepted')}`)
    } else {
      if (imported > 0) notify('success', `${imported}/${accepted.length} ${t('uploadAccepted')}`)
      if (skipped > 0) notify('warning', `${skipped} ${t('conflictSkipped')}`)
      if (failed > 0) notify('warning', `${failed} ${t('uploadUnconfirmed')} ${firstError}`)
    }
    await refreshAfterMutation(baseId)
  }, [api, notify, refreshAfterMutation, selectedBaseId, currentDirectoryId, t, refreshBases, selectBase, parentOf, documents, bases])

  const resolveConflict = useCallback((resolution: 'rename' | 'replace' | 'cancel'): void => {
    if (pendingConflict === null) return
    const { files, baseId, directoryId } = pendingConflict
    setConflicts(queue => queue.filter(item => item !== pendingConflict))
    if (resolution === 'cancel') return
    setResolvingConflict(true)
    void runFileImport(files, resolution, baseId, directoryId)
      .catch(reportImportFailure).finally(() => setResolvingConflict(false))
  }, [pendingConflict, runFileImport, reportImportFailure])

  const conflictRef = useRef<HTMLDivElement>(null)
  useEffect(() => listenForEscape(conflictRef.current, () => resolveConflict('cancel')), [resolveConflict])

  // ── drag & drop upload (Cherry Studio drops files onto the knowledge list) ──

  const dragCarriesFiles = (event: DragEvent): boolean => Array.from(event.dataTransfer?.types ?? []).includes('Files')

  const clearDrag = useCallback((): void => {
    dragDepth.current = 0
    setDragOver(false)
  }, [])
  useEffect(() => { clearDrag() }, [processingPaused, selectedBaseId, clearDrag])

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
    clearDrag()
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (files.length === 0) return
    // The drop path bypasses the file picker's accept filter — filter to
    // supported extensions (Cherry's unsupported-files skip) and cap the
    // batch like a picked selection instead of shipping binaries to the API.
    if (files.length > MAX_FILES) {
      notify('warning', t('tooManyFiles').replace('{count}', String(MAX_FILES)))
      return
    }
    void runFileImport(files).catch(reportImportFailure)
  }, [runFileImport, notify, t, clearDrag])

  const [folderTransfers, setFolderTransfers] = useState<Map<string, FolderUpload>>(new Map())
  const folder = selectedBaseId ? folderTransfers.get(selectedBaseId) : undefined
  const removeTransfer = (baseId: string) => setFolderTransfers(current => {
    const next = new Map(current)
    next.delete(baseId)
    return next
  })
  const transferFolder = async (job: FolderUpload): Promise<void> => {
    if (job.running || pausedRef.current) return
    job.running = true
    let resumable = false
    setFolderTransfers(current => new Map(current).set(job.baseId, job))
    try {
      const result = await job.submit(api, readFileAsBase64, () => pausedRef.current || !panelRef.current)
      if (result.added) notify('success', `${result.added} ${t('uploadAccepted')}`)
      if (result.skipped) notify('info', `${result.skipped} ${t('existingFilesKept')}`)
      if (result.failed) notify('error', `${result.failed} ${t('importFailed')}: ${result.firstError}`)
      if (result.uncertainFile) {
        notify('warning', t('folderFileUnconfirmed').replace('{count}', String(result.unsent)).replace('{name}', () => result.uncertainFile))
      } else if (result.unsent) {
        notify('warning', `${result.unsent} ${t('folderUnconfirmed')} ${result.directoryError}`)
      } else if (job.remaining) {
        resumable = true
        notify('warning', `${job.remaining} ${t('folderPaused')}`)
      }
    } finally {
      job.running = false
      if (!resumable) removeTransfer(job.baseId)
      else setFolderTransfers(current => new Map(current))
      await refreshAfterMutation(job.baseId)
    }
  }

  const runDirectoryImport = (files: File[]): void => {
    if (selectedBaseId === null || !files.length || folder || pausedRef.current) return
    const { empty, accepted, unsupported, oversized } = uploadSelection(files, SUPPORTED_IMPORT_EXTENSIONS, true)
    if (empty) notify('warning', t('emptyFilesSkipped').replace('{count}', String(empty)))
    if (oversized.length) notify('warning', t('fileTooLarge').replace('{name}', oversized.length === 1 ? oversized[0]!.name : String(oversized.length) + ' files'))
    if (unsupported) notify('info', accepted.length ? t('skippedFiles').replace('{count}', String(unsupported)) : t('noSupportedFiles'))
    if (!accepted.length) return
    notify('info', `${t('tabDir')}: ${accepted.length} ${t('queuedFiles')}…`)
    void transferFolder(new FolderUpload(selectedBaseId, currentDirectoryId ?? undefined, accepted)).catch(reportImportFailure)
  }

  const renameDocument = useCallback(async (doc: DocumentSummary, title: string): Promise<void> => {
    await run(async () => {
      const request = dialogGeneration.current
      await api.renameDocument(doc.id, title)
      notify('success', t('save'))
      if (request === dialogGeneration.current) setDialog(null)
      await refreshAfterMutation(doc.baseId)
    })
  }, [api, run, refreshAfterMutation, notify, t])

  const removeDocument = useCallback(async (doc: DocumentSummary, confirmed?: DeleteImpact): Promise<void> => {
    await run(async () => {
      // A non-empty directory takes its whole subtree with it, so the exact
      // scope is fetched and confirmed before any destructive call is issued.
      const request = dialogGeneration.current
      const impact = confirmed ?? await api.getDeleteImpact(doc.id)
      if (request !== dialogGeneration.current || selectedBaseRef.current !== doc.baseId) return
      if (!confirmed && impact.requiresRecursive) {
        setDialog({ kind: 'confirmCascadeDelete', doc, impact })
        return
      }
      setDialog(null)
      if (!await confirmDeletion(api.deleteDocument(doc.id, impact), doc.baseId)) return
      notify('success', `${t('delete')}: ${doc.title}`)
      setSelectedDocId(current => current === doc.id ? null : current)
      await refreshAfterMutation(doc.baseId)
    })
  }, [api, run, confirmDeletion, refreshAfterMutation, notify, selectedDocId, t])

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
    if (pausedRef.current) return
    if (doc.sourceType === 'directory' && (doc.sourcePath !== undefined || doc.sourceBound === true) && mode === undefined) {
      await run(() => requestDirectoryRescan(doc))
      return
    }
    // Optimistic: mark the folder and its WHOLE subtree (all nesting levels)
    // as processing immediately — a fast reindex would otherwise finish
    // before any poll observes it, leaving deep folders/files on 'ready'.
    await runDocumentTask(doc.baseId, [doc.id], async () => {
      const result = await api.reindexDocument(doc.id, mode)
      // A directory rescan reports per-file outcomes: without them a rescan whose
      // files all failed still showed the green "reindexed" toast (issue #20).
      if (result.sync !== undefined) notifySync(`${t('reindexDone')}: ${doc.title}`, result.sync)
      else if (result.embeddingError) notify('warning', `${t('embeddingFailed')} · ${t('lexicalOnly')} · ${doc.title}`)
      else notify('success', `${t('reindexDone')}: ${doc.title}`)
    }, true)
  }, [api, run, runDocumentTask, notify, notifySync, t, requestDirectoryRescan])

  const refreshUrlDoc = useCallback(async (doc: DocumentSummary): Promise<void> => {
    if (pausedRef.current) return
    await runDocumentTask(doc.baseId, [doc.id], async () => {
      const result = await api.refreshUrlDocument(doc.id)
      notify('success', result.changed
        ? `${t('urlRefreshed')}: ${doc.title}`
        : `${t('urlUnchanged')}: ${doc.title}`)
      setSelectedDocId(current => current === doc.id ? null : current)
    })
  }, [api, runDocumentTask, notify, selectedDocId, t])

  const cancelProcessing = useCallback(async (doc: DocumentSummary): Promise<void> => {
    try {
      const result = await api.cancelProcessing(doc.id)
      notify('info', `${t(result.cancelled ? 'cancel' : 'noActiveProcessing')}: ${doc.title}`)
      await refreshAfterMutation(doc.baseId)
    } catch (error) {
      notify('error', error instanceof Error ? error.message : String(error))
    }
  }, [api, notify, refreshAfterMutation, t])

  // ── bulk selection ────────────────────────────────────────────────────────

  // The checkbox and both actions share the rows on screen. A folder is
  // one explicit selection. Its descendants are counted by the server.
  const visibleDocuments = documents.filter(doc => parentOf.get(doc.id) === currentDirectoryId)
  const renderedDocuments = visibleDocuments.slice(0, docLimit)
  const hasMoreDocuments = visibleDocuments.length > docLimit
  const canSync = auth.mode === 'none' || auth.user?.permissions.includes('sync') === true
  const canReindexSource = useCallback((doc: DocumentSummary): boolean =>
    (doc.sourcePath === undefined && doc.sourceBound !== true) || canSync
      || (auth.mode !== 'ad' && doc.sourceType !== 'directory'), [canSync, auth.mode])
  const checkedDocs = renderedDocuments.filter(doc => checkedDocIds.has(doc.id))
  const overBulkLimit = checkedDocs.length > MAX_BULK_ROOTS
  const allChecked = renderedDocuments.length > 0 && checkedDocs.length === renderedDocuments.length
  const someChecked = checkedDocs.length > 0 && !allChecked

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
    if (pausedRef.current) return
    const available = checkedDocs.filter(doc => doc.status !== 'processing' && !doc.indexingPhase && !optimisticProcessing.has(doc.id))
    const reindexable = available.filter(canReindexSource)
    const denied = available.length - reindexable.length
    const skipped = (additional = 0): string => {
      const processing = checkedDocs.length - available.length + additional
      return [
        processing ? t('bulkReindexSkipped').replace('{count}', String(processing)) : '',
        denied ? t('bulkReindexRequiresSync').replace('{count}', String(denied)) : '',
      ].filter(Boolean).join(' · ')
    }
    if (reindexable.length === 0) {
      notify('warning', skipped() || t('bulkReindexNone'))
      return
    }
    // Bulk Reindex must apply new settings even to unchanged files in
    // bound folders. The standalone Rescan action only imports changes.
    const ids = reindexable.map(doc => doc.id)
    await runDocumentTask(reindexable[0]!.baseId, ids, async () => {
      const result = await api.reindexDocuments(ids).catch(async error => {
        if (!(error instanceof OperationUnconfirmed)) throw error
        notify('warning', t('operationUnconfirmed'))
        return undefined
      })
      if (!result) return
      const failed = result.failed ?? 0
      const summary = [`${t('reindexDone')} ${result.reindexed}`, skipped(result.skipped),
        failed ? `${t('syncFailed')} ${failed}` : ''].filter(Boolean).join(' · ')
      // A batch with failures must not report plain success (issue #20).
      if (failed > 0) {
        const first = result.items.find(item => item.action === 'failed' && item.error !== undefined)
        notify('warning', `${summary}${first?.error !== undefined ? ` — ${first.relativePath}: ${first.error.message}` : ''}`)
      } else {
        notify('success', summary)
      }
      setCheckedDocIds(current => current === checkedDocIds ? new Set() : current)
    }, true)
  }, [api, runDocumentTask, notify, checkedDocs, checkedDocIds, t, optimisticProcessing, canReindexSource])

  const bulkDelete = useCallback(async (ids: string[], confirmed?: DeleteImpact[]): Promise<void> => {
    const request = dialogGeneration.current
    const baseId = selectedBaseRef.current
    if (!baseId) return
    await run(async () => {
      const impacts = confirmed ?? await api.getDeleteImpacts(ids)
      if (request !== dialogGeneration.current || selectedBaseRef.current !== baseId) return
      if (!confirmed && impacts.some(impact => impact.requiresRecursive)) {
        setDialog({ kind: 'confirmCascadeBulkDelete', ids, impacts })
        return
      }
      setDialog(null)
      const receipt = await confirmDeletion(api.deleteDocuments(ids, impacts), baseId)
      if (!receipt) return
      const { result } = receipt
      notify('success', `${t('delete')}: ${result.deleted}`)
      setCheckedDocIds(current => {
        const next = new Set(current)
        for (const id of ids) next.delete(id)
        return next
      })
      await refreshAfterMutation(baseId)
    })
  }, [api, run, confirmDeletion, refreshAfterMutation, notify, t])

  const restoreBase = useCallback(async (name: string, config?: RestoreEmbeddingConfig): Promise<void> => {
    if (selectedBaseId === null) return
    const request = dialogGeneration.current
    const navigation = navSeq.current
    const current = () => request === dialogGeneration.current && navigation === navSeq.current
    await run(async () => {
      // Cherry's restore flow probes the new embedding model's dimension
      // before committing — a wrong-dimension/unavailable model fails the
      // restore up front instead of mid-rebuild.
      // The optional probe needs models permission. Restore validates
      // the actual candidate before publishing it for all settings users.
      if (config !== undefined && config.provider !== 'none' && canModels) {
        try {
          await api.probeEmbeddingDimensions({
            baseId: selectedBaseId,
            provider: config.provider,
            model: config.model,
            ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
            ...(config.apiKey === undefined ? {} : config.apiKey ? { apiKey: config.apiKey } : { inheritApiKey: true }),
          })
        } catch (error) {
          if (!current()) return
          notify('error', `${t('dimensionProbeFailed')}: ${error instanceof Error ? error.message : String(error)}`)
          return
        }
      }
      if (!current()) return
      // Once submitted the copy is a server operation. Remove Cancel.
      setDialog(null)
      const submitted = dialogGeneration.current
      notify('info', t('rebuildSubmitted'))
      const created = await api.restoreBase(selectedBaseId, name, config?.provider === 'none'
        ? { embeddingProvider: 'none', searchMode: 'lexical' }
        : config !== undefined
        ? {
            embeddingProvider: config.provider,
            embeddingModel: config.model,
            ...(config.baseUrl === undefined ? {} : { embeddingBaseUrl: config.baseUrl }),
            ...(config.apiKey === undefined ? {} : { embeddingApiKey: config.apiKey }),
          }
        : undefined).catch(async error => {
        if (!(error instanceof OperationUnconfirmed)) throw error
        notify('warning', t('operationUnconfirmed'))
        await refreshBases()
        return undefined
      })
      if (!created) return
      notify('success', `${t('rebuildBase')}: ${created.name}`)
      await refreshBases()
      if (navigation === navSeq.current && submitted === dialogGeneration.current) await selectBase(created.id)
    })
  }, [api, canModels, run, refreshBases, selectBase, notify, selectedBaseId, t])

  const docTypeLabel = useCallback((doc: DocumentSummary): string => {
    if (doc.sourceType === 'url') return t('tabUrl')
    if (doc.sourceType === 'text') return t('tabText')
    if (doc.sourceType === 'directory') return t('tabDir')
    const name = doc.fileName ?? ''
    const dot = name.lastIndexOf('.')
    if (dot < 0) return 'FILE'
    return name.slice(dot + 1).toUpperCase()
  }, [t])

  // ── recall test ───────────────────────────────────────────────────────────

  // Search results are guarded against out-of-order responses: typing a new
  // query (or switching base) while the previous search is still in flight
  // must not let the stale response overwrite the newer one.
  const editRecallQuery = useCallback((value: string): void => {
    searchSeq.current++
    setSearching(false)
    setSearchQuery(value)
    setRecallResult(null)
  }, [])
  const doSearch = useCallback(async (query: string): Promise<void> => {
    const trimmed = query.trim()
    if (trimmed === '') return
    const seq = ++searchSeq.current
    const nav = navSeq.current
    setSearchQuery(trimmed)
    setRecallResult(null)
    setSearching(true)
    try {
      const result = await api.search({ query: trimmed, baseId: selectedBaseId ?? undefined })
      if (seq !== searchSeq.current || nav !== navSeq.current) return
      setRecallResult(result)
      setRecallHistory(prev => [{ id: Date.now(), query: trimmed, time: Date.now() }, ...prev].slice(0, 20))
    } catch (error) {
      if (seq === searchSeq.current && nav === navSeq.current) notify('error', error instanceof Error ? error.message : String(error))
    } finally {
      if (seq === searchSeq.current) setSearching(false)
    }
  }, [api, notify, selectedBaseId])

  const removeRecallHistory = useCallback((id: number): void => {
    setRecallHistory(prev => prev.filter(entry => entry.id !== id))
  }, [])

  const clearRecallHistory = useCallback((): void => {
    setRecallHistory([])
  }, [])

  const selectedBase = bases.find(b => b.id === selectedBaseId) ?? null
  const canManage = auth.canConfigure
  const canConfigureBase = canManage && !selectedBase?.managedByOneDrive
  // A permission change can leave an earlier reader response in view.
  const settingsConfig = canManage && globalConfig && 'hfEndpoint' in globalConfig ? globalConfig : null
  // Readers only receive pause state through a selected base. Once that
  // poll unmounts, let the next upload check the live server-side gate.
  const hasPauseMonitor = canManage || selectedBase !== null
  useEffect(() => {
    if (!hasPauseMonitor) onPauseChange(false)
  }, [hasPauseMonitor, onPauseChange])
  const ownsBase = (base: BaseSummary): boolean => !!auth.user && !base.config?.shared && base.config?.ownerId === auth.user.id
  const canUpload = !processingPaused && selectedBase?.canUploadFiles === true
  const canImportPath = !processingPaused && selectedBase?.canImportPath === true
  const canBindPath = canConfigureBase && !selectedBase?.config?.sharepoint && (auth.mode !== 'ad' || canSync)
  const canRescan = !processingPaused && canSync && (selectedBase?.canImportPath ?? canManage)
  const urlHours = selectedBase?.config?.urlRefreshHours ?? (globalConfig && 'urlRefreshHours' in globalConfig ? globalConfig.urlRefreshHours : undefined)
  const hasScheduledSources = hasScheduledUpdates(documents, urlHours)
  useEffect(() => {
    if (!hasScheduledSources || selectedBaseId === null) return
    let inFlight = false
    const timer = window.setInterval(() => {
      if (inFlight) return
      inFlight = true
      // Share the mutation refresh guards. Older scheduled snapshots must
      // not overwrite newer rows or base totals after an upload or delete.
      void reloadDocuments().catch(() => {}).finally(() => { inFlight = false })
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [hasScheduledSources, selectedBaseId, reloadDocuments])

  const setSyncInterval = (sourceId: string, minutes: number): void => {
    void run(async () => {
      await api.setDirectorySyncInterval(sourceId, minutes)
      await reloadDocuments()
      notify('success', t('save'))
    })
  }

  const scanSource = (sourceId: string): void => {
    const doc = documents.find(item => item.id === sourceId)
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

  useEffect(() => {
    setLocalModelStatus(null)
    if (selectedBaseLocalModel && selectedBaseId) return watchLocalModel(api, selectedBaseLocalModel, selectedBaseId, setLocalModelStatus)
  }, [api, selectedBaseLocalModel, selectedBaseId])

  const selectedDoc = documents.find(doc => doc.id === selectedDocId) ?? null
  // Folders show "importing" while any descendant file is still parsing/embedding.
  const processingDocIds = new Set<string>()
  for (const doc of documents) if (doc.status === 'processing' || doc.indexingPhase || optimisticProcessing.has(doc.id)) processingDocIds.add(doc.id)
  const importingFolderIds = new Set<string>()
  for (const id of processingDocIds) {
    let parent = parentOf.get(id) ?? null
    while (parent !== null && !importingFolderIds.has(parent)) {
      importingFolderIds.add(parent)
      parent = parentOf.get(parent) ?? null
    }
  }
  const currentDirectoryTitle = currentDirectoryId !== null
    ? documents.find(doc => doc.id === currentDirectoryId)?.title ?? ''
    : ''
  const filterText = filter.trim().toLowerCase()
  const filteredBases = filterText === ''
    ? bases
    : bases.filter(base => base.name.toLowerCase().includes(filterText))

  // Group sections: 未分组 first, then each group in stored order. Empty
  // groups are shown only when not searching (Cherry Studio behaviour).
  const hasGroups = groups.length > 0
  const sectionOf = (base: BaseSummary): string => base.group ?? ''
  const sectionKeys: string[] = []
  if (hasGroups || filterText !== '') sectionKeys.push('')
  for (const group of groups) sectionKeys.push(group)
  const basesBySection = new Map<string, BaseSummary[]>()
  for (const base of filteredBases) {
    let key = hasGroups ? sectionOf(base) : ''
    if (hasGroups && key !== '' && !groups.includes(key)) key = '' // stale group → ungrouped
    const list = basesBySection.get(key)
    if (list !== undefined) list.push(base)
    else basesBySection.set(key, [base])
  }
  const toggleCollapse = (key: string): void => {
    setCollapsedGroups(prev => prev.includes(key) ? prev.filter(k => k !== key) : [...prev, key])
  }

  const baseRowMenu = (base: BaseSummary): MenuEntry[] => ([
    ...(base.isDefault === true || base.config?.sharepoint || (base.config?.ownerId && !base.config.shared)
      ? []
      : [{ key: 'set-default', label: t('setDefaultBase'), onSelect: () => void makeDefaultBase(base) }] as MenuEntry[]),
    { key: 'rename', label: t('rename'), onSelect: () => setDialog({ kind: 'renameBase', base }) },
    {
      key: 'move',
      label: t('moveToGroup'),
      children: [
        { key: 'ungrouped', label: t('ungrouped'), onSelect: () => void moveBase(base) },
        ...groups.map(group => ({ key: group, label: group, onSelect: () => void moveBase(base, group) })),
      ],
    },
    { key: 'export', label: t('exportBase'), onSelect: () => setDialog({ kind: 'exportBase', base }) },
    { key: 'create-group', label: t('newGroup'), onSelect: () => setDialog({ kind: 'createGroup', forBaseId: base.id }) },
    { key: 'sep' },
    { key: 'delete', label: t('delete'), danger: true, onSelect: () => setDialog({ kind: 'confirmDeleteBase', base }) },
  ] satisfies MenuEntry[]).filter(entry => !(base.managedByOneDrive && entry.key === 'export') && (canManage || (ownsBase(base) && (entry.key === 'rename' || entry.key === 'delete'))))

  const groupRowMenu = (group: string): MenuEntry[] => [
    { key: 'rename', label: t('rename'), onSelect: () => setDialog({ kind: 'renameGroup', group }) },
    { key: 'create-base', label: t('newBase'), onSelect: () => setDialog({ kind: 'createBase', initialGroup: group }) },
    { key: 'sep' },
    { key: 'delete', label: t('delete'), danger: true, onSelect: () => setDialog({ kind: 'confirmDeleteGroup', group }) },
  ]

  const baseSourceGlyph = (kind: 'text' | 'file' | 'url' | 'directory' | 'sharepoint'): JSX.Element => {
    switch (kind) {
      case 'directory': return <IconFolderOpen size={12} />
      case 'url': return <IconLink size={12} />
      case 'file': return <IconDoc size={12} />
      case 'sharepoint': return <IconLink size={12} />
      default: return <IconPencil size={12} />
    }
  }

  const renderBaseRow = (base: BaseSummary): JSX.Element => (
    <div
      key={base.id}
      className="kb-row kb-card"
      style={{ ...style.baseCard, ...(base.id === selectedBaseId ? style.baseCardActive : {}) }}
      onClick={() => void selectBase(base.id)}
    >
      <span style={{ ...style.baseAvatar, background: avatarColor(base.name) }}>
        {avatarInitial(base.name)}
      </span>
      <span style={{ minWidth: 0, flex: 1 }}>
        <span style={{ ...style.baseName, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {base.name}
        </span>
        <span style={style.baseMeta}>
          {base.isDefault === true ? `${t('defaultBase')} · ` : ''}
          {base.documentCount}{t('docCount')} · {base.charCount?.toLocaleString() ?? '—'} {t('statsChars')}
        </span>
      </span>
      {(canManage || ownsBase(base)) && <PopoverMenu
        align="end"
        trigger={<span className="kb-iconbtn" style={style.iconOnlyButton}><IconMore /></span>}
        entries={baseRowMenu(base)}
      />}
    </div>
  )

  const addSourceMenu: MenuEntry[] = [
    { key: 'file', label: t('tabFile'), onSelect: () => fileInputRef.current?.click() },
    { key: 'dir', label: t('tabDir'), onSelect: () => dirInputRef.current?.click() },
    { key: 'path', label: t('tabPath'), onSelect: () => promptForPath() },
    { key: 'url', label: t('tabUrl'), onSelect: () => promptForUrl() },
    { key: 'text', label: t('tabText'), onSelect: () => setDialog({ kind: 'addText' }) },
  ].filter(item => item.key === 'dir' && folder ? false : item.key === 'path' ? canImportPath : canUpload && (item.key === 'file' || canManage))

  const menuDocument = contextMenu && documents.find(doc => doc.id === contextMenu.doc.id)
  const docRowMenu = (doc: DocumentSummary): MenuEntry[] => {
    const bindSource: MenuEntry[] = []
    if (canBindPath && !processingPaused && !doc.parentDirectoryId && (doc.sourceType === 'directory' || doc.sourceType === 'file')) {
      const kind = doc.sourceType
      bindSource.push({
        key: 'bind-source',
        label: t(doc.sourcePath || doc.sourceBound ? 'sourcePathEdit' : kind === 'directory' ? 'directoryBind' : 'fileBind'),
        onSelect: () => promptForSourcePath({ sourceId: doc.id, kind, text: doc.title, sourcePath: doc.sourcePath }),
      })
    }
    if (doc.sourceType === 'directory') {
      // Cherry's directory row menu: drill into it, reindex its subtree,
      // delete it (Cherry also shows view-chunks on a completed directory;
      // dsh directories carry no chunks of their own, so that entry is N/A).
      const entries: MenuEntry[] = [
        { key: 'open', label: t('openFolder'), icon: <IconFolderOpen size={14} />, onSelect: () => drillIntoDirectory(doc.id) },
        { key: 'reindex', label: t(doc.sourcePath === undefined && !doc.sourceBound ? 'reindexButton' : 'directoryRescan'), icon: <IconRefresh size={14} />, onSelect: () => void reindexDoc(doc) },
        ...bindSource,
        ...(doc.parentDirectoryId === undefined && (doc.sourcePath !== undefined || doc.sourceBound) ? [{ key: 'sync-interval', label: t('directorySyncInterval'), children: [0, 5, 15, 60].map(minutes => ({
          key: `sync-${minutes}`, label: `${minutes === 0 ? t('directorySyncManual') : `${minutes} ${t('directorySyncMinutes')}`}${(doc.syncIntervalMinutes ?? 0) === minutes ? ' ✓' : ''}`,
          onSelect: () => setSyncInterval(doc.id, minutes),
        })) }] : []),
        { key: 'sep' },
        { key: 'delete', label: t('delete'), danger: true, onSelect: () => setDialog({ kind: 'confirmDeleteDoc', doc }) },
      ]
      const bound = doc.sourcePath !== undefined || doc.sourceBound === true
      return entries.filter(entry => {
        if (entry.key === 'open') return true
        if (entry.key === 'reindex') return bound ? canRescan : !processingPaused && canManage
        return canManage
      })
    }
    const entries: MenuEntry[] = [
      ...bindSource,
      { key: 'preview', label: t('viewSource'), icon: <IconEye size={14} />, onSelect: () => void openDocument(doc.id, 'preview') },
      { key: 'chunks', label: t('viewChunks'), icon: <IconEye size={14} />, onSelect: () => void openDocument(doc.id, 'chunks') },
      ...(!processingPaused && canManage && !processingDocIds.has(doc.id) && doc.status !== 'pending'
        ? [{ key: 'rename', label: t('renameDoc'), onSelect: () => setDialog({ kind: 'renameDoc', doc }) }] : []),
      // A pending backfill has no task to cancel until a worker claims it.
      ...(doc.status === 'processing'
        ? [{ key: 'cancel-processing', label: t('cancel'), onSelect: () => void cancelProcessing(doc) }] : []),
      { key: 'reindex', label: t('reindexButton'), icon: <IconRefresh size={14} />, onSelect: () => void reindexDoc(doc) },
      ...(doc.sourceType === 'file'
        ? [{ key: 'reparse', label: t('reparseDocument'), icon: <IconRefresh size={14} />, onSelect: () => void reindexDoc(doc, 'reparse') }] : []),
      ...(doc.processing ? [{ key: 'rechunk', label: t('rechunkDocument'), icon: <IconRefresh size={14} />, onSelect: () => void reindexDoc(doc, 'rechunk') }] : []),
      ...(doc.sourceType === 'url'
        ? [{ key: 'refresh-url', label: t('refreshUrl'), icon: <IconRefresh size={14} />, onSelect: () => void refreshUrlDoc(doc) }]
        : []),
      { key: 'sep' },
      { key: 'delete', label: t('delete'), danger: true, onSelect: () => setDialog({ kind: 'confirmDeleteDoc', doc }) },
    ]
    return entries.filter(entry => {
      if (entry.key === 'preview' || entry.key === 'chunks') return true
      if ((processingPaused || selectedBase?.managedByOneDrive) && ['reindex', 'reparse', 'rechunk', 'refresh-url'].includes(entry.key)) return false
      if (entry.key === 'reindex' || entry.key === 'reparse') return canManage && canReindexSource(doc)
      return canManage
    })
  }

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
          {typeof api.notifications === 'function' && <NotificationInbox key={auth.user?.id ?? 'public'} api={api} t={t} revision={stats} />}
          {auth.mode !== 'none' && auth.user !== undefined && (
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: C.muted, minWidth: 0 }} title={auth.user.name}>
              <span style={{ maxWidth: 150, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {auth.user.name}
              </span>
              <button
                type="button"
                style={{ ...style.iconButton, padding: '3px 8px', fontSize: 11.5 }}
                onClick={onSignOut}
              >
                {t('signOut')}
              </button>
            </span>
          )}
          {canManage && toggle !== null && (
            <KnowledgeToggle
              saving={savingScope}
              enabled={toggle.enabled}
              enabledBaseIds={toggle.enabledBaseIds}
              hasSelection={toggle.hasSelection}
              bases={bases}
              t={t}
              onChange={patch => void run(() => updateToggle(patch))}
            />
          )}
          <button style={style.closeButton} onClick={onClose} title={t('close')} aria-label={t('close')}>✕</button>
        </span>
      </div>

      <Toasts toasts={toasts} onDismiss={dismissToast} />

      <div style={style.body}>
        <aside style={{ ...style.sidebar, width: navWidth }} className="kb-scroll">
          <input
            style={style.input}
            placeholder={t('searchBases')}
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
          <button style={style.newBaseButton} onClick={() => setDialog({ kind: 'createBase' })} disabled={busy}>
            <IconPlus />{t('newBase')}
          </button>
          {canManage && <button style={style.newBaseButton} onClick={() => setDialog({ kind: 'createGroup' })} disabled={busy}>
            <IconPlus />{t('newGroup')}
          </button>}
          {auth.mode !== 'none' && <OneDriveControls api={api} t={t} paused={processingPaused} refresh={refreshBases} select={selectBase} />}
          {filteredBases.length === 0 && (!hasGroups || filterText !== '')
            ? <div style={style.empty}>{t('noBases')}</div>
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
                          onClick={() => toggleCollapse(key)}
                        >
                          <span style={{ fontSize: 9 }}>{collapsed ? '▸' : '▾'}</span>
                          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1 }}>
                            {isGroup ? key : t('ungrouped')}
                          </span>
                          <span style={{ fontSize: 10, fontWeight: 600, opacity: 0.75 }}>{items.length}</span>
                        </button>
                        {isGroup && canManage && (
                          <PopoverMenu
                            align="end"
                            trigger={<span className="kb-iconbtn" style={{ ...style.iconOnlyButton, width: 22, height: 22 }}><IconMore /></span>}
                            entries={groupRowMenu(key)}
                          />
                        )}
                      </div>
                      {!collapsed && <div>{items.map(renderBaseRow)}</div>}
                    </div>
                  )
                })}
        </aside>

        <div
          className="kb-sash"
          onMouseDown={onNavResizeStart}
          style={{ width: 8, cursor: 'col-resize', flexShrink: 0, background: 'transparent', borderRight: `1px solid ${C.border}` }}
          title={t('dragResize')}
          aria-label={t('dragResize')}
        />

        <main style={style.main} className="kb-scroll">
          {(selectedBaseId === null || selectedBase === null) && auth.canConfigure && <BasePipelinePanel t={t} baseId="" canManage onPauseChange={onPauseChange} />}
          {selectedBaseId === null || selectedBase === null ? (
            <div
              style={{ ...style.card, ...style.empty, ...(dragOver ? { outline: `2px dashed ${C.accent}`, outlineOffset: -4 } : {}) }}
              onDragEnter={processingPaused ? undefined : handleDragEnter}
              onDragOver={handleDragOver}
              onDragLeave={handleDragLeave}
              onDrop={processingPaused ? event => { event.preventDefault(); clearDrag() } : handleDrop}
            >
              <div style={{ fontSize: 30, marginBottom: 8, color: C.muted }}><IconBook size={30} color={C.muted} /></div>
              <div style={{ fontSize: 14, fontWeight: 600, color: C.text, marginBottom: 4 }}>{t('selectBase')}</div>
              <div style={{ fontSize: 12 }}>{t('noDocsHint')}</div>
              <div style={{ ...style.dropzone, marginLeft: 'auto', marginRight: 'auto', maxWidth: 380 }}>
                {t('dropToCreateBase')}
              </div>
              <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginTop: 12 }}>
                <button className="kb-primary" style={style.primary} disabled={busy || processingPaused} onClick={() => fileInputRef.current?.click()}>
                  <IconPlus />{t('tabFile')}
                </button>
                <button style={style.button} disabled={busy} onClick={() => setDialog({ kind: 'createBase' })}>
                  <IconPlus />{t('newBase')}
                </button>
              </div>
            </div>
          ) : (
            <>
              {/* Detail header: name + 召回测试 / 设置 (Cherry Studio DetailHeader) */}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                  <span style={{ ...style.baseAvatar, background: avatarColor(selectedBase.name), width: 26, height: 26, fontSize: 12 }}>
                    {avatarInitial(selectedBase.name)}
                  </span>
                  <span style={{ fontSize: 15, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {selectedBase.name}
                  </span>
                  {selectedBase.config?.shared === true && (
                    <span style={{
                      fontSize: 10.5, fontWeight: 600, color: C.accent, background: accentSoftText(),
                      border: `1px solid ${C.accent}33`, borderRadius: 999, padding: '1px 8px', flexShrink: 0,
                    }}>
                      {t('shared')}
                    </span>
                  )}
                </span>
                <span style={style.actionsRow}>
                  {stats?.encoderIssue && <span role="status" style={{ fontSize: 12 }}>{t(stats.encoderIssue === 'changed' ? 'encoderChanged' : 'encoderUnverified')}</span>}
                  {canConfigureBase && (stats?.documentCount ?? selectedBase.documentCount) > 0 && (
                    <button
                      className="kb-row"
                      style={{ ...style.ghostButton, ...(stats?.staleEmbeddings ? { color: C.danger } : {}) }}
                      disabled={busy || processingPaused}
                      onClick={() => setDialog({ kind: 'restoreBase' })}
                      title={t(stats?.staleEmbeddings ? 'rebuildHint' : 'restoreHint')}
                    >
                      <IconRefresh size={14} />{t('rebuildBase')}
                    </button>
                  )}
                  {selectedBase.canSyncDrive && !processingPaused && (
                    <button
                      className="kb-row"
                      style={style.ghostButton}
                      disabled={busy || syncingBaseId === selectedBase.id}
                      onClick={() => void syncSharePointBase(selectedBase)}
                      title={t('syncNow')}
                    >
                      <IconRefresh size={14} />
                      {syncingBaseId === selectedBase.id ? t('syncRunning') : t('syncNow')}
                    </button>
                  )}
                  <button
                    className="kb-row"
                    style={{ ...style.ghostButton, ...(recallOpen ? { color: C.accent, background: accentSoftText() } : {}) }}
                    onClick={() => setRecallOpen(v => !v)}
                  >
                    <IconFlask size={14} />{t('recallTest')}
                  </button>
                  {canConfigureBase && <button
                    className="kb-iconbtn"
                    style={{ ...style.iconOnlyButton, ...(ragOpen ? { color: C.accent, background: accentSoftText() } : {}) }}
                    title={t('settings')}
                    aria-label={t('settings')}
                    onClick={() => setRagOpen(v => !v)}
                  >
                    <IconSliders size={14} />
                  </button>}
                </span>
              </div>

              {selectedBase.managedByOneDrive && <span style={{ color: C.muted, fontSize: 12 }}>
                {t('oneDriveFolder')} → {t('oneDriveSync')}
              </span>}
              {selectedBase.config?.sharepoint !== undefined && (() => {
                const sp = selectedBase.config.sharepoint
                const last = sp.lastSync
                return (
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap', fontSize: 11.5, color: C.muted }}>
                    <span style={style.baseSourceGlyph}><IconLink size={12} /></span>
                    <span>{t('sharePointSource')}: <span style={{ color: C.text }}>{sp.target}</span></span>
                    <span>·</span>
                    <span>{last === undefined ? t('sharePointNeverSynced') : `${t('sharePointLastSync')} ${formatRelativeTime(last.finishedAt, t)}`}</span>
                    {last !== undefined && (
                      <span>· {graphSummary(last, t)}</span>
                    )}
                    {last?.status === 'partial' && <span>· {t('sharePointSyncPartial')}</span>}
                    {last?.status === 'failed' && <span style={{ color: C.danger }}>· {last.error ?? t('sharePointSyncFailed')}</span>}
                    {auth.canConfigure && (
                      <button
                        className="kb-iconbtn"
                        style={{ ...style.iconOnlyButton, flexShrink: 0 }}
                        title={t('sharePointConnection')}
                        aria-label={t('sharePointConnection')}
                        onClick={() => setDialog({ kind: 'sharepointSettings' })}
                      >
                        <IconSliders size={11} />
                      </button>
                    )}
                  </div>
                )
              })()}

              {/* Base origin(s), between the name and the stats: directory
                  path / file / URL / node for manually added text. The pencil
                  repoints the base's source path (validated server-side). */}
              {selectedBase.config?.sharepoint === undefined && (selectedBase.sourceInfo ?? []).length > 0 && (
                <div style={style.baseSourceRow}>
                  {selectedBase.sourceInfo!.map(source => (
                    <span key={source.sourceId} style={{ ...style.baseSourceItem, ...(source.kind === 'directory' ? { flexBasis: '100%', flexWrap: 'wrap' } : {}) }}>
                      <span style={style.baseSourceGlyph}>{baseSourceGlyph(source.kind)}</span>
                      <span style={style.baseSourceText} title={source.text}>{source.text}</span>
                      {source.kind === 'directory' && (
                        <DirectorySyncControls canBind={canBindPath} canSchedule={canManage} canSync={canRescan} paused={processingPaused} source={source} busy={busy} scanning={directoryScans.some(scan => scan.sourceId === source.sourceId)} t={t} onScan={() => scanSource(source.sourceId)}
                          onBind={() => promptForSourcePath(source)} onInterval={minutes => setSyncInterval(source.sourceId, minutes)} />
                      )}
                      {canBindPath && source.kind !== 'directory' && source.sourcePath !== undefined && (
                        <button
                          className="kb-iconbtn"
                          style={{ ...style.baseSourceEdit, ...style.iconOnlyButton }}
                          title={t('sourcePathEdit')}
                          disabled={busy || processingPaused}
                          aria-label={`${t('sourcePathEdit')}: ${source.text}`}
                          onClick={() => promptForSourcePath(source)}
                        >
                          <IconPencil size={11} />
                        </button>
                      )}
                    </span>
                  ))}
                </div>
              )}

              {folder && (
                <div role="status" style={{ marginBottom: 8 }}>
                  {folder.name} · {folder.running ? t('queuedFiles') : `${folder.remaining} ${t('folderPaused')}`}
                  {!folder.running && <>
                    <button disabled={processingPaused || !canManage} onClick={() => void transferFolder(folder).catch(reportImportFailure)}>{t('continueFolder')}</button>
                    <button onClick={() => removeTransfer(folder.baseId)}>{t('cancel')}</button>
                  </>}
                </div>
              )}

              {directoryScans.map(scan => (
                <DirectoryScanStatus key={scan.sourceId + '/' + scan.runId} initial={scan} api={api} t={t} onFinish={finishScan} />
              ))}

              {selectedBaseLocalModel !== null && localModelStatus !== null && (localModelStatus.status === 'ready' || localModelStatus.runtimeState === 'loading' || localModelStatus.runtimeState === 'error') && (
                <ModelRuntimeStatus model={localModelStatus} t={t} />
              )}

              <BasePipelinePanel t={t}
                key={selectedBase.id} baseId={selectedBase.id} canManage={canManage}
                onPauseChange={onPauseChange} onReindexChange={() => void run(reloadDocuments)} compact={selectedDocId !== null && selectedDoc !== null}
              />

              {selectedDocId !== null && selectedDoc !== null ? (
                <DocumentDetailPanel
                  key={JSON.stringify([selectedDoc.id, selectedDoc.publication, selectedDoc.updatedAt, selectedDoc.processing?.revision])}
                  doc={selectedDoc}
                  api={api}
                  run={run}
                  onStale={reloadDocuments}
                  t={t}
                  mode={detailMode === 'evidence' && !selectedDoc.processing ? 'preview' : detailMode}
                  setMode={setDetailMode}
                  onBack={() => setSelectedDocId(null)}
                />
              ) : (
                <>
                  {stats !== null && (
                    <div style={style.statsRow}>
                      <StatChip value={stats.documentCount} label={t('statsSourceDocs')} title={t('statsSourceDocsTitle')} />
                      <StatChip value={stats.storedDocCount} label={t('statsStoredDocs')} title={t('statsStoredDocsTitle')} />
                      <StatChip value={stats.chunkCount} label={t('statsChunks')} />
                      <StatChip value={stats.tokenCount} label={t('statsTokens')} />
                      <StatChip value={stats.charCount?.toLocaleString() ?? '—'} label={t('statsChars')} />
                      <StatChip value={stats.embedded ? '✓' : '—'} label={stats.embedded ? t('embedded') : t('notEmbedded')} />
                      {stats.embeddingDimensions !== undefined && (
                        <StatChip value={`${stats.embeddingDimensions}d`} label={t('statsDims')} />
                      )}
                    </div>
                  )}

                  {canConfigureBase && stats !== null && stats.documentCount > 0 && !stats.embedded
                    && globalConfig !== null
                    && (selectedBase.config?.embeddingProvider ?? globalConfig.embeddingProvider) === 'none' && (
                      <div style={{ ...style.warningHint, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
                        <span>{t('embeddingNotConfigured')}</span>
                        <button style={{ ...style.button, flexShrink: 0 }} onClick={() => setRagOpen(true)}>
                          <IconSliders size={13} />{t('settings')}
                        </button>
                      </div>
                    )}

                  <div
                    style={{ ...style.card, ...(dragOver ? { outline: `2px dashed ${C.accent}`, outlineOffset: -4 } : {}) }}
                    onDragEnter={canUpload ? handleDragEnter : undefined}
                    onDragOver={handleDragOver}
                    onDragLeave={handleDragLeave}
                    onDrop={canUpload ? handleDrop : event => { event.preventDefault(); clearDrag() }}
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
                    {canManage && (someChecked || allChecked) ? (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                        <span style={{ fontSize: 13, fontWeight: 600 }}>{t('selected')} {checkedDocs.length}
                          {overBulkLimit && <span role="alert" style={{ color: C.danger }}> {t('bulkLimit').replace('{count}', MAX_BULK_ROOTS.toLocaleString())}</span>}
                        </span>
                        <span style={style.actionsRow}>
                          {canConfigureBase && <button style={style.button} disabled={busy || overBulkLimit || processingPaused} onClick={() => void bulkReindex()}>
                            <IconRefresh size={13} />{t('bulkReindex')}
                          </button>}
                          <button
                            className="kb-danger-primary" style={style.primaryDanger}
                            disabled={busy || overBulkLimit}
                            onClick={() => setDialog({ kind: 'confirmBulkDelete', ids: checkedDocs.map(doc => doc.id) })}
                          >
                            <IconTrash size={13} />{t('bulkDelete')}
                          </button>
                        </span>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                        <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                          <span style={{ fontSize: 11, color: C.muted }}>
                            {t('updatedAtText')} {formatRelativeTime(selectedBase.updatedAt, t)}
                          </span>
                          {canManage && selectedBaseLocalModel !== null && localModelStatus !== null && localModelStatus.status !== 'ready' && (
                            <span
                              style={{
                                display: 'inline-flex', alignItems: 'center', gap: 4,
                                fontSize: 11, color: localModelStatus.status === 'error' ? C.danger : C.warn,
                                whiteSpace: 'nowrap',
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
                              <button
                                style={{ color: C.accent, cursor: 'pointer', background: 'none', border: 'none', fontSize: 11, padding: '0 2px', textDecoration: 'underline' }}
                                onClick={() => setRagOpen(true)}
                              >
                                {t('goToSettings')}
                              </button>
                            </span>
                          )}
                        </span>
                        {addSourceMenu.length > 0 && <PopoverMenu
                          align="end"
                          trigger={<button className="kb-primary" style={style.primary} disabled={busy}><IconPlus />{t('addSource')}</button>}
                          entries={addSourceMenu}
                        />}
                      </div>
                    )}
                    {visibleDocuments.length === 0
                      ? (
                          currentDirectoryId !== null ? (
                            <div style={style.empty}>
                              <div style={{ display: 'flex', justifyContent: 'center', marginBottom: 6 }}>
                                <IconFolder size={26} color={C.muted} />
                              </div>
                              <div style={{ fontSize: 13, fontWeight: 600, color: C.text }}>{t('emptyFolder')}</div>
                            </div>
                          ) : documents.length === 0 ? (
                            <div style={{ ...style.empty, padding: '28px 12px' }}>
                              <div style={{ fontSize: 14, fontWeight: 600, color: C.text, marginBottom: 14 }}>{t(addSourceMenu.length ? 'firstUploadTitle' : 'noDocuments')}</div>
                              {/* Same add-source dropdown as the table header, so
                                  the entry point is identical everywhere. */}
                              <div style={{ display: 'flex', justifyContent: 'center' }}>
                                {addSourceMenu.length > 0 && <PopoverMenu
                                  align="start"
                                  trigger={<button className="kb-primary" style={style.primary} disabled={busy}><IconPlus />{t('addSource')}</button>}
                                  entries={addSourceMenu}
                                />}
                              </div>
                              {canManage && selectedBaseLocalModel !== null && localModelStatus !== null && localModelStatus.status !== 'ready' && (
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
                                  <button style={{ ...style.button, marginTop: 4 }} onClick={() => setRagOpen(true)}>
                                    {t('goToSettings')}
                                  </button>
                                </div>
                              )}
                            </div>
                          ) : (
                            <div style={style.empty}>
                              <div style={{ fontSize: 13, fontWeight: 600, color: C.text, marginBottom: 4 }}>{t('noDocuments')}</div>
                              <div style={{ fontSize: 12 }}>{t('noDocsHint')}</div>
                            </div>
                          )
                        )
                      : (
                          <div style={{ marginTop: 8 }}>
                            <div style={style.tableHeadRow}>
                              {canManage ? <Checkbox checked={allChecked} indeterminate={someChecked} onChange={() => toggleAll()} ariaLabel={t('selectAll')} /> : <span />}
                              <span>{t('baseName')}</span>
                              <span>{t('type')}</span>
                              <span>{t('status')}</span>
                              <span>{t('updatedAtColumn')}</span>
                              <span />
                            </div>
                            {renderedDocuments.map(doc => (
                              <div
                                key={doc.id}
                                className="kb-row"
                                style={style.tableRow}
                                onClick={() => doc.sourceType === 'directory' ? drillIntoDirectory(doc.id) : void openDocument(doc.id, 'preview')}
                                onContextMenu={(e) => { e.preventDefault(); setContextMenu({ x: e.clientX, y: e.clientY, doc }) }}
                              >
                                {canManage ? <Checkbox
                                  checked={checkedDocIds.has(doc.id)}
                                  onChange={(next) => toggleDoc(doc.id, next)}
                                  ariaLabel={doc.title}
                                /> : <span />}
                                <span style={{ minWidth: 0 }}>
                                  <span style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
                                    {doc.sourceType === 'directory'
                                      ? <span style={docIconStyle('#f5a623')}><IconFolder size={16} /></span>
                                      : (() => {
                                          const visual = doc.sourceType === 'url'
                                            ? { color: '#10b981', icon: fileVisual('page').icon }
                                            : fileVisual(doc.fileName ?? 'text.txt')
                                          const DocIcon = visual.icon
                                          return <span style={docIconStyle(visual.color)}><DocIcon size={15} color={visual.color} /></span>
                                        })()}
                                    <span style={{ minWidth: 0 }}>
                                      <span style={{ ...style.docTitle, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                                        {doc.title}
                                      </span>
                                      <span style={style.docMeta}>
                                        {doc.sourceType === 'directory'
                                          ? `${doc.childCount ?? 0} ${t('docCount')}`
                                          : `${doc.chunkCount}${t('chunkCount')} · ${doc.charCount?.toLocaleString() ?? '—'} ${t('statsChars')}`}
                                      </span>
                                    </span>
                                  </span>
                                </span>
                                <span style={{ fontSize: 12, color: C.muted }}>{docTypeLabel(doc)}</span>
                                {doc.sourceType === 'directory' ? (
                                  importingFolderIds.has(doc.id) ? (
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: C.accent }}>
                                      <span className="kb-spinner" style={{ ...style.spinner, width: 10, height: 10, borderWidth: 2 }} />
                                      {t('statusImporting')}
                                    </span>
                                  ) : doc.indexingPhase !== undefined || optimisticProcessing.has(doc.id) ? (
                                    // The container itself is being rescanned (reindex of a
                                    // source-backed folder) — Cherry's directory preparing.
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: C.accent }}>
                                      <span className="kb-spinner" style={{ ...style.spinner, width: 10, height: 10, borderWidth: 2 }} />
                                      {t('directoryScanRunning')}
                                    </span>
                                  ) : doc.lastDirectorySync ? (
                                    <DirectoryRowOutcome last={doc.lastDirectorySync} t={t} />
                                  ) : (
                                    // Cherry's directory completed → ready badge (dsh used a
                                    // bare '—' here, which read as 'no model running').
                                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: C.success }}>
                                      <IconCheck size={12} />{t('ready')}
                                    </span>
                                  )
                                ) : (() => {
                                  const phase = doc.indexingPhase
                                  const progress = doc.indexingProgress ?? 0
                                  if (phase !== undefined) {
                                    return (
                                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: C.accent }}>
                                        <span className="kb-spinner" style={{ ...style.spinner, width: 10, height: 10, borderWidth: 2 }} />
                                        {doc.processingProgress ? processingStageLabel(doc.processingProgress, t) : phase === 'parsing' ? t('statusParsing') : `${t('statusProcessing')} ${progress}%`}
                                      </span>
                                    )
                                  }
                                  if (optimisticProcessing.has(doc.id)) {
                                    // Reindex requested, request in flight — show live feedback
                                    // even before the poll observes the server-side state.
                                    return (
                                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, color: C.accent }}>
                                        <span className="kb-spinner" style={{ ...style.spinner, width: 10, height: 10, borderWidth: 2 }} />
                                        {t('statusParsing')}
                                      </span>
                                    )
                                  }
                                  if (doc.status === 'completed') {
                                    return (
                                      <span title={doc.processing?.warnings.map(warning => warning.message).join('\n')} style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: doc.processing?.completeness === 'partial' ? C.warn : C.success }}>
                                        <IconCheck size={12} />{doc.processing?.completeness === 'partial' ? t('processingPartial') : t('ready')}
                                      </span>
                                    )
                                  }
                                  if (doc.status === 'pending') {
                                    // Cherry's idle/pending badge: the row exists but indexing has not started.
                                    return (
                                      <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: C.muted }}>
                                        {t('statusPending')}
                                      </span>
                                    )
                                  }
                                  if (doc.status === 'failed') {
                                    const label = doc.errorCode === 'parse_failed' ? t('errorParseFailed')
                                      : doc.errorCode === 'interrupted' ? t('statusInterrupted') : t('embeddingFailed')
                                    const reason = failureReasonLabel(doc, t)
                                    return (
                                      <span
                                        style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: C.danger }}
                                        tabIndex={0}
                                        role="img"
                                        aria-label={reason === label ? label : `${label}: ${reason}`}
                                        title={reason}
                                      >
                                        ✕ {label}
                                      </span>
                                    )
                                  }
                                  return (
                                    <span
                                      style={{ display: 'inline-flex', alignItems: 'center', gap: 3, fontSize: 11, color: C.muted }}
                                      title={t('lexicalOnlyHint')}
                                    >
                                      {t('lexicalOnly')}
                                    </span>
                                  )
                                })()}
                                <span style={{ fontSize: 11, color: C.muted }}>
                                  {doc.updatedAt !== undefined ? formatRelativeTime(doc.updatedAt, t) : ''}
                                </span>
                                <PopoverMenu
                                  align="end"
                                  trigger={<span className="kb-iconbtn" style={style.iconOnlyButton}><IconMore /></span>}
                                  entries={docRowMenu(doc)}
                                />
                              </div>
                            ))}
                            {hasMoreDocuments && (
                              <div style={{ display: 'flex', justifyContent: 'center', padding: '10px 0 4px' }}>
                                <button className="kb-row" style={style.button} onClick={() => setDocLimit(v => v + 100)}>
                                  {t('loadMore')} ({renderedDocuments.length}/{visibleDocuments.length})
                                </button>
                              </div>
                            )}
                            {!hasMoreDocuments && visibleDocuments.length > 100 && (
                              <div style={{ display: 'flex', justifyContent: 'center', padding: '6px 0', fontSize: 12, color: C.muted }}>
                                {t('listEndReached')}
                              </div>
                            )}
                          </div>
                        )}
                  </div>
                </>
              )}
            </>
          )}
        </main>

        {ragOpen && canConfigureBase && settingsConfig !== null && selectedBase !== null && (
          <SidePanel title={t('baseSettings')} onClose={() => setRagOpen(false)} width={sidePanelWidth} onResizeWidth={onSideResizeStart}>
            <RagConfigPanel
              key={selectedBase.id}
              base={selectedBase}
              globalConfig={settingsConfig}
              api={api}
              t={t}
              busy={busy}
              currentUserId={auth.user?.id}
              canManageShared={auth.canConfigure}
              canModels={canModels}
              onSaved={saveBaseConfig}
            />
          </SidePanel>
        )}

        {recallOpen && selectedBase !== null && (
          <SidePanel title={t('recallTest')} onClose={() => setRecallOpen(false)} width={sidePanelWidth} onResizeWidth={onSideResizeStart}>
            <RecallPanel
              t={t}
              busy={searching}
              searchQuery={searchQuery}
              result={recallResult}
              history={recallHistory}
              onQueryChange={editRecallQuery}
              onSearch={(query) => void doSearch(query)}
              onReplay={(query) => void doSearch(query)}
              onRemoveHistory={removeRecallHistory}
              onClearHistory={clearRecallHistory}
            />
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
          canConfigureSharePoint={auth.canConfigure}
          {...(settingsConfig !== null ? {
            sharepointSettings: {
              sharepointTenantId: settingsConfig.sharepointTenantId,
              sharepointClientId: settingsConfig.sharepointClientId,
              sharepointClientSecret: settingsConfig.sharepointClientSecret,
              sharepointBaseUrl: settingsConfig.sharepointBaseUrl,
              sharepointTokenUrl: settingsConfig.sharepointTokenUrl,
            },
          } : {})}
          onCreate={(name, description, group, sharepoint) => void createBase(name, description, group, sharepoint)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'sharepointSettings' && auth.canConfigure && settingsConfig !== null && (
        <SharePointSettingsDialog
          t={t}
          settings={settingsConfig}
          busy={busy}
          onSave={(patch) => void saveSharePointSettings(patch)}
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
      {dialog?.kind === 'exportBase' && canManage && (
        <ExportBaseDialog key={dialog.base.id} base={dialog.base} api={api} t={t} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'restoreBase' && selectedBase !== null && (
        <RestoreBaseDialog
          key={selectedBase.id}
          sourceProvider={selectedBase.config?.embeddingProvider ?? globalConfig?.embeddingProvider}
          defaultName={`${selectedBase.name} (${t('rebuildBase')})`}
          t={t}
          busy={busy}
          onRestore={(name, config) => void restoreBase(name, config)}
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
          onConfirm={() => void removeDocument(dialog.doc, dialog.impact)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'confirmCascadeBulkDelete' && (
        <ConfirmDialog
          title={t('confirmCascadeBulkDeleteTitle')}
          message={t('confirmCascadeBulkDelete')}
          details={[selectedBase?.name ?? '', ...documents.filter(doc => dialog.ids.includes(doc.id)).map(doc => doc.title),
            ...cascadeImpactDetails(dialog.impacts)]}
          confirmLabel={`${t('cascadeDeleteConfirm')} (${dialog.ids.length})`}
          busy={busy}
          onConfirm={() => void bulkDelete(dialog.ids, dialog.impacts)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'confirmBulkDelete' && (
        <ConfirmDialog
          title={t('delete')}
          message={t('confirmBulkDelete').replace('{count}', String(dialog.ids.length))}
          confirmLabel={t('bulkDelete')}
          busy={busy}
          onConfirm={() => void bulkDelete(dialog.ids)}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'addUrl' && (
        <PromptDialog
          title={t('tabUrl')}
          label={t('urlDesc')}
          initial=""
          onOk={(value) => { setDialog(null); addUrl(value) }}
          busy={busy || processingPaused}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'addPath' && (
        <PromptDialog
          title={t('tabPath')}
          label={t('pathDesc')}
          initial=""
          onOk={(value) => { setDialog(null); addPath(value) }}
          busy={busy || processingPaused}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'editSourcePath' && (
        <PromptDialog
          title={t('sourcePathEdit')}
          label={t('sourcePathPrompt')}
          initial={dialog.initial}
          onOk={(value) => { setDialog(null); editSourcePath(dialog.sourceId, value) }}
          busy={busy || processingPaused}
          onClose={() => setDialog(null)}
        />
      )}
      {dialog?.kind === 'addText' && (
        <TextDocumentDialog
          t={t}
          busy={busy || processingPaused}
          onCreate={(title, content) => addText(title, content)}
          onClose={() => setDialog(null)}
        />
      )}
      {pendingConflict !== null && (
        <div style={style.modalBackdrop} onClick={() => resolveConflict('cancel')}>
          <div ref={conflictRef} role="dialog" aria-modal="true" aria-label={t('conflictDialogTitle')}
            style={style.modal} onClick={(e) => e.stopPropagation()}>
            <div style={style.modalHeader}>
              <strong style={{ fontSize: 14 }}>{t('conflictDialogTitle')}</strong>
            </div>
            <p style={{ fontSize: 13, margin: '0 0 12px', lineHeight: 1.6 }}>
              <strong style={{ display: 'block', overflowWrap: 'anywhere' }}>{pendingConflict.destination}</strong>
              {t('conflictDialogMessage').replace('{count}', String(pendingConflict.conflicts.length))}
            </p>
            {pendingConflict.conflicts.length > 0 && (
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
              <button className="kb-primary" style={style.primary} onClick={() => resolveConflict('rename')}>
                {t('conflictKeepAll')}
              </button>
              <button className="kb-danger-primary" style={style.primaryDanger} onClick={() => resolveConflict('replace')}>
                {t('conflictReplaceAll')}
              </button>
              <button style={style.button} onClick={() => resolveConflict('cancel')}>
                {t('cancel')}
              </button>
            </div>
          </div>
        </div>
      )}
      {dialog?.kind === 'renameDoc' && (
        <PromptDialog
          title={t('renameDoc')}
          label={t('documentTitle')}
          initial={dialog.doc.title}
          onOk={(value) => void renameDocument(dialog.doc, value)}
          busy={busy}
          onClose={() => setDialog(null)}
        />
      )}

      <input
        ref={fileInputRef}
        disabled={processingPaused}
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
        disabled={processingPaused || !!folder}
        type="file"
        multiple
        // @ts-expect-error webkitdirectory is a Chromium-only attribute for a native folder picker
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

      {contextMenu !== null && menuDocument && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          entries={docRowMenu(menuDocument)}
          onClose={() => setContextMenu(null)}
        />
      )}
    </div>
  )
}

function graphSummary(run: SharePointSyncRun, t: Translate): string {
  const summary = t('sharePointSyncSummary')
    .replace('{created}', String(run.created))
    .replace('{updated}', String(run.updated))
    .replace('{deleted}', String(run.deleted))
    .replace('{failed}', String(run.failed))
  if (run.pendingRetriesLowerBound) return summary + ' · ' + t('sharePointReplay')
  if (!run.pendingRetries) return summary
  return summary + ' · ' + t('sharePointPending').replace('{count}', String(run.pendingRetries))
}

function accentSoftText(): string {
  return 'color-mix(in srgb, var(--dsw-alias-brand-primary, #3b6ef6) 10%, transparent)'
}

/** Localized failure reason for a failed row (Cherry's code → i18n, fallback free text). */
function failureReasonLabel(doc: DocumentSummary, t: Translate): string {
  switch (doc.errorCode) {
    case 'interrupted':
      return doc.embeddingError ?? t('errorInterrupted')
    case 'dimension_mismatch':
      return `${t('errorDimensionMismatch')}: ${doc.embeddingError ?? ''}`
    case 'parse_failed':
      return doc.embeddingError ?? t('errorParseFailed')
    case 'embedding_provider':
      return `${t('errorEmbeddingProvider')}: ${doc.embeddingError ?? ''}`
    default:
      return doc.embeddingError ?? t('embeddingFailed')
  }
}

function DirectoryRowOutcome({ last, t }: { last: DirectorySyncRun; t: Translate }): JSX.Element {
  const incomplete = last.status === 'failed' || last.status === 'partial' || last.failed > 0 || last.unprocessed !== undefined
  const parts = [scanOutcome(t, last.status)]
  if (!last.countsRedacted) {
    if (last.failed > 0) {
      const count = t('syncFailed') + ' ' + last.failed
      if (last.status === 'failed') parts[0] = count
      else parts.push(count)
    }
    if (last.unprocessed !== undefined) parts.push(unstartedFiles(t, last.unprocessed))
  }
  return (
    <span style={{ fontSize: 11, overflowWrap: 'anywhere', color: incomplete ? C.danger : C.success }}
      title={[new Date(last.finishedAt).toLocaleString(), last.error].filter(Boolean).join(' · ')}>
      {t('directoryLastSync')} · {parts.join(' · ')}
    </span>
  )
}

function RecallPanel(props: {
  t: Translate
  busy: boolean
  searchQuery: string
  result: SearchResult | null
  history: readonly RecallEntry[]
  onQueryChange: (value: string) => void
  onSearch: (query: string) => void
  onReplay: (query: string) => void
  onRemoveHistory: (id: number) => void
  onClearHistory: () => void
}): JSX.Element {
  const { t } = props
  const [historyOpen, setHistoryOpen] = useState(false)
  const hasHistory = props.history.length > 0
  const historyRef = useRef<HTMLDivElement>(null)
  const barRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (!hasHistory) setHistoryOpen(false)
    const bar = barRef.current
    if (!historyOpen || !bar) return
    const dismiss = (event: Event) => {
      if (!bar.contains(event.target as Node)) setHistoryOpen(false)
    }
    const doc = bar.ownerDocument
    doc.addEventListener('pointerdown', dismiss, true)
    doc.addEventListener('focusin', dismiss, true)
    return () => {
      doc.removeEventListener('pointerdown', dismiss, true)
      doc.removeEventListener('focusin', dismiss, true)
    }
  }, [hasHistory, historyOpen])
  const submit = () => {
    setHistoryOpen(false)
    props.onSearch(props.searchQuery)
  }
  useEffect(() => listenForEscape(historyRef.current, () => setHistoryOpen(false)), [hasHistory, historyOpen])
  const canSearch = props.searchQuery.trim().length > 0 && !props.busy
  const { result } = props
  const retrieval = result?.retrieval
  const mode = retrieval?.effectiveMode ?? result?.mode
  const noSearch = retrieval && !retrieval.lexical.succeeded && !retrieval.vector.succeeded
  const topScore = result?.hits.length ? Math.max(...result.hits.map(hit => hit.score)) : null

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12, minHeight: 0, flex: 1 }}>
      {/* search bar */}
      <div ref={barRef} style={{ display: 'flex', gap: 8, alignItems: 'center', position: 'relative' }}>
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', gap: 6, border: `1px solid ${C.border}`, borderRadius: 8, padding: '6px 10px', background: C.surface }}>
          <IconSearch size={14} color={C.muted} />
          <input
            style={{ flex: 1, border: 'none', background: 'transparent', outline: 'none', fontSize: 13, color: C.text, minWidth: 0 }}
            placeholder={t('searchPlaceholder')}
            value={props.searchQuery}
            onChange={(e) => props.onQueryChange(e.target.value)}
            onFocus={() => setHistoryOpen(hasHistory)}
            onKeyDown={(e) => { if (e.key === 'Enter' && canSearch) submit() }}
          />
          {hasHistory && (
            <button
              style={{ ...style.iconOnlyButton, width: 22, height: 22 }}
              onClick={() => setHistoryOpen(v => !v)}
              aria-label={t('recallHistory')}
              aria-expanded={historyOpen}
              title={t('recallHistory')}
            ><IconHistory size={15} color={C.muted} /></button>
          )}
        </div>
        <button className="kb-primary" style={style.primary} disabled={!canSearch} onClick={submit}>{t('searchButton')}</button>

        {hasHistory && historyOpen && (
          <div ref={historyRef} data-kb-popup="" style={{ position: 'absolute', top: 'calc(100% + 4px)', left: 0, right: 0, zIndex: 40, maxHeight: 220, overflowY: 'auto', background: C.overlay, border: `1px solid ${C.border}`, borderRadius: 10, boxShadow: '0 10px 32px rgba(0,0,0,0.18)', padding: 4 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '2px 8px' }}>
              <span style={{ fontSize: 11, color: C.muted }}>{t('recallHistory')}</span>
              <button style={{ border: 'none', background: 'transparent', color: C.danger, cursor: 'pointer', fontSize: 11 }} onClick={() => { setHistoryOpen(false); props.onClearHistory() }}>{t('recallHistoryClear')}</button>
            </div>
            {props.history.map(entry => (
              <div key={entry.id} className="kb-row" style={{ display: 'flex', alignItems: 'center', gap: 6, padding: '5px 8px', borderRadius: 7, cursor: 'pointer' }} onClick={() => { props.onReplay(entry.query); setHistoryOpen(false) }}>
                <span style={{ flex: 1, minWidth: 0, fontSize: 13, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{entry.query}</span>
                <button
                  style={{ border: 'none', background: 'transparent', color: C.muted, cursor: 'pointer', fontSize: 12 }}
                  aria-label={t('recallHistoryRemove')}
                  onClick={(e) => { e.stopPropagation(); props.onRemoveHistory(entry.id) }}
                >✕</button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* body */}
      {props.busy ? (
        <div style={{ ...style.empty, flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 8 }}>
          <span className="kb-spinner" style={style.spinner} />
          <span>{t('recallSearching')}</span>
        </div>
      ) : result === null ? (
        <div style={{ ...style.empty, flex: 1, display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: 4 }}>
          <div style={{ fontSize: 14, fontWeight: 600, color: C.text }}>{t('recallEmptyTitle')}</div>
          <div style={{ fontSize: 12 }}>{t('recallEmptyDesc')}</div>
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, overflowY: 'auto' }} className="kb-scroll">
          {noSearch ? (
            <div role="status" style={{ fontSize: 12, marginBottom: 8 }}>
              {t(retrieval.lexical.attempted || retrieval.vector.attempted ? 'recallFailed' : 'recallNotRun')}
            </div>
          ) : mode && <div style={{ fontSize: 12, marginBottom: 8, color: C.muted }}>
            {t('searchMode')}: {retrieval && retrieval.requestedMode !== mode && <>{t(SEARCH_MODE_LABEL[retrieval.requestedMode])} → </>}
            {t(SEARCH_MODE_LABEL[mode])}
            {result.scoreKind && <> · {t('recallScoreKind')}: {result.scoreKind.replaceAll('_', ' ')}</>}
          </div>}
          {retrieval && (['lexical', 'vector'] as const).map(lane => retrieval[lane].errorCode && (
            <div role="status" key={lane} style={{ fontSize: 12, marginBottom: 8 }}>
              {t(SEARCH_MODE_LABEL[lane])} · {t('recallIncomplete')} ({retrieval[lane].errorCode})
            </div>
          ))}
          {(result.rerank?.status === 'degraded' || result.rerank?.status === 'skipped') && (
            <div style={{ marginBottom: 10, padding: '8px 10px', borderRadius: 8, border: '1px solid #d9a441', background: 'color-mix(in srgb, #d9a441 12%, transparent)', color: C.text, fontSize: 12, lineHeight: 1.5 }}>
              {t(result.rerank.status === 'skipped' ? 'recallRerankSkipped' : 'recallRerankFailed')}
              {result.rerank.error && <> {t(`rerank_${result.rerank.error.code}`)}</>}
            </div>
          )}
          <div style={{ display: 'flex', gap: '4px 12px', flexWrap: 'wrap', fontSize: 12, color: C.muted, paddingBottom: 8, borderBottom: `1px solid ${C.border}`, marginBottom: 8 }}>
            <span>{result.hits.length} {t('recallResultsSuffix')}</span>
            <span>{result.elapsedMs} ms</span>
            {result.rerank?.status === 'applied' && <span>{t('reranked')} · {result.rerank.elapsedMs ?? 0}ms</span>}
            {topScore !== null && <span>{t('recallTopScore')}: {topScore.toFixed(3)}</span>}
          </div>
          {result.hits.map((hit, index) => (
            <RecallResultCard key={hit.chunkId} hit={hit} index={index} t={t} query={result.query} />
          ))}
        </div>
      )}
    </div>
  )
}

function RecallResultCard(props: { hit: SearchHit; index: number; t: Translate; query: string }): JSX.Element {
  const { hit, index, t } = props
  const target = hit.citationPath && parseOriginalSourceUrl(hit.citationPath, window.location.origin)
  const path = target && target.documentId === hit.docId && target.chunkId === hit.chunkId
    && (!hit.processingRevision || target.processingRevision === hit.processingRevision)
    ? new URL(hit.citationPath!, window.location.origin).href : undefined
  const match = useMemo(() => recallExcerpt(hit.text, props.query), [hit.text, props.query])
  const href = path && match && target && !target.excerpt ? withExcerpt(path, match) : path
  const [expanded, setExpanded] = useState(false)
  const [copyState, setCopyState] = useState<'idle' | 'copying' | 'copied' | 'manual'>('idle')
  useEffect(() => {
    if (copyState !== 'copied') return
    const timer = window.setTimeout(() => setCopyState('idle'), 2000)
    return () => window.clearTimeout(timer)
  }, [copyState])
  // Keep the collapsed scan view and copied citation anchored to the
  // canonical hit. Only the explicit detail view expands into the exact
  // before → anchor → after evidence sequence used by the service.
  let displayText = hit.text
  if (expanded && hit.contextWindow) displayText = serializeContextWindow(hit.contextWindow)
  if (!expanded && match) displayText = hit.text.slice(match.start, match.end).replace(/\s+/gu, ' ')
  const copy = async (): Promise<void> => {
    setCopyState('copying')
    try {
      await navigator.clipboard.writeText(citationMarkdown(hit, t, href))
      setCopyState('copied')
    } catch {
      setCopyState('manual')
    }
  }
  return (
    <div style={{ border: `1px solid ${C.border}`, borderRadius: 8, background: C.surface, marginBottom: 8 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px' }}>
        <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 20, height: 20, borderRadius: 6, background: C.surface2, color: C.muted, fontSize: 12, flexShrink: 0 }}>{index + 1}</span>
        <span style={{ display: 'flex', alignItems: 'center', gap: 4, flex: 1, minWidth: 0 }}>
          <IconBook size={13} color={C.muted} />
          <span style={{ fontSize: 12, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {href ? <a href={href} target="_blank" rel="noreferrer">{hit.documentTitle}</a> : hit.documentTitle}
          </span>
          <span style={{ fontSize: 12, color: C.muted, flexShrink: 0 }}>#{hit.index + 1}</span>
        </span>
        <span style={{ fontSize: 12, color: C.muted, textAlign: 'right', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>{t('recallRelevance')} {hit.score.toFixed(3)}</span>
        <button style={{ ...style.iconOnlyButton, width: 20, height: 20 }} aria-label={t('recallCopy')} disabled={copyState === 'copying'} onClick={() => void copy()}>
          {copyState === 'copied' ? <IconCheck size={12} color={C.success} /> : '⧉'}
        </button>
        <button style={{ ...style.iconOnlyButton, width: 20, height: 20 }} aria-label={t(expanded ? 'recallCollapse' : 'recallExpand')} onClick={() => setExpanded(v => !v)}>
          {expanded ? '▴' : '▾'}
        </button>
      </div>
      <div style={{ padding: '0 10px 10px' }}>
        <p style={{
          margin: 0, fontSize: 13, color: C.muted, lineHeight: 1.6, whiteSpace: 'pre-wrap', wordBreak: 'break-word',
          ...(expanded ? {} : { display: '-webkit-box', WebkitLineClamp: match ? 4 : 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }),
        }}>{displayText}</p>
        {copyState === 'manual' && (
          <label style={{ display: 'block', fontSize: 13, marginTop: 8 }}>
            <span role="alert">{t('recallCopyManually')}</span>
            <textarea readOnly rows={4} value={citationMarkdown(hit, t, href)}
              onFocus={event => event.currentTarget.select()}
              style={{ display: 'block', width: '100%', boxSizing: 'border-box', marginTop: 4 }} />
          </label>
        )}
        <SourceReferences documentId={hit.docId} spans={hit.sourceSpans} t={t} />
      </div>
    </div>
  )
}

function SidePanel(props: {
  title: string
  onClose: () => void
  children: React.ReactNode
  width?: number
  onResizeWidth?: (event: React.MouseEvent) => void
}): JSX.Element {
  const resizable = props.onResizeWidth !== undefined
  const sideRef = useRef<HTMLDivElement>(null)
  useEffect(() => listenForEscape(sideRef.current, props.onClose), [props.onClose])
  return (
    <div style={style.sidePanelScrim} onClick={props.onClose}>
      <div
        ref={sideRef} role="dialog" aria-modal="true" aria-label={props.title}
        style={{ ...style.sidePanel, width: props.width ?? 460, flexDirection: 'row' }}
        onClick={(e) => e.stopPropagation()}
      >
        {resizable && (
          <div
            className="kb-sash"
            onMouseDown={props.onResizeWidth}
            style={{
              width: 8, cursor: 'col-resize', flexShrink: 0, alignSelf: 'stretch',
              position: 'relative', zIndex: 6, borderRight: `1px solid ${C.border}`,
            }}
            title="Drag to resize"
            aria-label="Drag to resize"
          />
        )}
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

function StatChip(props: { value: string | number; label: string; title?: string }): JSX.Element {
  return (
    <span style={style.statChip} title={props.title}>
      <span style={style.statValue}>{props.value}</span>
      <span style={style.statLabel}>{props.label}</span>
    </span>
  )
}

/** Master on/off switch plus per-base scope, mirroring Cherry's composer KB toggle. */
function KnowledgeToggle(props: InvocationSettings & {
  saving: boolean
  bases: BaseSummary[]
  t: Translate
  onChange: (patch: InvocationPatch) => void
}): JSX.Element {
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const scopeRef = useRef<HTMLDivElement>(null)
  useEffect(() => { if (!props.enabled) setOpen(false) }, [props.enabled])
  useEffect(() => listenForEscape(scopeRef.current, () => setOpen(false)), [open])
  useEffect(() => {
    if (!open) return
    const onDown = (e: MouseEvent): void => {
      if (ref.current !== null && !ref.current.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open])

  const { enabledBaseIds: ids = [] } = props
  // An empty visible list can also represent a saved selection of inaccessible bases.
  const dynamicAll = !props.hasSelection && ids !== null && ids.length === 0
  const selected = useMemo(() => new Set(ids), [ids])
  const selectedCount = useMemo(() => props.bases.reduce(
    (count, base) => count + Number(selected.has(base.id)), 0,
  ), [props.bases, selected])
  const allChecked = dynamicAll || (selectedCount > 0 && selectedCount === props.bases.length)
  const someChecked = selectedCount > 0 && !allChecked
  const scopeLabel = dynamicAll ? props.t('kbAll')
    : ids === null ? props.t('kbNone')
    : selectedCount === 0 ? props.t('kbNoVisibleSelection')
    : props.t('kbSelectedCount').replace('{count}', String(selectedCount))

  const toggleBase = (id: string): void => {
    if (!dynamicAll && ids !== null) {
      // The host edits the complete allow-list, preserving hidden pins.
      props.onChange({ baseId: id, selected: !selected.has(id) })
      return
    }
    props.onChange({ enabledBaseIds: nextBaseScope(ids, props.bases.map(base => base.id), id) })
  }

  return (
    <div ref={ref} style={{ position: 'relative', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
      <button
        className="kb-row"
        disabled={props.saving}
        aria-pressed={props.enabled}
        onClick={() => { setOpen(false); props.onChange({ enabled: !props.enabled }) }}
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
          {scopeLabel} ▾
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
            <input type="checkbox" disabled={props.saving} checked={allChecked}
              ref={input => { if (input) input.indeterminate = someChecked }}
              onChange={() => props.onChange({ enabledBaseIds: allChecked ? null : [] })} />
            <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 600 }}>{props.t('kbAll')}</span>
          </label>
          {props.bases.map(base => (
            <label key={base.id} className="kb-row" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '5px 8px', borderRadius: 7, cursor: 'pointer', fontSize: 13 }}>
              <input type="checkbox" disabled={props.saving} checked={dynamicAll || selected.has(base.id)} onChange={() => toggleBase(base.id)} />
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{base.name}</span>
            </label>
          ))}
        </div>
      )}
    </div>
  )
}

function Checkbox(props: {
  checked: boolean
  indeterminate?: boolean
  onChange: (next: boolean) => void
  ariaLabel?: string
}): JSX.Element {
  const active = props.checked || props.indeterminate === true
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={props.indeterminate === true ? 'mixed' : props.checked}
      aria-label={props.ariaLabel}
      style={{ ...style.checkbox, ...(active ? style.checkboxOn : {}) }}
      onClick={(e) => { e.stopPropagation(); props.onChange(!props.checked) }}
    >
      {props.indeterminate === true ? '–' : props.checked ? <IconCheck size={10} /> : null}
    </button>
  )
}

function DocumentDetailPanel(props: {
  doc: DocumentSummary
  api: KnowledgeApi
  run: (task: () => Promise<void>) => Promise<void>
  onStale: () => Promise<void>
  t: Translate
  mode: 'preview' | 'chunks' | 'evidence'
  setMode: (mode: 'preview' | 'chunks' | 'evidence') => void
  onBack: () => void
}): JSX.Element {
  const { doc, t, api, run, onStale } = props
  // The parent keys this panel by publication. All cursors, rendered text,
  // object URLs and pending reads belong to this single revision.
  const [chunks, setChunks] = useState<ChunkView[]>([])
  const [rawText, setRawText] = useState<string | null>(null)
  const [rawTextTruncated, setRawTextTruncated] = useState(false)
  const { mode, setMode } = props
  const [pageIndex, setPageIndex] = useState(0)
  const showPage = (index: number): void => { setPageIndex(index); setMode('preview') }
  const [chunkExpansion, setChunkExpansion] = useState(collapsedChunkExpansion)
  const chunkIds = useMemo(() => chunks.map(chunk => chunk.id), [chunks])
  const anyChunkExpanded = chunkExpansion.allExpanded || chunkExpansion.expandedChunkIds.size > 0
  const visual = doc.sourceType === 'url'
    ? { color: '#10b981', icon: fileVisual('page').icon }
    : fileVisual(doc.fileName ?? 'text.txt')
  const DocIcon = visual.icon
  const [exhausted, setExhausted] = useState(false)
  const chunksTruncated = !exhausted && chunks.length < doc.chunkCount
  // PDF rows preview through an embedded viewer (Cherry's in-panel file
  // preview): the raw bytes are fetched and served to the browser's native
  // PDF viewer via a blob URL. Fetching the bytes (instead of pointing the
  // iframe at the raw route) sidesteps Content-Disposition entirely — a
  // stale host would otherwise make the iframe download instead of display.
  const isPdfPreview = doc.sourceType === 'file' && (doc.fileName ?? '').toLowerCase().endsWith('.pdf')
  const [cursor, setCursor] = useState({ offset: 0 })
  const { offset } = cursor
  const [loadingChunks, setLoadingChunks] = useState(false)
  const { id, publication } = doc
  useEffect(() => {
    const text = mode === 'preview' && !isPdfPreview && rawText === null
    const page = mode === 'chunks' && !exhausted && chunks.length === offset
    if (!text && !page) return
    const owner = new AbortController()
    const { signal } = owner
    if (page) setLoadingChunks(true)
    void run(async () => {
      try {
        if (text) {
          const detail = await api.getDocument(id, { rawTextLimit: PREVIEW_RAW_TEXT_LIMIT, publication, signal })
          if (signal.aborted) return
          setRawText(detail.rawText ?? '')
          setRawTextTruncated(detail.rawTextTruncated === true)
        } else {
          const next = await api.listChunks(id, PREVIEW_CHUNK_LIMIT, offset, publication, signal)
          if (signal.aborted) return
          setChunks(current => current.length === offset ? [...current, ...next] : current)
          setExhausted(next.length === 0)
        }
      } catch (error) {
        if (signal.aborted) return
        if (error instanceof KnowledgeApiError && error.status === 409) await onStale()
        throw error
      } finally {
        if (!signal.aborted && page) setLoadingChunks(false)
      }
    })
    return () => owner.abort()
  }, [api, run, onStale, id, publication, cursor, mode, chunks.length, exhausted, rawText, isPdfPreview])
  const originalPdf = `/knowledge/documents/${encodeURIComponent(id)}/raw`
    + (publication ? '?publication=' + encodeURIComponent(publication) : '')
  const [pdfUrl, setPdfUrl] = useState<string | null>(null)
  const [pdfPreviewError, setPdfPreviewError] = useState<{ message: string; downloadable?: boolean } | null>(null)
  useEffect(() => {
    if (!isPdfPreview || mode !== 'preview') return
    let disposed = false
    let objectUrl: string | null = null
    setPdfUrl(null)
    setPdfPreviewError(null)
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 30_000)
    void fetch(originalPdf, { signal: controller.signal })
      .then(async (response) => {
        if (disposed || controller.signal.aborted) return
        checkSession(response)
        if (response.status === 409) await onStale()
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        let blob = await readPreviewBlob(response, PDF_PREVIEW_MAX_BYTES)
        if (disposed) return
        if (!blob) {
          setPdfPreviewError({ message: t('pdfTooLarge'), downloadable: true })
          return
        }
        // A filename-derived MIME type can survive a failed parse.
        const header = await blob.slice(0, 1024).text()
        if (disposed) return
        if (!header.includes('%PDF-')) {
          setPdfPreviewError({ message: t('pdfFormatUnknown'), downloadable: true })
          return
        }
        if (blob.type.split(';', 1)[0]?.trim().toLowerCase() !== 'application/pdf') {
          blob = blob.slice(0, blob.size, 'application/pdf')
        }
        if (disposed) return
        objectUrl = URL.createObjectURL(blob)
        setPdfUrl(objectUrl)
      })
      .catch((error: unknown) => {
        if (!disposed) setPdfPreviewError({ message: error instanceof Error ? error.message : String(error) })
      })
      .finally(() => clearTimeout(timeout))
    return () => {
      disposed = true
      clearTimeout(timeout)
      controller.abort()
      if (objectUrl !== null) URL.revokeObjectURL(objectUrl)
    }
  }, [originalPdf, isPdfPreview, mode, t, onStale])
  const tabStyle = (active: boolean): CSSProperties => ({
    border: 'none',
    background: active ? accentSoftText() : 'transparent',
    color: active ? C.accent : C.muted,
    cursor: 'pointer',
    fontSize: 12,
    fontWeight: 600,
    padding: '4px 10px',
    borderRadius: 6,
  })
  return (
    <div style={style.card}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 10 }}>
        <button className="kb-row" style={style.button} onClick={props.onBack}>← {t('back')}</button>
        <span style={docIconStyle(visual.color)}><DocIcon size={16} color={visual.color} /></span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column' }}>
          <span style={{ ...style.docTitle, display: 'block', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {doc.title}
          </span>
          <span style={style.docMeta}>{doc.chunkCount}{t('chunkCount')} · {doc.charCount?.toLocaleString() ?? '—'} {t('statsChars')}</span>
        </span>
        <span style={{ display: 'flex', gap: 2, background: C.surface2, borderRadius: 8, padding: 2, flexShrink: 0 }}>
          <button className="kb-row" style={tabStyle(mode === 'preview')} onClick={() => setMode('preview')}>{t('preview')}</button>
          <button className="kb-row" style={tabStyle(mode === 'chunks')} onClick={() => setMode('chunks')}>{t('chunks')} ({doc.chunkCount})</button>
          {doc.processing ? <button className="kb-row" style={tabStyle(mode === 'evidence')} onClick={() => setMode('evidence')}>{t('evidence')}</button> : null}
        </span>
      </div>

      <ProcessingSummary processing={doc.processing} t={t} />
      <div className="kb-scroll" style={{ maxHeight: 'calc(100vh - 250px)', overflowY: 'auto' }}>
        {mode === 'evidence' ? <EvidenceInspector key={`${doc.id}-${doc.processing?.revision}`} api={props.api} documentId={doc.id} revision={doc.processing?.revision} t={t} onPage={showPage} /> : mode === 'preview' ? (
          isPdfPreview ? (
            pdfPreviewError !== null ? (
              <div style={style.empty}>
                <div style={{ fontSize: 13, fontWeight: 600, color: C.danger, marginBottom: 6 }}>{t('pdfPreviewFailed')}</div>
                <div style={{ fontSize: 12, color: C.muted, wordBreak: 'break-all' }}>{pdfPreviewError.message}</div>
                {pdfPreviewError.downloadable && <a href={originalPdf} download data-knowledge-source-external style={{ color: C.accent }}>{t('pdfDownload')}</a>}
              </div>
            ) : pdfUrl === null ? (
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', minHeight: 320 }}>
                <span className="kb-spinner" style={{ ...style.spinner, width: 22, height: 22, borderWidth: 3 }} />
              </div>
            ) : (
              <iframe
                src={`${pdfUrl}#page=${pageIndex + 1}`}
                title={doc.title}
                style={{
                  width: '100%',
                  height: 'calc(100vh - 320px)',
                  minHeight: 420,
                  border: `1px solid ${C.border}`,
                  borderRadius: 8,
                  background: '#fff',
                }}
              />
            )
          ) : (
          <>
            {rawTextTruncated && (
              <div style={{ ...style.warningHint, marginBottom: 8 }}>
                {t('previewTruncated').replace('{count}', String(PREVIEW_RAW_TEXT_LIMIT))}
              </div>
            )}
            {rawText === null || rawText === '' ? (
              <div style={style.empty}>{t('noDocsHint')}</div>
            ) : (
              <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, margin: 0, color: C.text, lineHeight: 1.6, wordBreak: 'break-word', fontFamily: 'inherit' }}>{rawText}</pre>
            )}
          </>
          )
        ) : (
          <>
            {((exhausted && chunks.length !== doc.chunkCount) || chunks.some((row, i) => row.index !== i)) && (
              <div style={style.warningHint}>{t('incompleteChunkIndex')}</div>
            )}
            {chunksTruncated && (
              <div style={{ ...style.warningHint, marginBottom: 8 }}>
                {t('chunksTruncated').replace('{loaded}', String(chunks.length)).replace('{total}', String(doc.chunkCount))}
              </div>
            )}
            {chunks.length > 0 && (
              <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 6, marginBottom: 8 }}>
                <button
                  type="button"
                  className="kb-row"
                  style={{ ...style.button, padding: '4px 8px', fontSize: 11, ...(chunkExpansion.allExpanded ? { opacity: 0.5, cursor: 'default' } : {}) }}
                  disabled={chunkExpansion.allExpanded}
                  onClick={() => setChunkExpansion(expandAllChunks())}
                >
                  {t('chunksExpandAll')}
                </button>
                <button
                  type="button"
                  className="kb-row"
                  style={{ ...style.button, padding: '4px 8px', fontSize: 11, ...(!anyChunkExpanded ? { opacity: 0.5, cursor: 'default' } : {}) }}
                  disabled={!anyChunkExpanded}
                  onClick={() => setChunkExpansion(collapseAllChunks())}
                >
                  {t('chunksCollapseAll')}
                </button>
              </div>
            )}
            {chunks.length === 0 ? (
              <div style={style.empty}>{loadingChunks ? '…' : t(doc.chunkCount === 0 ? 'noIndexedChunks' : 'chunksUnavailable')}</div>
            ) : (
              chunks.map(chunk => {
                const expanded = isChunkExpanded(chunkExpansion, chunk.id)
                const bodyId = chunkPreviewBodyId(doc.id, chunk.id)
                const toggleLabel = t(expanded ? 'chunkCollapse' : 'chunkExpand')
                return (
                  <div key={chunk.id} style={{ border: `1px solid ${C.border}`, borderRadius: 8, marginBottom: 8, background: C.surface }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 10px', borderBottom: `1px solid ${C.border}` }}>
                      <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', minWidth: 20, height: 20, padding: '0 6px', borderRadius: 5, background: C.accent, color: 'var(--dsw-alias-label-primary-foreground, #fff)', fontSize: 11, fontWeight: 600 }}>{chunk.index + 1}</span>
                      <span style={{ flex: 1, minWidth: 0, fontSize: 11, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                        {chunk.heading !== undefined ? chunk.heading : ''}
                      </span>
                      <span style={{ fontSize: 11, color: C.muted, flexShrink: 0 }}>{estimateTokens(chunk.text)} tokens</span>
                      <button
                        type="button"
                        className="kb-iconbtn"
                        style={{ ...style.iconOnlyButton, width: 22, height: 22, flexShrink: 0 }}
                        aria-label={toggleLabel}
                        title={toggleLabel}
                        aria-expanded={expanded}
                        aria-controls={bodyId}
                        onClick={() => setChunkExpansion(current => toggleChunkExpansion(current, chunkIds, chunk.id))}
                      >
                        {expanded ? '▴' : '▾'}
                      </button>
                    </div>
                    <p id={bodyId} style={{
                      margin: 0, padding: '8px 10px', fontSize: 13, color: C.muted, lineHeight: 1.6,
                      whiteSpace: 'pre-wrap', wordBreak: 'break-word',
                      ...(expanded ? {} : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }),
                    }}>{chunk.text}</p>
                    <div style={{ padding: '0 10px 8px' }}><SourceReferences documentId={doc.id} spans={chunk.sourceSpans} t={t} revision={doc.processing?.revision} onPage={isPdfPreview ? showPage : undefined} /></div>
                  </div>
                )
              })
            )}
            {chunksTruncated && chunks.length > 0 && (
              <div style={{ display: 'flex', justifyContent: 'center', padding: '4px 0 10px' }}>
                <button className="kb-row" style={style.button} disabled={loadingChunks} onClick={() => setCursor({ offset: chunks.length })}>
                  {t('loadMoreChunks')}
                </button>
              </div>
            )}
          </>
        )}
      </div>
    </div>
  )
}

/** Markdown citation block for one search hit: quote + source line. */
function citationMarkdown(hit: SearchHit, t: Translate, href?: string): string {
  const quote = hit.text.split('\n').map(line => `> ${line}`).join('\n')
  const source = hit.heading !== undefined && hit.heading.length > 0
    ? `${hit.documentTitle} / ${hit.heading}`
    : hit.documentTitle
  const label = citationLabel(source).replace(/[\\<>]/g, ' ')
  const title = href ? `[${label}](${href})` : label
  const ids = [hit.docId, hit.chunkId, hit.processingRevision].filter(Boolean).join(' / ')
  return `${quote}\n>\n> — ${title}${t('citationSource').replace('{id}', hit.baseId)} · ${ids}`
}

/** Rough token estimate matching the host's heuristic (CJK ≈ 1.5 chars, latin ≈ 4). */
function estimateTokens(text: string): number {
  const cjk = (text.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? []).length
  const latin = text.length - cjk
  return Math.max(1, Math.ceil(cjk / 1.5 + latin / 4))
}
