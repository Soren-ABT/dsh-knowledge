import { useCallback, useEffect, useRef, useState } from 'react'
import type { BaseStats, DirectoryPage, DirectoryRequest, DirectoryScanProgress, DocumentSummary, KnowledgeApi } from './api.js'
import { PAGE_SIZE } from './PageControls.js'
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
type LoadReason = 'open' | 'action' | 'poll' | 'schedule' | 'page'
const rootPage: DirectoryRequest = { page: 0, size: PAGE_SIZE, query: '' }

function indexPage(result: DirectoryPage, previous: ReadonlyMap<string, DocumentSummary>) {
  // Narrowing a filter often leaves the first page unchanged. Keep memoized
  // rows stable, while replacing a row on any new or removed field.
  const index = indexDocuments(result.documents.map(doc => {
    const prior = previous.get(doc.id)
    if (!prior || prior.baseId !== doc.baseId) return doc
    const keys = Object.keys(doc) as (keyof DocumentSummary)[]
    return keys.length === Object.keys(prior).length && keys.every(key => prior[key] === doc[key]) ? prior : doc
  }))
  // Ancillary summaries supply parent/source actions only. Including them
  // in children would leak unfiltered rows into selection and pagination.
  for (const doc of result.context) index.byId.set(doc.id, doc)
  return { ...index, active: new Set(result.active), failed: new Set(result.failed),
    importing: new Set(result.importing), scans: result.scans, scheduled: result.scheduled }
}

export function useDocumentSnapshot(
  api: KnowledgeApi,
  baseId: string | null,
  currentBase: { current: string | null },
  refreshSummaries: (signal: AbortSignal) => Promise<void>,
  watchScan: (scan: DirectoryScanProgress) => void,
  canSync = true,
) {
  const [documentIndex, setDocumentIndex] = useState(emptyIndex)
  const [stats, setStats] = useState<BaseStats | null>(null)
  const [listError, setListError] = useState<string | null>(null)
  const [progress, setProgress] = useState(emptyProgress)
  const [pollKick, setPollKick] = useState(0)
  const pending = useRef<AbortController | null>(null)
  const requested = useRef(rootPage)
  const previousRows = useRef(emptyIndex.byId)
  const [remote, setRemote] = useState<{ count: number; total: number; page: number; query: string } | null>(null)
  const [changingPage, setChangingPage] = useState(false)
  const observed = useRef({ active: emptyIndex.active, failed: emptyIndex.failed })
  const validator = useRef<{ baseId: string; etag: string } | null>(null)

  useEffect(() => () => { pending.current?.abort() }, [])

  const resetSnapshot = useCallback((): void => {
    pending.current?.abort()
    pending.current = null
    requested.current = rootPage
    previousRows.current = emptyIndex.byId
    setRemote(null)
    setChangingPage(false)
    validator.current = null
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
      const previous = validator.current?.baseId === id ? validator.current.etag : undefined
      const view = requested.current
      const listing = async () => {
        const slice = await api.documentPage?.(id, view, signal)
        if (slice || signal.aborted) return { slice, documents: undefined, etag: undefined }
        const full = api.listDocumentSnapshot
          ? await api.listDocumentSnapshot(id, signal, previous)
          : { documents: await api.listDocuments(id, signal), etag: undefined }
        return { ...full, slice: undefined }
      }
      const [{ documents, etag, slice }, nextStats] = await Promise.all([
        listing(), reason === 'page' ? undefined : api.stats(id, signal),
      ])
      if (signal.aborted || currentBase.current !== id) return false
      // Commit the validator with the index only after both requests have
      // succeeded. Failed or superseded loads must not advance it.
      const index = slice ? indexPage(slice, previousRows.current) : documents === undefined ? undefined : indexDocuments(documents)
      previousRows.current = slice && index ? index.byId : emptyIndex.byId
      if (slice) requested.current = { ...view, page: slice.page }
      setRemote(slice ? { page: slice.page, count: slice.count, total: slice.total, query: view.query } : null)
      setChangingPage(false)
      const startPolling = index && index.active.size > 0 && (reason !== 'page' || observed.current.active.size === 0)
      if (index) {
        validator.current = etag ? { baseId: id, etag } : null
        observed.current = { active: index.active, failed: index.failed }
        setDocumentIndex(index)
        setProgress(emptyProgress)
        for (const scan of index.scans) watchScan(scan)
      }
      if (nextStats) setStats(nextStats)
      setListError(null)
      if (reason !== 'open' && reason !== 'page') await refreshSummaries(signal)
      if (!signal.aborted && reason !== 'poll' && startPolling) setPollKick(kick => kick + 1)
      return !signal.aborted
    } catch (error) {
      if (signal.aborted) return false
      request.abort()
      setChangingPage(false)
      if (reason !== 'open' && reason !== 'page') throw error
      setDocumentIndex(emptyIndex)
      setRemote(current => current && reason === 'page' ? { ...current, page: 0, count: 0 } : null)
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

  const paged = remote !== null
  const navigate = useCallback((parent: string | null, query: string, page: number): void => {
    if (!paged || !baseId || baseId !== currentBase.current) return
    const view = requested.current
    if (view.parent === (parent ?? undefined) && view.query === query && view.page === page) return
    requested.current = { parent: parent ?? undefined, query, page, size: PAGE_SIZE }
    setChangingPage(true)
    void load(baseId, 'page')
  }, [baseId, currentBase, load, paged])

  const reloadDocuments = useCallback(async (): Promise<void> => {
    if (baseId !== null) await load(baseId, 'action')
  }, [baseId, load])

  const ready = stats !== null
  useEffect(() => {
    if (baseId === null || !ready || !canSync) return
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
  }, [api, baseId, currentBase, ready, canSync, pollKick, load])

  useEffect(() => {
    if (!documentIndex.scheduled || baseId === null) return
    return startVisiblePoll(async signal => {
      try { await load(baseId, 'schedule', signal) } catch { /* retry at next scheduled interval */ }
      return 15_000
    }, 15_000)
  }, [documentIndex.scheduled, baseId, load])

  return { documentIndex, stats, listError, progress, resetSnapshot, loadBase, reloadDocuments, setPollKick,
    remote, navigate, changingPage }
}
