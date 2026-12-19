import { Worker } from 'node:worker_threads'
import { Capacity } from './shared-work.js'

export class PdfViewBusyError extends Error {
  constructor() { super('PDF renderer busy. Retry this page shortly.') }
}

const capacity = new Capacity(2, 8, () => new PdfViewBusyError())
export function sharePdfBytes(bytes: Uint8Array): Uint8Array {
  if (bytes.buffer instanceof SharedArrayBuffer) return bytes
  const copy = new Uint8Array(new SharedArrayBuffer(bytes.byteLength))
  copy.set(bytes)
  return copy
}

/** Bound native work across profiles. Viewport requests briefly reuse a
 * profile's WASM instance. Dropping the final subscriber terminates its job. */
export class PdfViewWorkers {
  private readonly workers = new Set<Worker>()
  private readonly idle = new Map<Worker, NodeJS.Timeout>()
  private readonly lifetime = new AbortController()

  private remove(worker: Worker) {
    clearTimeout(this.idle.get(worker))
    this.idle.delete(worker)
    this.workers.delete(worker)
  }
  private retire(worker: Worker): Promise<number> {
    this.remove(worker)
    return worker.terminate().catch(() => -1)
  }
  async close(): Promise<void> {
    this.lifetime.abort()
    await Promise.all([...this.workers].map(worker => this.retire(worker)))
  }
  async run<T>(action: 'count' | 'text' | 'texts' | 'render', bytes: Uint8Array,
    pages: readonly number[], caller?: AbortSignal): Promise<T> {
    const signal = AbortSignal.any([this.lifetime.signal, AbortSignal.timeout(60_000), ...(caller ? [caller] : [])])
    const release = await capacity.acquire(1, signal)
    let worker: Worker | undefined
    try {
      signal.throwIfAborted()
      worker = this.idle.keys().next().value
      if (worker) { clearTimeout(this.idle.get(worker)); this.idle.delete(worker) }
      else {
        worker = new Worker(new URL('./citation-pdf-worker.mjs', import.meta.url), { execArgv: [] })
        this.workers.add(worker)
        const active = worker
        active.on('error', () => {}) // the active request handles its error and owns retirement
        active.once('exit', () => this.remove(active))
      }
      const active = worker
      active.ref()
      const value = await new Promise<T>((resolve, reject) => {
        const finish = (fn: () => void) => {
          active.off('message', reply); active.off('error', failed); active.off('exit', exited)
          signal.removeEventListener('abort', abort); fn()
        }
        const failed = (error: unknown) => finish(() => reject(error))
        const exited = () => failed(new Error('PDF viewer worker exited'))
        const abort = () => failed(signal.reason)
        const reply = (message: { value: T; error?: string }) => finish(() =>
          message.error ? reject(new Error(message.error)) : resolve(message.value))
        active.once('message', reply); active.once('error', failed); active.once('exit', exited)
        signal.addEventListener('abort', abort, { once: true })
        try { active.postMessage({ action, pages, bytes }) } catch (error) { failed(error) }
      })
      signal.throwIfAborted()
      const timer = setTimeout(() => { void this.retire(active) }, 10_000)
      timer.unref(); active.unref(); this.idle.set(active, timer)
      return value
    } catch (error) {
      if (worker) await this.retire(worker)
      throw error
    } finally { release() }
  }
}
