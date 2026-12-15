/** Serialize writes to a single key without blocking unrelated libraries.
 * Rejections are visible to the original caller but never poison the tail. */
export class KeyedSerial {
  private tails = new Map<string, Promise<unknown>>()
  constructor(private readonly signal: AbortSignal) {}

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    if (this.signal.aborted) return Promise.reject(this.signal.reason)
    return this.enqueue(key, () => {
      this.signal.throwIfAborted()
      return task()
    })
  }

  /** Only rollback for work admitted before shutdown may still take the lock. */
  rollback<T>(key: string, task: () => Promise<T>): Promise<T> {
    return this.enqueue(key, task)
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    const run = previous.then(task, task)
    this.tails.set(key, run)
    const cleanup = () => { if (this.tails.get(key) === run) this.tails.delete(key) }
    void run.then(cleanup, cleanup)
    return run
  }

  async drain(): Promise<void> {
    while (this.tails.size) await Promise.allSettled(this.tails.values())
  }
}

type Work = () => Promise<void>
interface Bucket {
  items: Array<Work | undefined>
  head: number
  running: number
}

/** FIFO within a library, round-robin across runnable libraries. Even on
 * shutdown, queued callbacks run their abort paths to release raw candidates. */
export class IngestQueue {
  private readonly buckets = new Map<string, Bucket>()
  private readonly runnable = new Set<string>()
  private active = 0
  private idle?: Promise<void>
  private resolveIdle?: () => void

  constructor(
    private readonly onError: (error: unknown) => void,
    private readonly perBase = 5,
    private readonly global = 8,
  ) {
    if (![perBase, global].every(n => Number.isInteger(n) && n > 0)) throw new RangeError('invalid ingest limit')
  }

  get busy(): boolean { return this.buckets.size > 0 }

  drain(): Promise<void> { return this.idle ?? Promise.resolve() }

  enqueue(key: string, task: Work): void {
    let queue = this.buckets.get(key)
    if (!queue) {
      this.buckets.set(key, queue = { items: [], head: 0, running: 0 })
      this.idle ??= new Promise(resolve => { this.resolveIdle = resolve })
    }
    queue.items.push(task)
    if (queue.running < this.perBase) this.runnable.add(key)
    this.pump()
  }

  private pump(): void {
    while (this.active < this.global && this.runnable.size) {
      const key = this.runnable.values().next().value!
      this.runnable.delete(key)
      const queue = this.buckets.get(key)!
      const task = queue.items[queue.head]!
      queue.items[queue.head++] = undefined
      queue.running++
      this.active++
      if (queue.head === queue.items.length || (queue.head >= 256 && queue.head * 2 >= queue.items.length)) {
        queue.items = queue.items.slice(queue.head)
        queue.head = 0
      }
      if (queue.head < queue.items.length && queue.running < this.perBase) this.runnable.add(key)
      const done = () => {
        this.active--
        queue.running--
        if (queue.head < queue.items.length) this.runnable.add(key)
        else if (!queue.running) this.buckets.delete(key)
        if (!this.busy) {
          this.resolveIdle?.()
          this.resolveIdle = undefined
          this.idle = undefined
        }
        this.pump()
      }
      // Normalize synchronous exceptions and rejections. The host treats an
      // unhandled rejection in a detached job as a fatal error.
      void Promise.resolve().then(task).then(done, error => {
        done()
        this.onError(error)
      })
    }
  }
}

/** Track work through publication and rollback, including jobs started by
 * another job. Foreground callers receive their own result and error. */
export class BackgroundWork {
  private readonly pending = new Set<Promise<unknown>>()

  constructor(private readonly onError: (label: string, error: unknown) => void) {}

  track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task)
    const done = () => { this.pending.delete(task) }
    void task.then(done, done)
    return task
  }

  run(label: string, task: Promise<unknown>): void {
    void this.track(task).catch(error => this.onError(label, error))
  }

  get busy(): boolean { return this.pending.size > 0 }

  async drain(): Promise<void> {
    while (this.pending.size) await Promise.allSettled(this.pending)
  }
}
