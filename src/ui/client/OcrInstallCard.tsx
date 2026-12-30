/**
 * Managed OvisOCR3 install card shared by Settings → Local Models and the
 * per-base/global Knowledge settings panel.
 *
 * It polls `/knowledge/ocr/install-status` every two seconds only while an
 * install is active (downloading / verifying / installing), shows the pinned
 * payload progress, and exposes install / cancel / remove. A legacy install is
 * reported as "detected" with no install button: this card must never suggest
 * replacing or removing it.
 * @module dsh-knowledge/client/OcrInstallCard
 */

import { useEffect, useRef, useState } from 'react'
import type { CSSProperties, JSX } from 'react'
import { KnowledgeApi } from './api.js'
import type { OcrInstallStatus } from './api.js'
import { accentSoft, C, style } from './theme.js'
import { IconFolderSearch, IconScanText, IconTrash } from './icons.js'
import type { Translate } from './locales.js'

type StatusKey = Parameters<Translate>[0]

export interface OcrInstallCardProps {
  api: KnowledgeApi
  t: Translate
  /** Smaller card for the Knowledge settings panel. */
  compact?: boolean
  /** Native directory picker (optional). */
  pickDirectory?: () => Promise<string | null>
}

const ACTIVE = new Set<OcrInstallStatus['state']>(['downloading', 'verifying', 'installing', 'finalizing'])
const DEFAULT_ROOT = '<DSH_HOME>/storages/knowledge-ocr3/ocr3'
const STATUS_LABEL: Record<OcrInstallStatus['state'], StatusKey> = {
  idle: 'ocrStateIdle',
  downloading: 'ocrStateDownloading',
  verifying: 'ocrStateVerifying',
  installing: 'ocrStateInstalling',
  finalizing: 'ocrStateFinalizing',
  ready: 'ocrStateReady',
  error: 'ocrStateError',
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let index = 0
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024
    index += 1
  }
  return `${index === 0 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[index]}`
}

