import { realpathSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

/** Bounded synchronous grace period for a retiring worker so synchronous close
 * never stalls the main JS event loop for seconds. */
const SYNC_RETIRE_WAIT_MS = 50

/** One maintenance connection per active pass. An idle store has no thread.
 * The shared state lets close and space reclamation retire a queued pass
 * without depending on callbacks on the main event loop. */
export class WalCheckpoint {
  private readonly path: string
  private readonly identity: string
  private active?: { state: Int32Array; worker: Worker; done: Promise<void> }

  constructor(path: string) {
    this.path = realpathSync(path)
    const file = statSync(this.path, { bigint: true })
    this.identity = String(file.dev) + '/' + String(file.ino)
  }

  get busy(): boolean { return !!this.active }

  async drain(): Promise<void> { await this.active?.done.catch(() => {}) }

  run(): Promise<void> {
    if (this.active) return this.active.done
    const uri = pathToFileURL(this.path)
    uri.searchParams.set('mode', 'rw')
    const state = new Int32Array(new SharedArrayBuffer(8))
    const worker = new Worker(new URL('./sqlite-checkpoint.mjs', import.meta.url), {
      execArgv: [], workerData: { path: this.path, uri: uri.href, identity: this.identity, shared: state.buffer },
    })
    const done = new Promise<void>((resolve, reject) => {
      let failure: Error | undefined
      worker.once('error', error => { failure = error instanceof Error ? error : new Error(String(error)) })
      worker.once('message', message => { if (message?.failed) failure = new Error('SQLite background checkpoint failed') })
      worker.once('exit', code => {
        if (this.active?.worker === worker) this.active = undefined
        if (Atomics.load(state, 1)) resolve()
        else if (failure || code !== 0) reject(failure ?? new Error('SQLite checkpoint worker exited early'))
        else resolve()
      })
    })
    this.active = { state, worker, done }
    worker.unref()
    return done
  }

  /** Non-blocking shutdown path: forbid opening if still queued, else wait
   * asynchronously up to `timeoutMs` before terminating the worker cleanly. */
  async retireAsync(timeoutMs = 500): Promise<void> {
    const flight = this.active
    if (!flight) return
    Atomics.store(flight.state, 1, 1)
    // 0 is scheduled, 1 is working, 2 is closed, and 3 forbids opening.
    if (Atomics.compareExchange(flight.state, 0, 0, 3) === 1) {
      let timer: ReturnType<typeof setTimeout> | undefined
      const timedOut = await Promise.race([
        flight.done.then(() => false, () => false),
        new Promise<boolean>(resolve => {
          timer = setTimeout(() => resolve(true), Math.max(1, timeoutMs))
          timer.unref?.()
        }),
      ])
      if (timer !== undefined) clearTimeout(timer)
      if (timedOut) await flight.worker.terminate().catch(() => {})
    }
    await flight.done.catch(() => {})
  }

  /** Synchronous retirement for sync close / space reclamation. Keeps any
   * synchronous wait tightly bounded (<= 50 ms) and terminates stalled workers
   * rather than blocking the JS event loop for seconds. */
  retire(): void {
    const flight = this.active
    if (!flight) return
    Atomics.store(flight.state, 1, 1)
    // 0 is scheduled, 1 is working, 2 is closed, and 3 forbids opening.
    if (Atomics.compareExchange(flight.state, 0, 0, 3) === 1) {
      if (Atomics.wait(flight.state, 0, 1, SYNC_RETIRE_WAIT_MS) === 'timed-out') {
        void flight.worker.terminate().catch(() => {})
      }
    }
  }
}
