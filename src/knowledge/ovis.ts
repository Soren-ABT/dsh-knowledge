/**
 * OvisOCR3 — the tuned local pipeline the deployment already installs
 * (`ovisocr3_pipeline worker`, newline-delimited JSON). It replaces the
 * PaddleOCR path: one request per PDF, page results with native-text reuse
 * where a page has a text layer.
 * @module dsh-knowledge/knowledge/ovis
 */
import { keepNativeOwner, nativeState } from './native-scope.js'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { CudaDevice } from './cuda-device.js'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { lockOcr3Root } from './ocr3-lock.js'
import { ChildShutdown } from './child-shutdown.js'
import { Capacity, untilAbort } from './shared-work.js'
import { WorkerLines } from './worker-lines.js'
import { ocrMinFreeGpuMiB } from './ocr-fallback.js'
import { ocrError } from './ocr-protocol.js'
import { OcrInstallError, findLegacyOcr3Install, findManagedOcr3Install, ocr3RootGeneration, type OcrInstall } from './ocr3-release.js'

/** @deprecated Name kept for the existing public surface; see {@link OcrInstall}. */
export type OvisInstall = OcrInstall

export interface OvisPage {
  verifiedOcr?: true
  page: number
  text: string
}

export interface OvisResult {
  pages: OvisPage[]
  reviewPages: number[]
}

const CACHE_MS = 30_000
let discoveryGeneration = 0

// An installer in another process can replace a receipt at the same path.
function receiptIdentity(install?: OvisInstall): string {
  if (install?.source !== 'managed' || !install.releaseDir) return ''
  try {
    const stat = statSync(join(install.releaseDir, 'runtime.json'), { bigint: true })
    return `${stat.dev}:${stat.ino}:${stat.ctimeNs}`
  } catch { return '' }
}

/**
 * Locate an OvisOCR3 install. A ready managed release (this plugin's installer)
 * is preferred over the previous plugin's legacy install. The configured
 * managed root is part of the cache key so changing `ocrInstallDir` takes
 * effect immediately.
 */
export function findOvisInstall(): OvisInstall | undefined {
  const ownerState = nativeState(OvisWorkers)
  const now = Date.now()
  const key = (process.env.DSH_HOME ?? '') + '|' + ocr3RootGeneration() + '|' + discoveryGeneration
  const cached = ownerState.cached
  if (cached && now - cached.at < CACHE_MS && ownerState.cachedKey === key
    && cached.receipt === receiptIdentity(cached.install)) return cached.install
  let install: OvisInstall | undefined
  try {
    install = findManagedOcr3Install()
  } catch {
    // An invalid configured root must not disable a usable legacy install.
    install = undefined
  }
  install ??= findLegacyOcr3Install()
  ownerState.cached = { at: now, install, receipt: receiptIdentity(install) }
  ownerState.cachedKey = key
  return install
}

/** Drop the 30 s discovery cache (tests that install a fixture mid-run). */
export function resetOvisInstallCache(): void {
  const ownerState = nativeState(OvisWorkers)
  discoveryGeneration++
  ownerState.cached = undefined
  ownerState.cachedKey = ''
}

export function isOvisAvailable(): boolean {
  return findOvisInstall() !== undefined
}

export function ovisInstallPath(): string | undefined {
  return findOvisInstall()?.modelDir
}

interface Pending {
  required: ReadonlySet<number>
  force: boolean
  resolve: (value: OvisResult) => void
  reject: (error: Error) => void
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
  private readonly reader = new WorkerLines(64 * 1024 ** 2)
  private nextId = 1
  private stderr = ''
  private queue: Promise<unknown> = Promise.resolve()
  /** Set once the child dies: a later write to its stdin would otherwise emit
   *  an unhandled 'error' event and could take down the host process. */
  private failed: Error | undefined
  private stopping?: Promise<void>
  private readonly shutdown = new ChildShutdown('OvisOCR3')
  private allocation: OcrAllocation = 'cold'
  private readonly rpcDirectory?: string

