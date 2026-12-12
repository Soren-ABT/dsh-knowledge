import { pruneBoundedCache } from './bounded-cache.js'

type Receipt = { state: 'running' } | { state: 'completed'; result: unknown } | { state: 'failed'; message: string }

/** A response can be lost after publication. Keep small, caller-scoped results
 * for reconnection. The source and cache stores own the durable state. */
export class MaintenanceReceipts {
  private readonly active = new Set<string>()
  private readonly finished = new Map<string, { at: number; receipt: Receipt }>()

  private prune(): void {
    pruneBoundedCache(this.finished, row => JSON.stringify(row.receipt).length * 2,
      { maxEntries: 128, maxBytes: 1_048_576, ttlMs: 15 * 60_000 })
  }

  get(owner: string, id: string): Receipt | undefined {
    const key = JSON.stringify([owner, id])
    if (this.active.has(key)) return { state: 'running' }
    this.prune()
    return this.finished.get(key)?.receipt
  }

  async run<T>(owner: string, id: string, work: () => Promise<T>): Promise<T> {
    const key = JSON.stringify([owner, id])
    this.active.add(key)
    try {
      const value = await work()
      this.finished.set(key, { at: Date.now(), receipt: { state: 'completed', result: value } })
      return value
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.finished.set(key, { at: Date.now(), receipt: { state: 'failed', message: message.slice(0, 4096) } })
      throw error
    } finally {
      this.active.delete(key)
      this.prune()
    }
  }
}
