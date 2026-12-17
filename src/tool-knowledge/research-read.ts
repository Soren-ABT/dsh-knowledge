import { untilAbort } from '../knowledge/shared-work.js'

export class ResearchReadTimeout extends Error {
  constructor() { super('The indexing server timed out while checking library evidence.') }
}

// Queueing for inference has its own rules. A library operation already
// dispatched to the indexer must eventually release its investigation slot.
export async function researchRead<T>(parent: AbortSignal, read: (signal: AbortSignal, deadlineAt: number) => Promise<T>) {
  parent.throwIfAborted()
  const timeout = new AbortController()
  const signal = AbortSignal.any([parent, timeout.signal])
  const limit = 300_000
  const timer = setTimeout(() => timeout.abort(new ResearchReadTimeout()), limit)
  timer.unref()
  try {
    return await untilAbort(read(signal, Date.now() + limit), signal)
  } finally {
    clearTimeout(timer)
  }
}
