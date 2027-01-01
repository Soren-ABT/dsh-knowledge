import type { DatabaseSync, StatementSync } from 'node:sqlite'

/**
 * Reuse only a bounded set of read-only plans with anonymous ? placeholders.
 * Values (including MATCH, doc lists and deadlines) must always be bound.
 * This is not a row cache. Each call executes in the caller's live snapshot.
 */
export class ReadStatements {
  private readonly slots = new Map<string, { statement: StatementSync; blank: null[] }>()
  constructor(private readonly db: DatabaseSync) {}

  all(sql: string, ...args: (string | number)[]) {
    if (args.length > 16 || sql.length > 3072) return this.db.prepare(sql).all(...args)
    let slot = this.slots.get(sql)
    if (!slot) {
      slot = { statement: this.db.prepare(sql), blank: args.map(() => null) }
      if (this.slots.size === 12) this.slots.delete(this.slots.keys().next().value!)
      this.slots.set(sql, slot)
    }
    try {
      const rows = slot.statement.all(...args)
      // SQLite retains the last bindings even after reset. Rebind NULLs
      // without stepping the VM, then close the unused iterator. A cached
      // handle must not keep a query string alive between agents or turns.
      const clear = slot.statement.iterate(...slot.blank)
      clear.return?.()
      return rows
    } catch (error) {
      // Never put a failed or partially bound statement back in service.
      this.slots.delete(sql)
      throw error
    }
  }

  clear(): void { this.slots.clear() }
}
