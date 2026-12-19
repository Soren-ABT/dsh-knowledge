import { useEffect, useState } from 'react'
import type { IndexingActivity } from './api.js'
import type { Translate } from './locales.js'
import { processingStageLabel } from './processing-evidence.js'
import { C, style } from './theme.js'

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))} ms`
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`
  const minutes = Math.floor(ms / 60_000)
  const seconds = Math.floor((ms % 60_000) / 1000)
  return `${minutes}m ${seconds}s`
}

function actionLabel(action: IndexingActivity['action'], t: Translate): string | undefined {
  if (action === undefined) return undefined
  const keys = {
    created: 'syncCreated',
    updated: 'syncUpdated',
    unchanged: 'syncUnchanged',
    deleted: 'syncDeleted',
    failed: 'syncFailed',
  } as const
  return t(keys[action])
}

/** Base-level live embedding count plus a scrollable per-file processing feed.
 *  The per-row spinner is hidden inside collapsed directory trees; this card
 *  stays visible above the document list and offers the stop control. */
export function IndexingActivityPanel(props: {
  activities: IndexingActivity[]
  activeIndexing: number
  fileCount: number
  embeddedFileCount: number
  embeddingEnabled: boolean
  cancelling: boolean
  onStop: () => void
  onHide: () => void
  t: Translate
}): JSX.Element | null {
  const { activities, activeIndexing, fileCount, embeddedFileCount, embeddingEnabled, cancelling, onStop, onHide, t } = props
  const running = activities.some(entry => entry.status === 'running')
  const active = activeIndexing > 0 || running
  // The poll refreshes every 800ms; this tick keeps the active row's elapsed
  // time moving even while one long provider request is in flight.
  const [, setTick] = useState(0)
  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => setTick(value => value + 1), 500)
    return () => window.clearInterval(timer)
  }, [active])

  const scan = activities.find(entry => entry.kind === 'scan' && entry.status === 'running')
  const files = activities
    .filter(entry => entry.kind === 'file')
    .slice(-200)
    .reverse()
  if (!active && activities.length === 0) return null
  return (
    <div style={{
      border: `1px solid ${C.border}`, borderRadius: 8, background: C.surface,
      padding: '8px 10px', marginBottom: 8,
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
        {active ? <span className="kb-spinner" style={{ ...style.spinner, width: 12, height: 12, borderWidth: 2 }} /> : null}
        <span style={{ fontSize: 12, fontWeight: 600 }}>{t('indexingActivity')}</span>
        {embeddingEnabled && fileCount > 0 ? (
          <span style={{ fontSize: 12, color: C.accent }}>
            {t('indexingEmbeddedFiles').replace('{done}', String(embeddedFileCount)).replace('{total}', String(fileCount))}
          </span>
        ) : null}
        {scan?.processed !== undefined ? (
          <span style={{ fontSize: 12, color: C.muted }}>{t('directoryScanProgress')} {scan.processed}</span>
        ) : null}
        <span style={{ flex: 1 }} />
        {active ? (
          <button type="button" style={style.button} disabled={cancelling} onClick={onStop}>
            {cancelling ? t('indexingStopping') : t('stopIndexing')}
          </button>
        ) : (
          <button type="button" style={{ ...style.iconOnlyButton, width: 22, height: 22 }} aria-label={t('close')} title={t('close')} onClick={onHide}>×</button>
        )}
      </div>
      {files.length > 0 ? (
        <div style={{
          marginTop: 6, paddingTop: 6, borderTop: `1px solid ${C.border}`,
          maxHeight: 190, overflowY: 'auto',
        }}>
          {files.map(entry => {
            const live = entry.status === 'running'
            const duration = live ? Date.now() - entry.startedAt : (entry.durationMs ?? 0)
            const stage = live && entry.processingProgress !== undefined
              ? processingStageLabel(entry.processingProgress, t)
              : live && entry.phase === 'embedding'
                ? `${t('statusProcessing')}${entry.progress !== undefined ? ` ${entry.progress}%` : ''}`
                : live ? t('statusParsing')
                  : entry.status === 'cancelled' ? t('indexingStopped')
                    : entry.status === 'failed' ? t('syncFailed')
                      : (actionLabel(entry.action, t) ?? '')
            const color = entry.status === 'failed' ? C.danger
              : entry.status === 'cancelled' ? C.muted
                : live ? C.accent : C.success
            return (
              <div key={entry.id} title={entry.message} style={{
                display: 'flex', alignItems: 'center', gap: 8, minWidth: 0,
                padding: '2px 0', fontSize: 12,
              }}>
                <span aria-hidden="true" style={{ color, width: 12, flexShrink: 0, textAlign: 'center' }}>
                  {live ? '…' : entry.status === 'failed' ? '✕' : entry.status === 'cancelled' ? '–' : '✓'}
                </span>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {entry.title}
                </span>
                {stage ? <span style={{ color, flexShrink: 0, fontSize: 11 }}>{stage}</span> : null}
                <span style={{ width: 64, flexShrink: 0, textAlign: 'right', color: C.muted, fontVariantNumeric: 'tabular-nums' }}>
                  {formatDuration(duration)}
                </span>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
