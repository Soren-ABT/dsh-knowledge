import { useCallback, useEffect, useRef, useState } from 'react'
import { permanentRequestFailure, type KnowledgeApi, type DocumentSummary } from './api.js'
import { collectSubtreeIds } from './document-tree.js'

interface DocumentTaskOptions {
  api: KnowledgeApi
  selectedBaseId: string | null
  documents: DocumentSummary[]
  setDocuments: (update: (rows: DocumentSummary[]) => DocumentSummary[]) => void
  reloadDocuments: (kickPoll: boolean) => Promise<void>
  onOverlap: () => void
  run: (work: () => Promise<void>) => Promise<void>
  refreshAfterMutation: (baseId: string) => Promise<void>
}

function sameSet(a: Set<string>, b: Set<string>): boolean {
  if (a.size !== b.size) return false
  for (const value of a) if (!b.has(value)) return false
  return true
}

// Task ownership survives navigation. Poll only the visible library.
export function useDocumentTasks({
  api, selectedBaseId, documents, setDocuments, reloadDocuments, run, refreshAfterMutation, onOverlap,
}: DocumentTaskOptions) {
  // Small jobs can finish before the first poll. Mark rows on submission.
  const [optimisticProcessing, setOptimisticProcessing] = useState<Set<string>>(new Set())
  const [pollKick, setPollKick] = useState(0)
  const pendingDocumentTasks = useRef(new Map<string, string>())
  useEffect(() => {
    if (selectedBaseId === null) return
    let disposed = false
    let timer: number | undefined
    // A short upload may settle before the first poll. Include the rows
    // that triggered the poll so even an empty response refreshes them.
    let activeIdsBefore = new Set(documents.filter(doc => doc.baseId === selectedBaseId &&
      (doc.status === 'processing' || doc.indexingPhase)).map(doc => doc.id))
    const poll = async (): Promise<void> => {
      // A first status response can beat registration of the task.
      let anyActive = [...pendingDocumentTasks.current.values()].includes(selectedBaseId)
      try {
        const entries = (await api.getIndexingStatus()).filter(entry =>
          entry.baseId === selectedBaseId && (!entry.status || entry.status === 'running'))
        const byId = new Map(entries.map(entry => [entry.docId, entry]))
        const activeIds = new Set(byId.keys())
        anyActive ||= activeIds.size > 0
        const changed = !sameSet(activeIdsBefore, activeIds)
        if (!disposed) {
          setDocuments(current => current.map(doc => {
            const entry = byId.get(doc.id)
            return entry === undefined ? doc : { ...doc, indexingPhase: entry.phase, indexingProgress: entry.progress, processingProgress: entry.processingProgress }
          }))
        }
        if (!disposed && changed) await reloadDocuments(false)
        activeIdsBefore = activeIds
      } catch (error) {
        anyActive = !permanentRequestFailure(error) && (anyActive || activeIdsBefore.size > 0)
      }
      // Stop when idle. A new task or an active row restarts polling.
      if (!disposed && anyActive) {
        timer = window.setTimeout(() => { void poll() }, 800)
      }
    }
    void poll()
    return () => {
      disposed = true
      if (timer !== undefined) window.clearTimeout(timer)
    }
  }, [api, selectedBaseId, reloadDocuments, pollKick])

  // Manual requests are synchronous. Keep polling their library until
  // settlement, even if no worker has been admitted at the first check.
  const runDocumentTask = useCallback(async (baseId: string, roots: string[], work: () => Promise<void>, optimistic = false) => {
    const tasks = pendingDocumentTasks.current
    const ids = optimistic ? collectSubtreeIds(documents, roots) : new Set(roots)
    if ([...ids].some(id => tasks.has(id))) {
      onOverlap()
      return
    }
    for (const id of ids) tasks.set(id, baseId)
    // Only the owner can mark and clear the subtree.
    if (optimistic) setOptimisticProcessing(prev => new Set([...prev, ...ids]))
    setPollKick(kick => kick + 1)
    try {
      try {
        await run(work)
      } finally {
        await refreshAfterMutation(baseId)
      }
    } finally {
      for (const id of ids) tasks.delete(id)
      if (optimistic) setOptimisticProcessing(prev => {
        const next = new Set(prev)
        for (const id of ids) next.delete(id)
        return next
      })
      setPollKick(kick => kick + 1)
    }
  }, [run, refreshAfterMutation, onOverlap, documents])

  return { optimisticProcessing, setPollKick, runDocumentTask }
}
