import { useEffect, useState } from 'react'
import { permanentRequestFailure } from './api.js'
import type { BaseSourceInfo, DirectorySyncRun, DirectoryScanProgress, DirectoryScanSnapshot, KnowledgeApi } from './api.js'
import type { Translate } from './locales.js'
import { C, style } from './theme.js'

export function unstartedFiles(t: Translate, count: number): string {
  return count === 0 ? t('syncQuotaStopped') : t('syncUnstarted').replace('{count}', String(count))
}

export function scanOutcome(t: Translate, status: DirectorySyncRun['status']): string {
  switch (status) {
    case 'synced': return t('directoryScanSynced')
    case 'partial': return t('directoryScanPartial')
    case 'failed': return t('syncFailed')
    case 'unchanged': return t('syncNoChanges')
  }
}

export function DirectorySyncControls({ source, busy, scanning, t, onScan, onBind, onInterval, canBind = true, canSchedule = canBind, canSync = true, paused = false }: {
  canBind?: boolean; canSchedule?: boolean; canSync?: boolean; paused?: boolean
  source: BaseSourceInfo; busy: boolean; scanning: boolean; t: Translate
  onScan: () => void; onBind: () => void; onInterval: (minutes: number) => void
}): JSX.Element {
  const bound = source.sourcePath !== undefined || source.sourceBound === true
  const last = source.lastDirectorySync
  return (
    <span style={{ display: 'inline-flex', flex: '1 1 100%', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
      {canSync && <button type="button" style={style.button} disabled={busy || scanning || !bound} onClick={onScan}>{t('directoryRescan')}</button>}
      {canBind && <button type="button" style={style.button} disabled={busy || paused} onClick={onBind}>{t(bound ? 'sourcePathEdit' : 'directoryBind')}</button>}
      {canSchedule && (bound ? (
        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
          {t('directorySyncInterval')}
          <select style={{ ...style.input, width: 'auto' }} aria-label={`${t('directorySyncInterval')}: ${source.text}`}
            disabled={busy} value={source.syncIntervalMinutes ?? 0} onChange={event => onInterval(Number(event.target.value))}>
            <option value={0}>{t('directorySyncManual')}</option>
            {[5, 15, 60].map(minutes => <option key={minutes} value={minutes}>{minutes} {t('directorySyncMinutes')}</option>)}
          </select>
        </label>
      ) : <span style={{ fontSize: 12, color: C.muted }}>{t('directoryUnboundHint')}</span>)}
      {last !== undefined && (
        <span role="status" style={{ flexBasis: '100%', fontSize: 12, overflowWrap: 'anywhere', color: last.failed > 0 || last.status === 'failed' || last.status === 'partial' ? C.danger : C.muted }} title={last.error}>
          {t('directoryLastSync')} {new Date(last.finishedAt).toLocaleString()} · {last.countsRedacted ? scanOutcome(t, last.status) : <>{t('syncCreated')} {last.created} · {t('syncUpdated')} {last.updated} · {t('syncDeleted')} {last.deleted} · {t('syncUnchanged')} {last.unchanged} · {t('syncFailed')} {last.failed}
            {last.unprocessed !== undefined && ' · ' + unstartedFiles(t, last.unprocessed)}</>}
          {last.error !== undefined ? ` · ${last.error}` : ''}
        </span>
      )}
    </span>
  )
}

export function DirectoryScanStatus({ initial, api, t, onFinish }: {
  initial: DirectoryScanProgress
  api: KnowledgeApi
  t: Translate
  onFinish: (scan: DirectoryScanProgress, snapshot: DirectoryScanSnapshot) => void
}): JSX.Element {
  const [progress, setProgress] = useState(initial)
  const [reconnecting, setReconnecting] = useState(false)
  useEffect(() => {
    let disposed = false
    let timer: number | undefined
    const poll = async (): Promise<void> => {
      let delay = 800
      try {
        const snapshot = await api.getDirectoryRescan(initial.sourceId)
        if (disposed) return
        if (snapshot.active?.runId !== initial.runId) {
          onFinish(initial, snapshot)
          return
        }
        setProgress(snapshot.active)
        setReconnecting(false)
      } catch (error) {
        if (disposed) return
        if (permanentRequestFailure(error)) {
          onFinish(initial, {})
          return
        }
        setReconnecting(true)
        delay = 2000
      }
      timer = window.setTimeout(() => { void poll() }, delay)
    }
    void poll()
    return () => { disposed = true; window.clearTimeout(timer) }
  }, [api, initial, onFinish])
  return (
    <div role="status" style={{ fontSize: 12, color: C.muted, overflowWrap: 'anywhere' }}>
      {progress.title} · {progress.countsRedacted ? t('directoryScanRunning') : <>{t('directoryScanProgress')} {progress.processed}</>}
      {progress.lastPath ? ` · ${progress.lastPath}` : ''}
      {reconnecting ? ` · ${t('directoryScanReconnecting')}` : ''}
    </div>
  )
}
