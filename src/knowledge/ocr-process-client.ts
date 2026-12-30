import { fork, type ChildProcess, type ForkOptions } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import {
  MAX_OCR_IMAGES, MAX_OCR_INPUT_BYTES, MAX_OCR_PAGES, OCR_PROTOCOL_VERSION, ocrError,
  type OcrProcessRequest, type OcrProcessResponse, type RecognizedPdfPage,
} from './ocr-protocol.js'

const MAX_PENDING = 16
const EXIT_TIMEOUT_MS = 10_000
type Request = Extract<OcrProcessRequest, { modelDir: string }>
interface Job {
  request: Request
  bytes: number
  deadline: number
  completed: number
  timer: NodeJS.Timeout
  cleanup(): void
  resolve(pages: RecognizedPdfPage[]): void
  reject(reason: unknown): void
}

/** Keep the queue in the host. Only one document crosses IPC at a time, so
 * cancellation can kill native inference without losing unrelated waiters. */
export class OcrProcessClient {
  private child: ChildProcess | null = null
  private modelDir?: string
  private readonly children = new Set<ChildProcess>()
  private sequence = 0
  private disposing?: Promise<void>
  private idleTimer?: NodeJS.Timeout
  private readonly pending = new Map<number, Job>()
  private active?: Job
  private pendingBytes = 0

  constructor(
    private readonly modulePath = fileURLToPath(new URL('./ocr-process.mjs', import.meta.url)),
    private readonly timeoutMs = 5 * 60_000,
    private idleTimeoutMs = 60_000,
    private readonly maxPendingBytes = MAX_OCR_INPUT_BYTES,
  ) {}

  setIdleTimeoutMs(ms: number): void {
    if (!Number.isFinite(ms) || ms < 0) return
    this.idleTimeoutMs = Math.min(Math.trunc(ms), 2_147_483_647)
    this.scheduleIdle()
  }

  private scheduleIdle(): void {
    clearTimeout(this.idleTimer)
    if (!this.child || this.pending.size > 0) return
    this.child.channel?.unref()
    if (this.idleTimeoutMs > 0) {
      this.idleTimer = setTimeout(() => this.stopChild(), this.idleTimeoutMs)
      this.idleTimer.unref()
    }
  }

  private stopChild(): void {
    clearTimeout(this.idleTimer)
    const child = this.child
    this.child = null
    child?.kill('SIGKILL')
  }

  private failPending(error: Error): void {
    this.stopChild()
    for (const job of this.pending.values()) {
      job.cleanup()
      job.reject(error)
    }
  }

  private spawn(modelDir: string): ChildProcess {
    // Both native engines keep handles to their model files until exit.
    if (this.child && this.modelDir !== modelDir) this.stopChild()
    if (this.child) return this.child
    this.modelDir = modelDir
    const options: ForkOptions & { windowsHide: boolean } = {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: [],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    }
    const child = fork(this.modulePath, [], options)
    this.child = child
    this.children.add(child)
    child.unref()
    child.on('message', (value: unknown) => {
      if (this.child !== child || !this.active) return
      const job = this.active
      const message = value as Partial<OcrProcessResponse> | null
      if (!message || message.id !== job.request.id) return
      const invalid = () => this.cancel(job, ocrError('ocr_failed', 'OCR process returned an invalid response'))
      if (message.protocolVersion !== OCR_PROTOCOL_VERSION || message.operation !== job.request.operation) {
        invalid()
        return
      }
      if (message.ok === false && typeof message.error === 'string') {
        job.reject(ocrError(message.code === 'ocr_incomplete' ? message.code : 'ocr_failed', message.error))
      } else if (message.ok === true && message.operation === 'recognize' && typeof message.text === 'string') {
        job.resolve([{ page: 1, text: message.text }])
      } else if (message.ok === true && message.operation === 'recognize_pdf') {
        if (message.completed !== undefined) {
          if (message.completed !== job.completed + 1 || message.completed > MAX_OCR_IMAGES) return invalid()
          job.completed = message.completed
          this.armTimeout(job)
          return
        }
        const pages = message.pages
        const pageNumbers = message.pageNumbers
        if (!Array.isArray(pages) || pages.length > Math.min(job.completed, MAX_OCR_PAGES)
          || !pages.every(page => typeof page === 'string')) return invalid()
        if (pageNumbers !== undefined && (
          !Array.isArray(pageNumbers)
          || pageNumbers.length !== pages.length
          || !pageNumbers.every((num, idx) =>
            Number.isSafeInteger(num) && num >= 1 && num <= MAX_OCR_PAGES && (idx === 0 || num > pageNumbers[idx - 1]!))
        )) return invalid()
        job.resolve(pages.map((text, idx) => ({ page: pageNumbers?.[idx] ?? (idx + 1), text })))
      } else {
        return invalid()
      }
      job.cleanup()
      this.dispatch()
    })
    const fail = (error: Error): void => {
      if (this.child === child) this.failPending(error)
    }
    child.on('error', error => {
      if (child.pid === undefined) this.children.delete(child)
      fail(ocrError('ocr_process_crash', `OCR process failed: ${error.message}`))
    })
    child.on('disconnect', () => fail(ocrError('ocr_process_crash', 'OCR process disconnected')))
    child.on('exit', (code, signal) => {
      this.children.delete(child)
      fail(ocrError('ocr_process_crash', `OCR process exited (${signal ?? code ?? 'unknown'})`))
    })
    return child
  }

