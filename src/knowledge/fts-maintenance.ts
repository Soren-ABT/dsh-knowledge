import type { DatabaseSync } from 'node:sqlite'
import { setImmediate as yieldToHost } from 'node:timers/promises'
import { indexLocked, nonBlockingIndexWrite } from './lazy-index.js'

type Target = 'chunk_fts' | 'chunk_words' | 'chunk_han'
export interface MaintenanceResult {
  status: 'idle' | 'partial' | 'busy' | 'unsupported'
  steps: number
  merged: number
}

// The page count is approximate in FTS5. Bound the number of commands too.
// No transaction, lock, statement cursor or changed busy timeout crosses a yield.
const PAGES = 16
const BUDGET = 96

export class FtsMaintenance {
  private running = false
  private readonly pending = new Set<Target>()

  constructor(private readonly db: DatabaseSync) {}

  /** Explicit per-database housekeeping for the trusted host. No automatic
   * work on reads, writes, startup, idle notifications or cancellation. */
  async run(available: () => { words: boolean; han: boolean }, busy: () => boolean,
    signal?: AbortSignal): Promise<MaintenanceResult> {
    signal?.throwIfAborted()
    if (this.running) return { status: 'busy', steps: 0, merged: 0 }
    this.running = true
    let steps = 0
    let merged = 0
    try {
      const queue: Target[] = ['chunk_fts', 'chunk_words', 'chunk_han']
      // Rotate after an interrupted pass. An unfinished merge resumes with
      // a positive page count, even after another connection has inserted data.
      queue.sort((a, b) => Number(this.pending.has(b)) - Number(this.pending.has(a)))
      while (queue.length && steps < BUDGET) {
        signal?.throwIfAborted()
        if (!this.db.isOpen) throw new DOMException('knowledge index closed', 'AbortError')
        if (busy() || this.db.isTransaction) return { status: 'busy', steps, merged }
        const table = queue.shift()!
        const changed = nonBlockingIndexWrite(this.db, () => {
          if (table !== 'chunk_fts') {
            const ready = available()
            if (!(table === 'chunk_words' ? ready.words : ready.han)) return undefined
          }
          const count = this.db.prepare('SELECT total_changes() AS n')
          const before = Number(count.get()!.n)
          // The identifiers come exclusively from the private allow-list above.
          const amount = this.pending.has(table) ? PAGES : -PAGES
          this.db.prepare("INSERT INTO " + table + "(" + table + ", rank) VALUES('merge', ?)").run(amount)
          return Number(count.get()!.n) - before >= 2
        })
        if (changed === undefined) continue
        steps++
        if (changed) {
          this.pending.add(table)
          merged++
          queue.push(table)
        } else this.pending.delete(table)
        if (queue.length && steps < BUDGET) await yieldToHost()
      }
      return { status: queue.length ? 'partial' : 'idle', steps, merged }
    } catch (error) {
      signal?.throwIfAborted()
      if (indexLocked(error)) return { status: 'busy', steps, merged }
      throw error
    } finally { this.running = false }
  }
}