  constructor(install: OvisInstall, workerEnv: NodeJS.ProcessEnv, readonly device: CudaDevice) {
    // vLLM appends a UUID to its IPC root. A long TMPDIR can exceed
    // the Linux Unix-domain socket limit before the model even loads.
    const env: NodeJS.ProcessEnv = { ...workerEnv, PYTHONPATH: install.packageDir, PYTHONUNBUFFERED: '1' }
    if (process.platform === 'linux' && !env.VLLM_RPC_BASE_PATH && Buffer.byteLength(tmpdir()) + 37 > 107) {
      this.rpcDirectory = mkdtempSync('/tmp/kb-ocr-')
      env.VLLM_RPC_BASE_PATH = this.rpcDirectory
    }
    try {
      this.child = spawn(install.python, ['-m', 'ovisocr3_pipeline', 'worker', '--model-dir', install.modelDir], {
        env, stdio: ['pipe', 'pipe', 'pipe'],
      })
    } catch (error) {
      if (this.rpcDirectory) rmSync(this.rpcDirectory, { recursive: true, force: true })
      throw error
    }
    this.shutdown.observe(this.child)
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => this.onData(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => { this.stderr = (this.stderr + chunk).slice(-4000) })
    this.child.stdin.on('error', error => this.writeFailed(error))
    this.child.on('exit', () => {
      const error = new Error('OvisOCR3 worker exited')
      this.failed ??= error
      this.failAll(error)
      if (this.rpcDirectory) void rm(this.rpcDirectory, { recursive: true, force: true }).catch(() => {})
    })
    this.child.on('error', (error) => {
      this.failed ??= error
      this.failAll(error)
    })
  }

  private writeFailed(cause: Error): void {
    this.failed ??= new Error('OvisOCR3 worker exited or closed its input', { cause })
    this.failAll(this.failed)
  }

  /** True once the child is unusable (exited, write error, or timed out). */
  get isDead(): boolean {
    return this.failed !== undefined
  }

  get gpuAllocation(): OcrAllocation {
    return this.isDead ? 'unknown' : this.allocation
  }

  recognize(bytes: Uint8Array, required: ReadonlySet<number>, force: boolean, signal?: AbortSignal): Promise<OvisResult> {
    if (this.failed !== undefined) return Promise.reject(new OvisWorkerGoneError(this.failed))
    signal?.throwIfAborted()
    // A queued owner can leave immediately without disturbing the owner
    // currently using the child. Drop its potentially large PDF reference.
    const slot: { data?: Uint8Array } = { data: bytes }
    return new Promise((resolve, reject) => {
      const cancel = () => { slot.data = undefined; reject(signal?.reason) }
      signal?.addEventListener('abort', cancel, { once: true })
      this.queue = this.queue.then(async () => {
        signal?.removeEventListener('abort', cancel)
        if (!slot.data) return
        const input = slot.data
        slot.data = undefined
        try { resolve(await this.request(input, required, force, signal)) }
        catch (error) {
          // A document error can occur after the engine started allocating.
          if (this.allocation === 'cold') this.allocation = 'unknown'
          reject(error)
        }
      })
    })
  }

