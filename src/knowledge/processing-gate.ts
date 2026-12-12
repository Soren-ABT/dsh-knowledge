import { AsyncLocalStorage } from 'node:async_hooks'

export class ProcessingPausedError extends Error {
  readonly status = 409
  readonly code = 'processing_paused'
  constructor() {
    super('Knowledge processing is paused. Resume processing before importing or reindexing.')
  }
}

export interface ProcessingScope {
  readonly baseId?: string
  readonly gate?: ProcessingGate
  readonly signal?: AbortSignal
}

interface JobOwner { readonly baseId: string; cancelled: boolean; stopInFlight?: boolean }

/**
 * One pause boundary per service. The owner signal (delete, cancel, shutdown)
 * is permanent. An epoch signal only cancels the current inference attempt.
 * Keeping them separate preserves the job cursor, upload bytes, quota handle
 * and staged generation while the process has no inference workers.
 */
export class ProcessingGate {
  private epoch = new AbortController()
  private readonly waiters = new Set<() => void>()
  private readonly timers = new Set<(paused: boolean) => void>()
  private readonly directory = new AsyncLocalStorage<string>()
  private readonly deletes = new Map<string, number>()
  private readonly owner = new AsyncLocalStorage<JobOwner>()
  private readonly parsers = new Set<Promise<unknown>>()
  private transition: Promise<unknown> = Promise.resolve()
  private since?: number

  constructor(private readonly shutdown: AbortSignal, private readonly deleting: ReadonlySet<string>) {
    shutdown.addEventListener('abort', () => this.wake(), { once: true })
  }

  get signal(): AbortSignal { return this.epoch.signal }
  get paused(): boolean { return this.epoch.signal.aborted }
  get pausedAt(): number | undefined { return this.since }

  /** Serialize competing admin requests, including the whole worker teardown. */
  change<T>(work: () => Promise<T>): Promise<T> {
    const run = this.transition.then(work, work)
    this.transition = run.catch(() => {})
    return run
  }

  onChange(listener: (paused: boolean) => void): () => void {
    this.timers.add(listener)
    return () => this.timers.delete(listener)
  }

  pause(): void {
    this.since = Date.now()
    this.epoch.abort(new ProcessingPausedError())
    for (const notify of this.timers) notify(true)
  }

  resume(): void {
    this.shutdown.throwIfAborted()
    this.epoch = new AbortController()
    this.since = undefined
    for (const notify of this.timers) notify(false)
    this.wake()
  }

  /** Propagate cancellation through nested tree, parse and embedding calls. */
  withJob<T>(job: JobOwner, work: () => Promise<T>): Promise<T> {
    return this.owner.run(job, work)
  }

  withDirectory<T>(baseId: string, work: () => Promise<T>): Promise<T> {
    return this.directory.run(baseId, work)
  }

  /** A delete queued behind a scan must be able to take the directory
   * lock even if a pause begins after the delete was submitted. */
  async deletingDocument<T>(baseId: string, work: () => Promise<T>): Promise<T> {
    this.deletes.set(baseId, (this.deletes.get(baseId) ?? 0) + 1)
    this.wake()
    try { return await work() } finally {
      const remaining = (this.deletes.get(baseId) ?? 1) - 1
      if (remaining) this.deletes.set(baseId, remaining)
      else this.deletes.delete(baseId)
    }
  }

  wake(): void {
    for (const wake of this.waiters) wake()
  }

  /** A cancelled job may finish its current atomic file. It must not
   * dispatch another leaf, descend into a directory or start a removal. */
  assertJobActive(): void {
    if (this.owner.getStore()?.cancelled) throw new DOMException('Processing cancelled.', 'AbortError')
  }

  async nextItem(baseId: string): Promise<void> {
    await this.wait(baseId)
    // Foreground imports and manual scans can own the directory lock
    // without a background job. Stop them before dispatching another leaf.
    if (this.deleting.has(baseId)) throw new DOMException('Processing cancelled.', 'AbortError')
    this.assertJobActive()
  }

  async wait(baseId?: string, signal?: AbortSignal): Promise<void> {
    const job = this.owner.getStore()
    const parked = this.paused
    for (;;) {
      this.shutdown.throwIfAborted()
      signal?.throwIfAborted()
      // A running tree sync owns the directory lock. Outside a pause its
      // current file must finish before the queued delete takes the lock.
      if (((parked || this.paused || job !== undefined) && this.deleting.has(baseId ?? job?.baseId ?? ''))
        || ((parked || this.paused) && this.deletes.has(this.directory.getStore() ?? ''))
        || (job?.cancelled && (parked || this.paused || job.stopInFlight))) {
        throw new DOMException('Processing cancelled.', 'AbortError')
      }
      if (!this.paused) return
      await new Promise<void>(resolve => {
        const wake = (): void => {
          signal?.removeEventListener('abort', wake)
          this.waiters.delete(wake)
          resolve()
        }
        this.waiters.add(wake)
        signal?.addEventListener('abort', wake, { once: true })
      })
    }
  }

  /** A request accepted by an external provider may be billed. Let it
   * settle exactly once, retaining the response until publication can resume.
   * Delete, timeout and shutdown still cancel the underlying connection. */
  async once<T>(baseId: string | undefined, signal: AbortSignal | undefined, work: (owner: AbortSignal) => Promise<T>): Promise<T> {
    const owner = signal ? AbortSignal.any([signal, this.shutdown]) : this.shutdown
    await this.wait(baseId, owner)
    const value = await work(owner)
    await this.wait(baseId, owner)
    return value
  }

  /** A library call may be in native code when its epoch is cancelled.
   * Track the attempt itself, never the job waiting for the next epoch. */
  parse<T>(baseId: string | undefined, signal: AbortSignal | undefined, work: (attempt: AbortSignal) => Promise<T>): Promise<T> {
    return this.run(baseId, signal, async attempt => {
      const task = work(attempt)
      this.parsers.add(task)
      try { return await task } finally { this.parsers.delete(task) }
    })
  }

  async drainParsers(): Promise<void> { await Promise.allSettled(this.parsers) }

  /** Only restart an interrupted, repeatable local step, never a commit or a
   * remote submission. Ordinary failures retain the provider retry policy. */
  async run<T>(baseId: string | undefined, signal: AbortSignal | undefined, work: (attempt: AbortSignal) => Promise<T>): Promise<T> {
    for (;;) {
      await this.wait(baseId, signal)
      const epoch = this.epoch.signal
      if (epoch.aborted) continue
      const attempt = AbortSignal.any(signal ? [epoch, signal, this.shutdown] : [epoch, this.shutdown])
      try {
        const result = await work(attempt)
        await this.wait(baseId, signal)
        return result
      } catch (error) {
        if (!epoch.aborted || signal?.aborted || this.shutdown.aborted) throw error
      }
    }
  }
}
