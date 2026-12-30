/**
 * Cherry Studio-style Local Models settings section: model cards with
 * download / retry / remove actions and a live progress bar, mirroring
 * `LocalModelsSection` + `ModelCard`. The settings shell supplies only the
 * `close` owner prop; data and actions arrive through the inject face.
 * @module dsh-knowledge/client/LocalModelsSection
 */

import { startVisiblePoll } from './visible-poll.js'
import { useCallback, useEffect, useRef, useState } from 'react'
import type { JSX, CSSProperties } from 'react'
import { KnowledgeApi } from './api.js'
import type { AuthStatus, LocalModelSummary } from './api.js'
import { watchSession } from './session-events.js'
import { C, progressFill, style } from './theme.js'
import { IconBot, IconBox, IconDownload, IconFolderInput, IconFolderOpen, IconFolderSearch, IconRefresh, IconScanText, IconTrash, IconX } from './icons.js'
import type { Translate } from './locales.js'
import { MineruDeploymentSection } from './MineruDeploymentSection.js'
import { ModelRuntimeStatus } from './ModelRuntimeStatus.js'
import type { DirectoryActions } from './directory-actions.js'

export interface LocalModelsSectionProps {
  close: () => void
  api: KnowledgeApi
  t: Translate
  /** Verified native/host capabilities; picker and opener are independent. */
  directoryActions?: DirectoryActions
}

const TRUSTED_LOCAL_AUTH: AuthStatus = {
  mode: 'none',
  signedIn: true,
  canConfigure: true,
  bootstrap: false,
}

export function LocalModelsSection(props: LocalModelsSectionProps): JSX.Element {
  const { api, t } = props
  const [access, setAccess] = useState<{ status: AuthStatus; epoch: number } | undefined>(() =>
    typeof api.authStatus === 'function' ? undefined : { status: TRUSTED_LOCAL_AUTH, epoch: 0 },
  )
  const [failure, setFailure] = useState('')
  useEffect(() => {
    if (typeof api.authStatus !== 'function') {
      setAccess({ status: TRUSTED_LOCAL_AUTH, epoch: 0 })
      return
    }
    let epoch = 0
    let active: AbortController | null = null
    const load = (): void => {
      active?.abort()
      const controller = new AbortController()
      active = controller
      const request = ++epoch
      setAccess(undefined)
      setFailure('')
      void api.authStatus(controller.signal).then(status => {
        if (request === epoch && !controller.signal.aborted) setAccess({ status, epoch: request })
      }).catch((err: unknown) => {
        if (request === epoch && !controller.signal.aborted) {
          setFailure(err instanceof Error ? err.message : String(err))
        }
      })
    }
    const stop = watchSession(load)
    load()
    return () => { epoch += 1; active?.abort(); stop() }
  }, [api])
  if (!access) return <p>{failure || t('authLoading')}</p>
  const { status } = access
  if (status.mode !== 'none' && !status.signedIn) return <p>{t('signIn')}</p>
  const allowed = (permission: 'read' | 'settings' | 'models') =>
    status.mode === 'none' || status.user?.permissions.includes(permission) === true
  const canConfigure = allowed('read') && allowed('settings')
  const canModels = allowed('models')
  if (!canModels && !canConfigure) return <p role="alert">{t('modelAccessRequired')}</p>
  return <LocalModelsControls key={access.epoch} {...props} canModels={canModels} canConfigure={canConfigure} />
}

