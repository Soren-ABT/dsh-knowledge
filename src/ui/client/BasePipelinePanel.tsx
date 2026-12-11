import { useEffect, useRef, useState } from 'react'
import type { JSX } from 'react'

interface PipelineSnapshot {
  scanning: { total: number; done: boolean }
  import: null | { imported: number; skipped: number; doneCount: number; total: number; current: string; done: boolean; cancelled: boolean; startedAt: number; etaSeconds: number | null; queuePosition: number | null; errors: Array<{ file: string; error: string }> }
  reindex: null | { imported: number; total: number; current: string; done: boolean; cancelled: boolean; startedAt: number; etaSeconds: number | null; queuePosition: number | null }
  embedding: { documents: number; chunks: number; embedded: boolean; dimensions?: number; chunkless: number }
  active: Array<{ documentId: string; title: string; stage: string; progress: number }>
}

const bar = (value: number, color: string): JSX.Element => (
  <div style={{ height: 7, borderRadius: 4, background: 'rgba(0,0,0,.08)', overflow: 'hidden' }}>
    <div style={{ height: '100%', width: `${Math.max(0, Math.min(100, value))}%`, background: color, transition: 'width .3s ease' }} />
  </div>
)

const Line = ({ label, detail, value, color }: { label: string; detail: string; value: number; color: string }): JSX.Element => (
  <div style={{ marginBottom: 8 }}>
    <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11.5, color: '#4b5563', marginBottom: 3 }}>
      <span>{label}</span><span>{detail}</span>
    </div>
    {bar(value, color)}
  </div>
)

