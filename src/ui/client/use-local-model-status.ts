import { useEffect, useState } from 'react'
import type { KnowledgeApi, LocalModelStatus, LocalModelSummary } from './api.js'
import { startVisiblePoll } from './visible-poll.js'

interface Subscription {
  listeners: Set<(status: LocalModelStatus) => void>
  status?: LocalModelStatus
  stop: () => void
}

// Settings often overlays the base using the same model. One poll supplies
// both views, and the last subscriber releases the timer and model state.
const subscriptions = new WeakMap<KnowledgeApi, Map<string, Subscription>>()

export function isVerifiedLocalModel(model: LocalModelSummary): boolean {
  return model.status === 'ready' && model.health === 'healthy'
}

/** Share the selection rule between base settings and rebuilds. Static Hub
 * recommendations are not evidence that a model is locally executable. */
export function useReadyLocalModels(api: KnowledgeApi, enabled = true) {
  const [models, setModels] = useState<LocalModelSummary[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [generation, setGeneration] = useState(0)
  useEffect(() => {
    setModels(null)
    setError(null)
    if (!enabled) return
    return startVisiblePoll(async signal => {
      try {
        const inventory = await api.listLocalModels(signal)
        if (signal.aborted) return null
        setModels(inventory.filter(isVerifiedLocalModel))
        setError(null)
        return inventory.some(model => model.status === 'downloading' || model.status === 'validating') ? 2000 : null
      } catch (err) {
        if (!signal.aborted) {
          setModels([])
          setError(err instanceof Error ? err.message : String(err))
        }
        return null
      }
    })
  }, [api, enabled, generation])
  return {
    loading: enabled && models === null,
    error,
    embeddings: models?.filter(model => model.kind === 'embedding').map(model => model.id) ?? [],
    rerankers: models?.filter(model => model.kind === 'reranking').map(model => model.id) ?? [],
    refresh: () => setGeneration(value => value + 1),
  }
}

function watch(api: KnowledgeApi, model: string): Subscription {
  const listeners: Subscription['listeners'] = new Set()
  const entry: Subscription = {
    listeners,
    stop: startVisiblePoll(async signal => {
      try {
        const next = await api.getLocalModelStatus(model, signal)
        if (signal.aborted) return null
        if (JSON.stringify(next) !== JSON.stringify(entry.status)) {
          entry.status = next
          for (const publish of listeners) publish(next)
        }
        return next.status === 'downloading' || next.runtimeState === 'loading' ? 800 : 10_000
      } catch {
        return 5_000
      }
    }),
  }
  return entry
}

export function useLocalModelStatus(api: KnowledgeApi, model: string | null): LocalModelStatus | null {
  const [value, setValue] = useState<{ model: string; status: LocalModelStatus }>()
  useEffect(() => {
    if (model === null) return
    const registry = subscriptions.get(api) ?? new Map<string, Subscription>()
    subscriptions.set(api, registry)
    const entry = registry.get(model) ?? watch(api, model)
    registry.set(model, entry)
    const publish = (status: LocalModelStatus): void => setValue({ model, status })
    entry.listeners.add(publish)
    if (entry.status) publish(entry.status)
    return () => {
      entry.listeners.delete(publish)
      if (entry.listeners.size === 0) {
        entry.stop()
        registry.delete(model)
      }
    }
  }, [api, model])
  return value?.model === model ? value.status : null
}
