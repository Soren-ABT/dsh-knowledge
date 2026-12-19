import { registerVectorScore } from './vector-sql.mjs'
import { Worker } from 'node:worker_threads'
import type { DatabaseSync } from 'node:sqlite'

interface Statement { sql: string; params: Array<string | number> }
interface Plan { vector?: Float32Array; count: Statement; main?: Statement; relaxed?: Statement; deadline?: number }
interface Reply { id: number; total: number; rows: unknown[]; error?: string }

/** Run the count, FTS or substring query and its optional relaxation on one
 * read-only SQLite snapshot. The main thread stays available for pause and
 * disconnect events even while SQLite sorts a large result set. */
export class LexicalReader {
  private worker?: Worker
  private id = 0
  private closed = false
  private pending = new Map<number, (reply?: Reply, error?: Error) => void>()

  constructor(private readonly path: string) {}

  private start(): Worker {
    if (this.worker) return this.worker
    const worker = new Worker(new URL('./lexical-worker.mjs', import.meta.url), {
      execArgv: [], workerData: { path: this.path },
    })
    this.worker = worker
    const fail = (error: Error) => {
      if (this.worker !== worker) return
      this.worker = undefined
      for (const finish of this.pending.values()) finish(undefined, error)
    }
    worker.on('message', (reply: Reply) => {
      if (this.worker === worker) this.pending.get(reply.id)?.(reply)
    })
    worker.on('error', fail)
    worker.on('exit', () => fail(new Error('SQLite reader exited')))
    return worker
  }

  async execute<T>(db: DatabaseSync, plan: Plan, signal?: AbortSignal): Promise<{ total: number; rows: T[] }> {
    signal?.throwIfAborted()
    if (this.closed) throw new Error('SQLite reader closed')
    // A private in-memory SQLite handle is not shareable between threads.
    if (this.path === ':memory:' || !this.path) {
      if (plan.vector) registerVectorScore(db, plan.vector)
      const total = Number(db.prepare(plan.count.sql).get(...plan.count.params)?.c ?? 0)
      let rows = total && plan.main ? db.prepare(plan.main.sql).all(...plan.main.params) : []
      if (total && !rows.length && plan.relaxed) rows = db.prepare(plan.relaxed.sql).all(...plan.relaxed.params)
      return { total, rows: rows as T[] }
    }
    if (this.pending.size >= 64) throw new Error('SQLite reader busy')
    const worker = this.start()
    worker.ref()
    const id = ++this.id
    const flag = new Int32Array(new SharedArrayBuffer(4))
    const deadline = plan.deadline
    const budget = deadline === undefined ? signal : AbortSignal.any([
      ...(signal ? [signal] : []), AbortSignal.timeout(Math.max(1, Math.min(2 ** 31 - 1, Math.ceil(deadline - Date.now())))),
    ])
    return new Promise((resolve, reject) => {
      // Retain a queue slot until SQLite acknowledges cancellation.
      const cancel = () => { Atomics.store(flag, 0, 1); reject(budget?.reason) }
      const finish = (reply?: Reply, error?: Error) => {
        this.pending.delete(id)
        if (!this.pending.size) worker.unref()
        budget?.removeEventListener('abort', cancel)
        if (!reply || reply.error) reject(error ?? new Error(reply?.error || 'SQLite query failed'))
        else resolve({ total: reply.total, rows: reply.rows as T[] })
      }
      this.pending.set(id, finish)
      budget?.addEventListener('abort', cancel, { once: true })
      try { worker.postMessage({ id, flag, plan }) } catch (error) { finish(undefined, error as Error) }
    })
  }

  close(): void {
    this.closed = true
    for (const finish of this.pending.values()) finish(undefined, new Error('SQLite reader closed'))
    void this.worker?.terminate()
    this.worker = undefined
  }
}
