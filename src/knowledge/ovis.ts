/**
 * OvisOCR3 — the tuned local pipeline the deployment already installs
 * (`ovisocr3_pipeline worker`, newline-delimited JSON). It replaces the
 * PaddleOCR path: one request per PDF, page results with native-text reuse
 * where a page has a text layer.
 * @module dsh-knowledge/knowledge/ovis
 */
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ocrError } from './ocr-protocol.js'
import { findLegacyOcr3Install, findManagedOcr3Install, ocr3RootGeneration, type OcrInstall } from './ocr3-release.js'

/** @deprecated Name kept for the existing public surface; see {@link OcrInstall}. */
export type OvisInstall = OcrInstall

export interface OvisPage {
  page: number
  text: string
}

export interface OvisResult {
  pages: OvisPage[]
  reviewPages: number[]
}

const CACHE_MS = 30_000
let cached: { at: number; install?: OvisInstall } | undefined
let cachedKey = ''

/**
 * Locate an OvisOCR3 install. A ready managed release (this plugin's installer)
 * is preferred over the previous plugin's legacy install. The configured
 * managed root is part of the cache key so changing `ocrInstallDir` takes
 * effect immediately.
 */
export function findOvisInstall(): OvisInstall | undefined {
  const now = Date.now()
  const key = (process.env.DSH_HOME ?? '') + '|' + ocr3RootGeneration()
  if (cached !== undefined && now - cached.at < CACHE_MS && cachedKey === key) return cached.install
  let install: OvisInstall | undefined
  try {
    install = findManagedOcr3Install()
  } catch {
    // An invalid configured root must not disable a usable legacy install.
    install = undefined
  }
  install ??= findLegacyOcr3Install()
  cached = { at: now, install }
  cachedKey = key
  return install
}

/** Drop the 30 s discovery cache (tests that install a fixture mid-run). */
export function resetOvisInstallCache(): void {
  cached = undefined
  cachedKey = ''
}

export function isOvisAvailable(): boolean {
  return findOvisInstall() !== undefined
}

export function ovisInstallPath(): string | undefined {
  return findOvisInstall()?.modelDir
}

interface Pending {
  resolve: (value: OvisResult) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

/** A request's own deadline. It is rejected to that caller only; the shared
 *  worker is killed because a child stuck on one document would block every
 *  queued request, and unaffected callers are retried on a fresh child. */
class OvisTimeoutError extends Error {
  constructor() {
    super('OvisOCR3 timed out')
    this.name = 'OvisTimeoutError'
  }
}

/** This request arrived at, or was queued behind, an already-dead child. It is
 *  not that caller's own failure, so the retry helper replaces the worker and
 *  requeues it. */
class OvisWorkerGoneError extends Error {
  constructor(readonly reason: Error) {
    super(reason.message)
    this.name = 'OvisWorkerGoneError'
  }
}

class OvisWorker {
  private child: ChildProcessWithoutNullStreams
  private pending = new Map<string, Pending>()
  private buffer = ''
  private nextId = 1
  private stderr = ''
  private queue: Promise<unknown> = Promise.resolve()
  /** Set once the child dies: a later write to its stdin would otherwise emit
   *  an unhandled 'error' event and could take down the host process. */
  private failed: Error | undefined

  constructor(private readonly install: OvisInstall) {
    this.child = spawn(install.python, ['-m', 'ovisocr3_pipeline', 'worker', '--model-dir', install.modelDir], {
      env: { ...process.env, PYTHONPATH: install.packageDir, PYTHONUNBUFFERED: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-4000) })
    this.child.stdin.on('error', (error: Error) => {
      this.failed ??= error
      this.failAll(error)
    })
    this.child.on('exit', () => {
      const error = new Error('OvisOCR3 worker exited')
      this.failed ??= error
      this.failAll(error)
    })
    this.child.on('error', (error) => {
      this.failed ??= error
      this.failAll(error)
    })
  }

  /** True once the child is unusable (exited, write error, or timed out). */
  get isDead(): boolean {
    return this.failed !== undefined
  }

  recognize(bytes: Uint8Array): Promise<OvisResult> {
    if (this.failed !== undefined) return Promise.reject(new OvisWorkerGoneError(this.failed))
    const run = this.queue.then(() => this.request(bytes), () => this.request(bytes))
    this.queue = run.catch(() => undefined)
    return run
  }

