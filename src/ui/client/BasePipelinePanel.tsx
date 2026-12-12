import { checkSession } from './session-events.js'
import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'

interface ProcessingSnapshot {
  paused: boolean
  phase?: 'running' | 'draining' | 'stop_failed' | 'released' | 'resuming'
  pausedAt?: number
  waitingForSignIn?: { jobs: number; documents: number }
  active?: { imports: number; reindexes: number; documents: number }
  embedding?: {
    configured: string
    workers: boolean
    lanes?: Array<{ device: string; backend: string; enabled: boolean; completed: number; pending: number; paused: boolean; qualified?: boolean; reason?: string }>
  }
}

interface JobSnapshot {
  jobId?: string
  partial?: boolean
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
  processing?: ProcessingSnapshot
  scanning: { total: number; done: boolean; unit?: 'files' | 'items' | 'documents' }
  import: JobSnapshot | null
  reindex: JobSnapshot | null
  embedding: { documents: number; chunks: number; vectors: number; embedded: boolean; dimensions?: number; chunkless: number; repairable: number; canRepair?: boolean }
  active: Array<{ documentId: string; title: string; stage: string; progress: number }>
}

const bar = (value: number, color: string): JSX.Element => (
  <div style={{ height: 7, borderRadius: 4, background: 'rgba(0,0,0,.08)', overflow: 'hidden' }}>
    <div style={{ height: '100%', width: `${Math.max(0, Math.min(100, value))}%`, background: color, transition: 'width .3s ease' }} />
  </div>
)