export function OcrInstallCard(props: OcrInstallCardProps): JSX.Element {
  const { api, t, compact = false, pickDirectory } = props
  const [status, setStatus] = useState<OcrInstallStatus | null>(null)
  const [busy, setBusy] = useState(false)
  const [operationError, setError] = useState<string | null>(null)
  const [dir, setDir] = useState('')
  const [fallback, setFallback] = useState(false)
  const [reserve, setReserve] = useState('4096')
  const [savedOcr, setSavedOcr] = useState({ fallback: false, reserve: '4096' })
  const changed = fallback !== savedOcr.fallback || reserve !== savedOcr.reserve
  const valid = /^\d+$/.test(reserve) && Number(reserve) <= 1048576
  const directoryEdit = useRef(0)
  const [savedDir, setSavedDir] = useState<string | null>(null)
  const [directoryError, setDirectoryError] = useState<string | null>(null)
  const [reviewed, review] = useState<OcrInstallStatus | null>(null)
  const confirmRemove = status !== null && reviewed === status
  const [readError, setReadError] = useState<string | null>(null)
  const error = operationError ?? readError
  const active = status !== null && ACTIVE.has(status.state)
  // Older servers supplied a revision for ready managed releases but no
  // removable flag. Partial cleanup always requires explicit confirmation.
  const removable = !active && status?.revision && (status.removable ?? (status.state === 'ready' && status.managed))

  // Polling can clear a transient read error. It must never erase a failed
  // install, cancellation or removal before the operator can read it.
  const refresh = async (current: () => boolean = () => true): Promise<void> => {
    try {
      const next = await api.getOcrInstallStatus()
      if (!current()) return
      setStatus(next)
      setReadError(null)
    } catch (err) {
      if (current()) {
        setStatus(null)
        review(null)
        setReadError(message(err))
      }
    }
  }

  useEffect(() => {
    if (busy || readError !== null || (status && !active)) return
    let cancelled = false
    let timer: number | undefined
    const poll = async (): Promise<void> => {
      await refresh(() => !cancelled)
      if (!cancelled && active) timer = window.setTimeout(() => { void poll() }, 2000)
    }
    void poll()
    return () => {
      cancelled = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [api, active, busy, readError])

  const loadDirectory = async (current: () => boolean = () => true): Promise<void> => {
    const version = directoryEdit.current
    setSavedDir(null)
    setDirectoryError(null)
    try {
      const config = await api.getConfig()
      if (!current()) return
      if (!('ocrInstallDir' in config) && !('ocrCpuFallback' in config)) throw new Error(t('pipelineUnavailable'))
      const admin = config as { ocrInstallDir?: string; ocrCpuFallback?: boolean; ocrMinFreeGpuMiB?: number }
      const path = admin.ocrInstallDir ?? ''
      const settings = { fallback: admin.ocrCpuFallback ?? false, reserve: String(admin.ocrMinFreeGpuMiB ?? 4096) }
      setSavedOcr(settings)
      setFallback(settings.fallback)
      setReserve(settings.reserve)
      setSavedDir(path)
      if (version === directoryEdit.current) setDir(path)
    } catch (err) {
      if (current()) setDirectoryError(message(err))
    }
  }

  useEffect(() => {
    let cancelled = false
    void loadDirectory(() => !cancelled)
    return () => { cancelled = true }
  }, [api, compact])

  const install = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      setStatus(await api.installOcr())
      review(null)
    } catch (err) {
      setError(message(err))
      await refresh()
    } finally {
      setBusy(false)
    }
  }

  const cancel = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      setStatus(await api.cancelOcrInstall())
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  const remove = async (): Promise<void> => {
    if (!removable || !status?.revision) return
    if (!confirmRemove) {
      review(status)
      return
    }
    setBusy(true)
    setError(null)
    review(null)
    try {
      setStatus(null)
      await api.removeOcrInstall({ root: status.root, revision: status.revision })
    } catch (err) {
      setError(message(err))
    } finally {
      await refresh()
      setBusy(false)
    }
  }

  const browse = async (): Promise<void> => {
    if (pickDirectory === undefined) return
    try {
      const version = directoryEdit.current
      const picked = await pickDirectory()
      if (version === directoryEdit.current && picked !== null) { directoryEdit.current++; review(null); setDir(picked) }
    } catch (err) {
      setError(message(err))
    }
  }

  const saveDir = async (): Promise<void> => {
    const dirChanged = !compact && dir.trim() !== savedDir
    if (savedDir === null || !valid || (!changed && !dirChanged) || busy || active) return
    setBusy(true)
    setError(null)
    try {
      review(null)
      directoryEdit.current++
      const config = await api.setConfig({
        ...(dirChanged && { ocrInstallDir: dir.trim() }),
        ...(changed && { ocrCpuFallback: fallback, ocrMinFreeGpuMiB: Number(reserve) }),
      })
      const nextOcr = {
        fallback: typeof config?.ocrCpuFallback === 'boolean' ? config.ocrCpuFallback : fallback,
        reserve: typeof config?.ocrMinFreeGpuMiB === 'number' ? String(config.ocrMinFreeGpuMiB) : reserve,
      }
      setSavedOcr(nextOcr)
      setFallback(nextOcr.fallback)
      setReserve(nextOcr.reserve)
      const nextDir = config?.ocrInstallDir ?? (dirChanged ? dir.trim() : savedDir)
      setDir(nextDir)
      setSavedDir(nextDir)
      setStatus(null)
      await refresh()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  const ready = status?.state === 'ready'
  const legacy = ready && status.legacyDetected && !status.managed
  const tone = status?.state === 'error' ? C.danger : ready ? C.success : active ? C.accent : C.muted

  return (
    <div style={{ ...cardStyle, ...(compact ? { padding: 12 } : {}), marginTop: compact ? 12 : 16 }}>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: 12 }}>
        <div style={{
          display: 'flex', alignItems: 'center', justifyContent: 'center', width: compact ? 34 : 40, height: compact ? 34 : 40,
          borderRadius: 12, flexShrink: 0, background: ready ? accentSoft : C.surface2, color: ready ? C.accent : C.muted,
        }}>
          <IconScanText size={compact ? 16 : 18} />
        </div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 13, fontWeight: 600 }}>{t('ocr3Title')}</span>
            {status !== null && (
              <span style={{ ...badge, color: tone, borderColor: tone }}>
                {legacy ? t('ocrStateDetected') : t(STATUS_LABEL[status.state])}
              </span>
            )}
            {savedOcr.fallback && !ready && (
              <span style={{ ...badge, color: C.accent, borderColor: C.accent }}>
                CPU OCR
              </span>
            )}
          </div>
          <p style={{ marginTop: 2, fontSize: 12, color: C.muted, lineHeight: 1.5 }}>{t('ocr3Desc')}</p>
        </div>
      </div>

      {status !== null && (
        <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'baseline', fontSize: 11.5, color: C.muted }}>
          <span style={{ overflowWrap: 'anywhere', maxWidth: '100%' }} title={status.root}>
            {status.root || DEFAULT_ROOT}
          </span>
          {status.state !== 'error' && status.message !== '' && <span>· {status.message}</span>}
        </div>
      )}

      {active && status !== null && (
        <div style={{ marginTop: 12 }}>
          <div style={{ height: 6, width: '100%', borderRadius: 999, background: C.surface2, overflow: 'hidden' }}>
            <div style={{ height: '100%', width: `${Math.max(0, Math.min(100, status.progress))}%`, borderRadius: 999, background: C.accent, transition: 'width 0.2s' }} />
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 6, fontSize: 12, color: C.muted }}>
            <span>{t(STATUS_LABEL[status.state])}</span>
            <span>
              {Math.floor(status.progress)}%
              {status.totalBytes > 0 ? ` · ${formatBytes(status.receivedBytes)} / ${formatBytes(status.totalBytes)}` : ''}
            </span>
          </div>
        </div>
      )}

      {error !== null && <div style={{ ...style.error, marginTop: 10 }}>{error}</div>}
      {error === null && status?.state === 'error' && status.message !== '' && (
        <div style={{ ...style.error, marginTop: 10 }}>{status.message}</div>
      )}

      <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', marginTop: 12 }}>
        {readError !== null ? (
          <button className="kb-btn" style={style.button} disabled={busy} onClick={async () => {
            setBusy(true)
            try { await refresh() } finally { setBusy(false) }
          }}>{t('localModelRetry')}</button>
        ) : active ? (
          <button className="kb-btn" style={style.button} disabled={busy || status?.state === 'finalizing'} onClick={() => void cancel()}>
            {t('cancel')}
          </button>
        ) : legacy ? (
          <span style={{ fontSize: 12, color: C.muted, lineHeight: 1.5 }}>{t('ocrLegacyDetectedHint')}</span>
        ) : status?.supported === false ? (
          <span style={style.hint}>{t('ocrInstallUnsupported')}</span>
        ) : status && !ready && (
          <button className="kb-btn" style={{ ...style.primary, opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={() => void install()}>
            {busy ? `${t('ocrInstall')}…` : t('ocrInstall')}
          </button>
        )}
        {removable && (
          <button className="kb-btn" style={style.button} disabled={busy} onClick={() => void remove()}>
            <IconTrash size={13} /> {confirmRemove ? t('ocrConfirmRemove') : t(status.managed ? 'ocrRemovePipeline' : 'ocrRemovePartial')}
          </button>
        )}
      </div>

      <div style={{ marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
        {directoryError !== null && (
          <div style={{ ...style.error, marginBottom: 8 }}>
            {directoryError}{' '}
            <button style={style.button} disabled={busy} onClick={() => void loadDirectory()}>{t('localModelRetry')}</button>
          </div>
        )}
        <fieldset disabled={active || busy || savedDir === null} style={{ border: 0, padding: 0, margin: compact ? 0 : '0 0 12px', display: 'grid', gap: 8, minWidth: 0 }}>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, cursor: 'pointer' }}>
            <input type="checkbox" checked={fallback} onChange={e => setFallback(e.currentTarget.checked)} />
            <span>{t('ocrCpuFallback')}</span>
          </label>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', fontSize: 12 }}>
            <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
              <span>{t('ocrReserve')}</span>
              <input
                style={{ ...style.input, width: 96 }}
                type="number"
                min={0}
                max={1048576}
                value={reserve}
                aria-invalid={!valid}
                onChange={e => setReserve(e.currentTarget.value)}
              />
            </label>
            {compact && (
              <button className="kb-btn" style={style.button} disabled={active || busy || savedDir === null || !valid || !changed} onClick={() => void saveDir()}>
                {t('save')}
              </button>
            )}
          </div>
        </fieldset>
        {!compact && (
          <>
            <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 6 }}>{t('ocrInstallDir')}</label>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <input
                style={{ ...style.input, flex: '1 1 260px', minWidth: 0 }}
                placeholder={DEFAULT_ROOT}
                value={dir}
                disabled={active || busy || savedDir === null}
                spellCheck={false}
                onChange={event => { directoryEdit.current++; review(null); setDir(event.target.value) }}
              />
              {pickDirectory !== undefined && (
                <button className="kb-btn" style={style.button} disabled={active || busy || savedDir === null} onClick={() => void browse()}>
                  <IconFolderSearch size={13} />
                </button>
              )}
              <button className="kb-btn" style={style.button} disabled={active || busy || savedDir === null || !valid || (!changed && dir.trim() === savedDir)} onClick={() => void saveDir()}>
                {t('save')}
              </button>
            </div>
            <p style={style.hint}>{t('ocrInstallDirHint')}</p>
          </>
        )}
      </div>
    </div>
  )
}

const cardStyle: CSSProperties = {
  border: `1px solid ${C.border}`,
  borderRadius: 12,
  background: C.surface,
  padding: 16,
}

const badge: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  border: '1px solid currentColor',
  borderRadius: 999,
  padding: '1px 8px',
  fontSize: 10.5,
  fontWeight: 600,
}
