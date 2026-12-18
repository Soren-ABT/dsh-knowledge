import { Capacity, untilAbort } from '../knowledge/shared-work.js'
import { ResearchContextLimit } from './research-context.js'
import { researchRead } from './research-read.js'
import type { InferenceUsage, ResearchCall } from '../knowledge/research-journal.js'

// Each turn covers a fresh access check and one model call. Only the
// latter counts towards provider usage. Retrieval holds no planner slot.
export class ResearchScheduler {
  private readonly slots: Capacity

  constructor(lanes = Number(process.env.DSH_KNOWLEDGE_PLANNER_SLOTS ?? 1)) {
    if (!Number.isInteger(lanes) || lanes < 1 || lanes > 16) throw new Error('Planner slots must be between 1 and 16.')
    this.slots = new Capacity(lanes, 16)
  }

  async request<T>(signal: AbortSignal, call: (signal: AbortSignal, usage: (sample: InferenceUsage) => void) => Promise<T>,
    record: (sample: ResearchCall) => void, authorize?: (signal: AbortSignal) => Promise<void>) {
    const entered = performance.now()
    const release = await this.slots.acquire(1, signal).catch(error => {
      record({ dispatched: false, queueMs: Math.round(performance.now() - entered), inferenceMs: null })
      throw error
    })
    const queueMs = Math.round(performance.now() - entered)
    let started: number | undefined
    let sample: InferenceUsage = {}
    let admitted = false
    const watchdog = new AbortController()
    let timer: NodeJS.Timeout | undefined
    let completed = false
    try {
      if (authorize) await researchRead(signal, authorize)
      signal.throwIfAborted()
      // A busy queue cannot expire another investigation. A hung provider
      // still has a finite per-call limit after acquiring the planner lane.
      const active = AbortSignal.any([signal, watchdog.signal])
      timer = setTimeout(() => watchdog.abort(new DOMException('Planner did not respond', 'TimeoutError')), 300_000)
      timer.unref()
      started = performance.now()
      const result = await untilAbort(call(active, usage => {
        if (active.aborted || !timer) return
        if (usage.queued) {
          // Queue pulses carry cumulative wait time. Replays and late
          // pulses must not keep an unresponsive generation alive.
          const delay = usage.queueMs
          if (admitted || delay === undefined || !Number.isSafeInteger(delay) || delay <= (sample.queueMs ?? -1)) return
          timer.refresh()
        } else admitted = true
        sample = { ...sample, ...usage }
      }), active)
      completed = true
      return result
    } catch (error) {
      // A step was reserved, but context preparation failed before llm.stream.
      if (error instanceof ResearchContextLimit) started = undefined
      throw error
    } finally {
      clearTimeout(timer)
      timer = undefined
      release()
      const elapsed = started === undefined ? 0 : Math.round(performance.now() - started)
      const router = Math.min(elapsed, sample.queueMs ?? 0)
      // The provider can finish and report usage even when the resulting
      // action is rejected (for example, at the output limit). Pair those
      // generated tokens with the time they actually took.
      const timed = completed || sample.outputTokens !== undefined
      record({
        ...sample, ...(started === undefined && { dispatched: false }),
        queueMs: queueMs + router, inferenceMs: timed ? elapsed - router : null,
      })
    }
  }
}
