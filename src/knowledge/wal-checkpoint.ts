import { realpathSync, statSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

// SQLite normally recycles a few MiB of WAL. Only an oversized file after a
// bulk import or a long-lived snapshot justifies opening another connection.
const WAL_LIMIT = 64 * 1024 * 1024
const CHECK_INTERVAL_MS = 30_000
type Pass = 'blocked' | 'done'

/** Best-effort space recovery alongside SQLite's regular automatic checkpoints.
 * One maintenance connection per active pass. An idle store has no thread. */
export class WalCheckpoint {
  private readonly path: string
  private readonly identity: string
  private active?: { state: Int32Array; worker: Worker; done: Promise<Pass> }
  private stalled?: { bytes: number; defer: boolean }
  private timer?: NodeJS.Timeout
  private closed = false
  private checking = false
  private warned = false

  static watch(path: string): WalCheckpoint | undefined {
    if (!path || path === ':memory:' || path.startsWith('file:')) return
    try {
      const checkpoint = new WalCheckpoint(path)
      checkpoint.timer = setInterval(() => { void checkpoint.checkSize() }, CHECK_INTERVAL_MS)
      checkpoint.timer.unref()
      return checkpoint
    } catch {
      // Failure to identify a file must not prevent an otherwise valid open.
      return
    }
  }

  constructor(path: string) {
    this.path = realpathSync(path)
    const file = statSync(this.path, { bigint: true })
    this.identity = String(file.dev) + '/' + String(file.ino)
  }

  get busy(): boolean { return !!this.active }

  async checkSize(): Promise<void> {
    if (this.closed || this.checking || this.busy) return
    this.checking = true
    const last = this.stalled
    this.stalled = undefined
    try {
      const file = await stat(this.path + '-wal')
      if (file.size >= WAL_LIMIT && !this.closed) {
        // A reader can pin the same WAL for hours. After two blocked passes
        // skip at most one tick, since releasing a snapshot need not change
        // the file. A shrink or another 64 MiB of writes warrants a fresh pass.
        const same = last && file.size >= last.bytes && file.size - last.bytes < WAL_LIMIT
        if (same && last.defer) this.stalled = { bytes: last.bytes, defer: false }
        else if (await this.run() === 'blocked') this.stalled = { bytes: file.size, defer: !!same }
      }
      this.warned = false
    } catch (error) {
      if (this.closed || (error as NodeJS.ErrnoException).code === 'ENOENT') return
      if (!this.warned) console.warn('dsh-knowledge: background WAL maintenance unavailable. SQLite automatic checkpoints remain enabled.')
      this.warned = true
    } finally {
      this.checking = false
    }
  }

  run(): Promise<Pass> {
    if (this.closed) return Promise.resolve('done')
    if (this.active) return this.active.done
    this.stalled = undefined
    const uri = pathToFileURL(this.path)
    uri.searchParams.set('mode', 'rw')
    const state = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT))
    const worker = new Worker(new URL('./sqlite-checkpoint.mjs', import.meta.url), {
      execArgv: [], workerData: { path: this.path, uri: uri.href, identity: this.identity, shared: state.buffer },
    })
    const done = new Promise<Pass>((resolve, reject) => {
      let failure: Error | undefined
      let result: Pass = 'done'
      worker.once('error', error => { failure = error instanceof Error ? error : new Error(String(error)) })
      worker.once('message', message => {
        if (message?.failed) failure = new Error('SQLite background checkpoint failed')
        else if (message?.blocked) result = 'blocked'
      })
      worker.once('exit', code => {
        if (this.active?.worker === worker) this.active = undefined
        if (this.closed) resolve('done')
        else if (failure || code !== 0) reject(failure ?? new Error('SQLite checkpoint worker exited early'))
        else resolve(result)
      })
    })
    this.active = { state, worker, done }
    worker.unref()
    return done
  }

  /** Prevent a pending stat or queued worker from reopening the store. A pass
   * inside SQLite completes normally, without a blocking Atomics.wait on JS. */
  close(): Promise<void> | void {
    this.closed = true
    clearInterval(this.timer)
    const flight = this.active
    if (!flight) return
    Atomics.store(flight.state, 0, 1)
    flight.worker.ref()
    return flight.done.then(() => {})
  }
}
