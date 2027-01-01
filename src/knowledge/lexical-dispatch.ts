import { existsSync } from 'node:fs'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { throwIfDeadlineExpired } from './chunk-row.js'
import type { RetrievalDocumentFilter, LaneResult } from './chunkdb.js'
import type { LexicalIndex, LexicalReader } from './lexical-reader.js'

interface Query {
  query: string
  baseIds: readonly string[]
  limit: number
  filter?: RetrievalDocumentFilter
  deadlineAt?: number
}

export type LexicalRequest = { type: 'shutdown' } | (Query & { type: 'search'; cancellation?: Int32Array })
export type LexicalReply =
  | { type: 'build'; index: LexicalIndex }
  | { type: 'result'; result: LaneResult }
  | { type: 'error'; name: string; message: string; code?: string }

interface Pending {
  request: Extract<LexicalRequest, { type: 'search' }>
  resolve: (result: LaneResult) => void
  reject: (error: unknown) => void
  cleanup: () => void
}

const MAX_WAITING = 32
const MAX_WAITING_IDS = 1_000_000
const identifierCount = (q: Query) => q.baseIds.length + (q.filter?.docIds?.length ?? 0)
  + (q.filter?.excludeDocIds?.length ?? 0)
const IDLE_MS = 120_000
const closedError = () => new DOMException('knowledge search closed', 'AbortError')
const timeoutError = () => new DOMException('knowledge search deadline exceeded', 'TimeoutError')

/** At most one native SQL statement in flight and a bounded queue on the
 * host. Keep cancellation and timers here so neither waits for SQLite. The
 * slot stays occupied until the worker acknowledges even an aborted scan. */
export class LexicalDispatch {
  private readonly path?: string
  private worker?: Worker
  private current?: Pending
  private readonly waiting = new Set<Pending>()
  private readonly draining = new Set<Promise<void>>()
  private idle?: NodeJS.Timeout
  private closed = false
  private large = false
  private threshold?: StatementSync

  constructor(
    private readonly db: DatabaseSync,
    private readonly local: LexicalReader,
    private readonly url: URL | null = new URL('./lexical-worker.mjs', import.meta.url),
  ) {
    // Standalone source consumers and unbundled tests share the inline
    // reader. A memory database cannot be opened from another connection.
    if (url && existsSync(url)) this.path = String(db.prepare('PRAGMA database_list').get()?.file ?? '')
  }

  get active(): boolean { return this.current !== undefined }

  async run(query: Query, signal?: AbortSignal): Promise<LaneResult> {
    if (this.closed) throw closedError()
    signal?.throwIfAborted()
    throwIfDeadlineExpired(query.deadlineAt)
    const { baseIds, limit, filter, deadlineAt } = query
    if (!baseIds.length || !query.query.trim() || filter?.docIds?.length === 0) return { hits: [], total: 0 }

    // Even a narrow scope can encounter a long global FTS posting list.
    // Inspect a bounded covering-index prefix, never a full count here.
    if (this.path && !this.large) {
      this.threshold ??= this.db.prepare('SELECT 1 FROM chunk INDEXED BY chunk_base_idx LIMIT 1 OFFSET 4095')
      this.large = !!this.threshold.get()
    }
    if (!this.large) return this.local.search(query.query, baseIds, limit, filter, deadlineAt)
    // Metadata filters can expand to every document in a library. Allow a
    // single large waiter intact, but bound additional snapshots of ID arrays.
    // Recount at most 32 lengths so aborted jobs need no separate accounting.
    let ids = identifierCount(query)
    for (const job of this.waiting) ids += identifierCount(job.request)
    if (this.waiting.size >= MAX_WAITING || (this.waiting.size && ids > MAX_WAITING_IDS)) {
      throw Object.assign(new Error('knowledge lexical queue is full'), { code: 'lexical_busy' })
    }

    const request: Pending['request'] = {
      type: 'search', ...query, baseIds: [...baseIds],
      filter: filter && { includeEmbeddings: filter.includeEmbeddings, docIds: filter.docIds?.slice(),
        excludeDocIds: filter.excludeDocIds?.slice() },
      cancellation: new Int32Array(new SharedArrayBuffer(4)),
    }
    return new Promise<LaneResult>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const cancel = (error: unknown) => {
        if (request.cancellation) Atomics.store(request.cancellation, 0, 1)
        this.waiting.delete(job)
        job.cleanup()
        reject(error)
      }
      const abort = () => cancel(signal!.reason)
      const job: Pending = { request, resolve, reject, cleanup: () => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', abort)
      } }
      signal?.addEventListener('abort', abort, { once: true })
      if (deadlineAt !== undefined && deadlineAt - Date.now() <= 0x7fffffff) {
        timer = setTimeout(() => cancel(timeoutError()), Math.max(0, deadlineAt - Date.now()))
      }
      this.waiting.add(job)
      this.pump()
    })
  }

  private start(): Worker {
    const worker = new Worker(this.url!, { workerData: this.path, execArgv: [] })
    this.worker = worker
    worker.on('message', (reply: LexicalReply) => {
      if (this.worker !== worker || !this.current) return
      if (reply.type === 'build') {
        this.local[reply.index].schedule()
        return
      }
      const job = this.current
      this.current = undefined
      job.cleanup()
      if (job.request.deadlineAt !== undefined && Date.now() >= job.request.deadlineAt) job.reject(timeoutError())
      else if (reply.type === 'error') {
        job.reject(reply.name === 'TimeoutError' ? timeoutError()
          : Object.assign(new Error(reply.message), { name: reply.name, code: reply.code }))
      } else job.resolve(reply.result)
      this.pump()
    })
    const failed = (error: Error) => {
      if (this.worker !== worker) return
      this.worker = undefined
      this.rejectAll(error)
    }
    worker.on('error', failed)
    worker.on('exit', code => failed(new Error(`lexical worker exited (${code})`)))
    return worker
  }

  private pump(): void {
    if (this.current || this.closed) return
    clearTimeout(this.idle)
    for (const job of this.waiting) {
      this.waiting.delete(job)
      try {
        throwIfDeadlineExpired(job.request.deadlineAt)
        const worker = this.worker ?? this.start()
        worker.ref()
        worker.postMessage(job.request)
        this.current = job
        return
      } catch (error) {
        job.cleanup()
        job.reject(error)
      }
    }
    if (this.worker) {
      this.worker.unref()
      this.idle = setTimeout(() => this.stopWorker(), IDLE_MS)
      this.idle.unref()
    }
  }

  private rejectAll(error: Error): void {
    if (this.current) {
      const flag = this.current.request.cancellation
      if (flag) Atomics.store(flag, 0, 1)
      this.waiting.add(this.current)
      this.current = undefined
    }
    for (const job of this.waiting) {
      job.cleanup()
      job.reject(error)
    }
    this.waiting.clear()
  }

  private stopWorker(): void {
    const worker = this.worker
    if (!worker) return
    this.worker = undefined
    worker.ref()
    const stopped = new Promise<void>(resolve => {
      const timer = setTimeout(() => { void worker.terminate() }, 5000)
      worker.once('exit', () => { clearTimeout(timer); resolve() })
      worker.postMessage({ type: 'shutdown' } satisfies LexicalRequest)
    })
    this.draining.add(stopped)
    void stopped.then(() => this.draining.delete(stopped))
  }

  close(): Promise<void> | void {
    this.closed = true
    this.threshold = undefined
    clearTimeout(this.idle)
    this.rejectAll(closedError())
    this.stopWorker()
    // An idle shutdown may already have detached a still-open connection.
    if (this.draining.size) return Promise.all(this.draining).then(() => {})
  }
}
