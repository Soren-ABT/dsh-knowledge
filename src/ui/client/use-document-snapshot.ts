import { useCallback, useEffect, useRef, useState } from 'react'
import type { BaseStats, DirectoryScanProgress, DocumentSummary, KnowledgeApi } from './api.js'
import { startVisiblePoll } from './visible-poll.js'

export type LiveProgress = Awaited<ReturnType<KnowledgeApi['getIndexingStatus']>>[number]

/** Rebuild only on a new inventory, never on typing, selecting or progress ticks. */
export function indexDocuments(documents: readonly DocumentSummary[]) {
  const byId = new Map<string, DocumentSummary>()
  const children = new Map<string | null, DocumentSummary[]>()
  const active = new Set<string>()
  const failed = new Set<string>()
  const scans: DirectoryScanProgress[] = []
  let scheduled = false
  for (const doc of documents) {
    byId.set(doc.id, doc)
    const parent = doc.parentDirectoryId ?? null
    const rows = children.get(parent)
    if (rows) rows.push(doc)
    else children.set(parent, [doc])
    if (doc.status === 'processing' || doc.indexingPhase !== undefined) active.add(doc.id)
    if (doc.status === 'failed') failed.add(doc.id)
    if (doc.directoryScan) scans.push(doc.directoryScan)
    if ((doc.syncIntervalMinutes ?? 0) > 0) scheduled = true
  }
  const importing = new Set<string>()
  for (const id of active) {
    let parent = byId.get(id)?.parentDirectoryId
    while (parent !== undefined && !importing.has(parent)) {
      importing.add(parent)
      parent = byId.get(parent)?.parentDirectoryId
    }
  }
  return { byId, children, active, failed, importing, scheduled, scans }
}

export function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

const emptyIndex = indexDocuments([])
const emptyProgress = new Map<string, LiveProgress>()
type LoadReason = 'open' | 'action' | 'poll' | 'schedule'

export function useDocumentSnapshot(
  api: KnowledgeApi,
  baseId: string | null,
  currentBase: { current: string | null },
  refreshSummaries: (signal: AbortSignal) => Promise<void>,
  watchScan: (scan: DirectoryScanProgress) => void,
) {
  const [documentIndex, setDocumentIndex] = useState(emptyIndex)
  const [stats, setStats] = useState<BaseStats | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [progress, setProgress] = useState(emptyProgress)
  const [pollKick, setPollKick] = useState(0)
  const pending = useRef<AbortController | null>(null)
  const observed = useRef({ active: emptyIndex.active, failed: emptyIndex.failed })

  useEffect(() => () => { pending.current?.abort() }, [])

  const resetSnapshot = useCallback((): void => {
    pending.current?.abort()
    pending.current = null
    setDocumentIndex(emptyIndex)
    setStats(null)
    setListError(null)
    setProgress(emptyProgress)
  }, [])

  const load = useCallback(async (id: string, reason: LoadReason, parent?: AbortSignal): Promise<boolean> => {
    if (id !== currentBase.current || parent?.aborted) return false
    // User actions supersede background work. A timer never replaces an
    // interactive refresh (or a newer refresh for the same base).
    if (pending.current && (reason === 'poll' || reason === 'schedule')) return false
    pending.current?.abort()
    const request = new AbortController()
    pending.current = request
    const { signal } = request
    const abort = (): void => request.abort()
    parent?.addEventListener('abort', abort, { once: true })
    try {
      const [docs, nextStats] = await Promise.all([api.listDocuments(id, signal), api.stats(id, signal)])
      if (signal.aborted || currentBase.current !== id) return false
      const index = indexDocuments(docs)
      observed.current = { active: index.active, failed: index.failed }
      setDocumentIndex(index)
      setStats(nextStats)
      setListError(null)
      setProgress(emptyProgress)
      for (const scan of index.scans) watchScan(scan)
      if (reason !== 'open') await refreshSummaries(signal)
      if (!signal.aborted && reason !== 'poll' && index.active.size > 0) setPollKick(kick => kick + 1)
      return !signal.aborted
    } catch (error) {
      if (signal.aborted) return false
      request.abort()
      if (reason !== 'open') throw error
      setListError(error instanceof Error ? error.message : String(error))
      return false
    } finally {
      parent?.removeEventListener('abort', abort)
      if (pending.current === request) pending.current = null
    }
  }, [api, currentBase, watchScan, refreshSummaries])

  const loadBase = useCallback(async (id: string): Promise<void> => {
    resetSnapshot()
    await load(id, 'open')
  }, [load, resetSnapshot])

  const reloadDocuments = useCallback(async (): Promise<void> => {
    if (baseId !== null) await load(baseId, 'action')
  }, [baseId, load])

  const ready = stats !== null
  useEffect(() => {
    if (baseId === null || !ready) return
    let failures = 0
    return startVisiblePoll(async signal => {
      // A job can finish between the list response and this first status read.
      const previous = observed.current
      try {
        const entries = await api.getIndexingStatus(signal)
        if (signal.aborted || currentBase.current !== baseId) return null
        if (previous !== observed.current) return 800
        const failed = new Set<string>()
        const byId = new Map<string, LiveProgress>()
        for (const entry of entries) {
          if (entry.baseId !== baseId) continue
          if (entry.status === 'failed') failed.add(entry.docId)
          else byId.set(entry.docId, entry)
        }
        const active = new Set(byId.keys())
        if (!sameSet(previous.active, active) || !sameSet(previous.failed, failed)) {
          if (!await load(baseId, 'poll', signal)) return 800
          if (signal.aborted || currentBase.current !== baseId) return null
          observed.current = { active, failed }
        }
        // No O(total documents) copy for an incremental progress update.
        setProgress(current => {
          if (!byId.size) return emptyProgress
          let changed = current.size !== byId.size
          for (const [id, entry] of byId) {
            const prior = current.get(id)
            if (prior && prior.phase === entry.phase && prior.progress === entry.progress &&
              JSON.stringify(prior.processingProgress) === JSON.stringify(entry.processingProgress)) byId.set(id, prior)
            else changed = true
          }
          return changed ? byId : current
        })
        failures = 0
        return active.size > 0 ? 800 : null
      } catch {
        return ++failures <= 3 ? 800 : null
      }
    })
  }, [api, baseId, currentBase, ready, pollKick, load])

  useEffect(() => {
    if (!documentIndex.scheduled || baseId === null) return
    return startVisiblePoll(async signal => {
      try { await load(baseId, 'schedule', signal) } catch { /* retry at next scheduled interval */ }
      return 15_000
    }, 15_000)
  }, [documentIndex.scheduled, baseId, load])

  return { documentIndex, stats, listError, progress, resetSnapshot, loadBase, reloadDocuments, setPollKick }
}
