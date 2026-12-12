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

import { useEffect, useState } from 'react'
import type { CSSProperties } from 'react'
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
  const [error, setError] = useState<string | null>(null)
  const [dir, setDir] = useState('')
  const [confirmRemove, setConfirmRemove] = useState(false)
  const active = status !== null && ACTIVE.has(status.state)

  const refresh = async (): Promise<void> => {
    try {
      setStatus(await api.getOcrInstallStatus())
      setError(null)
    } catch (err) {
      setError(message(err))
    }
  }

  // One status read on mount, then a 2 s poll only while work is in flight.
  // Stopping the timer at the terminal state keeps an idle settings page from
  // hammering the host.
  useEffect(() => {
    let cancelled = false
    const load = async (): Promise<void> => {
      try {
        const next = await api.getOcrInstallStatus()
        if (!cancelled) {
          setStatus(next)
          setError(null)
        }
      } catch (err) {
        if (!cancelled) setError(message(err))
      }
    }
    void load()
    if (!active) return () => { cancelled = true }
    const timer = window.setInterval(() => { void load() }, 2000)
    return () => {
      cancelled = true
      window.clearInterval(timer)
    }
  }, [api, active])

  useEffect(() => {
    let cancelled = false
    void api.getConfig().then(config => {
      if (!cancelled && 'ocrInstallDir' in config) setDir(config.ocrInstallDir ?? '')
    }).catch(() => undefined)
    return () => { cancelled = true }
  }, [api])

  const install = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      setStatus(await api.installOcr())
      setConfirmRemove(false)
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
    if (!confirmRemove) {
      setConfirmRemove(true)
      return
    }
    setBusy(true)
    setError(null)
    try {
      await api.removeOcrInstall()
      setConfirmRemove(false)
      await refresh()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  const browse = async (): Promise<void> => {
    if (pickDirectory === undefined) return
    try {
      const picked = await pickDirectory()
      if (picked !== null) setDir(picked)
    } catch (err) {
      setError(message(err))
    }
  }

  const saveDir = async (): Promise<void> => {
    setBusy(true)
    setError(null)
    try {
      const config = await api.setConfig({ ocrInstallDir: dir.trim() })
      setDir(config.ocrInstallDir ?? '')
      await refresh()
    } catch (err) {
      setError(message(err))
    } finally {
      setBusy(false)
    }
  }

  const ready = status?.state === 'ready'
  const legacy = ready && status.legacyDetected && !status.managed
  const managed = ready && status.managed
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
            <span style={{ fontSize: 13, fontWeight: 600 }}>{t('ocrTitle')}</span>
            {status !== null && (
              <span style={{ ...badge, color: tone, borderColor: tone }}>
                {legacy ? t('ocrStateDetected') : t(STATUS_LABEL[status.state])}
              </span>
            )}
          </div>
          <p style={{ marginTop: 2, fontSize: 12, color: C.muted, lineHeight: 1.5 }}>{t('ocrDesc')}</p>
        </div>
      </div>

      {status !== null && (
        <div style={{ marginTop: 8, display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'baseline', fontSize: 11.5, color: C.muted }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '100%' }} title={status.root}>
            {status.root || DEFAULT_ROOT}
          </span>
          {status.message !== '' && <span style={{ color: status.state === 'error' ? C.danger : C.muted }}>· {status.message}</span>}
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
        {active ? (
          <button className="kb-btn" style={style.button} disabled={busy || status?.state === 'finalizing'} onClick={() => void cancel()}>
            {t('cancel')}
          </button>
        ) : managed ? (
          <button className="kb-btn" style={style.button} disabled={busy} onClick={() => void remove()}>
            <IconTrash size={13} /> {confirmRemove ? t('ocrConfirmRemove') : t('ocrRemovePipeline')}
          </button>
        ) : legacy ? (
          <span style={{ fontSize: 12, color: C.muted, lineHeight: 1.5 }}>{t('ocrLegacyDetectedHint')}</span>
        ) : (
          <button className="kb-btn" style={{ ...style.primary, opacity: busy ? 0.6 : 1 }} disabled={busy} onClick={() => void install()}>
            {busy ? `${t('ocrInstall')}…` : t('ocrInstall')}
          </button>
        )}
      </div>

      {!compact && (
        <div style={{ marginTop: 12, borderTop: `1px solid ${C.border}`, paddingTop: 10 }}>
          <label style={{ display: 'block', fontSize: 12, fontWeight: 600, marginBottom: 6 }}>{t('ocrInstallDir')}</label>
          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <input
              style={{ ...style.input, flex: '1 1 260px', minWidth: 0 }}
              placeholder={DEFAULT_ROOT}
              value={dir}
              disabled={active || busy}
              spellCheck={false}
              onChange={event => setDir(event.target.value)}
            />
            {pickDirectory !== undefined && (
              <button className="kb-btn" style={style.button} disabled={active || busy} onClick={() => void browse()}>
                <IconFolderSearch size={13} />
              </button>
            )}
            <button className="kb-btn" style={style.button} disabled={active || busy} onClick={() => void saveDir()}>
              {t('save')}
            </button>
          </div>
          <p style={style.hint}>{t('ocrInstallDirHint')}</p>
        </div>
      )}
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
