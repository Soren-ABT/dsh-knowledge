/** FIFO admission for cancellable work with a fixed resource budget. */
export class Capacity {
  private used = 0
  private readonly waiting: Array<{ cost: number; start(): void }> = []
  constructor(readonly limit: number, private readonly maxQueue = Infinity,
    private readonly overflow = () => new Error('Too much work is queued')) {}

  /** Whether a request of `cost` can be admitted immediately without queueing. */
  hasCapacity(cost = 1): boolean {
    return Number.isSafeInteger(cost) && cost >= 1 && cost <= this.limit
      && this.waiting.length === 0 && this.used + cost <= this.limit
  }

  async acquire(cost: number, signal?: AbortSignal): Promise<() => void> {
    signal?.throwIfAborted()
    if (!Number.isSafeInteger(cost) || cost < 1 || cost > this.limit) throw new Error('Request exceeds the available resource budget')
    if (this.waiting.length === 0 && this.used + cost <= this.limit) this.used += cost
    else {
      if (this.waiting.length >= this.maxQueue) throw this.overflow()
      await new Promise<void>((resolve, reject) => {
        const waiter = { cost, start: () => { signal?.removeEventListener('abort', cancel); resolve() } }
        const cancel = () => {
          const at = this.waiting.indexOf(waiter)
          if (at < 0) return
          this.waiting.splice(at, 1)
          reject(signal!.reason)
          this.drain()
        }
        this.waiting.push(waiter)
        signal?.addEventListener('abort', cancel, { once: true })
      })
    }
    let held = true
    return () => { if (held) { held = false; this.used -= cost; this.drain() } }
  }

  private drain(): void {
    while (this.waiting.length && this.used + this.waiting[0]!.cost <= this.limit) {
      const waiter = this.waiting.shift()!
      this.used += waiter.cost
      waiter.start()
    }
  }
}

export function untilAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise
  if (signal.aborted) {
    void promise.then(() => {}, () => {})
    return Promise.reject(signal.reason)
  }
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    void promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

type Resource<T> = { value: T; release?(): void }

/** A caller owns a reference through its last use. The last caller to leave
 * aborts any unfinished load. Retirement cannot evict a newer generation. */
export class SharedResources<T> {
  private readonly pending = new Map<string, { owners: number; controller: AbortController; ready: Promise<Resource<T>> }>()

  async with<R>(key: string, signal: AbortSignal | undefined,
    load: (signal: AbortSignal) => Promise<Resource<T>>, use: (value: T) => R | Promise<R>): Promise<R> {
    signal?.throwIfAborted()
    let entry = this.pending.get(key)
    if (!entry) {
      const controller = new AbortController()
      entry = { owners: 0, controller, ready: Promise.resolve().then(() => load(controller.signal)) }
      this.pending.set(key, entry)
    }
    entry.owners++
    try {
      const resource = await untilAbort(entry.ready, signal)
      signal?.throwIfAborted()
      return await use(resource.value)
    } finally {
      if (--entry.owners === 0) {
        if (this.pending.get(key) === entry) this.pending.delete(key)
        entry.controller.abort()
        void entry.ready.then(resource => resource.release?.(), () => {})
      }
    }
  }

  run(key: string, signal: AbortSignal | undefined, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    return this.with(key, signal, async owner => ({ value: await work(owner) }), value => value)
  }
}