  private async request(bytes: Uint8Array, required: ReadonlySet<number>, force: boolean, signal?: AbortSignal): Promise<OvisResult> {
    if (this.failed) throw new OvisWorkerGoneError(this.failed)
    const directory = await mkdtemp(join(tmpdir(), 'ovis-ocr-'))
    const input = join(directory, 'document.pdf')
    const id = `ovis-${this.nextId++}`
    let timer: NodeJS.Timeout | undefined
    const cancel = () => {
      // The worker protocol is serial and has no request-cancel verb.
      // Retire this child and let other queued owners retry on a fresh one.
      this.failed ??= new Error('OvisOCR3 request cancelled')
      this.pending.get(id)?.reject(signal?.reason ?? this.failed)
      void this.dispose().catch(reportOcrStopError)
    }
    try {
      if (this.failed) throw new OvisWorkerGoneError(this.failed)
      await writeFile(input, bytes, { signal })
      signal?.throwIfAborted()
      if (this.failed) throw new OvisWorkerGoneError(this.failed)
      return await new Promise<OvisResult>((resolve, reject) => {
        this.pending.set(id, { resolve, reject, required, force })
        signal?.addEventListener('abort', cancel, { once: true })
        timer = setTimeout(() => {
          const timeout = new OvisTimeoutError()
          this.failed ??= timeout
          reject(timeout)
          this.child.kill('SIGKILL')
        }, 15 * 60_000)
        timer.unref()
        this.child.stdin.write(
          JSON.stringify({ version: 1, id, input, ocr_only: force, dpi: 200 }) + '\n',
          error => {
            if (error == null) return
            this.writeFailed(error)
          },
        )
      })
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', cancel)
      this.pending.delete(id)
      await rm(directory, { recursive: true, force: true }).catch(() => {})
    }
  }

  private onData(chunk: string): void {
    if (this.failed) return
    try { this.reader.feed(chunk, line => this.onLine(line)) }
    catch {
      this.failed = ocrError('ocr_incomplete', 'Invalid or oversized OCR response')
      this.failAll(this.failed)
      void this.dispose().catch(reportOcrStopError)
    }
  }

  private onLine(line: string): void {
    const message = JSON.parse(line) as {
      id?: string; status?: string; pages?: number; native_pages?: number; error?: { message?: string }
      page_results?: Array<{ page?: number; text?: string; method?: string; finish_reason?: string }>
      review_pages?: number[]; complete_pages?: number; review_required?: boolean
    }
    if (!message || typeof message.id !== 'string') throw new Error('Missing OCR response id')
    const pending = this.pending.get(message.id)
    if (!pending) throw new Error('Unknown OCR response id')
    if (message.status === 'error') {
      this.pending.delete(message.id)
      pending.reject(new Error(typeof message.error?.message === 'string' ? message.error.message : 'OvisOCR3 failed'))
      return
    }
    const verified = (row: { method?: string; finish_reason?: string }) =>
      row.method === 'ovisocr3' && row.finish_reason === 'stop'
    const rows = message.page_results
    if (!Array.isArray(rows) || rows.length === 0 || !['complete', 'ok'].includes(message.status ?? '') ||
      message.pages !== rows.length || message.review_required ||
      (message.review_pages !== undefined && (!Array.isArray(message.review_pages) || message.review_pages.length)) ||
      (message.complete_pages !== undefined && message.complete_pages !== rows.length) ||
      rows.some(row => !row || !Number.isInteger(row.page) || row.page! < 1 || row.page! > rows.length ||
        ((pending.force || pending.required.has(row.page!)) && !verified(row)) ||
        typeof row.text !== 'string' || (row.finish_reason !== undefined && row.finish_reason !== 'stop') ||
        (!row.text.trim() && !(row.finish_reason === 'stop' && (row.method === 'native_pdf' || (!pending.force && !pending.required.has(row.page!)))))) ||
      new Set(rows.map(row => row.page)).size !== rows.length) {
      this.pending.delete(message.id)
      pending.reject(ocrError('ocr_incomplete', 'OCR returned incomplete or invalid page results'))
      return
    }
    const native = rows.filter(row => row.method === 'native_pdf').length
    const recognized = rows.filter(row => row.method === 'ovisocr3').length
    const count = message.native_pages
    if (count !== undefined && (!Number.isInteger(count) || count < native || count > rows.length - recognized)) {
      this.pending.delete(message.id)
      pending.reject(ocrError('ocr_incomplete', 'OCR returned inconsistent native page counts'))
      return
    }
    this.pending.delete(message.id)
    // An incomplete legacy report cannot establish a resident GPU allocation.
    if (recognized && count === native && native + recognized === rows.length) this.allocation = 'resident'
    else if (this.allocation === 'cold' && (count !== rows.length || native !== rows.length)) this.allocation = 'unknown'
    pending.resolve({ pages: rows.map(row => ({ page: row.page!, text: row.text!, ...(verified(row) && { verifiedOcr: true as const }) })), reviewPages: [] })
  }

