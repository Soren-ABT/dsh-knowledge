import { ProcessingPausedError } from './processing-gate.js'
import { pruneBoundedCache } from './bounded-cache.js'

type Receipt = { state: 'running' } | { state: 'completed'; result: unknown } | { state: 'failed'; message: string; status?: number; code?: string }

/** A response can be lost after publication. Keep small, caller-scoped results
 * for reconnection. The source and cache stores own the durable state. */
export class MaintenanceReceipts {
  private readonly active = new Set<string>()
  private readonly finished = new Map<string, { at: number; receipt: Receipt; bytes: number }>()

  private prune(): void {
    pruneBoundedCache(this.finished, row => row.bytes,
      { maxEntries: 128, maxBytes: 1_048_576, ttlMs: 15 * 60_000 })
  }

  get(owner: string, id: string): Receipt | undefined {
    const key = JSON.stringify([owner, id])
    if (this.active.has(key)) return { state: 'running' }
    this.prune()
    return this.finished.get(key)?.receipt
  }

  private remember(key: string, receipt: Receipt): void {
    const bytes = 2 * (key.length + JSON.stringify(receipt).length)
    if (bytes <= 1_048_576) this.finished.set(key, { at: Date.now(), receipt, bytes })
  }

  async run<T>(owner: string, id: string, work: () => Promise<T>, summarizeDocument = false): Promise<T> {
    const key = JSON.stringify([owner, id])
    this.active.add(key)
    try {
      const value = await work()
      if (summarizeDocument && value && typeof value === 'object') {
        const { id, title, chunkCount, skipped } = value as Record<string, unknown>
        this.remember(key, { state: 'completed', result: { id, title, chunkCount, skipped } })
      } else this.remember(key, { state: 'completed', result: value })
      return value
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const pause = error instanceof ProcessingPausedError ? { code: error.code, status: error.status } : {}
      this.remember(key, { state: 'failed', message: message.slice(0, 4096), ...pause })
      throw error
    } finally {
      this.active.delete(key)
      this.prune()
    }
  }
}