function LocalModelsControls(props: LocalModelsSectionProps & { canModels: boolean; canConfigure: boolean }): JSX.Element {
  const { api, t, directoryActions, canModels, canConfigure } = props
  const [models, setModels] = useState<LocalModelSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  /** Success/info line from the last action. Kept apart from `error` so the two
   *  cannot overwrite each other, and rendered with success styling instead of
   *  the red error banner. */
  const [notice, setNotice] = useState<string | null>(null)
  /** Failure reported by the background poll — the only slot it may clear. */
  const [pollError, setPollError] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [customRerankerId, setCustomRerankerId] = useState('')
  const [customRerankerAccepted, setCustomRerankerAccepted] = useState(false)
  const [mirror, setMirror] = useState('')
  const [mirrorLoaded, setMirrorLoaded] = useState(false)
  const [cacheDir, setCacheDir] = useState('')
  const [workerIdleTimeoutMs, setWorkerIdleTimeoutMs] = useState(60_000)
  const [ocrStatus, setOcrStatus] = useState<{ status: string; progress: number; message: string }>({ status: 'idle', progress: 0, message: '' })
  const [ocrBusy, setOcrBusy] = useState(false)
  // Ollama: base URL + model picker + pull progress.
  const [ollamaBase, setOllamaBase] = useState('http://127.0.0.1:11434')
  const [ollamaModel, setOllamaModel] = useState('')
  const [ollamaInstalled, setOllamaInstalled] = useState<Array<{ name: string; size?: number }>>([])
  // In-flight pulls keyed by model — independent of the input field, so
  // editing the input mid-pull never desyncs the progress cards or the
  // cancel buttons (the status API is keyed by model name, not the input).
  // Survives panel close/reopen via listActiveOllamaPulls() on mount.
  const [pullingModels, setPullingModels] = useState<Array<{ model: string; status: string; progress: number; message: string }>>([])
  const [ollamaBusy, setOllamaBusy] = useState(false)
  // Recommended Ollama models (embedding + vision), mirroring the local-model registry posture.
  const [ollamaSuggestions, setOllamaSuggestions] = useState<{ ollamaEmbedding: string[]; ollamaVision: string[] }>({ ollamaEmbedding: [], ollamaVision: [] })

  const [pollVersion, setPollVersion] = useState(0)
  const refresh = useCallback((): void => setPollVersion(version => version + 1), [])
  const working = busyId !== null || ocrBusy
  useEffect(() => {
    if (!canModels) return
    return startVisiblePoll(async signal => {
      try {
        const [inventory, ocrState] = await Promise.allSettled([api.listLocalModels(signal), api.getOcrStatus(signal)])
        if (signal.aborted) return null
        if (inventory.status === 'rejected') throw inventory.reason
        if (ocrState.status === 'rejected') throw ocrState.reason
        const next = inventory.value
        const ocr = ocrState.value
        setModels(current => JSON.stringify(current) === JSON.stringify(next) ? current : next)
        setOcrStatus(current => JSON.stringify(current) === JSON.stringify(ocr) ? current : ocr)
        // A successful background poll must never erase an action's error.
        setPollError(null)
        const active = working || ocr.status === 'downloading' || next.some(model =>
          model.status === 'downloading' || model.status === 'validating' || model.health === 'checking' || model.runtimeState === 'loading')
        return active ? 1000 : 10_000
      } catch (err) {
        if (!signal.aborted) setPollError(err instanceof Error ? err.message : String(err))
        return 3000
      }
    })
  }, [api, canModels, pollVersion, working])

  // Load the current mirror + cache-dir settings once.
  useEffect(() => {
    const request = new AbortController()
    if (canConfigure) {
      void api.getConfig(request.signal).then(config => {
        if (request.signal.aborted) return
        setMirror(config.hfEndpoint)
        setCacheDir(config.localModelCacheDir)
        setWorkerIdleTimeoutMs(config.localWorkerIdleTimeoutMs)
        setMirrorLoaded(true)
      }).catch(() => { if (!request.signal.aborted) setMirrorLoaded(true) })
    }
    if (canModels) {
      void api.getModelSuggestions(request.signal).then(suggestions => {
        if (request.signal.aborted) return
        setOllamaSuggestions({
          ollamaEmbedding: suggestions.ollamaEmbedding ?? [],
          ollamaVision: suggestions.ollamaVision ?? [],
        })
      }).catch(() => {})
    }
    return () => request.abort()
  }, [api, canConfigure, canModels])

  const saveMirror = useCallback(async (): Promise<void> => {
    setError(null)
    try {
      await api.setConfig({ hfEndpoint: mirror.trim() })
      setMirror(mirror.trim())
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [api, mirror])

  const saveCacheDir = useCallback(async (): Promise<void> => {
    setError(null)
    setNotice(null)
    try {
      await api.setConfig({ localModelCacheDir: cacheDir.trim() })
      setCacheDir(cacheDir.trim())
      // Saving only points the config at the new directory; the files stay
      // where they are. Say so explicitly — a silent save read as "no
      // reaction" and left users believing the models had moved.
      setNotice(t('cacheDirSaved'))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [api, cacheDir, t])

  const saveWorkerIdleTimeout = useCallback(async (): Promise<void> => {
    setError(null)
    try {
      const config = await api.setConfig({ localWorkerIdleTimeoutMs: workerIdleTimeoutMs })
      setWorkerIdleTimeoutMs(config.localWorkerIdleTimeoutMs)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [api, workerIdleTimeoutMs])

  const browseCacheDir = useCallback(async (): Promise<void> => {
    setError(null)
    setNotice(null)
    if (typeof directoryActions?.pickDirectory !== 'function') {
      setNotice(t('cacheDirPickUnavailable'))
      return
    }
    try {
      const picked = await directoryActions.pickDirectory()
      if (picked !== null) setCacheDir(picked)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [directoryActions, t])

  const openCacheDir = useCallback(async (): Promise<void> => {
    setError(null)
    setNotice(null)
    if (typeof directoryActions?.openPath !== 'function') {
      setNotice(t('cacheDirOpenUnavailable'))
      return
    }
    try {
      if (typeof directoryActions.canOpenPath === 'function' && !await directoryActions.canOpenPath()) {
        setNotice(t('cacheDirOpenUnavailable'))
        return
      }
      // desktopFiles.open expects an existing absolute path. The backend
      // resolves DSH_HOME, the configured default and '~', then creates it.
      const { path } = await api.prepareLocalModelCacheDirectory(cacheDir.trim())
      await directoryActions.openPath(path)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [directoryActions, api, cacheDir, t])

  const [migrating, setMigrating] = useState(false)
  const migrateCacheDir = useCallback(async (): Promise<void> => {
    setMigrating(true)
    setError(null)
    setNotice(null)
    try {
      const result = await api.migrateLocalModels(cacheDir.trim())
      setCacheDir(result.to)
      if (result.moved > 0) {
        setNotice(t('cacheDirMigrated').replace('{count}', String(result.moved)).replace('{to}', result.to))
      } else {
        // Also silent before: a no-op migration (same dir, or the target
        // already holds the entries) showed nothing at all.
        setNotice(t('cacheDirMigrateNone'))
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setMigrating(false)
    }
  }, [api, cacheDir, t])

  const effectiveOllamaBase = canConfigure ? ollamaBase : ''
  const tagRequest = useRef<AbortController | null>(null)
  const [tagsBusy, setTagsBusy] = useState(false)
  const [tagsError, setTagsError] = useState<string | null>(null)
  const refreshOllamaTags = useCallback(async (): Promise<void> => {
    tagRequest.current?.abort()
    const request = new AbortController()
    tagRequest.current = request
    setTagsBusy(true)
    try {
      const { models } = await api.listOllamaModels(effectiveOllamaBase, request.signal)
      if (!request.signal.aborted) {
        setOllamaInstalled(models)
        setTagsError(null)
      }
    } catch (err) {
      if (!request.signal.aborted) setTagsError(`${err instanceof Error ? err.message : String(err)} ${t('ollamaNeedInstall')}`)
    } finally {
      if (!request.signal.aborted) setTagsBusy(false)
    }
  }, [api, effectiveOllamaBase, t])

  // Keep failed cards until dismissed, but never keep polling them. A
  // transient transport error leaves the last progress and retry intact.
  useEffect(() => {
    if (!pullingModels.some(pull => pull.status === 'pulling')) return
    return startVisiblePoll(async signal => {
      const next: typeof pullingModels = []
      let finishedReady = false
      for (const pull of pullingModels) {
        if (pull.status === 'error') { next.push(pull); continue }
        const status = await api.getOllamaPullStatus(pull.model, signal).catch(() => null)
        if (signal.aborted) return null
        if (status === null) next.push(pull)
        else if (status.status === 'pulling' || status.status === 'error') next.push({ model: pull.model, ...status })
        else if (status.status === 'ready') finishedReady = true
      }
      // A cancel or a new pull may have landed during the requests.
      setPullingModels(current => current === pullingModels ? next : current)
      if (finishedReady) void refreshOllamaTags()
      return null
    }, 1000)
  }, [api, pullingModels, refreshOllamaTags])

  useEffect(() => {
    if (!canModels) return
    const request = new AbortController()
    void api.listActiveOllamaPulls(request.signal).then(({ pulls }) => {
      if (!request.signal.aborted && pulls.length) {
        setPullingModels(current => [...current, ...pulls.filter(pull => !current.some(item => item.model === pull.model))])
      }
    }).catch(() => {})
    return () => request.abort()
  }, [api, canModels])

  // Two-step delete: the first click arms the chip, the second executes.
  const [pendingDelete, setPendingDelete] = useState<string | null>(null)
  useEffect(() => {
    if (pendingDelete === null) return
    const timer = window.setTimeout(() => setPendingDelete(null), 3000)
    return () => window.clearTimeout(timer)
  }, [pendingDelete])

  // Debounce edits and retire the previous server's model list and delete
  // confirmation immediately when the endpoint changes.
  useEffect(() => {
    if (!canModels) return
    setOllamaInstalled([])
    setTagsError(null)
    setPendingDelete(null)
    setTagsBusy(false)
    const timer = window.setTimeout(() => { void refreshOllamaTags() }, 250)
    return () => {
      window.clearTimeout(timer)
      tagRequest.current?.abort()
    }
  }, [canModels, refreshOllamaTags])

  const deleteOllama = useCallback(async (model: string): Promise<void> => {
    if (pendingDelete !== model) {
      setPendingDelete(model)
      return
    }
    setPendingDelete(null)
    setOllamaBusy(true)
    setError(null)
    try {
      await api.deleteOllamaModel(model, effectiveOllamaBase)
      await refreshOllamaTags()
    } catch (err) {
      setError(`${err instanceof Error ? err.message : String(err)} ${t('ollamaNeedInstall')}`)
    } finally {
      setOllamaBusy(false)
    }
  }, [api, effectiveOllamaBase, pendingDelete, refreshOllamaTags, t])

  const pullOllama = useCallback(async (): Promise<void> => {
    const model = ollamaModel.trim()
    if (model === '') return
    setOllamaBusy(true)
    setError(null)
    try {
      await api.pullOllamaModel(model, effectiveOllamaBase)
      setPullingModels(prev => prev.some(p => p.model === model)
        ? prev
        : [...prev, { model, status: 'pulling', progress: 0, message: '' }])
      // The pull itself runs server-side; the busy flag must not stay set
      // until the progress poll happens to observe `ready` (which is the
      // only other path that resets it) — that would leave the refresh/pull
      // buttons disabled if the ready observation never fires.
      setOllamaBusy(false)
    } catch (err) {
      setError(`${err instanceof Error ? err.message : String(err)} ${t('ollamaNeedInstall')}`)
      setOllamaBusy(false)
    }
  }, [api, ollamaModel, effectiveOllamaBase, t])

  const cancelOllama = useCallback(async (model: string): Promise<void> => {
    try {
      await api.cancelOllamaPull(model)
      setPullingModels(prev => prev.filter(p => p.model !== model))
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setOllamaBusy(false)
  }, [api])

  const download = useCallback(async (id: string): Promise<void> => {
    setBusyId(id)
    setError(null)
    try {
      await api.downloadLocalModel(id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
      refresh()
    }
  }, [api, refresh])

  const cancel = useCallback(async (id: string): Promise<void> => {
    setError(null)
    try {
      await api.cancelLocalModel(id)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      refresh()
    }
  }, [api, refresh])

  const remove = useCallback(async (id: string): Promise<void> => {
    setBusyId(id)
    setError(null)
    try {
      await api.removeLocalModel(id)
      refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }, [api, refresh])

  const registerCustomReranker = useCallback(async (): Promise<void> => {
    const id = customRerankerId.trim()
    if (id === '') return
    setBusyId(id)
    setError(null)
    try {
      await api.registerCustomLocalReranker(id)
      setCustomRerankerId('')
      setCustomRerankerAccepted(false)
      refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }, [api, customRerankerId, refresh])

  const selfTest = useCallback(async (id: string): Promise<void> => {
    setBusyId(id)
    setError(null)
    try {
      await api.selfTestLocalModel(id)
      refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setBusyId(null)
    }
  }, [api, refresh])

  const downloadOcr = useCallback(async (): Promise<void> => {
    setOcrBusy(true)
    setError(null)
    try {
      await api.downloadOcr()
      refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setOcrBusy(false)
    }
  }, [api, refresh])

  const removeOcr = useCallback(async (): Promise<void> => {
    setOcrBusy(true)
    setError(null)
    try {
      await api.removeOcr()
      refresh()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    } finally {
      setOcrBusy(false)
    }
  }, [api, refresh])

  const ocrReady = ocrStatus.status === 'ready'

  return (
    <div style={{ minWidth: 0 }}>
      <h2 style={{ fontSize: 17, fontWeight: 650, color: C.text, margin: '0 0 6px' }}>{t('localModelsTitle')}</h2>
      <p style={{ marginTop: 0, marginBottom: 16, fontSize: 13, color: C.muted, lineHeight: 1.65, maxWidth: 760 }}>{t('localModelsDesc')}</p>
      {canConfigure && (
        <MineruDeploymentSection api={api} t={t} pickDirectory={typeof directoryActions?.pickDirectory === 'function' ? directoryActions.pickDirectory.bind(directoryActions) : undefined} />
      )}

      {canConfigure && mirrorLoaded && (
        <div style={{ marginBottom: 14, padding: 16, border: `1px solid ${C.border}`, borderRadius: 12, background: C.surface }}>
          <label style={{ display: 'block', fontSize: 14, fontWeight: 600, marginBottom: 8 }}>{t('hfMirror')}</label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              style={style.input}
              placeholder="https://hf-mirror.com"
              value={mirror}
              onChange={(e) => setMirror(e.target.value)}
            />
            <button className="kb-btn" style={style.button} onClick={() => void saveMirror()}>{t('hfMirrorSave')}</button>
          </div>
          <p style={{ marginTop: 8, fontSize: 12, color: C.muted, lineHeight: 1.55 }}>{t('hfMirrorHint')}</p>
        </div>
      )}

      {canConfigure && mirrorLoaded && (
        <div style={{ marginBottom: 14, padding: 16, border: `1px solid ${C.border}`, borderRadius: 12, background: C.surface }}>
          <label style={{ display: 'block', fontSize: 14, fontWeight: 600, marginBottom: 8 }}>{t('cacheDirTitle')}</label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              style={{ ...style.input, flex: '1 1 260px', minWidth: 0 }}
              placeholder="C:\\Users\\you\\.dsh\\cache\\dsh-knowledge\\local-models"
              value={cacheDir}
              onChange={(e) => setCacheDir(e.target.value)}
            />
            <button className="kb-btn" style={style.button} onClick={() => void browseCacheDir()}><IconFolderSearch size={13} /> {t('cacheDirBrowse')}</button>
          </div>
          <div style={{ display: 'flex', gap: 8, marginTop: 10, flexWrap: 'wrap' }}>
            <button className="kb-btn" style={style.button} onClick={() => void saveCacheDir()}>{t('hfMirrorSave')}</button>
            <button className="kb-btn" style={style.button} disabled={migrating} onClick={() => void migrateCacheDir()}>
              <IconFolderInput size={13} /> {t('cacheDirMigrate')}
            </button>
            <button className="kb-btn" style={style.button} onClick={() => void openCacheDir()}><IconFolderOpen size={13} /> {t('cacheDirOpen')}</button>
          </div>
          <p style={{ marginTop: 8, fontSize: 12, color: C.muted, lineHeight: 1.55 }}>{t('cacheDirHint')}</p>
        </div>
      )}

      {canConfigure && mirrorLoaded && (
        <div style={{ marginBottom: 14, padding: 16, border: `1px solid ${C.border}`, borderRadius: 12, background: C.surface }}>
          <label style={{ display: 'block', fontSize: 14, fontWeight: 600, marginBottom: 8 }}>{t('localWorkerIdleTimeoutMs')}</label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              style={{ ...style.input, flex: '1 1 240px', minWidth: 0 }}
              type="number"
              min={0}
              max={86_400_000}
              step={60_000}
              value={workerIdleTimeoutMs}
              onChange={(e) => {
                const next = Number(e.target.value)
                if (Number.isFinite(next)) setWorkerIdleTimeoutMs(next)
              }}
            />
            <button className="kb-btn" style={style.button} onClick={() => void saveWorkerIdleTimeout()}>{t('hfMirrorSave')}</button>
          </div>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
            {([{ value: 60_000, label: 'modelIdleEconomy' }, { value: 900_000, label: 'modelIdleWarm' }, { value: 0, label: 'modelIdleResident' }] as const).map(preset => (
              <button key={preset.value} type="button" style={style.button} onClick={() => setWorkerIdleTimeoutMs(preset.value)}>
                {t(preset.label)}
              </button>
            ))}
          </div>
          <p style={{ marginTop: 8, fontSize: 12, color: C.muted, lineHeight: 1.55 }}>{t('localWorkerIdleTimeoutMsHint')}</p>
        </div>
      )}

      {notice !== null && (
        <div style={{ ...style.error, color: C.success, background: 'color-mix(in srgb, var(--dsw-alias-state-success-primary, #30a46c) 10%, transparent)', marginBottom: 12 }}>{notice}</div>
      )}

      {error !== null && <div style={{ ...style.error, marginBottom: 12 }}>{error}</div>}

      {pollError !== null && (
        <div style={{ ...style.error, marginBottom: 12 }}>{t('statusPollFailed')}: {pollError}</div>
      )}

      {canModels && (
        <>
          <div style={{ marginBottom: 16, padding: 16, border: `1px solid ${C.border}`, borderRadius: 12, background: C.surface }}>
            <label style={{ display: 'block', fontSize: 14, fontWeight: 600, marginBottom: 8 }}>{t('customRerankTitle')}</label>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <input
            style={{ ...style.input, flex: '1 1 260px', minWidth: 0 }}
            placeholder="owner/onnx-reranker-model"
            value={customRerankerId}
            onChange={(event) => setCustomRerankerId(event.target.value)}
          />
          <button className="kb-btn" style={style.button} disabled={customRerankerId.trim() === '' || !customRerankerAccepted || busyId !== null} onClick={() => void registerCustomReranker()}>
            <IconDownload size={13} /> {t('customRerankAdd')}
          </button>
        </div>
        <p style={{ marginTop: 8, fontSize: 12, color: C.muted, lineHeight: 1.55 }}>{t('customRerankHint')}</p>
        <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, marginTop: 8, fontSize: 12, color: C.muted, lineHeight: 1.5 }}>
          <input type="checkbox" checked={customRerankerAccepted} onChange={(event) => setCustomRerankerAccepted(event.target.checked)} />
          {t('customRerankAccept')}
        </label>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 320px), 1fr))', gap: 14 }}>
        {(models ?? []).map(model => (
          <ModelCard
            key={model.id}
            model={model}
            t={t}
            busy={busyId === model.id}
            onDownload={() => void download(model.id)}
            onCancel={() => void cancel(model.id)}
            onRemove={() => void remove(model.id)}
            onSelfTest={() => void selfTest(model.id)}
          />
        ))}
        {models !== null && models.length === 0 && (
          <div style={style.empty}>{t('noLocalModels')}</div>
        )}
      </div>

      {/* Local OCR — scanned PDFs (Cherry's local-document posture) */}
      <div style={{ ...cardStyle, marginTop: 16 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <div
            style={{
              display: 'flex', alignItems: 'center', justifyContent: 'center', width: 40, height: 40,
              borderRadius: 12, flexShrink: 0, background: ocrReady ? accentSoft : C.surface2,
              color: ocrReady ? C.accent : C.muted,
            }}
          >
            <IconScanText size={18} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <span style={{ fontSize: 13, fontWeight: 600 }}>{t('ocrTitle')}</span>
              {ocrReady && <span style={readyBadge}>{t('ready')}</span>}
            </div>
            <p style={{ marginTop: 2, fontSize: 12, color: C.muted, lineHeight: 1.5 }}>{t('ocrDesc')}</p>
          </div>
          {ocrReady && (
            <button
              className="kb-dangerbtn"
              style={style.iconOnlyButton}
              title={t('ocrRemove')}
              aria-label={t('ocrRemove')}
              disabled={ocrBusy}
              onClick={() => void removeOcr()}
            >
              <IconTrash size={14} />
            </button>
          )}
        </div>

        {ocrStatus.status === 'error' && ocrStatus.message !== '' && (
          <p style={{ marginTop: 8, fontSize: 12, color: C.danger, lineHeight: 1.5 }}>{ocrStatus.message}</p>
        )}

        {ocrStatus.status === 'downloading' && (
          <div style={{ marginTop: 12 }}>
            <div style={{ height: 6, width: '100%', borderRadius: 999, background: C.surface2, overflow: 'hidden' }}>
              <div className="kb-progress-fill" style={progressFill(ocrStatus.progress)} />
            </div>
            <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 12, color: C.muted }}>
              <span>{t('localModelDownloading')}</span>
              <span>{Math.floor(ocrStatus.progress)}%</span>
            </div>
          </div>
        )}

        {!ocrReady && ocrStatus.status !== 'downloading' && (
          <div style={{ marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 12 }}>
            <button
              className="kb-btn"
              style={{ ...style.button, width: '100%', justifyContent: 'center' }}
              disabled={ocrBusy}
              onClick={() => void downloadOcr()}
            >
              {ocrStatus.status === 'error' ? <IconRefresh size={13} /> : <IconDownload size={13} />}
              {ocrStatus.status === 'error' ? t('localModelRetry') : t('ocrDownload')}
            </button>
          </div>
        )}
      </div>

      {/* Ollama — pull local models through the Ollama API (embeddings, VLMs) */}
      <div style={{ ...cardStyle, marginTop: 16 }}>
        <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'center', width: 40, height: 40, borderRadius: 12, flexShrink: 0, background: C.surface2, color: C.muted }}>
            <IconBot size={18} />
          </div>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ fontSize: 13, fontWeight: 600 }}>{t('ollamaTitle')}</div>
            <p style={{ marginTop: 2, fontSize: 12, color: C.muted, lineHeight: 1.5 }}>{t('ollamaDesc')}</p>
          </div>
        </div>
        <div style={{ display: 'flex', gap: 8, marginTop: 12 }}>
          <input
            style={{ ...style.input, flex: 1 }}
            placeholder="http://127.0.0.1:11434"
            value={canConfigure ? ollamaBase : ''}
            disabled={!canConfigure || ollamaBusy}
            onChange={(e) => setOllamaBase(e.target.value)}
          />
          <button className="kb-btn" style={style.button} disabled={ollamaBusy || tagsBusy} onClick={() => void refreshOllamaTags()}>
            <IconRefresh size={13} />{t('ollamaRefresh')}
          </button>
        </div>
        {tagsError !== null && <div role="alert" style={style.error}>{tagsError}</div>}
        {ollamaInstalled.length > 0 && (
          <div style={{ marginTop: 10, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 6 }}>{t('ollamaInstalledTitle')}</div>
            {ollamaInstalled.map(item => (
              <div
                key={item.name}
                style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px', borderRadius: 8, border: `1px solid ${C.border}`, background: C.surface2, marginBottom: 6 }}
              >
                <span style={{ color: C.muted, display: 'inline-flex' }}><IconBox size={14} /></span>
                <span
                  style={{ flex: 1, fontSize: 12, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', cursor: 'pointer' }}
                  title={t('ollamaEmbeddingHint')}
                  onClick={() => setOllamaModel(item.name)}
                >
                  {item.name}
                </span>
                {item.size !== undefined && (
                  <span style={{ fontSize: 11, color: C.muted, flexShrink: 0 }}>{formatBytes(item.size)}</span>
                )}
                <button
                  style={{ border: 0, padding: '2px 6px', background: 'transparent', color: pendingDelete === item.name ? C.danger : C.muted, cursor: 'pointer', fontSize: 11, fontWeight: 600, flexShrink: 0 }}
                  title={t('ollamaDelete')}
                  aria-label={t('ollamaDelete')}
                  disabled={ollamaBusy}
                  onClick={() => void deleteOllama(item.name)}
                >
                  {pendingDelete === item.name ? t('ollamaConfirmDelete') : '×'}
                </button>
              </div>
            ))}
          </div>
        )}
        {(ollamaSuggestions.ollamaEmbedding.length > 0 || ollamaSuggestions.ollamaVision.length > 0) && (
          <div style={{ marginTop: 10, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
            <div style={{ fontSize: 11, color: C.muted, marginBottom: 6 }}>{t('ollamaRecommended')}</div>
            {ollamaSuggestions.ollamaEmbedding.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 6 }}>
                {ollamaSuggestions.ollamaEmbedding.map(name => (
                  <button
                    key={name}
                    title={t('ollamaEmbeddingHint')}
                    style={{ fontSize: 11, padding: '3px 8px', borderRadius: 999, border: `1px solid ${C.border}`, background: 'transparent', color: C.text, cursor: 'pointer' }}
                    onClick={() => setOllamaModel(name)}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
            {ollamaSuggestions.ollamaVision.length > 0 && (
              <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
                {ollamaSuggestions.ollamaVision.map(name => (
                  <button
                    key={name}
                    title={t('ollamaVisionHint')}
                    style={{ fontSize: 11, padding: '3px 8px', borderRadius: 999, border: `1px solid ${C.border}`, background: 'transparent', color: C.text, cursor: 'pointer' }}
                    onClick={() => setOllamaModel(name)}
                  >
                    {name}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
        <div style={{ display: 'flex', gap: 8, marginTop: 8 }}>
          <input
            style={{ ...style.input, flex: 1 }}
            placeholder="llava / qwen2.5vl / nomic-embed-text …"
            value={ollamaModel}
            onChange={(e) => setOllamaModel(e.target.value)}
          />
          <button
            className="kb-btn"
            style={style.button}
            disabled={ollamaBusy || ollamaModel.trim() === '' || pullingModels.length > 0}
            onClick={() => void pullOllama()}
          >
            <IconDownload size={13} />{t('ollamaPull')}
          </button>
        </div>
        {pullingModels.map(pull => (
          <div key={pull.model} style={{ marginTop: 10, padding: 10, borderRadius: 10, border: `1px solid ${C.border}`, background: C.surface2 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12, fontWeight: 600, color: C.text }}>
              <span style={{ color: pull.status === 'error' ? C.danger : C.accent, display: 'inline-flex' }}><IconDownload size={13} /></span>
              <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{pull.model}</span>
              <button
                style={{ border: 0, padding: '2px 8px', borderRadius: 6, background: C.surface, color: C.text, cursor: 'pointer', fontSize: 11 }}
                onClick={() => void cancelOllama(pull.model)}
              >
                {pull.status === 'error' ? t('localModelCancel') : t('localModelCancel')}
              </button>
            </div>
            {pull.status !== 'error' ? (
              <>
                <div style={{ height: 6, width: '100%', borderRadius: 999, background: C.surface, overflow: 'hidden', marginTop: 8 }}>
                  <div className="kb-progress-fill" style={progressFill(pull.progress)} />
                </div>
                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 5, fontSize: 11, color: C.muted }}>
                  <span>{t('localModelDownloading')}{pull.message !== '' ? ` · ${pull.message}` : ''}</span>
                  <span>{Math.floor(pull.progress)}%</span>
                </div>
              </>
            ) : (
              <p style={{ marginTop: 8, fontSize: 12, color: C.danger, lineHeight: 1.5 }}>{pull.message !== '' ? pull.message : t('localModelError')}</p>
            )}
          </div>
        ))}
      </div>
        </>
      )}
    </div>
  )
}

function ModelCard(props: {
  model: LocalModelSummary
  t: Translate
  busy: boolean
  onDownload: () => void
  onCancel: () => void
  onRemove: () => void
  onSelfTest: () => void
}): JSX.Element {
  const { model, t, busy, onDownload, onCancel, onRemove, onSelfTest } = props
  const ready = model.status === 'ready'
  const downloading = model.status === 'downloading'
  const inProgress = downloading || model.status === 'validating'
  const failed = model.status === 'error' || model.status === 'unhealthy'

  return (
    <div style={{ ...cardStyle, ...(ready ? {} : {}) }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div
          style={{
            display: 'flex', alignItems: 'center', justifyContent: 'center', width: 40, height: 40,
            borderRadius: 12, flexShrink: 0,
            background: ready ? accentSoft : C.surface2,
            color: ready ? C.accent : C.muted,
          }}
        >
          <IconBox size={20} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span style={{ fontSize: 14, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {model.name}
            </span>
            {ready && (
              <span style={readyBadge}>{t(model.kind === 'embedding' ? 'modelFilesReady' : 'ready')}</span>
            )}
            {model.support !== undefined && <span style={readyBadge}>{t(model.support === 'official' ? 'officialSupport' : 'experimentalSupport')}</span>}
          </div>
          <p style={{ marginTop: 2, fontSize: 12, color: C.muted, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
            {model.subtitle}
          </p>
          {model.kind === 'embedding' && model.status !== 'not_downloaded' && !downloading && (
            <ModelRuntimeStatus model={model} t={t} />
          )}
          {model.kind === 'reranking' && model.lastCheckedAt !== undefined && (
            <p style={{ marginTop: 4, fontSize: 12, color: C.muted, lineHeight: 1.5 }}>{t('rerankLastValidated')}{new Date(model.lastCheckedAt).toLocaleString()} · {model.latencyMs ?? 0}ms</p>
          )}
        </div>
        {ready && <div style={{ display: 'flex', gap: 4 }}>
          {model.kind === 'reranking' && <button className="kb-btn" style={style.iconOnlyButton} title={t('rerankRevalidate')} aria-label={t('rerankRevalidate')} disabled={busy} onClick={onSelfTest}><IconRefresh size={14} /></button>}
          <button className="kb-dangerbtn" style={style.iconOnlyButton} title={t('localModelRemove')} aria-label={t('localModelRemove')} disabled={busy} onClick={onRemove}><IconTrash size={14} /></button>
        </div>}
      </div>

      {failed && (
        <p style={{ marginTop: 8, fontSize: 12, color: C.danger, lineHeight: 1.5 }}>
          {model.message !== '' ? model.message : t('localModelError')}
        </p>
      )}

      {inProgress && (
        <div style={{ marginTop: 12 }}>
          {downloading && <div style={{ height: 6, width: '100%', borderRadius: 999, background: C.surface2, overflow: 'hidden' }}>
            <div className="kb-progress-fill" style={progressFill(model.progress)} />
          </div>}
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 12, color: C.muted }}>
            <span>{model.status === 'validating' ? t(model.kind === 'embedding' ? 'modelFilesValidating' : 'rerankValidating') : t('localModelDownloading')}</span>
            {downloading && <span>{Math.floor(model.progress)}%</span>}
          </div>
          {downloading && <div style={{ marginTop: 10, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
            <button
              className="kb-btn"
              style={{ ...style.button, width: '100%', justifyContent: 'center' }}
              disabled={busy}
              onClick={onCancel}
            >
              <IconX size={13} />{t('localModelCancel')}
            </button>
          </div>}
        </div>
      )}

      {!ready && !inProgress && (
        <div style={{ marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 12 }}>
          <button
            className="kb-btn"
            style={{ ...style.button, width: '100%', justifyContent: 'center' }}
            disabled={busy}
            onClick={model.kind === 'reranking' && model.status === 'unhealthy' ? onSelfTest : onDownload}
          >
            {failed ? <IconRefresh size={13} /> : <IconDownload size={13} />}
            {model.kind === 'reranking' && model.status === 'unhealthy' ? t('rerankRevalidate') : failed ? t('localModelRetry') : t('localModelDownload')}
          </button>
        </div>
      )}
    </div>
  )
}

const cardStyle: CSSProperties = {
  border: `1px solid ${C.border}`,
  borderRadius: 12,
  padding: 16,
  background: C.surface,
}

const accentSoft = 'color-mix(in srgb, var(--dsw-alias-brand-primary, #3b6ef6) 10%, transparent)'

const readyBadge: CSSProperties = {
  fontSize: 12,
  lineHeight: 1.5,
  padding: '0 6px',
  borderRadius: 999,
  background: C.surface2,
  color: C.muted,
  flexShrink: 0,
}

/** Human-readable size (Ollama reports bytes; show GB/MB). */
function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(0)} MB`
  return `${(bytes / 1024).toFixed(0)} KB`
}