  private failAll(error: Error): void {
    for (const [, pending] of this.pending) pending.reject(error)
    this.pending.clear()
  }

  dispose(): Promise<void> {
    if (this.stopping) return this.stopping
    this.failed ??= new Error('OvisOCR3 worker disposed')
    this.failAll(this.failed)
    this.child.stdin.end()
    this.stopping = Promise.all([this.shutdown.stop(this.child, 'SIGTERM'), this.queue]).then(async () => {
      if (this.rpcDirectory) await rm(this.rpcDirectory, { recursive: true, force: true })
    })
      .finally(() => { this.stopping = undefined })
    return this.stopping
  }
}

function reportOcrStopError(error: unknown): void { console.warn('knowledge: OCR shutdown failed', error) }
function retire(current: OvisWorker): Promise<void> {
  const ownerState = nativeState(OvisWorkers)
  if (ownerState.worker === current) ownerState.worker = undefined
  ownerState.retiringOcr.add(current)
  if (gpuEngine?.owner === ownerState) publishActivity(gpuActive, 'unknown')
  return current.dispose().then(() => { ownerState.retiringOcr.delete(current) })
}
async function drainOcr(): Promise<void> {
  const ownerState = nativeState(OvisWorkers)
  const results = await Promise.allSettled([...ownerState.retiringOcr].map(retire))
  for (const result of results) if (result.status === 'rejected') throw result.reason
}
// Disposing while another caller probes memory or waits for the shared worker
// invalidates that caller even if a new request has since started.

export type OcrAllocation = 'cold' | 'unknown' | 'resident'
// The runtime timer is independent of the installation discovery cache.
// Invalid input must never disable cleanup or overflow Node's timers.
export function ocrIdleMs(value = process.env.DSH_KNOWLEDGE_OCR_IDLE_MS): number {
  const delay = Number(value)
  return value?.trim() && Number.isSafeInteger(delay) && delay >= 0 && delay <= 2_147_483_647 ? delay : 30_000
}

type ActivityListener = (active: boolean, allocation: OcrAllocation) => void | Promise<void>
// The process selects one CUDA device. Its resident OCR model can occupy most
// of VRAM. Transfer that allocation only between documents and after exit of
// the previous mount's child. Requests from a single mount keep a warm model.
const gpuSlot = new Capacity(1)
// Includes callers waiting for the shared slot on other service mounts.
let gpuRequests = 0
let gpuEngine: { owner: OvisWorkers; identity: string; release(): Promise<void> } | undefined
let releaseSharedDevice: (() => void) | undefined

/** Optional external GPU handoff claim hook (e.g. for cooperating host services). */
export type GpuHandoffClaimer = (path: string, signal: AbortSignal) => Promise<() => void>
let customGpuHandoffClaimer: GpuHandoffClaimer | undefined

/** Inject or clear a custom GPU handoff lock claimer for `DSH_KNOWLEDGE_OCR_GPU_LOCK`. */
export function setOcrGpuHandoffClaimer(claimer: GpuHandoffClaimer | undefined): void {
  customGpuHandoffClaimer = claimer
}

function acquireSqliteLock(path: string): (() => void) | undefined {
  if (!isAbsolute(path)) throw new Error('GPU handoff path must be absolute')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE')
    return () => db.close()
  } catch (error) {
    db.close()
    if ((error as { errcode?: number }).errcode !== 5) throw error // SQLITE_BUSY
    return undefined
  }
}

