import { type JSX, useEffect, useState } from 'react'
import type { BaseSourceInfo, DirectoryScanProgress, DirectoryScanSnapshot, KnowledgeApi } from './api.js'
import type { Translate } from './locales.js'
import { startVisiblePoll } from './visible-poll.js'
import { C, style } from './theme.js'

export function DirectorySyncControls({ source, busy, scanning, expanded = true, canBind = true, canSchedule = true, canSync = true, t, onScan, onBind, onInterval }: {
  source: BaseSourceInfo; busy: boolean; scanning: boolean; t: Translate
  expanded?: boolean
  canBind?: boolean
  canSchedule?: boolean
  canSync?: boolean
  onScan: () => void; onBind: () => void; onInterval: (minutes: number) => void
}): JSX.Element {
  const bound = Boolean(source.bound ?? source.sourcePath !== undefined)
  const last = source.lastDirectorySync
  return (
    <>
      {bound && canSync && <button type="button" className="kb-row kb-source-action" disabled={busy || scanning} onClick={onScan}>{t('directoryRescan')}</button>}
      {canBind && (!bound || expanded) && (
        <button type="button" className="kb-row kb-source-action" disabled={busy} onClick={onBind}
          title={bound ? source.sourcePath : t('directoryUnboundHint')}>{t(bound ? 'sourcePathEdit' : 'directoryBind')}</button>
      )}
      {expanded && (bound ? (
        canSchedule ? (
          <label className="kb-source-schedule">
            {t('directorySyncInterval')}
            <select style={{ ...style.input, width: 'auto', padding: '3px 6px', fontSize: 'inherit' }} aria-label={`${t('directorySyncInterval')}: ${source.text}`}
              disabled={busy} value={source.syncIntervalMinutes ?? 0} onChange={event => onInterval(Number(event.target.value))}>
              <option value={0}>{t('directorySyncManual')}</option>
              {[5, 15, 60].map(minutes => <option key={minutes} value={minutes}>{minutes} {t('directorySyncMinutes')}</option>)}
            </select>
          </label>
        ) : null
      ) : canBind ? <span className="kb-source-hint">{t('directoryUnboundHint')}</span> : null)}
      {last !== undefined && (expanded || last.failed > 0 || last.error !== undefined) && (
        <span role="status" style={{ flexBasis: '100%', fontSize: 12, overflowWrap: 'anywhere', color: last.failed > 0 ? C.danger : C.muted }} title={last.error}>
          {t('directoryLastSync')} {new Date(last.finishedAt).toLocaleString()} · {t('syncCreated')} {last.created} · {t('syncUpdated')} {last.updated} · {t('syncDeleted')} {last.deleted} · {t('syncUnchanged')} {last.unchanged} · {t('syncFailed')} {last.failed}
          {last.error !== undefined ? ` · ${last.error}` : ''}
        </span>
      )}
    </>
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
  useEffect(() => startVisiblePoll(async signal => {
    try {
      const snapshot = await api.getDirectoryRescan(initial.sourceId, signal)
      if (signal.aborted) return null
      if (snapshot.active?.runId !== initial.runId) {
        onFinish(initial, snapshot)
        return null
      }
      setProgress(snapshot.active)
      setReconnecting(false)
      return 800
    } catch {
      if (!signal.aborted) setReconnecting(true)
      return 2000
    }
  }), [api, initial, onFinish])
  return (
    <div role="status" style={{ fontSize: 12, color: C.muted, overflowWrap: 'anywhere' }}>
      {progress.title} · {t('directoryScanProgress')} {progress.processed}
      {progress.lastPath ? ` · ${progress.lastPath}` : ''}
      {reconnecting ? ` · ${t('directoryScanReconnecting')}` : ''}
    </div>
  )
}