  private request(bytes: Uint8Array): Promise<OvisResult> {
    // `recognize()` checked before this queued request ran: the child can die
    // while the previous request was still being prepared, and writing to the
    // closed stdin would then leave this promise pending until the 15-minute
    // timeout (the write error event can fire before the id is registered).
    if (this.failed !== undefined) return Promise.reject(new OvisWorkerGoneError(this.failed))
    return new Promise((resolve, reject) => {
      void (async () => {
        const directory = await mkdtemp(join(tmpdir(), 'ovis-ocr-'))
        const input = join(directory, 'document.pdf')
        try {
          await writeFile(input, bytes)
        } catch (error) {
          void rm(directory, { recursive: true, force: true })
          reject(error instanceof Error ? error : new Error(String(error)))
          return
        }
        const cleanup = (): void => { void rm(directory, { recursive: true, force: true }) }
        // The child may have exited during the awaits above.
        if (this.failed !== undefined) {
          cleanup()
          reject(new OvisWorkerGoneError(this.failed))
          return
        }
        const id = `ovis-${this.nextId++}`
        const timer = setTimeout(() => {
          // Mark the worker dead before killing it: the reject path below must
          // see `isDead` immediately, not only after the async 'exit' event.
          const timeout = new OvisTimeoutError()
          this.failed ??= timeout
          this.pending.delete(id)
          this.child.kill('SIGKILL')
          cleanup()
          reject(timeout)
        }, 15 * 60_000)
        timer.unref()
        this.pending.set(id, {
          resolve: (result) => { clearTimeout(timer); cleanup(); resolve(result) },
          reject: (error) => { clearTimeout(timer); cleanup(); reject(error) },
          timer,
        })
        try {
          // The callback (unlike a try/catch around write) surfaces an async
          // EPIPE/ERR_STREAM_DESTROYED and settles the request immediately.
          this.child.stdin.write(
            JSON.stringify({ version: 1, id, input, ocr_only: false, dpi: 200 }) + '\n',
            (error) => {
              if (error === null || error === undefined) return
              this.failed ??= error
              const pending = this.pending.get(id)
              if (pending === undefined) return
              this.pending.delete(id)
              pending.reject(error)
            },
          )
        } catch (error) {
          this.pending.get(id)?.reject(error instanceof Error ? error : new Error(String(error)))
        }
      })().catch(reject)
    })
  }

  private onData(chunk: string): void {
    this.buffer += chunk
    let index = this.buffer.indexOf('\n')
    while (index >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (line) this.onLine(line)
      index = this.buffer.indexOf('\n')
    }
  }

  private onLine(line: string): void {
    let message: { id?: string; status?: string; error?: { message?: string }; page_results?: Array<{ page?: number; text?: string }>; review_pages?: number[] }
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    const pending = message.id === undefined ? undefined : this.pending.get(message.id)
    if (pending === undefined) return
    this.pending.delete(message.id!)
    if (message.status === 'error') {
      pending.reject(new Error(message.error?.message ?? 'OvisOCR3 failed'))
      return
    }
    pending.resolve({
      pages: (message.page_results ?? [])
        .filter(row => typeof row.page === 'number' && row.page > 0)
        .map(row => ({ page: row.page!, text: String(row.text ?? '') })),
      reviewPages: message.review_pages ?? [],
    })
  }

  private failAll(error: Error): void {
    for (const [, pending] of this.pending) pending.reject(error)
    this.pending.clear()
  }