async function claimOcrGpuLock(path: string, signal: AbortSignal): Promise<() => void> {
  if (customGpuHandoffClaimer) return customGpuHandoffClaimer(path, signal)
  let intent: (() => void) | undefined
  try {
    for (;;) {
      signal.throwIfAborted()
      intent ??= acquireSqliteLock(path + '.intent')
      if (intent) {
        const device = acquireSqliteLock(path)
        if (device) return () => { try { device() } finally { intent?.() } }
      }
      await delay(100, undefined, { signal })
    }
  } catch (error) {
    intent?.()
    throw error
  }
}
function releaseIfCold() {
  if (!gpuEngine && releaseSharedDevice) {
    releaseSharedDevice()
    releaseSharedDevice = undefined
  }
}
const ocrListeners = new Set<ActivityListener>()
let gpuActive = false
let gpuAllocation: OcrAllocation = 'cold'
function currentAllocation(): OcrAllocation {
  const owner = gpuEngine?.owner
  return owner?.retiringOcr.size ? 'unknown' : owner?.worker?.gpuAllocation ?? 'cold'
}
function publishActivity(active: boolean, allocation: OcrAllocation) {
  gpuActive = active
  gpuAllocation = allocation
  return Array.from(ocrListeners, listener => listener(active, allocation))
}
export function setOcrActivityListener(listener: ActivityListener): () => void {
  ocrListeners.add(listener)
  listener(gpuActive, gpuAllocation)
  return () => { ocrListeners.delete(listener) }
}

async function checkFreeMemory(limit: number, device: CudaDevice): Promise<number | undefined> {
  const deadline = Date.now() + 2_000
  for (;;) {
    const free = await device.freeMiB().catch(() => undefined)
    if (free === undefined || free >= limit || Date.now() >= deadline) return free
    await new Promise(resolve => setTimeout(resolve, 100))
  }
}

export async function beginOvisChange(): Promise<() => void> {
  const state = nativeState(OvisWorkers)
  if (state.changing || state.activeRequests) throw new OcrInstallError('ocr_busy', 'Wait for active OCR work to finish.', 409)
  state.changing = true
  const release = () => { state.changing = false; state.cached = undefined }
  try { await disposeOvis(); return release }
  catch (error) { release(); throw error }
}

export async function ovisOcrPdfPages(bytes: Uint8Array, signal?: AbortSignal, required: ReadonlySet<number> = new Set(), force = false): Promise<OvisPage[]> {
  const ownerState = nativeState(OvisWorkers)
  signal?.throwIfAborted()
  if (ownerState.changing) throw ocrError('ocr_busy', 'The OCR installation is changing')
  signal = signal ? AbortSignal.any([signal, ownerState.lifetime.signal]) : ownerState.lifetime.signal
  const started = ownerState.generation
  const install = findOvisInstall()
  if (install === undefined) {
    throw ocrError('ocr_unavailable', 'OvisOCR3 is not installed for this Harness')
  }
  const unlock = install.source === 'managed' && install.releaseDir
    ? lockOcr3Root(dirname(dirname(install.releaseDir)), 'read') : undefined
  const receipt = ownerState.cached?.receipt
  if (unlock && (!receipt || receiptIdentity(install) !== receipt)) {
    unlock()
    resetOvisInstallCache()
    throw ocrError('ocr_busy', 'The OCR installation changed before the scan started.')
  }
  const identity = JSON.stringify([install.python, install.modelDir, receipt])
  clearTimeout(ownerState.idleRelease)
  ownerState.activeRequests++
  gpuRequests++
  let releaseSlot: (() => void) | undefined
  try {
    releaseSlot = await gpuSlot.acquire(1, signal)
    signal.throwIfAborted()
    if (gpuEngine && (gpuEngine.owner !== ownerState || gpuEngine.identity !== identity)) await gpuEngine.release()
    signal.throwIfAborted()
    const lock = process.env.DSH_KNOWLEDGE_OCR_GPU_LOCK
    if (lock && !releaseSharedDevice) {
      releaseSharedDevice = await claimOcrGpuLock(lock, signal)
      signal.throwIfAborted()
    }
    gpuEngine ??= { owner: ownerState, identity, release: keepNativeOwner(releaseResidentEngine) }
    // An alternating CUDA lane stops accepting work synchronously, then
    // finishes its last batch before the first OCR request is dispatched.
    await untilAbort(Promise.all(publishActivity(true, currentAllocation())), signal)
    const result = await recognizeOnSharedWorker(install, bytes, started, signal, required, force, () => publishActivity(true, currentAllocation()))
    // Keep certified blank pages until the parser checks the source page count.
    return result.pages.map(row => ({ ...row, text: row.text.trim() })).sort((a, b) => a.page - b.page)
  } catch (error) {
    signal.throwIfAborted()
    // Do NOT dispose the shared worker here: a document-level failure (an
    // engine error result, a parse issue) leaves the child alive, and killing
    // it would fail every queued document too. Only a worker the retry helper
    // proved dead has been replaced already.
    throw error instanceof Error && (error as { code?: unknown }).code !== undefined
      ? error
      : ocrError('ocr_failed', error instanceof Error ? error.message : String(error))
  } finally {
    unlock?.()
    if (releaseSlot) {
      if (gpuEngine?.owner === ownerState && !ownerState.worker && !ownerState.retiringOcr.size) gpuEngine = undefined
      releaseIfCold()
      // A native-only child can stay alive without occupying the GPU. Failed
      // loads and unconfirmed exits still need conservative scheduling.
      try { publishActivity(false, currentAllocation()) } finally { releaseSlot() }
    }
    ownerState.activeRequests--
    gpuRequests--
    if (ownerState.activeRequests === 0 && ownerState.worker) {
      // Never pin an unverified allocation after an engine failure.
      const delay = currentAllocation() === 'unknown' ? 30_000 : ocrIdleMs()
      if (delay > 0) {
        ownerState.idleRelease = setTimeout(() => { void retireIdleOvis().catch(reportOcrStopError) }, delay)
        ownerState.idleRelease.unref()
      }
    }
  }
}

