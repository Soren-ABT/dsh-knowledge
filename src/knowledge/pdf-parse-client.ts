import { existsSync } from 'node:fs'
import { Worker } from 'node:worker_threads'

export interface PdfParseResult {
  readonly text: string
  readonly pages?: readonly string[]
}

interface Job {
  id: number
  bytes: Uint8Array
  resolve(result: PdfParseResult): void
  reject(error: unknown): void
  cleanup(): void
}

const MAX_PENDING = 16
const MAX_QUEUED_BYTES = 128 * 1024 * 1024
const workerUrl = new URL('./pdf-parse-worker.mjs', import.meta.url)

/** A stopped or saturated parser must not start a second heavy fallback. */
export class PdfParseUnavailable extends Error {}

/** pdf-parse v1 can leak an unhandled rejection on malformed PDFs. Its
 * dedicated thread contains that failure and permits hard cancellation.
 * Keep unstarted work here to avoid cloning the entire queue into pdf.js. */
export class PdfParseClient {
  private worker?: Worker
  private idleTimer?: NodeJS.Timeout
  private stopping?: Promise<void>
  private disposed?: Promise<void>
  private sequence = 0
  private active?: Job
  private queuedBytes = 0
  private readonly queue = new Map<number, Job>()

  constructor(
    private readonly url = workerUrl,
    private readonly idleMs = 60_000,
    private readonly timeoutMs = 120_000,
  ) {}

  parse(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
    return this.parseDetailed(bytes, signal).then(result => result.text)
  }

  parseDetailed(bytes: Uint8Array, signal?: AbortSignal): Promise<PdfParseResult> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.disposed) return Promise.reject(new PdfParseUnavailable('PDF parser is shutting down'))
    if (this.queue.size >= MAX_PENDING || ((this.active || this.stopping) && this.queuedBytes + bytes.byteLength > MAX_QUEUED_BYTES)) {
      return Promise.reject(new PdfParseUnavailable('PDF parser queue is full; retry the import later'))
    }
    return new Promise((resolve, reject) => {
      const id = ++this.sequence
      const abort = () => this.cancel(job, signal?.reason)
      const timer = setTimeout(() => this.cancel(job, this.active === job
        ? new Error('pdf-parse timed out')
        : new PdfParseUnavailable('PDF parser timed out while queued')), this.timeoutMs)
      const job: Job = {
        id, bytes, resolve, reject,
        cleanup: () => {
          clearTimeout(timer)
          signal?.removeEventListener('abort', abort)
        },
      }
      signal?.addEventListener('abort', abort, { once: true })
      this.queue.set(id, job)
      this.queuedBytes += bytes.byteLength
      this.dispatch()
    })
  }

  private cancel(job: Job, error: unknown): void {
    if (job === this.active) {
      this.active = undefined
      this.stop()
    } else if (this.queue.delete(job.id)) {
      this.queuedBytes -= job.bytes.byteLength
    } else return
    job.cleanup()
    job.reject(error)
  }

  private stop(): void {
    clearTimeout(this.idleTimer)
    const worker = this.worker
    if (!worker) return
    this.worker = undefined
    this.stopping = worker.terminate().then(() => {}, () => {}).finally(() => {
      this.stopping = undefined
      this.dispatch()
    })
  }

  private start(): Worker {
    const worker = new Worker(this.url, { execArgv: [] })
    const failed = (error: unknown) => {
      if (this.worker !== worker) return
      if (this.active) this.cancel(this.active, error)
      else this.stop()
    }
    worker.on('error', failed)
    worker.on('exit', () => failed(new Error('pdf-parse worker exited')))
    worker.on('messageerror', failed)
    worker.on('message', (message: { id: number; ok: boolean; text?: string; pages?: string[]; error?: string }) => {
      const job = this.active
      if (this.worker !== worker || !job || message?.id !== job.id) return
      this.active = undefined
      job.cleanup()
      if (message.ok && typeof message.text === 'string') {
        job.resolve({ text: message.text, ...(Array.isArray(message.pages) ? { pages: message.pages } : {}) })
      } else job.reject(new Error(message.error ?? 'pdf-parse worker failed'))
      this.dispatch()
    })
    this.worker = worker
    return worker
  }

  private dispatch(): void {
    if (this.active || this.stopping || this.disposed) return
    clearTimeout(this.idleTimer)
    const job = this.queue.values().next().value
    if (!job) {
      if (!this.worker) return
      this.worker.unref()
      this.idleTimer = setTimeout(() => this.stop(), this.idleMs)
      this.idleTimer.unref()
      return
    }
    this.active = job
    this.queue.delete(job.id)
    this.queuedBytes -= job.bytes.byteLength
    try {
      const worker = this.worker ?? this.start()
      worker.ref()
      // Preserve the source for raw storage and OCR. Transfer ownership of a
      // single exact-length copy, even for slices into a pooled Node Buffer.
      const data = Uint8Array.from(job.bytes)
      worker.postMessage({ id: job.id, data }, [data.buffer])
    } catch (error) {
      this.cancel(job, error)
      this.dispatch()
    }
  }

  dispose(): Promise<void> {
    if (this.disposed) return this.disposed
    const error = new PdfParseUnavailable('PDF parser disposed')
    for (const job of this.queue.values()) this.cancel(job, error)
    if (this.active) this.cancel(this.active, error)
    this.stop()
    this.disposed = Promise.resolve(this.stopping).finally(() => { this.disposed = undefined })
    return this.disposed
  }
}

const client = new PdfParseClient()
let missing: boolean | undefined
let lifetime = new AbortController()

/** Also invalidate ongoing anydoc/layout work between worker invocations. */
export function pdfParseSignal(signal?: AbortSignal): AbortSignal {
  return AbortSignal.any(signal ? [lifetime.signal, signal] : [lifetime.signal])
}

export function disposePdfParseWorker(): Promise<void> {
  const current = lifetime
  lifetime = new AbortController()
  current.abort(new PdfParseUnavailable('PDF parser disposed'))
  return client.dispose()
}

export async function parsePdfPagesInWorker(bytes: Uint8Array, signal?: AbortSignal): Promise<PdfParseResult> {
  if (missing === undefined) {
    missing = !existsSync(workerUrl)
    if (missing) console.warn('[dsh-knowledge] pdf-parse worker bundle is missing; parsing PDFs in-process')
  }
  if (!missing) return client.parseDetailed(bytes, signal)
  // Preserve partial installs' existing in-process fallback.
  const mod = await import('pdf-parse')
  signal?.throwIfAborted()
  const pages: string[] = []
  const pagerender = (pageData: { getTextContent(opts: { normalizeWhitespace: boolean; disableCombineTextItems: boolean }): Promise<{ items: Array<{ str: string; transform: number[] }> }> }) =>
    pageData.getTextContent({ normalizeWhitespace: false, disableCombineTextItems: false }).then(textContent => {
      let lastY: number | undefined
      let text = ''
      for (const item of textContent.items) {
        if (lastY === item.transform[5] || !lastY) text += item.str
        else text += '\n' + item.str
        lastY = item.transform[5]
      }
      pages.push(text)
      return text
    })
  const result = await mod.default(Buffer.from(bytes), { pagerender })
  return { text: typeof result?.text === 'string' ? result.text : '', pages }
}

export async function parsePdfInWorker(bytes: Uint8Array, signal?: AbortSignal): Promise<string> {
  return (await parsePdfPagesInWorker(bytes, signal)).text
}
