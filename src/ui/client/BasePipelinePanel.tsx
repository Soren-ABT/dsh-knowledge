import { C } from './theme.js'
import type { KnowledgeKey, Translate } from './locales.js'
import { stageKeys } from './processing-evidence.js'
import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import type { ProcessingState, ProcessingStatus } from './api.js'

// The panel also displays the reduced reader response and local action receipts.
type ProcessingSnapshot = ProcessingState & Partial<ProcessingStatus>

interface JobSnapshot {
  jobId?: string
  partial?: boolean
  cancelCleanupPending?: boolean
  suspended?: boolean
  unprocessed?: number
  imported: number
  skipped: number
  failed: number
  doneCount: number
  total: number
  current: string
  done: boolean
  cancelled: boolean
  startedAt: number
  etaSeconds: number | null
  queuePosition: number | null
  warnings?: string[]
  authModeChanged?: boolean
  errors: Array<{ file: string; error: string }>
}

interface PipelineSnapshot {
  recoveringDocuments?: boolean
  publication?: number
  processing?: ProcessingSnapshot
  scanning: { total: number; done: boolean; unit?: 'files' | 'items' | 'documents' }
  import: JobSnapshot | null
  reindex: JobSnapshot | null
  embedding: { documents: number; chunks: number; vectors: number; embedded: boolean; dimensions?: number; chunkless: number; repairable: number; canRepair?: boolean }
  active: Array<{ documentId: string; title: string; stage: string; progress?: number }>
}

const warningColor = `color-mix(in srgb, ${C.warn} 55%, ${C.text})`

const bar = (value: number, color: string): JSX.Element => (
  <div style={{ height: 7, borderRadius: 4, background: C.surface2, overflow: 'hidden' }}>
    <div style={{ height: '100%', width: `${Math.max(0, Math.min(100, value))}%`, background: color, transition: 'width .3s ease' }} />
  </div>
)

const Line = ({ label, detail, value, color }: { label: string; detail: string; value?: number | null; color: string }): JSX.Element => (
  <div style={{ marginBottom: 8 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: C.muted, marginBottom: 3 }}>
      <span>{label}</span><span>{detail}</span>
    </div>
    {value === null ? <progress aria-label={label} style={{ width: '100%', height: 7 }} /> : value !== undefined && bar(value, color)}
  </div>
)

/** Each endpoint owns its request and timeout. A slow file-access check
 * must never delay the global control or invalidate its acknowledgement. */