/** Let embedding reclaim only its own verified, idle OCR allocation. Hold
 * the same slot as a scan through confirmed exit. A new scan can queue
 * behind shutdown without having its lifetime or generation cancelled. */
export async function releaseIdleOvisForEmbedding(stillNeeded: () => boolean): Promise<boolean> {
  const owner = nativeState(OvisWorkers)
  const engine = gpuEngine
  if (!engine || engine.owner !== owner) return false
  const idle = () => gpuEngine === engine && !gpuRequests && !gpuActive && !owner.changing
    && currentAllocation() === 'resident' && ocrIdleMs() > 0
  if (!idle()) return false
  const unlock = await gpuSlot.acquire(1)
  try {
    // A scan can arrive, or the embedding queue can drain, during acquisition.
    if (!idle() || !stillNeeded()) return false
    await engine.release()
    return true
  } finally { unlock() }
}

async function retireIdleOvis(): Promise<void> {
  const ownerState = nativeState(OvisWorkers)
  if (ownerState.activeRequests || gpuRequests || gpuActive || ownerState.changing) return
  const unlock = await gpuSlot.acquire(1)
  try {
    if (ownerState.activeRequests || gpuRequests || gpuActive || ownerState.changing) return
    await releaseResidentEngine()
  } finally { unlock() }
}

export async function disposeOvis(): Promise<void> {
  const ownerState = nativeState(OvisWorkers)
  ownerState.generation++
  ownerState.lifetime.abort(new DOMException('OCR worker disposed', 'AbortError'))
  ownerState.lifetime = new AbortController()
  await releaseResidentEngine()
}

async function releaseResidentEngine(): Promise<void> {
  const ownerState = nativeState(OvisWorkers)
  const lease = gpuEngine
  clearTimeout(ownerState.idleRelease)
  ownerState.pendingAdmission = undefined
  const current = ownerState.worker
  if (current) await retire(current)
  await drainOcr()
  if (lease?.owner === ownerState && gpuEngine === lease && !ownerState.worker && !gpuActive) {
    gpuEngine = undefined
    releaseIfCold()
    if (!gpuActive) publishActivity(false, 'cold')
  }
}