  dispose(): void {
    this.child.stdin.end()
    this.child.kill('SIGTERM')
  }
}

let worker: OvisWorker | undefined
/** Cleared by {@link disposeOvis}; a request retried after teardown must not
 *  spawn a replacement child that would outlive the plugin. */
let restartAllowed = true

/** The OCR worker needs the discrete GPU; leave room for interactive models. */
const OCR_MIN_FREE_GPU_MIB_DEFAULT = 4096

function ocrMinFreeGpuMiB(): number {
  const configured = Number(process.env.DSH_KNOWLEDGE_OCR_MIN_FREE_MIB ?? OCR_MIN_FREE_GPU_MIB_DEFAULT)
  return Number.isFinite(configured) ? configured : OCR_MIN_FREE_GPU_MIB_DEFAULT
}

/** The device CUDA will hand to Ovis, matching CUDA_VISIBLE_DEVICES. */
function ocrGpuId(): string {
  const visible = process.env.CUDA_VISIBLE_DEVICES ?? process.env.NVIDIA_VISIBLE_DEVICES
  if (visible !== undefined) {
    const first = visible.split(',')[0]?.trim()
    if (first !== undefined && first !== '' && first !== '-1') return first
  }
  return '0'
}

function gpuFreeMiB(device: string): Promise<number | undefined> {
  return new Promise(resolve => {
    execFile(
      'nvidia-smi',
      [`--id=${device}`, '--query-gpu=memory.total,memory.used', '--format=csv,noheader,nounits'],
      { timeout: 5000 },
      (error, stdout) => {
        if (error !== null) {
          resolve(undefined)
          return
        }
        // Query only the device Ovis will use. Taking the minimum over every
        // GPU rejected OCR on hosts with a small display card.
        const line = stdout.trim().split('\n')[0]
        if (line === undefined) { resolve(undefined); return }
        const [total, used] = line.split(',').map(Number)
        resolve(total !== undefined && used !== undefined && Number.isFinite(total) && Number.isFinite(used) ? total - used : undefined)
      },
    )
  })
}

let ocrActivityListener: ((active: boolean) => void) | undefined

/** Lets the host park GPU bulk lanes while an OCR request runs. */
export function setOcrActivityListener(listener: ((active: boolean) => void) | undefined): void {
  ocrActivityListener = listener
}

export async function ovisOcrPdfPages(bytes: Uint8Array): Promise<OvisPage[]> {
  restartAllowed = true
  const install = findOvisInstall()
  if (install === undefined) {
    throw ocrError('ocr_unavailable', 'OvisOCR3 is not installed for this Harness')
  }
  try {
    // Park bulk GPU lanes before the memory probe: the lane's in-flight batch
    // must be killed and release VRAM first, or OCR sees a false "too busy".
    ocrActivityListener?.(true)
    const limit = ocrMinFreeGpuMiB()
    let free: number | undefined
    if (limit > 0) {
      // The paused bulk lane releases VRAM asynchronously; poll briefly instead
      // of assuming a fixed sleep is enough.
      const deadline = Date.now() + 2_000
      for (;;) {
        free = await gpuFreeMiB(ocrGpuId())
        if (free === undefined || free >= limit || Date.now() >= deadline) break
        await new Promise(resolve => setTimeout(resolve, 100))
      }
    }
    if (free !== undefined && free < limit) {
      throw ocrError('ocr_gpu_busy', `OCR pauses while the GPU serves interactive models (${free} MiB free, ${limit} MiB required)`)
    }
    const result = await recognizeOnSharedWorker(install, bytes)
    // Keep the page number with its text; the ingestion layer turns these
    // boundaries into page markers and then into source-span page indexes.
    const pages = new Map<number, string>()
    for (const page of result.pages) {
      const text = page.text.trim()
      if (page.page > 0 && text.length > 0 && !pages.has(page.page)) pages.set(page.page, text)
    }
    return [...pages.entries()]
      .sort(([left], [right]) => left - right)
      .map(([page, text]) => ({ page, text }))
  } catch (error) {
    // Do NOT dispose the shared worker here: a document-level failure (an
    // engine error result, a parse issue) leaves the child alive, and killing
    // it would fail every queued document too. Only a worker the retry helper
    // proved dead has been replaced already.
    throw error instanceof Error && (error as { code?: unknown }).code !== undefined
      ? error
      : ocrError('ocr_failed', error instanceof Error ? error.message : String(error))
  } finally {
    ocrActivityListener?.(false)
  }
}

export function disposeOvis(): void {
  restartAllowed = false
  worker?.dispose()
  worker = undefined
}

/**
 * Run one request on the shared child, replacing it only when the child is
 * actually dead. A queued request whose worker dies (another document crashed
 * it) is retried once on a fresh child instead of being rejected. The request
 * that hit its own timeout is the exception: its promise is the only one that
 * rejects, and its dead child is not reused.
 */
async function recognizeOnSharedWorker(install: OvisInstall, bytes: Uint8Array): Promise<OvisResult> {
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const current = worker ??= new OvisWorker(install)
    try {
      return await current.recognize(bytes)
    } catch (error) {
      lastError = error
      if (!current.isDead) throw error
      if (worker === current) worker = undefined
      current.dispose()
      // This caller's own deadline (or a teardown) is not retried; every other
      // queued caller is requeued on a fresh worker.
      if (error instanceof OvisTimeoutError || !restartAllowed) throw error
      // OvisWorkerGoneError and transport errors are retried once below.
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}