  async recognize(png: Buffer, modelDir: string, signal?: AbortSignal): Promise<string> {
    const request = { protocolVersion: OCR_PROTOCOL_VERSION, id: ++this.sequence, operation: 'recognize' as const, png, modelDir }
    const [entry] = await this.enqueue(request, signal)
    return entry.text
  }

  async recognizePdf(pdf: Uint8Array, modelDir: string, deadline: number, signal?: AbortSignal): Promise<string[]> {
    return (await this.recognizePdfPages(pdf, modelDir, deadline, signal)).map(entry => entry.text)
  }

  recognizePdfPages(pdf: Uint8Array, modelDir: string, deadline: number, signal?: AbortSignal): Promise<RecognizedPdfPage[]> {
    return this.enqueue({ protocolVersion: OCR_PROTOCOL_VERSION, id: ++this.sequence, operation: 'recognize_pdf', pdf, modelDir, deadline }, signal)
  }

  private enqueue(request: Request, signal?: AbortSignal): Promise<RecognizedPdfPage[]> {
    if (signal?.aborted) return Promise.reject(signal.reason)
    if (this.disposing) return Promise.reject(ocrError('ocr_failed', 'OCR process is shutting down'))
    if (typeof request.modelDir !== 'string') {
      const error = ocrError('ocr_process_crash', 'Invalid OCR request model directory')
      this.failPending(error)
      return Promise.reject(error)
    }
    const bytes = request.operation === 'recognize' ? request.png.byteLength : request.pdf.byteLength
    if (bytes > MAX_OCR_INPUT_BYTES) {
      return Promise.reject(ocrError('ocr_incomplete', 'OCR input exceeds 128 MiB; split the PDF or use MinerU'))
    }
    if (this.pending.size >= MAX_PENDING || bytes + this.pendingBytes > this.maxPendingBytes) {
      return Promise.reject(ocrError('ocr_busy', 'OCR queue is full; retry the document later'))
    }
    const deadline = request.operation === 'recognize_pdf' ? request.deadline : Date.now() + this.timeoutMs
    if (!Number.isFinite(deadline) || deadline <= Date.now()) return Promise.reject(this.timeoutError())
    return new Promise((resolve, reject) => {
      const abort = () => this.cancel(job, signal?.reason)
      const job: Job = {
        request, bytes, deadline, completed: 0, resolve, reject,
        timer: setTimeout(() => this.cancel(job, this.timeoutError()), deadline - Date.now()),
        cleanup: () => {
          clearTimeout(job.timer)
          signal?.removeEventListener('abort', abort)
          this.pending.delete(request.id)
          this.pendingBytes -= bytes
          if (this.active === job) this.active = undefined
        },
      }
      this.pending.set(request.id, job)
      this.pendingBytes += bytes
      signal?.addEventListener('abort', abort, { once: true })
      this.dispatch()
    })
  }

  private cancel(job: Job, reason: unknown): void {
    if (!this.pending.has(job.request.id)) return
    if (this.active === job) this.stopChild()
    job.cleanup()
    job.reject(reason)
    this.dispatch()
  }

  private timeoutError(): Error {
    return ocrError('ocr_timeout', 'OCR request timed out; split the PDF or retry the document')
  }

  private armTimeout(job: Job): void {
    clearTimeout(job.timer)
    const timeout = Math.min(this.timeoutMs, job.deadline - Date.now())
    job.timer = setTimeout(() => this.cancel(job, this.timeoutError()), timeout)
  }

  private dispatch(): void {
    if (this.active) return
    const job = this.pending.values().next().value
    if (!job) return this.scheduleIdle()
    if (job.deadline <= Date.now()) return this.cancel(job, this.timeoutError())
    clearTimeout(this.idleTimer)
    this.active = job
    this.armTimeout(job)
    try {
      const child = this.spawn(job.request.modelDir)
      child.channel?.ref()
      child.send(job.request, error => {
        if (!error || this.child !== child || this.active !== job) return
        this.failPending(ocrError('ocr_process_crash', `OCR request could not be sent: ${error.message}`))
      })
    } catch (error) {
      this.failPending(ocrError('ocr_process_crash', error instanceof Error ? error.message : String(error)))
    }
  }

  /** Observe every owned child's exit before model files may be removed. */
  dispose(): Promise<void> {
    if (this.disposing !== undefined) return this.disposing
    this.failPending(ocrError('ocr_failed', 'OCR process disposed'))
    this.disposing = Promise.all([...this.children].map(child => new Promise<void>((resolve, reject) => {
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) { resolve(); return }
      const timer = setTimeout(() => {
        child.off('exit', done)
        reject(new Error('OCR process did not exit; model files were not removed'))
      }, EXIT_TIMEOUT_MS)
      const done = (): void => { clearTimeout(timer); resolve() }
      child.once('exit', done)
      child.kill('SIGKILL')
    }))).then(() => {}).finally(() => { this.disposing = undefined })
    return this.disposing
  }
}