/**
 * Run one request on the shared child, replacing it only when the child is
 * actually dead. A queued request whose worker dies (another document crashed
 * it) is retried once on a fresh child instead of being rejected. The request
 * that hit its own timeout is the exception: its promise is the only one that
 * rejects, and its dead child is not reused.
 */
async function recognizeOnSharedWorker(
  install: OvisInstall, bytes: Uint8Array, started: number, signal: AbortSignal | undefined,
  required: ReadonlySet<number>, force: boolean, notifyCold: () => void,
): Promise<OvisResult> {
  const ownerState = nativeState(OvisWorkers)
  let lastError: unknown
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (ownerState.retiringOcr.size) await untilAbort(drainOcr(), signal)
    signal?.throwIfAborted()
    if (started !== ownerState.generation) throw new Error('OvisOCR3 worker disposed')
    // A warm child may have died while this request was queued. Refresh
    // the same activity ticket before every replacement allocation.
    const cold = ownerState.worker?.gpuAllocation !== 'resident'
    if (cold) notifyCold()
    // The startup reserve applies to a cold engine. A warm engine already
    // owns its allocation and must not be denied by its own VRAM usage.
    // A native-only response leaves a live child without a CUDA model.
    // Recheck its original physical device before allowing a cold load.
    let device = ownerState.worker?.device ?? new CudaDevice(install.python, { ...process.env })
    const limit = ocrMinFreeGpuMiB()
    if (limit > 0 && cold) {
      const admission = ownerState.pendingAdmission ??= checkFreeMemory(limit, device).then(free => ({ free, device }))
      const verified = await admission.finally(() => { if (ownerState.pendingAdmission === admission) ownerState.pendingAdmission = undefined })
      signal?.throwIfAborted()
      device = verified.device
      const free = verified.free
      if (free === undefined || free < limit) {
        // A first failed scan may leave an allocation without a verified warm
        // engine. New admissions reset the idle timer, so unload it here while
        // holding the exclusive slot. The next request gets a fresh probe.
        if (ownerState.worker) await retire(ownerState.worker)
        signal?.throwIfAborted()
        if (free === undefined) throw ocrError('ocr_gpu_busy', 'Cannot verify the configured OCR GPU memory reserve')
        throw ocrError('ocr_gpu_busy', `OCR pauses while the GPU serves interactive models (${free} MiB free, ${limit} MiB required)`)
      }
    }
    signal?.throwIfAborted()
    if (started !== ownerState.generation) throw new Error('OvisOCR3 worker disposed')
    if (!ownerState.worker) {
      const env = await device.ocrWorkerEnv()
      signal?.throwIfAborted()
      if (started !== ownerState.generation) throw new Error('OvisOCR3 worker disposed')
      ownerState.worker = new OvisWorker(install, env, device)
    }
    const current = ownerState.worker
    try {
      return await current.recognize(bytes, required, force, signal)
    } catch (error) {
      lastError = error
      if (!current.isDead) throw error
      await retire(current)
      signal?.throwIfAborted()
      // This caller's own deadline (or a teardown) is not retried; every other
      // queued caller is requeued on a fresh worker.
      if (error instanceof OvisTimeoutError || (error as { code?: string })?.code === 'ocr_incomplete' || started !== ownerState.generation) throw error
      // OvisWorkerGoneError and transport errors are retried once below.
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError))
}

class OvisWorkers {
  lifetime = new AbortController()
  cached: { at: number; install?: OvisInstall; receipt: string } | undefined
  cachedKey = ''
  worker: OvisWorker | undefined
  readonly retiringOcr = new Set<OvisWorker>()
  generation = 0
  pendingAdmission: Promise<{ free: number | undefined; device: CudaDevice }> | undefined
  changing = false
  activeRequests = 0
  idleRelease: ReturnType<typeof setTimeout> | undefined
}
