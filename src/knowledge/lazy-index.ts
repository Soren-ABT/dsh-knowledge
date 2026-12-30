import type { DatabaseSync } from 'node:sqlite'

const BLOCK = 128

export function indexLocked(error: unknown): boolean {
  const code = Number((error as { errcode?: number })?.errcode) & 255
  return code === 5 || code === 6
}

/** Ordinary durable writes can wait for a lock. Background indexing and
 * optional cleanup must yield immediately if another connection owns it. */
export function nonBlockingIndexWrite<T>(db: DatabaseSync, run: () => T): T {
  const timeout = Number(db.prepare('PRAGMA busy_timeout').get()!.timeout)
  db.exec('PRAGMA busy_timeout=0')
  try { return run() }
  finally { db.exec(`PRAGMA busy_timeout=${timeout}`) }
}

/** Optional derived tables. Background work commits one keyset page at a
 * time and resumes from an atomic cursor. Interactive reads can continue
 * on the original lane until the new index is ready. */
export abstract class LazyIndex {
  private stopped = false
  private task?: NodeJS.Immediate

  constructor(protected readonly db: DatabaseSync, private readonly key: string) {}

  protected abstract create(): void
  protected abstract copy(start: number, end: number): void
  protected dirty(): boolean { return false }
  protected flush(_limit: number): void {}

  /** Test in the caller's snapshot without scheduling writes on read-only connections. */
  readable(): boolean {
    // Explicit preparation or another connection can complete the index
    // before our queued callback fires. Trust only the current snapshot.
    return !this.stopped && this.cursor() === -1 && !this.dirty()
  }

  available(): boolean {
    if (this.readable()) return true
    this.schedule()
    return false
  }

  private cursor(): number | undefined {
    const value = this.db.prepare('SELECT value FROM chunk_meta WHERE key = ?').get(this.key)?.value
    return value === undefined ? undefined : Number(value)
  }

  /** A worker can ask the writer to recheck an index after its snapshot. */
  schedule(): void {
    if (this.stopped || this.task) return
    this.task = setImmediate(() => {
      this.task = undefined
      if (this.stopped) return
      try {
        if (!this.step()) this.schedule()
      } catch (error) {
        // Busy/locked databases resume on the next eligible search. Do not
        // spin while a different process owns the write lock.
        if (indexLocked(error)) return
        // Full disks and optional tokenizers must not block cold reads.
        this.stopped = true
        console.warn(`knowledge: ${this.key} unavailable, continuing without the optional index`)
      }
    })
    this.task.unref()
  }

  step(): boolean {
    if (this.stopped) throw new Error('index is closed')
    if (this.readable()) return true
    return nonBlockingIndexWrite(this.db, () => this.writeBlock())
  }

  private writeBlock(): boolean {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      let cursor = this.cursor()
      if (cursor === undefined) {
        this.create()
        cursor = 0
      }
      if (cursor !== -1) {
        const end = this.db.prepare(`
          SELECT max(fts_rowid) AS last FROM (
            SELECT fts_rowid FROM chunk WHERE fts_rowid > ? ORDER BY fts_rowid LIMIT ?
          )
        `).get(cursor, BLOCK)?.last
        if (typeof end === 'number') {
          this.copy(cursor, end)
          cursor = end
        } else cursor = -1
        this.db.prepare('INSERT OR REPLACE INTO chunk_meta(key, value) VALUES (?, ?)').run(this.key, String(cursor))
      }
      if (cursor === -1 && this.dirty()) this.flush(BLOCK)
      const ready = cursor === -1 && !this.dirty()
      this.db.exec('COMMIT')
      return ready
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  async prepare(): Promise<void> {
    while (!this.step()) await new Promise<void>(resolve => setImmediate(resolve))
  }

  close(): void {
    this.stopped = true
    if (this.task) clearImmediate(this.task)
    this.task = undefined
  }
}
