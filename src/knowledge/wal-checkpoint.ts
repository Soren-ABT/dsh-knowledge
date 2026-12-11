import { realpathSync, statSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

/** One maintenance connection per active pass. An idle store has no thread.
 * The shared state lets synchronous close and space reclamation retire a
 * queued pass without depending on callbacks on the main event loop. */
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

  retire(): void {
    const flight = this.active
    if (!flight) return
    Atomics.store(flight.state, 1, 1)
    // 0 is scheduled, 1 is working, 2 is closed, and 3 forbids opening.
    if (Atomics.compareExchange(flight.state, 0, 0, 3) === 1) {
      // File-backed SQLite also arbitrates two connections. A stalled OS
      // write cannot leave this thread waiting indefinitely for a dead worker.
      if (Atomics.wait(flight.state, 0, 1, 5000) === 'timed-out') void flight.worker.terminate().catch(() => {})
    }
  }
}