/** Live scan → import → embed → OCR pipeline bars for the selected base. */
export function BasePipelinePanel({ baseId }: { baseId: string }): JSX.Element | null {
  const [snapshot, setSnapshot] = useState<PipelineSnapshot | null>(null)
  const [failed, setFailed] = useState(false)
  const [rebuilding, setRebuilding] = useState(false)
  // A poll that started earlier can finish after a newer one; only the newest
  // response may publish. A request is never aborted by the interval: aborting
  // every tick kept a slow host from ever finishing a snapshot and made the
  // panel flicker/blank. Only unmount or a base change aborts, plus a 10-second
  // request timeout that frees the slot for the next tick. The previous request
  // stays in flight, so a tick that finds one simply skips.
  const requestSequence = useRef(0)

  useEffect(() => {
    let cancelled = false
    let inFlight = false
    let controller: AbortController | undefined
    const load = async (): Promise<void> => {
      if (cancelled || inFlight) return
      inFlight = true
      const sequence = ++requestSequence.current
      const request = new AbortController()
      controller = request
      const timeout = window.setTimeout(() => request.abort(), 10_000)
      try {
        const response = await fetch(`/knowledge/pipeline?baseId=${encodeURIComponent(baseId)}`, {
          credentials: 'same-origin',
          signal: request.signal,
        })
        const envelope = await response.json() as { ok: boolean; value?: PipelineSnapshot }
        if (cancelled || sequence !== requestSequence.current) return
        if (envelope.ok && envelope.value) { setSnapshot(envelope.value); setFailed(false) }
        else setFailed(true)
      } catch {
        // An abort from unmount/base change is expected; a timeout abort keeps
        // the last good snapshot and retries on the next tick. Only a real
        // request failure is surfaced.
        if (!cancelled && sequence === requestSequence.current && !request.signal.aborted) setFailed(true)
      } finally {
        window.clearTimeout(timeout)
        if (controller === request) controller = undefined
        inFlight = false
      }
    }
    void load()
    const timer = setInterval(() => { void load() }, 2000)
    return () => { cancelled = true; controller?.abort(); clearInterval(timer) }
  }, [baseId])

  if (failed || snapshot === null) return null
  const job = snapshot.import
  const scanningPct = job !== null ? 100 : (snapshot.scanning.total > 0 ? 100 : 0)
  const importPct = job === null ? (snapshot.scanning.total > 0 ? 100 : 0) : job.total === 0 ? 0 : job.doneCount / job.total * 100
  const queueSuffix = (position: number | null): string => position !== null && position > 1 ? ` · queue #${position}` : ''
  const formatEta = (seconds: number | null): string => {
    if (seconds === null || !Number.isFinite(seconds) || seconds <= 0) return ''
    if (seconds < 90) return ` · ~${Math.round(seconds)}s left`
    if (seconds < 5400) return ` · ~${Math.round(seconds / 60)}m left`
    if (seconds < 172800) return ` · ~${(seconds / 3600).toFixed(1)}h left`
    return ` · ~${(seconds / 86400).toFixed(1)}d left`
  }
  const embeddingActive = snapshot.active.filter(item => item.stage === 'embedding')
  const parsingActive = snapshot.active.filter(item => item.stage === 'parsing' || item.stage === 'checking' || item.stage === 'normalizing')
  const embedPct = snapshot.embedding.embedded && embeddingActive.length === 0 ? 100
    : embeddingActive.length > 0 ? embeddingActive.reduce((sum, item) => sum + item.progress, 0) / embeddingActive.length : 0
  const parsePct = parsingActive.length > 0 ? parsingActive.reduce((sum, item) => sum + (item.progress || 0), 0) / parsingActive.length : (job?.done ? 100 : 0)
  const current = snapshot.active[0] ?? null
  const failures = job?.errors ?? []

  const rebuildMissingChunks = async (): Promise<void> => {
    setRebuilding(true)
    try {
      await fetch(`/knowledge/bases/${encodeURIComponent(baseId)}/reindex`, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
        body: JSON.stringify({ damagedOnly: true }),
      })
    } finally { setRebuilding(false) }
  }

  return (
    <div style={{ border: '1px solid #e5e7eb', borderRadius: 10, padding: '10px 12px', margin: '10px 0 12px', background: '#fbfcfe' }}>
      <div style={{ fontSize: 12, fontWeight: 600, color: '#111827', marginBottom: 8 }}>Pipeline</div>
      <Line label="Scanning folders" detail={`${snapshot.scanning.total} files${job?.done ? ' · done' : ''}`} value={scanningPct} color="#6366f1" />
      <Line label="Importing documents" detail={job === null ? 'idle' : `${job.doneCount}/${job.total} (${job.total - job.doneCount} left)${formatEta(job.etaSeconds)}${queueSuffix(job.queuePosition)}`} value={importPct} color="#2563eb" />
      {snapshot.reindex !== null && !snapshot.reindex.done && (
        <Line
          label="Rebuilding index"
          detail={`${snapshot.reindex.imported}/${snapshot.reindex.total} (${Math.max(0, snapshot.reindex.total - snapshot.reindex.imported)} left)${formatEta(snapshot.reindex.etaSeconds)}${queueSuffix(snapshot.reindex.queuePosition)}`}
          value={snapshot.reindex.total === 0 ? 0 : snapshot.reindex.imported / snapshot.reindex.total * 100}
          color="#8b5cf6"
        />
      )}
      <Line label="Extracting / OCR pages" detail={parsingActive.length > 0 ? `${parsingActive.length} active` : (job?.done ? 'idle' : 'waiting')} value={parsePct} color="#f59e0b" />
      <Line label="Vectorizing chunks" detail={`${snapshot.embedding.chunks} chunks${snapshot.embedding.embedded ? ' · embedded' : ''}`} value={embedPct} color="#10b981" />
      {current !== null && (
        <div style={{ fontSize: 11.5, color: '#374151', marginTop: 2 }}>
          Now: <strong>{current.title}</strong> — {current.stage}{current.progress > 0 ? ` ${Math.round(current.progress)}%` : ''}
        </div>
      )}
      {failures.length > 0 && (
        <div style={{ marginTop: 8, fontSize: 11.5, color: '#b91c1c' }}>
          <strong>{failures.length} failure{failures.length === 1 ? '' : 's'}</strong> — retried on the next sync
          {failures.slice(0, 3).map(item => (
            <div key={item.file} title={item.error} style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {item.file}: {item.error}
            </div>
          ))}
        </div>
      )}
      {snapshot.embedding.chunkless > 0 && (
        <div style={{ marginTop: 10, padding: '8px 10px', borderRadius: 8, background: '#fef3c7', border: '1px solid #f59e0b', color: '#92400e', fontSize: 12 }}>
          <strong>Index incomplete:</strong> {snapshot.embedding.chunkless} document(s) have no chunks.
          {' '}
          <button
            type="button"
            disabled={rebuilding}
            onClick={() => { void rebuildMissingChunks() }}
            style={{ marginLeft: 4, padding: '2px 8px', fontSize: 11.5, borderRadius: 6, border: '1px solid #b45309', background: '#fff7ed', color: '#7c2d12', cursor: rebuilding ? 'default' : 'pointer' }}
          >
            {rebuilding ? 'Starting…' : 'Rebuild missing chunks'}
          </button>
        </div>
      )}
    </div>
  )
}
