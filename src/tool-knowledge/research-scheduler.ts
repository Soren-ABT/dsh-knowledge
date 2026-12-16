import { Capacity, untilAbort } from '../knowledge/shared-work.js'
import type { InferenceUsage, ResearchCall } from '../knowledge/research-journal.js'

// One turn in the FIFO buys one model call. Retrieval, user confirmation,
// source checks between calls and writing the final report hold no slot.
export class ResearchScheduler {
  private readonly slots: Capacity

  constructor(lanes = Number(process.env.DSH_KNOWLEDGE_PLANNER_SLOTS ?? 1)) {
    if (!Number.isInteger(lanes) || lanes < 1 || lanes > 16) throw new Error('Planner slots must be between 1 and 16.')
    this.slots = new Capacity(lanes, 16)
  }

  async request<T>(signal: AbortSignal, call: (signal: AbortSignal, usage: (sample: InferenceUsage) => void) => Promise<T>,
    record: (sample: ResearchCall) => void) {
    const entered = performance.now()
    const release = await this.slots.acquire(1, signal).catch(error => {
      record({ dispatched: false, queueMs: Math.round(performance.now() - entered), inferenceMs: null })
      throw error
    })
    const started = performance.now()
    let sample: InferenceUsage = {}
    const watchdog = new AbortController()
    const timer = setTimeout(() => watchdog.abort(new DOMException('Planner did not respond', 'TimeoutError')), 300_000)
    timer.unref()
    let completed = false
    try {
      signal.throwIfAborted()
      // A busy queue cannot expire another investigation. A hung provider
      // still has a finite per-call limit after acquiring the planner lane.
      const active = AbortSignal.any([signal, watchdog.signal])
      const result = await untilAbort(call(active, usage => {
        if (usage.queued) timer.refresh()
        sample = { ...sample, ...usage }
      }), active)
      completed = true
      return result
    } finally {
      clearTimeout(timer)
      release()
      const elapsed = Math.round(performance.now() - started)
      const router = Math.min(elapsed, sample.queueMs ?? 0)
      record({
        ...sample, queueMs: Math.round(started - entered) + router, inferenceMs: completed ? elapsed - router : null,
      })
    }
  }
}