const Line = ({ label, detail, value, color }: { label: string; detail: string; value: number | null; color: string }): JSX.Element => (
  <div style={{ marginBottom: 8 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: '#4b5563', marginBottom: 3 }}>
      <span>{label}</span><span>{detail}</span>
    </div>
    {value === null ? <progress aria-label={label} style={{ width: '100%', height: 7 }} /> : bar(value, color)}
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
        checkSession(response)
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

/** Live scan → import → embed → OCR pipeline bars for the selected base. */
export function BasePipelinePanel({ baseId, canManage = false, compact = false, onPauseChange, onReindexChange }: { baseId: string; onReindexChange?: () => void; compact?: boolean; canManage?: boolean; onPauseChange?: (paused: boolean) => void }): JSX.Element | null {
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

  const lastReindex = useRef<string | undefined>(undefined)
  useEffect(() => {
    if (!base.value) return
    const job = base.value.reindex
    const key = job ? `${job.jobId ?? job.startedAt}:${job.done}` : ''
    const previous = lastReindex.current
    lastReindex.current = key
    if (previous !== key && (previous !== undefined || (job && !job.done))) onReindexChange?.()
  }, [base.value, onReindexChange])

  if (!processing && !base.value && !global.failed && !base.failed) return null
  const phase = snapshot.processing?.phase ?? (snapshot.processing?.paused ? 'released' : 'running')
  const transition = phase === 'draining' || phase === 'resuming'
  const label = { running: 'Running', draining: 'Stopping…', stop_failed: 'Stop failed', released: 'Paused', resuming: 'Resuming…' }[phase]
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
  const scanningPct = discovering ? null : scanning.done ? 100 : 0
  const importPct = discovering ? null : job === null ? scanningPct : job.total === 0 ? 0 : job.doneCount / job.total * 100
  const recoveryDetail = job?.cancelled ? 'cancelled' : snapshot.processing?.paused ? 'paused' : 'Recovering folder import'
  const scanDetail = recovering ? (discovering ? 'Discovering files and folders' : recoveryDetail)
    : `${scanning.total} ${scanning.unit ?? 'files'}${job?.done && scanning.done ? ' · done' : ''}`
  const queueSuffix = (position: number | null): string => position !== null && position > 1 ? ` · queue #${position}` : ''
  const formatEta = (seconds: number | null): string => {
    if (snapshot.processing?.paused || seconds === null || !Number.isFinite(seconds) || seconds <= 0) return ''
    if (seconds < 90) return ` · ~${Math.round(seconds)}s left`
    if (seconds < 5400) return ` · ~${Math.round(seconds / 60)}m left`
    if (seconds < 172800) return ` · ~${(seconds / 3600).toFixed(1)}h left`
    return ` · ~${(seconds / 86400).toFixed(1)}d left`
  }
  const parsingActive = snapshot.active.filter(item => ['parsing', 'checking', 'normalizing', 'uploading', 'downloading'].includes(item.stage))
  const { chunks, vectors, repairable } = snapshot.embedding
  const embedPct = chunks > 0 ? Math.min(100, 100 * vectors / chunks) : 0
  const progressDetail = (entry: JobSnapshot): string =>
    `${entry.doneCount}/${entry.total} (${Math.max(0, entry.total - entry.doneCount)} left)`
    + (entry.skipped ? ` · ${entry.skipped} skipped` : '')
    + (entry.failed ? ` · ${entry.failed} failed` : '')
    + (entry.authModeChanged ? ' · suspended after sign-in mode change' : entry.suspended ? ' · suspended until sign-in' : entry.partial ? ' · partial' : '') + (entry.unprocessed ? ` · ${entry.unprocessed} not started` : '')
    + (entry.cancelled ? ' · cancelled' : '') + formatEta(entry.etaSeconds) + queueSuffix(entry.queuePosition)
  const parsePct = parsingActive.length > 0 ? parsingActive.reduce((sum, item) => sum + (item.progress || 0), 0) / parsingActive.length : (job?.done ? 100 : 0)
  const current = snapshot.active[0] ?? null
  const diagnostics = job?.errors.filter(item => item.file === '.') ?? []
  const failures = [...job?.errors.filter(item => item.file !== '.') ?? [], ...snapshot.reindex?.errors ?? []]
  const failureCount = (job?.failed ?? 0) + (snapshot.reindex?.failed ?? 0)

  const setProcessing = async (action: 'pause' | 'resume'): Promise<void> => {
    setPausing(true)
    setProcessingError(null)
    const signal = AbortSignal.timeout(30_000)
    try {
      const response = await fetch(`/knowledge/processing/${action}`, {
        signal,
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'x-dsh-knowledge-management': '1' },
      })
      checkSession(response)
      const envelope = await response.json() as { ok: boolean; value?: { paused?: boolean }; error?: { message?: string } }
      if (!response.ok || !envelope.ok) {
        setProcessingError(envelope.error?.message ?? `Could not ${action} processing (HTTP ${response.status})`)
        return
      }
      // A poll begun before this action cannot overwrite the confirmed state.
      global.invalidate()
      base.invalidate()
      global.acknowledge({
        ...processing, phase: action === 'pause' ? 'released' : 'running',
        paused: envelope.value?.paused ?? action === 'pause', pausedAt: action === 'pause' ? Date.now() : undefined,
      })
    } catch (error) {
      setProcessingError(signal.aborted
        ? 'No reply to the processing request. Check the current status before retrying.'
        : error instanceof Error ? error.message : String(error))
      global.retry()
    } finally {
      setPausing(false)
    }
  }

  const rebuildMissingChunks = async (): Promise<void> => {
    setRebuilding(true)
    const signal = AbortSignal.timeout(30_000)
    try {
      setProcessingError(null)
      const response = await fetch(`/knowledge/bases/${encodeURIComponent(baseId)}/reindex`, {
        signal,
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
        body: JSON.stringify({ damagedOnly: true }),
      })
      checkSession(response)
      if (!response.ok) {
        const result = await response.json() as { error?: { message?: string } }
        throw new Error(result.error?.message ?? `Could not rebuild index (HTTP ${response.status})`)
      }
      onReindexChange?.()
    } catch (error) {
      setProcessingError(signal.aborted
        ? 'No repair confirmation. Check base progress before retrying.'
        : error instanceof Error ? error.message : String(error))
      base.retry()
    } finally { setRebuilding(false) }
  }

  return (
    <div style={{ border: '1px solid #e5e7eb', borderRadius: 10, padding: '10px 12px', margin: '10px 0 12px', background: '#fbfcfe' }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8 }}>
        <div style={{ fontSize: 12, fontWeight: 600, color: '#111827' }}>Pipeline</div>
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
                disabled={pausing || transition}
                onClick={() => { void setProcessing(action) }}
                style={{
                  padding: '2px 8px', fontSize: 11, fontWeight: 600, borderRadius: 6,
                  border: '1px solid #d1d5db', background: '#fff', color: '#374151',
                  cursor: pausing ? 'default' : 'pointer',
                }}
              >
                {pausing || transition ? 'Working…' : phase === 'stop_failed' ? 'Retry stop' : phase === 'released' ? 'Resume all' : 'Pause all'}
              </button>
            )}
          </div>
        )}
      </div>
      {canManage && global.failed && <div role="alert">
        Processing status unavailable. The last known state may be out of date. <button onClick={global.retry}>Retry status</button>
      </div>}
      {base.failed && <div role="alert">
        Base progress unavailable. <button onClick={base.retry}>Retry progress</button>
      </div>}
      {snapshot.processing?.paused && (
        <div style={{ color: '#92400e', marginBottom: 8, fontSize: 12 }}>
          {phase === 'stop_failed' ? 'New work is blocked. Some workers may still be running.'
            : phase === 'draining' ? 'Waiting for writes and workers to finish across all bases.'
            : phase === 'resuming' ? 'Restarting workers before admitting new work.'
            : 'Processing is paused across all bases. Imports, OCR, embedding and reindexing will continue when resumed.'}
          {' '}Reading and lexical search are available.
        </div>
      )}
      {canManage && snapshot.processing?.waitingForSignIn && (snapshot.processing.waitingForSignIn.jobs > 0 || snapshot.processing.waitingForSignIn.documents > 0) && (
        <div role="status" style={{ marginBottom: 8, fontSize: 12 }}>
          Waiting for sign-in across all bases · {snapshot.processing.waitingForSignIn.jobs} jobs · {snapshot.processing.waitingForSignIn.documents} documents.
          Sign in with the original account to resume. If work remains pending, check its permissions and access to the source.
        </div>
      )}
      {processingError !== null && (
        <div style={{ marginBottom: 8, fontSize: 11.5, color: '#b91c1c' }}>{processingError}</div>
      )}
      {!compact && !snapshot.processing?.paused && lanes.size > 0 && (
        <div style={{ display: 'flex', gap: '4px 12px', flexWrap: 'wrap', fontSize: 11, color: '#374151', marginBottom: 8 }}>
          {Array.from(lanes, ([name, lane]) => (
            <span key={name} title={['Embedding texts completed since worker startup', ...lane.reasons].join('\n')}>
              {name}{lane.workers > 1 ? ` ×${lane.workers}` : ''} · {lane.completed.toLocaleString()}
              {!lane.enabled ? ' · unavailable' : lane.available === 0 ? ' · parked' : lane.pending ? ' · active' : lane.qualified ? ' · ready' : ' · waiting'}
              {lane.available > 0 && lane.available < lane.workers && ` · ${lane.available} available`}
              {lane.available === 0 && lane.reasons.size > 0 && ` · ${[...lane.reasons][0]}`}
            </span>
          ))}
        </div>
      )}
      {!compact && base.value && !base.failed && <>
      <Line label="Scanning folders" detail={scanDetail} value={scanningPct} color="#6366f1" />
      <Line label={scanning.unit === 'items' ? 'Importing files and folders' : 'Importing documents'} detail={job === null ? 'idle' : recovering ? recoveryDetail : progressDetail(job)} value={importPct} color="#2563eb" />
      {snapshot.reindex !== null && (!snapshot.reindex.done || snapshot.reindex.suspended || snapshot.reindex.partial || snapshot.reindex.failed > 0 || snapshot.reindex.cancelled) && (
        <Line
          label="Rebuilding index"
          detail={progressDetail(snapshot.reindex)}
          value={snapshot.reindex.total === 0 ? 0 : snapshot.reindex.doneCount / snapshot.reindex.total * 100}
          color="#8b5cf6"
        />
      )}
      <Line label="Extracting / OCR pages" detail={snapshot.processing?.paused ? 'paused' : parsingActive.length > 0 ? `${parsingActive.length} active` : (job?.done ? 'idle' : 'waiting')} value={parsePct} color="#f59e0b" />
      <Line label="Vectorizing chunks" detail={`${vectors}/${chunks} indexed chunks with vectors`} value={embedPct} color="#10b981" />
      {current !== null && !snapshot.processing?.paused && (
        <div style={{ fontSize: 11.5, color: '#374151', marginTop: 2 }}>
          Now: <strong>{current.title}</strong> — {current.stage}{current.progress > 0 ? ` ${Math.round(current.progress)}%` : ''}
        </div>
      )}
      {diagnostics.map((item, index) => (
        <div key={index} style={{ marginTop: 8, fontSize: 12, color: '#92400e' }}>
          <strong>Scan warning</strong> · {item.error}
        </div>
      ))}
      {job?.warnings?.map((warning, index) => <div key={index} role="status">{warning}</div>)}
      {snapshot.reindex?.warnings?.map((warning, index) => (
        <div key={index} style={{ marginTop: 8, fontSize: 12, color: '#92400e' }}>
          <strong>Reindex warning</strong> · {warning}
        </div>
      ))}
      {failureCount > 0 && (
        <div style={{ marginTop: 8, fontSize: 11.5, color: '#b91c1c' }}>
          <strong>{failureCount} failure{failureCount === 1 ? '' : 's'}</strong>{failureCount > 3 && ' · showing the first 3'}
          {failures.slice(0, 3).map((item, index) => (
            <div key={index} title={item.error} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {item.file}: {item.error}
            </div>
          ))}
        </div>
      )}
      {repairable > 0 && (
        <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 8, background: '#fef3c7', border: '1px solid #f59e0b', color: '#92400e', fontSize: 12 }}>
          <strong>Index incomplete</strong> · {repairable} document{repairable === 1 ? '' : 's'} can be rebuilt.
          {' '}
          {canManage && snapshot.embedding.canRepair === false && 'A live source requires sync permission to rebuild.'}
          {canManage && snapshot.embedding.canRepair !== false && <button
            type="button"
            disabled={rebuilding || snapshot.processing?.paused === true}
            onClick={() => { void rebuildMissingChunks() }}
            style={{ marginLeft: 4, padding: '2px 8px', fontSize: 11.5, borderRadius: 6, border: '1px solid #b45309', background: '#fff7ed', color: '#7c2d12', cursor: rebuilding ? 'default' : 'pointer' }}
          >
            {rebuilding ? 'Starting…' : 'Rebuild missing chunks'}
          </button>}
        </div>
      )}
      </>}
    </div>
  )
}