function useSnapshot<T>(endpoint: string | null, clock: { current: number }) {
  const [sample, setSample] = useState<{ value: T; order: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const requestSequence = useRef(0)
  const retry = useRef<() => void>(() => {})
  useEffect(() => {
    setSample(null)
    setFailed(false)
    if (!endpoint) return
    let cancelled = false
    let inFlight = false
    let controller: AbortController | undefined
    const load = async (): Promise<void> => {
      if (cancelled || inFlight) return
      inFlight = true
      const sequence = ++requestSequence.current
      const order = ++clock.current
      const request = new AbortController()
      controller = request
      const timeout = window.setTimeout(() => request.abort(), 10_000)
      try {
        const response = await fetch(endpoint, { credentials: 'same-origin', signal: request.signal })
        const envelope = await response.json() as { ok: boolean; value?: T }
        if (cancelled || sequence !== requestSequence.current) return
        if (envelope.ok && envelope.value) {
          setSample({ value: envelope.value, order })
          setFailed(false)
        } else setFailed(true)
      } catch {
        if (!cancelled && sequence === requestSequence.current) setFailed(true)
      } finally {
        window.clearTimeout(timeout)
        if (controller === request) controller = undefined
        inFlight = false
      }
    }
    retry.current = () => { void load() }
    void load()
    const timer = setInterval(() => { void load() }, 2000)
    return () => { cancelled = true; controller?.abort(); clearInterval(timer) }
  }, [endpoint, clock])
  return {
    value: sample?.value, order: sample?.order ?? 0, failed,
    retry: () => retry.current(),
    invalidate: () => { requestSequence.current++ },
    acknowledge: (value: T) => {
      setSample({ value, order: ++clock.current })
      setFailed(false)
    },
  }
}

const emptyPipeline: PipelineSnapshot = {
  scanning: { total: 0, done: false }, import: null, reindex: null, active: [],
  embedding: { documents: 0, chunks: 0, vectors: 0, embedded: false, chunkless: 0, repairable: 0 },
}

/** Live scan -> import -> embed -> OCR pipeline bars for the selected base. */
export function BasePipelinePanel({ t, baseId, canManage = false, compact = false, onPauseChange, onReindexChange }: { t: Translate; baseId: string; onReindexChange?: () => void; compact?: boolean; canManage?: boolean; onPauseChange?: (paused: boolean) => void }): JSX.Element | null {
  const [rebuilding, setRebuilding] = useState(false)
  const [pausing, setPausing] = useState(false)
  const [processingError, setProcessingError] = useState<string | null>(null)
  // Order polls by dispatch, not completion. If the global endpoint fails,
  // a later base snapshot can still confirm that a transition has finished.
  const clock = useRef(0)
  const global = useSnapshot<ProcessingSnapshot>(canManage ? '/knowledge/processing' : null, clock)
  const base = useSnapshot<PipelineSnapshot>(baseId ? `/knowledge/pipeline?baseId=${encodeURIComponent(baseId)}` : null, clock)
  const fallback = global.failed && base.order > global.order && base.value?.processing
  const processing = canManage ? fallback || global.value || base.value?.processing : base.value?.processing
  const snapshot = { ...(base.value ?? emptyPipeline), processing }
  const paused = snapshot?.processing?.paused
  useEffect(() => {
    if (paused !== undefined) onPauseChange?.(paused)
  }, [paused, onPauseChange])

  const unmountRef = useRef<AbortController | null>(null)
  useEffect(() => {
    const controller = new AbortController()
    unmountRef.current = controller
    return () => {
      controller.abort()
      unmountRef.current = null
    }
  }, [])

  const lastJobs = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!base.value) return
    // The table stops polling while idle. A job started elsewhere can
    // appear and finish between two pipeline samples.
    const jobs = [base.value.import, base.value.reindex]
    // An ordinary upload or integrity repair can bypass both job queues.
    // Ignore progress ticks while the same set of documents is active.
    const key = JSON.stringify([baseId, base.value.publication, base.value.embedding.documents, base.value.embedding.chunks,
      base.value.active.map(item => item.documentId).sort(),
      jobs.map(job => job && [job.jobId ?? job.startedAt, job.done])])
    const previous = lastJobs.current
    lastJobs.current = key
    if (previous !== key && (previous !== undefined || base.value.active.length || jobs.some(job => job && !job.done))) onReindexChange?.()
  }, [baseId, base.value, onReindexChange])

  if (!processing && !base.value && !global.failed && !base.failed) return null
  const phase = snapshot.processing?.phase ?? (snapshot.processing?.paused ? 'released' : 'running')
  const transition = phase === 'draining' || phase === 'resuming'
  const counts = processing?.active
  const active = (counts && (counts.imports || counts.reindexes || counts.documents))
    || processing?.integrity?.running
    || processing?.embedding?.lanes?.some(lane => lane.pending > 0)
    || (!base.failed && (snapshot.recoveringDocuments || snapshot.active.length || [snapshot.import, snapshot.reindex].some(job => job && !job.done && !job.suspended)))
  const label = { running: t(active ? 'pipelineRunning' : 'pipelineEnabled'), draining: t('pipelineStopping'), stop_failed: t('pipelineStopFailed'), released: t('pipelinePaused'), resuming: t('pipelineResuming') }[phase]
  const action = phase === 'released' ? 'resume' : 'pause'
  const lanes = new Map<string, { workers: number; completed: number; pending: number; enabled: boolean; available: number; qualified: boolean; reasons: Set<string> }>()
  for (const lane of snapshot.processing?.embedding?.lanes ?? []) {
    const name = lane.backend === 'cuda' ? lane.device + ' CUDA' : lane.device
    const group = lanes.get(name) ?? { workers: 0, completed: 0, pending: 0, enabled: false, available: 0, qualified: false, reasons: new Set<string>() }
    group.workers++
    group.completed += lane.completed
    group.pending += lane.pending
    group.enabled ||= lane.enabled
    if (lane.enabled && !lane.paused) group.available++
    group.qualified ||= lane.qualified === true
    if (lane.reason) group.reasons.add(lane.reason)
    lanes.set(name, group)
  }
  const job = snapshot.import
  const { scanning } = snapshot
  const recovering = scanning.unit === 'items' && job !== null && !job.done
  const discovering = recovering && !snapshot.processing?.paused && !job.cancelled
  const count = (key: KnowledgeKey, n: number | string): string => t(key).replace('{n}', String(n))
  const walking = snapshot.active.some(item => item.stage === 'scanning')
  const scanningPct = discovering || walking ? null : scanning.done ? 100 : 0
  const startup = snapshot.recoveringDocuments && !job
  const importPct = discovering || (startup && !paused) ? null : !job || !job.total ? 0 : job.doneCount / job.total * 100
  const recoveryDetail = job?.cancelled ? t('pipelineCancelled') : snapshot.processing?.paused ? t('pipelinePausedDetail') : t('pipelineRecovering')
  const units = scanning.unit === 'items' ? (scanning.total === 1 ? 'pipelineItem' : 'pipelineItems')
    : scanning.unit === 'documents' ? (scanning.total === 1 ? 'pipelineDocument' : 'pipelineDocuments')
    : scanning.total === 1 ? 'pipelineFile' : 'pipelineFiles'
  const scanDetail = recovering ? (discovering ? t('pipelineDiscovering') : recoveryDetail)
    : walking ? t('directoryScanRunning') : count(units, scanning.total) + (job?.done && scanning.done ? ' · ' + t('pipelineDone') : '')
  const formatEta = (seconds: number | null): string => {
    if (snapshot.processing?.paused || seconds === null || !Number.isFinite(seconds) || seconds <= 0) return ''
    if (seconds < 90) return count('pipelineSeconds', Math.round(seconds))
    if (seconds < 5400) return count('pipelineMinutes', Math.round(seconds / 60))
    if (seconds < 172800) return count('pipelineHours', (seconds / 3600).toFixed(1))
    return count('pipelineDays', (seconds / 86400).toFixed(1))
  }
  const parsingActive = snapshot.active.filter(item => ['parsing', 'checking', 'normalizing', 'uploading', 'downloading'].includes(item.stage))
  const { chunks, vectors, repairable } = snapshot.embedding
  const embedPct = chunks > 0 ? Math.min(100, 100 * vectors / chunks) : 0
  const progressDetail = (entry: JobSnapshot): string => [
    `${entry.doneCount}/${entry.total} (${count('pipelineLeft', Math.max(0, entry.total - entry.doneCount))})`,
    entry.skipped && count('pipelineSkipped', entry.skipped),
    entry.failed && count('pipelineFailed', entry.failed),
    entry.authModeChanged ? t('pipelineModeChanged') : entry.suspended ? t('pipelineUntilLogin') : entry.partial && t('pipelinePartial'),
    entry.unprocessed && count('pipelineNotStarted', entry.unprocessed),
    entry.cancelCleanupPending ? t('pipelineCancelPending') : entry.cancelled && t('pipelineCancelled'),
    formatEta(entry.etaSeconds),
    entry.queuePosition !== null && entry.queuePosition > 1 && count('pipelineQueue', entry.queuePosition),
  ].filter(Boolean).join(' · ')
  // Extraction is stage-based. A directory job says nothing about an
  // individual upload, and readers need not receive that job at all.
  const parseDetail = paused ? t('pipelinePausedDetail')
    : parsingActive.length ? count('pipelineProcessing', parsingActive.length)
    : snapshot.active.some(item => item.stage === 'queued') ? t('pipelineWaiting')
    : t('pipelineIdle')
  const importDetail = startup ? t(paused ? 'pipelinePausedDetail' : 'pipelineRecoveringDocuments')
    : !job ? t('pipelineIdle') : recovering ? recoveryDetail : progressDetail(job)
  const parsePct = paused || !parsingActive.length ? undefined
    : parsingActive.some(item => item.progress === undefined || item.progress <= 0) ? null
    : parsingActive.reduce((sum, item) => sum + item.progress!, 0) / parsingActive.length
  const current = snapshot.active.find(item => item.stage !== 'scanning') ?? snapshot.active[0]
  const stages: Partial<Record<string, KnowledgeKey>> = { ...stageKeys, scanning: 'directoryScanRunning', embedding: 'statusProcessing' }
  const diagnostics = job?.errors.filter(item => item.file === '.') ?? []
  const failures = [...job?.errors.filter(item => item.file !== '.') ?? [], ...snapshot.reindex?.errors ?? []]
  const failureCount = (job?.failed ?? 0) + (snapshot.reindex?.failed ?? 0)

  const setProcessing = async (nextAction: 'pause' | 'resume'): Promise<void> => {
    setPausing(true)
    setProcessingError(null)
    const timeout = AbortSignal.timeout(30_000)
    const mountSignal = unmountRef.current?.signal
    const signal = mountSignal ? AbortSignal.any([mountSignal, timeout]) : timeout
    try {
      const response = await fetch(`/knowledge/processing/${nextAction}`, {
        signal,
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-dsh-knowledge-management': '1' },
      })
      let envelope: { ok?: boolean; value?: { paused?: boolean }; error?: { message?: string } } = {}
      try { envelope = await response.json() as typeof envelope } catch { /* non-JSON proxy error */ }
      if (mountSignal?.aborted) return
      if (!response.ok || !envelope.ok) {
        setProcessingError(envelope.error?.message ?? `${t(nextAction === 'pause' ? 'pipelinePauseError' : 'pipelineResumeError')} (HTTP ${response.status})`)
        return
      }
      // A poll begun before this action cannot overwrite the confirmed state.
      global.invalidate()
      base.invalidate()
      global.acknowledge({
        ...processing, phase: nextAction === 'pause' ? 'released' : 'running',
        paused: envelope.value?.paused ?? nextAction === 'pause', pausedAt: nextAction === 'pause' ? Date.now() : undefined,
      })
    } catch (error) {
      if (mountSignal?.aborted) return
      setProcessingError(timeout.aborted
        ? t('pipelineConfirmError')
        : error instanceof Error ? error.message : String(error))
      global.retry()
    } finally {
      if (!mountSignal?.aborted) setPausing(false)
    }
  }

  const rebuildMissingChunks = async (): Promise<void> => {
    setRebuilding(true)
    const timeout = AbortSignal.timeout(30_000)
    const mountSignal = unmountRef.current?.signal
    const signal = mountSignal ? AbortSignal.any([mountSignal, timeout]) : timeout
    try {
      setProcessingError(null)
      const response = await fetch(`/knowledge/bases/${encodeURIComponent(baseId)}/reindex`, {
        signal,
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
        body: JSON.stringify({ damagedOnly: true }),
      })
      if (mountSignal?.aborted) return
      if (!response.ok) {
        let result: { error?: { message?: string } } = {}
        try { result = await response.json() as typeof result } catch { /* non-JSON proxy error */ }
        throw new Error(result.error?.message ?? `${t('pipelineRebuildError')} (HTTP ${response.status})`)
      }
      onReindexChange?.()
    } catch (error) {
      if (mountSignal?.aborted) return
      setProcessingError(timeout.aborted
        ? t('pipelineRepairError')
        : error instanceof Error ? error.message : String(error))
      base.retry()
    } finally { if (!mountSignal?.aborted) setRebuilding(false) }
  }

  return (
    <div style={{ border: `1px solid ${C.border}`, borderRadius: 10, padding: '10px 12px', margin: '10px 0 12px', background: C.surface }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: C.text }}>{t('pipelineTitle')}</div>
        {snapshot.processing !== undefined && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span
              role="status"
              title={label}
              style={{
                display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 11, fontWeight: 600,
                color: snapshot.processing.paused ? '#92400e' : '#047857',
                background: snapshot.processing.paused ? '#fef3c7' : '#d1fae5',
                border: `1px solid ${snapshot.processing.paused ? '#f59e0b' : '#10b981'}`,
                borderRadius: 999, padding: '1px 8px',
              }}
            >
              <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: '50%', background: snapshot.processing.paused ? '#f59e0b' : '#10b981' }} />
              {label}
            </span>
            {canManage && (
              <button
                type="button"
                disabled={pausing || transition || !!processing?.exporting}
                onClick={() => { void setProcessing(action) }}
                style={{
                  padding: '2px 8px', fontSize: 11, fontWeight: 600, borderRadius: 6,
                  border: `1px solid ${C.border}`, background: C.surface2, color: C.text,
                  cursor: pausing ? 'default' : 'pointer',
                }}
              >
                {pausing || transition ? t('pipelineWorking') : phase === 'stop_failed' ? t('pipelineRetryStop') : phase === 'released' ? t('pipelineResume') : t('pipelinePause')}
              </button>
            )}
          </div>
        )}
      </div>
      {canManage && processing?.exporting && (
        <div role="status">{t('exportingBase')}… {processing.exporting.done} / {processing.exporting.total}</div>
      )}
      {canManage && global.failed && <div role="alert">
        {t('pipelineNoStatus')} <button onClick={global.retry}>{t('pipelineRetryStatus')}</button>
      </div>}
      {base.failed && <div role="alert">
        {t('pipelineNoProgress')} <button onClick={base.retry}>{t('pipelineRetryProgress')}</button>
      </div>}
      {snapshot.processing?.paused && (
        <div style={{ color: warningColor, marginBottom: 8, fontSize: 12 }}>
          {phase === 'stop_failed' ? t('pipelineBlocked')
            : phase === 'draining' ? t('pipelineDraining')
            : phase === 'resuming' ? t('pipelineRestarting')
            : t('pipelinePausedHint')}
          {' '}{t('pipelineReading')}
        </div>
      )}
      {canManage && snapshot.processing?.waitingForSignIn && (snapshot.processing.waitingForSignIn.jobs > 0 || snapshot.processing.waitingForSignIn.documents > 0) && (
        <div role="status" style={{ marginBottom: 8, fontSize: 12 }}>
          {t('pipelineSignIn')} · {count(snapshot.processing.waitingForSignIn.jobs === 1 ? 'pipelineJob' : 'pipelineJobs', snapshot.processing.waitingForSignIn.jobs)}
          {' · '}{count(snapshot.processing.waitingForSignIn.documents === 1 ? 'pipelineDocument' : 'pipelineDocuments', snapshot.processing.waitingForSignIn.documents)}
          {' · '}{t('pipelineSignInHint')}
        </div>
      )}
      {processingError !== null && (
        <div style={{ marginBottom: 8, fontSize: 11.5, color: `color-mix(in srgb, ${C.danger} 70%, ${C.text})` }}>{processingError}</div>
      )}
      {!compact && !snapshot.processing?.paused && lanes.size > 0 && (
        <div style={{ display: 'flex', gap: '4px 12px', flexWrap: 'wrap', fontSize: 11, color: C.text, marginBottom: 8 }}>
          {Array.from(lanes, ([name, lane]) => (
            <span key={name} title={[t('pipelineCompleted'), ...lane.reasons].join('\n')}>
              {name}{lane.workers > 1 ? ` ×${lane.workers}` : ''} · {lane.completed.toLocaleString()}
              {!lane.enabled ? ' · ' + t('pipelineUnavailable') : lane.available === 0 ? ' · ' + t('pipelineParked') : lane.pending ? ' · ' + t('pipelineActive') : lane.qualified ? ' · ' + t('pipelineReady') : ' · ' + t('pipelineWaiting')}
              {lane.available > 0 && lane.available < lane.workers && ' · ' + count('pipelineAvailable', lane.available)}
              {lane.available === 0 && lane.reasons.size > 0 && ` · ${[...lane.reasons][0]}`}
            </span>
          ))}
        </div>
      )}
      {!compact && base.value && !base.failed && <>
      <Line label={t('pipelineScan')} detail={scanDetail} value={scanningPct} color="#6366f1" />
      <Line label={scanning.unit === 'items' ? t('pipelineImportTree') : t('pipelineImport')} detail={importDetail} value={importPct} color="#2563eb" />
      {snapshot.reindex !== null && (!snapshot.reindex.done || snapshot.reindex.suspended || snapshot.reindex.partial || snapshot.reindex.failed > 0 || snapshot.reindex.cancelled) && (
        <Line
          label={t('pipelineReindex')}
          detail={progressDetail(snapshot.reindex)}
          value={snapshot.reindex.total === 0 ? 0 : snapshot.reindex.doneCount / snapshot.reindex.total * 100}
          color="#8b5cf6"
        />
      )}
      <Line label={t('pipelineParsing')} detail={parseDetail} value={parsePct} color="#f59e0b" />
      <Line label={t('pipelineEmbedding')} detail={t('pipelineVectors').replace('{vectors}', String(vectors)).replace('{chunks}', String(chunks))} value={embedPct} color="#10b981" />
      {current !== undefined && !snapshot.processing?.paused && (
        <div style={{ fontSize: 11.5, color: C.text, marginTop: 2 }}>
          {t('pipelineNow')} · <strong>{current.title}</strong> — {t(stages[current.stage] ?? 'stageIndexing')}{current.progress !== undefined && current.progress > 0 ? ` ${Math.round(current.progress)}%` : ''}
        </div>
      )}
      {diagnostics.map((item, index) => (
        <div key={index} style={{ marginTop: 8, fontSize: 12, color: warningColor }}>
          <strong>{t('pipelineScanWarning')}</strong> · {item.error}
        </div>
      ))}
      {job?.warnings?.map((warning, index) => <div key={index} role="status">{warning}</div>)}
      {snapshot.reindex?.warnings?.map((warning, index) => (
        <div key={index} style={{ marginTop: 8, fontSize: 12, color: warningColor }}>
          <strong>{t('pipelineReindexWarning')}</strong> · {warning}
        </div>
      ))}
      {failureCount > 0 && (
        <div style={{ marginTop: 8, fontSize: 11.5, color: `color-mix(in srgb, ${C.danger} 70%, ${C.text})` }}>
          <strong>{count(failureCount === 1 ? 'pipelineFailure' : 'pipelineFailures', failureCount)}</strong>{failureCount > 3 && ' · ' + t('pipelineFirstThree')}
          {failures.slice(0, 3).map((item, index) => (
            <div key={index} title={item.error} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {item.file}: {item.error}
            </div>
          ))}
        </div>
      )}
      {repairable > 0 && (
        <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 8, background: '#fef3c7', border: '1px solid #f59e0b', color: '#92400e', fontSize: 12 }}>
          <strong>{t('pipelineIncomplete')}</strong> · {count(repairable === 1 ? 'pipelineRepairOne' : 'pipelineRepairable', repairable)}
          {' '}
          {canManage && snapshot.embedding.canRepair === false && t('pipelineRequiresSync')}
          {canManage && snapshot.embedding.canRepair !== false && <button
            type="button"
            disabled={rebuilding || snapshot.processing?.paused === true}
            onClick={() => { void rebuildMissingChunks() }}
            style={{ marginLeft: 4, padding: '2px 8px', fontSize: 11.5, borderRadius: 6, border: '1px solid #b45309', background: '#fff7ed', color: '#7c2d12', cursor: rebuilding ? 'default' : 'pointer' }}
          >
            {rebuilding ? t('pipelineStarting') : t('pipelineRebuild')}
          </button>}
        </div>
      )}
      </>}
    </div>
  )
}
