import { useEffect, useState } from 'react'
import type { KnowledgeApi, LocalModelStatus } from './api.js'
import { startVisiblePoll } from './visible-poll.js'

interface Subscription {
  listeners: Set<(status: LocalModelStatus) => void>
  status?: LocalModelStatus
  stop: () => void
}

// Settings often overlays the base using the same model. One poll supplies
// both views, and the last subscriber releases the timer and model state.
const subscriptions = new WeakMap<KnowledgeApi, Map<string, Subscription>>()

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
