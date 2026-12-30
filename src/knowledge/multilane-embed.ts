/**
 * Multi-lane local embedding accelerator.
 *
 * One worker process per lane (Intel iGPU, discrete NVIDIA GPU,
 * NPU, and N CPU instances), all fed from a single queue of individual texts.
 * An idle lane pulls the next batch (8 texts for the dynamic-shape iGPU/dGPU/
 * CPU graphs, 1 for the NPU's static graph), so the fastest device naturally
 * completes the most work while slower lanes add capacity instead of
 * serializing the queue. Results are resolved in the caller's original order.
 *
 * CPU lanes are sized to the host: each worker is compiled with
 * INFERENCE_NUM_THREADS (default 4) and the pool derives the worker count from
 * `cores - localEmbeddingCpuReserve`, so it uses the machine without
 * oversubscribing interactive work.
 *
 * The discrete GPU lane is separately spawned (OpenVINO compiles GPU.0 and
 * GPU.1 far faster in isolation than together), is admitted only while enough
 * device memory is free, and can also be parked temporarily with
 * `setMainGpuAllowed(false)` so interactive models/OCR keep the dGPU.
 *
 * After qualification every accelerator lane is calibrated against a CPU
 * reference vector from a fixed passage; a lane whose cosine similarity is
 * below 0.99 is shut down rather than mixing incompatible vector spaces.
 *
 * The pool is lazy: construction never spawns a process, so an unavailable
 * NPU, dGPU or CPU can never break plugin startup. The first embed() warms
 * every lane once; a lane that fails qualification is disabled (and logged)
 * while the remaining lanes keep serving. A lane that fails later is marked
 * dead and its in-flight texts are requeued to another live lane exactly once.
 * @module dsh-knowledge/knowledge/multilane-embed
 */

import { EmbeddingDimensionError } from './service-errors.js'
import type { OcrAllocation } from './ovis.js'
import { CudaDevice } from './cuda-device.js'
import { existsSync, readFileSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { completeIgpuModel, IgpuEmbedder, NeedsFullLength } from './igpu-embed.js'

export type EmbeddingLaneKind = 'igpu' | 'npu' | 'cpu' | 'main'

export { shouldPreemptForProvider } from './interactive-provider.js'

/** One worker slot in the pool. `device` is the user-facing status name. */
export interface EmbeddingLaneDescriptor {
  readonly kind: EmbeddingLaneKind
  readonly device: string
  readonly workerDevice: string
  readonly batchSize: number
  /** OpenVINO CPU threads for a CPU worker; absent for accelerator lanes. */
  readonly threads?: number
  /** Disjoint Linux CPU set assigned to a CPU worker (e.g. `4-7`). */
  readonly affinity?: string
}

export interface MultiLaneLogger {
  warn(message: string): void
  info?(message: string): void
}

export interface MultiLaneEmbedderOptions {
  readonly python: string
  readonly modelDir: string
  readonly workerPath: string
  /** `auto` (default), comma-separated `igpu,npu,main,cpu`, or `''` to disable. */
  readonly lanes?: string
  /** Explicit CPU worker count; unset derives it from `cores - cpuReserve`. */
  readonly cpuInstances?: number
  /** OpenVINO threads per CPU worker (default 4, minimum 2). */
  readonly cpuThreads?: number
  /** Cores reserved for system/interactive work (default 4, 0–64). */
  readonly cpuReserve?: number
  /** Pin each CPU worker to a disjoint core range with taskset (default true). */
  readonly cpuAffinity?: boolean
  /** Include the discrete GPU (GPU.1) lane in `auto` (default true). */
  readonly mainGpu?: boolean
  /** Minimum free GPU.1 memory in MiB before pulling work; 0 disables. */
  readonly mainGpuMinFreeMiB?: number
  /** Test hook: query free GPU.1 memory in MiB (defaults to nvidia-smi). */
  readonly freeMainGpuMemory?: () => Promise<number>
  /** Ask the owning service to release its idle OCR model under CUDA memory pressure. */
  readonly releaseIdleOcr?: (stillNeeded: () => boolean) => Promise<boolean>
  /** Trusted host-only CUDA runtime. Never take an interpreter from API input. */
  readonly cuda?: { python: string; modelDir: string; workerPath: string; batchSize?: number; workers?: number }
  /** Explicit model directory for the discrete-GPU lane (default: `modelDir`). */
  readonly mainGpuModelDir?: string
  /** Keep `localEmbeddingDevice` as a single-device override. */
  readonly device?: 'auto' | 'npu' | 'igpu' | 'cpu'
  /** Per-request budget; a timeout marks the lane dead like any other error. */
  readonly timeoutMs?: number
  readonly logger?: MultiLaneLogger
  readonly env?: NodeJS.ProcessEnv
  /** Test hook: force NPU availability when resolving `auto`. */
  readonly npuAvailable?: boolean
  /** Test hook: override `availableParallelism()` when sizing CPU lanes. */
  readonly cores?: number
}

export interface MultiLaneLaneStatus {
  readonly runtime?: IgpuEmbedder['runtime']
  readonly device: string
  readonly backend: 'cuda' | 'openvino'
  readonly enabled: boolean
  readonly qualified: boolean
  /** CPU lanes are the calibration reference and are always calibrated. */
  readonly calibrated: boolean
  /** Cosine similarity to the CPU reference, for calibrated accelerator lanes. */
  readonly cosine?: number
  readonly pending: number
  readonly completed: number
  /** Batches this lane has claimed from the shared queue. */
  readonly batches?: number
  /** Texts completed by this lane (same value as completed). */
  readonly texts: number
  /** Lane-local texts/second over the same short window as the pool metric. */
  readonly textsPerSecond: number
  /** CPU lanes only: OpenVINO threads this worker was compiled with. */
  readonly threads?: number
  /** Admission/pause reason for the main GPU lane. */
  readonly blockedReason?: string
  /** Last known free GPU.1 memory in MiB. */
  readonly freeMiB?: number
  /** Per-lane model directory when it differs from the pool default (GPU.1
   *  may fall back to a sibling int8 export the NVIDIA plugin can compile). */
  readonly modelDir?: string
  readonly lastError?: string
}

export interface MultiLaneStatus {
  readonly configured: string
  readonly modelDir: string
  readonly device: string
  readonly lastDevice?: string
  readonly lanes: readonly MultiLaneLaneStatus[]
  /** False while the discrete GPU lane is parked for interactive work. */
  readonly mainGpuAllowed: boolean
  /** True while CPU and discrete-GPU bulk lanes are parked for a model request. */
  readonly interactivePaused: boolean
  /** True while CPU bulk lanes are reserved for local query encoding or reranking. */
  readonly searchActive: boolean
  /** True while the discrete-GPU lane is parked for OCR. */
  readonly ocrActive: boolean
  /** Texts successfully embedded by the pool. */
  readonly texts: number
  /** Recent texts/second over the same short sliding window as the lanes. */
  readonly throughput: number
}

function parkedQueryError() {
  return Object.assign(new Error('Query embedding unavailable while the main GPU is parked'), { code: 'main_gpu_parked' })
}

const CUDA_BATCH_DEFAULT = 32

/** CUDA is enabled only by a trusted deployment environment at startup.
 * No API-supplied paths can choose the executable. */
export function cudaRuntime(workerPath: string, env = process.env): MultiLaneEmbedderOptions['cuda'] {
  const python = env.DSH_KNOWLEDGE_CUDA_PYTHON?.trim()
  const modelDir = env.DSH_KNOWLEDGE_CUDA_MODEL_DIR?.trim()
  if (!python || !modelDir || !isAbsolute(python) || !isAbsolute(modelDir)) return undefined
  return { python, modelDir, workerPath: join(dirname(workerPath), 'cuda_embed.py'),
    batchSize: Number(env.DSH_KNOWLEDGE_CUDA_BATCH ?? CUDA_BATCH_DEFAULT),
    workers: Number(env.DSH_KNOWLEDGE_CUDA_WORKERS ?? 1) }
}

export const CPU_LANE_COUNT_MAX = 16
export const CPU_LANE_BATCH = 8
export const IGPU_LANE_BATCH = 8
export const MAIN_LANE_BATCH = 8
export const NPU_LANE_BATCH = 1
export const CPU_THREADS_DEFAULT = 4
export const CPU_THREADS_MIN = 2
export const CPU_RESERVE_DEFAULT = 4
export const CPU_RESERVE_MAX = 64
export const MULTILANE_TIMEOUT_MS = 300_000
export const MAIN_GPU_ENV = 'DSH_KNOWLEDGE_ALLOW_MAIN_GPU'
export const CALIBRATION_MIN_COSINE = 0.99
export const MAIN_GPU_MIN_FREE_DEFAULT = 2048
export const MAIN_GPU_MIN_FREE_MAX = 65536
export const MAIN_GPU_MEMORY_CACHE_MS = 5_000
export const MAIN_GPU_PROBE_TIMEOUT_MS = 3_000
const MAIN_GPU_FIRST_CHANCE_MS = 50
export const THROUGHPUT_WINDOW_MS = 5_000

const WARMUP_TEXT = 'A short embedding warmup sentence.'
const CALIBRATION_TEXT = [
  'A telescope collects light from distant stars and records scientific observations.',
  'An invoice is required before an expense reimbursement can be approved.',
  'Ocean temperatures influence weather and climate patterns across the planet.',
  'Retrieval systems combine lexical and dense signals to answer questions over private documents.',
  'A careful paragraph contains enough context to exercise the embedding model properly.',
  'The archive preserves every revision so that a later reader can verify a citation.',
].join(' ')


interface CallState {
  readonly total: number
  readonly results: number[][]
  done: number
  settled: boolean
  readonly resolve: (vectors: number[][]) => void
  readonly reject: (error: unknown) => void
}

interface Job {
  readonly call: CallState
  readonly index: number
  readonly text: string
  readonly priority: 'query' | 'bulk'
  attempts: number
  fullLength?: boolean
}

/**
 * OpenVINO pads every row to the longest passage in its batch. Keep a
 * bounded lookahead and take the closest neighbours of the oldest pending
 * row. When packed CUDA is active, FIFO was faster end to end. Length is
 * a scheduling hint only. Tokenization still sees the exact text.
 */
function takeSimilar(queue: Job[], count: number): Job[] {
  const window = queue.slice(0, 128)
  const first = window.find(job => !job.call.settled)
  if (first === undefined) return []
  const target = first.text.length
  const offsets = window.map((_, index) => index).filter(i => !window[i]!.call.settled)
  offsets.sort((a, b) => Math.abs(window[a]!.text.length - target) - Math.abs(window[b]!.text.length - target))
  const selected = offsets.slice(0, count).sort((a, b) => b - a)
  return selected.map(i => queue.splice(i, 1)[0]!).reverse()
}

interface Lane extends EmbeddingLaneDescriptor {
  worker: IgpuEmbedder
  generation?: number
  activeBatch?: readonly Job[]
  cuda: boolean
  shortNpu: boolean
  reducedBatch?: boolean
  readonly replica: number
  modelDir: string
  enabled: boolean
  qualified: boolean
  calibrated: boolean
  cosine?: number
  busy: boolean
  preempted?: boolean
  currentPriority?: 'query' | 'bulk'
  pending: number
  completed: number
  batches: number
  readonly completionWindow: Array<{ at: number; count: number }>
  blockedReason?: string
  freeMiB?: number
  lastError?: string
  loop?: Promise<void>
}

interface MainGpuAdmissionResult {
  readonly allowed: boolean
  readonly freeMiB?: number
  readonly blockedReason?: string
}

/** Cached free-memory admission for the discrete GPU lane. */
class MainGpuAdmission {
  private readonly minFreeMiB: number
  private cachedAt = 0
  private cached: MainGpuAdmissionResult | undefined
  private inFlight?: Promise<MainGpuAdmissionResult>

  constructor(minFreeMiB: number, private readonly query: () => Promise<number>) {
    const requested = Number.isFinite(minFreeMiB) ? Math.trunc(minFreeMiB) : MAIN_GPU_MIN_FREE_DEFAULT
    this.minFreeMiB = Math.min(MAIN_GPU_MIN_FREE_MAX, Math.max(0, requested))
  }

  invalidate(): void {
    this.inFlight = undefined
    this.cached = undefined
  }

  get probing(): boolean { return this.inFlight !== undefined }

  /** A still-fresh result, so a lane can decide synchronously without yielding. */
  peek(now = Date.now()): MainGpuAdmissionResult | undefined {
    if (this.minFreeMiB === 0) return { allowed: true }
    return this.cached !== undefined && now - this.cachedAt < MAIN_GPU_MEMORY_CACHE_MS ? this.cached : undefined
  }

  async check(): Promise<MainGpuAdmissionResult> {
    // 0 disables admission entirely; no nvidia-smi call is made.
    if (this.minFreeMiB === 0) return { allowed: true }
    const cached = this.peek()
    if (cached !== undefined) return cached
    if (this.inFlight !== undefined) return this.inFlight
    const pending = this.probe()
    this.inFlight = pending
    const result = await pending
    if (pending === this.inFlight) {
      this.cached = result
      this.cachedAt = Date.now()
      this.inFlight = undefined
    }
    return result
  }

  private async probe(): Promise<MainGpuAdmissionResult> {
    let result: MainGpuAdmissionResult
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      // Never let a wedged nvidia-smi own the main lane forever: a probe that
      // does not answer blocks this decision for one cache window instead of
      // parking GPU.1 indefinitely with no status. The lane loop is also woken
      // periodically, so a blocked lane retries once the probe recovers.
      const probe = Promise.resolve().then(() => this.query()).then((freeMiB): MainGpuAdmissionResult => {
        if (!Number.isFinite(freeMiB) || freeMiB < 0) throw new Error(`invalid free-memory value ${String(freeMiB)}`)
        return freeMiB >= this.minFreeMiB
          ? { allowed: true, freeMiB }
          : {
              allowed: false,
              freeMiB,
              blockedReason: `main GPU has ${Math.round(freeMiB)} MiB free, below the ${this.minFreeMiB} MiB reserve`,
            }
      })
      const timeout = new Promise<MainGpuAdmissionResult>(resolve => {
        timer = setTimeout(() => resolve({
          allowed: false,
          blockedReason: `main GPU free memory probe did not answer within ${MAIN_GPU_PROBE_TIMEOUT_MS} ms`,
        }), MAIN_GPU_PROBE_TIMEOUT_MS)
        timer.unref?.()
      })
      result = await Promise.race([probe, timeout])
    } catch (error) {
      // A missing/broken nvidia-smi must block, never throw into the scheduler.
      result = { allowed: false, blockedReason: `main GPU free memory unavailable: ${errorMessage(error)}` }
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
    return result
  }
}

function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  if (left.length === 0 || left.length !== right.length) return Number.NaN
  let dot = 0
  let leftNorm = 0
  let rightNorm = 0
  for (let index = 0; index < left.length; index++) {
    const a = left[index]
    const b = right[index]
    if (a === undefined || b === undefined || !Number.isFinite(a) || !Number.isFinite(b)) return Number.NaN
    dot += a * b
    leftNorm += a * a
    rightNorm += b * b
  }
  if (leftNorm === 0 || rightNorm === 0) return Number.NaN
  return dot / (Math.sqrt(leftNorm) * Math.sqrt(rightNorm))
}

function pushCompletion(window: Array<{ at: number; count: number }>, count: number, now = Date.now()): void {
  if (count <= 0) return
  window.push({ at: now, count })
  while (window.length > 0 && now - window[0]!.at > THROUGHPUT_WINDOW_MS) window.shift()
}

function windowThroughput(window: readonly { at: number; count: number }[], now = Date.now()): number {
  const recent = window.filter(entry => now - entry.at <= THROUGHPUT_WINDOW_MS)
  const oldest = recent[0]
  if (oldest === undefined) return 0
  const seconds = Math.max(250, now - oldest.at) / 1000
  return recent.reduce((sum, entry) => sum + entry.count, 0) / seconds
}

export interface EmbeddingCpuTopology {
  /** Number of CPU worker processes. */
  readonly count: number
  /** OpenVINO threads per worker. */
  readonly threads: number
  /** Total CPU threads available for embedding work (cores - reserve). */
  readonly budget: number
  /** First core in the CPU budget: the reserve is left to the system. */
  readonly offset: number
}

function finiteNumber(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isFinite(value) ? value : fallback
}

function clampInteger(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.trunc(value)))
}

/**
 * Size CPU lanes from the host. Batch-8 CPU embedding does not scale with
 * thread count beyond ~4 threads, so the default is several 4-thread workers
 * rather than one wide worker. Reserve keeps interactive/system work free;
 * an explicit `instances` count overrides the derived worker count but is
 * still capped so `count * threads` never exceeds the budget.
 */
export function resolveEmbeddingCpuTopology(options: {
  readonly cores?: number
  readonly reserve?: number
  readonly threads?: number
  readonly instances?: number
} = {}): EmbeddingCpuTopology {
  const cores = Math.max(1, Math.floor(finiteNumber(options.cores, availableParallelism())))
  const reserve = clampInteger(finiteNumber(options.reserve, CPU_RESERVE_DEFAULT), 0, CPU_RESERVE_MAX)
  // Honor single-core cgroups. A larger host keeps at least two threads.
  const effectiveReserve = Math.min(reserve, Math.max(0, cores - 2))
  const budget = cores - effectiveReserve
  const threads = clampInteger(finiteNumber(options.threads, CPU_THREADS_DEFAULT), CPU_THREADS_MIN, 64)
  const maxWorkers = Math.max(1, Math.floor(budget / threads))
  const requested = options.instances === undefined
    ? maxWorkers
    : clampInteger(options.instances, 1, CPU_LANE_COUNT_MAX)
  const count = Math.min(CPU_LANE_COUNT_MAX, maxWorkers, requested)
  const effectiveThreads = Math.min(threads, Math.max(1, Math.floor(budget / count)))
  return { count, threads: effectiveThreads, budget, offset: effectiveReserve }
}

/** `/dev/accel0` (and the newer per-class directory) marks a usable NPU. */
export function npuDevicePresent(): boolean {
  return existsSync('/dev/accel0') || existsSync('/dev/accel/accel0')
}

function igpuDescriptor(): EmbeddingLaneDescriptor {
  return { kind: 'igpu', device: 'GPU.0', workerDevice: 'igpu', batchSize: IGPU_LANE_BATCH }
}

function mainDescriptor(): EmbeddingLaneDescriptor {
  return { kind: 'main', device: 'GPU.1', workerDevice: 'main', batchSize: MAIN_LANE_BATCH }
}

function npuDescriptor(): EmbeddingLaneDescriptor {
  return { kind: 'npu', device: 'NPU', workerDevice: 'npu', batchSize: NPU_LANE_BATCH }
}

function cpuDescriptor(threads: number, affinity?: string): EmbeddingLaneDescriptor {
  return { kind: 'cpu', device: 'CPU', workerDevice: 'cpu', batchSize: CPU_LANE_BATCH, threads, ...(affinity !== undefined ? { affinity } : {}) }
}

// Linux reports the number of schedulable CPUs independently of their IDs.
// A container allowed only 8-15 must never try to pin a worker to CPU 0.
export function parseAllowedCpus(list: string): number[] {
  const result: number[] = []
  for (const range of list.trim().split(',')) {
    if (!/^\d+(?:-\d+)?$/.test(range)) return []
    const [start, last] = range.split('-').map(Number)
    const end = last ?? start!
    if (end < start! || end > 65535 || start! <= (result.at(-1) ?? -1)) return []
    for (let id = start!; id <= end; id++) result.push(id)
  }
  return result
}

function allowedCpuIds(): number[] {
  if (process.platform !== 'linux') return []
  try {
    const list = /^Cpus_allowed_list:\s*(.+)$/m.exec(readFileSync('/proc/self/status', 'utf8'))?.[1]
    return list === undefined ? [] : parseAllowedCpus(list)
  } catch { return [] }
}

function cpuDescriptors(topology: EmbeddingCpuTopology, pinCpus: boolean, ids: number[]): EmbeddingLaneDescriptor[] {
  return Array.from({ length: topology.count }, (_, index) => {
    const start = topology.offset + index * topology.threads
    const group = ids.slice(start, start + topology.threads)
    const contiguous = group.length === topology.threads && group[group.length - 1] === group[0]! + group.length - 1
    const affinity = !pinCpus || group.length !== topology.threads ? undefined
      : contiguous ? `${group[0]}-${group.at(-1)}` : group.join(',')
    return cpuDescriptor(topology.threads, affinity)
  })
}

/**
 * Resolve a lane topology from the configured spec. `auto` probes the NPU
 * (`/dev/accel0`) and includes the discrete GPU when `mainGpu` allows it, then
 * sizes CPU workers from the host. Explicit specs name lanes directly so an
 * operator can, for example, leave the iGPU free and run `cpu:2,npu`.
 * `localEmbeddingDevice` remains a single-device override and never selects
 * the dGPU (explicit cpu/igpu/npu modes must not touch GPU.1).
 */
export function resolveEmbeddingLaneDescriptors(options: {
  readonly lanes?: string
  readonly cpuInstances?: number
  readonly cpuThreads?: number
  readonly cpuReserve?: number
  readonly cpuAffinity?: boolean
  readonly mainGpu?: boolean
  readonly device?: 'auto' | 'npu' | 'igpu' | 'cpu'
  readonly cores?: number
  readonly npuAvailable?: boolean
} = {}): EmbeddingLaneDescriptor[] {
  const device = options.device ?? 'auto'
  const mainGpu = options.mainGpu !== false
  const pinCpus = options.cpuAffinity !== false
  const ids = !pinCpus ? [] : options.cores === undefined ? allowedCpuIds()
    : Array.from({ length: clampInteger(finiteNumber(options.cores, 1), 1, 65536) }, (_, i) => i)
  const topology = (instances?: number): EmbeddingCpuTopology => resolveEmbeddingCpuTopology({
    cores: options.cores,
    reserve: options.cpuReserve,
    threads: options.cpuThreads,
    instances,
  })
  if (device !== 'auto') {
    if (device === 'cpu') return cpuDescriptors(topology(options.cpuInstances), pinCpus, ids)
    if (device === 'igpu') return [igpuDescriptor()]
    return [npuDescriptor()]
  }
  const spec = (options.lanes ?? 'auto').trim()
  if (spec === '') return []
  if (spec.toLowerCase() === 'auto') {
    const npuAvailable = options.npuAvailable ?? npuDevicePresent()
    const descriptors: EmbeddingLaneDescriptor[] = [igpuDescriptor()]
    if (npuAvailable) descriptors.push(npuDescriptor())
    if (mainGpu) descriptors.push(mainDescriptor())
    descriptors.push(...cpuDescriptors(topology(options.cpuInstances), pinCpus, ids))
    return descriptors
  }
  let igpu = false
  let npu = false
  let main = false
  let wantCpu = false
  let cpuCount: number | undefined
  for (const raw of spec.split(',')) {
    const token = raw.trim().toLowerCase()
    if (token === '') continue
    if (token === 'igpu') { igpu = true; continue }
    if (token === 'npu') { npu = true; continue }
    if (token === 'main' || token === 'gpu1' || token === 'gpu.1') { main = true; continue }
    const cpu = /^cpu(?::(\d+))?$/.exec(token)
    if (cpu !== null) {
      wantCpu = true
      if (cpu[1] !== undefined) {
        cpuCount = Math.max(cpuCount ?? 0, clampInteger(Number(cpu[1]), 1, CPU_LANE_COUNT_MAX))
      }
    }
    // Unknown tokens are ignored rather than thrown, so a typo in a deployment
    // config can never take the plugin down during configuration load.
  }
  const descriptors: EmbeddingLaneDescriptor[] = []
  if (igpu) descriptors.push(igpuDescriptor())
  if (npu) descriptors.push(npuDescriptor())
  if (main && mainGpu) descriptors.push(mainDescriptor())
  if (wantCpu) descriptors.push(...cpuDescriptors(topology(cpuCount ?? options.cpuInstances), pinCpus, ids))
  return descriptors
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function validVector(value: unknown): value is number[] {
  return Array.isArray(value)
    && value.length > 0
    && value.every(item => typeof item === 'number' && Number.isFinite(item))
}

/** Per-lane worker environment: dGPU opt-in and CPU thread budget. */
function laneEnvironment(options: MultiLaneEmbedderOptions, descriptor: EmbeddingLaneDescriptor): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...options.env }
  if (descriptor.kind === 'main') env[MAIN_GPU_ENV] = '1'
  if (descriptor.kind === 'cpu' && descriptor.threads !== undefined) {
    env.INFERENCE_NUM_THREADS = String(descriptor.threads)
    // Some OpenVINO CPU builds still consult OpenMP first; set both so a
    // worker never grabs more cores than its lane was sized for.
    env.OMP_NUM_THREADS = String(descriptor.threads)
  }
  return env
}

/**
 * A pool of OpenVINO workers sharing one work queue. The public shape matches
 * `IgpuEmbedder` (`embed`, `status`, `dispose`) so it can replace it behind
 * a service-owned binding shared by search and indexing.
 */
export class MultiLaneEmbedder {
  private readonly lanes: Lane[]
  private readonly queryQueue: Job[] = []
  private readonly bulkQueue: Job[] = []
  private readonly waiters: Array<{ wake: () => void; main: boolean }> = []
  private readonly activeCalls = new Set<CallState>()
  private readonly timeoutMs: number
  private readonly mainDevice: CudaDevice
  private readonly mainAdmission: MainGpuAdmission
  private mainFirstUntil = 0
  private lastMainAdmissionAllowed: boolean | undefined
  private ready: Promise<void> | undefined
  private initialized = false
  private starting = false
  private interruptedStartup = false
  private startingCalls = 0
  private startingQueries = 0
  private startupQueryEpoch = new AbortController()
  private liveFailure: Error | undefined
  private disposed = false
  private stopping?: Promise<void>
  private mainGeneration = 0
  private mainPaused = false
  private readonly alternate = process.env.DSH_KNOWLEDGE_OCR_GPU_MODE === 'alternate'
  private readonly cudaWork = new Set<Promise<number[][]>>()
  private ocrPaused = false
  private ocrRunning = false
  private ocrAllocation: OcrAllocation = 'cold'
  private coldOcrUntil = 0
  private idleOcrReleaseAt?: number
  private interactiveMainPaused = false
  private cpuPaused = false
  private toolWriteActive = false
  private searchPaused = false
  private searchHolders = 0
  private cpuReference?: number[]
  private calibrationWorker?: IgpuEmbedder
  private temporaryReference?: Promise<void>

  get hasMainGpu(): boolean { return this.lanes.some(lane => lane.kind === 'main') }
  private lastDevice: string | undefined
  private totalTexts = 0
  private readonly completionWindow: Array<{ at: number; count: number }> = []

  constructor(private readonly options: MultiLaneEmbedderOptions) {
    this.timeoutMs = options.timeoutMs ?? MULTILANE_TIMEOUT_MS
    // Discovery uses only the standard library and CUDA driver. The
    // optional Torch interpreter may be absent when OpenVINO takes over.
    this.mainDevice = new CudaDevice(options.python, { ...process.env, ...options.env })
    this.mainAdmission = new MainGpuAdmission(
      options.mainGpuMinFreeMiB ?? MAIN_GPU_MIN_FREE_DEFAULT,
      options.freeMainGpuMemory ?? (() => this.mainDevice.freeMiB()),
    )
    const descriptors = resolveEmbeddingLaneDescriptors({
      lanes: options.lanes,
      cpuInstances: options.cpuInstances,
      cpuThreads: options.cpuThreads,
      cpuReserve: options.cpuReserve,
      cpuAffinity: options.cpuAffinity,
      mainGpu: options.mainGpu,
      device: options.device,
      npuAvailable: options.npuAvailable,
      cores: options.cores,
    })
    const hasFullWorker = descriptors.some(d => d.kind === 'cpu' || d.kind === 'igpu')
    const cudaWorkers = clampInteger(finiteNumber(options.cuda?.workers, 1), 1, 3)
    this.lanes = descriptors.flatMap(descriptor => {
      const count = descriptor.kind === 'main' && options.cuda !== undefined ? cudaWorkers : 1
      return Array.from({ length: count }, (_, replica) => ({ descriptor, replica }))
    }).map(({ descriptor, replica }) => {
      const shortNpu = descriptor.kind === 'npu' && hasFullWorker
      const cuda = descriptor.kind === 'main' && options.cuda !== undefined
      const modelDir = cuda ? options.cuda!.modelDir
        : descriptor.kind === 'main' ? options.mainGpuModelDir ?? options.modelDir : options.modelDir
      return {
        ...descriptor,
        modelDir,
        cuda,
        replica,
        shortNpu,
        worker: this.createWorker(descriptor, modelDir, cuda, shortNpu),
        enabled: true,
        qualified: false,
        calibrated: descriptor.kind === 'cpu',
        busy: false,
        pending: 0,
        completed: 0,
        batches: 0,
        completionWindow: [],
      }
    })
  }

  private createWorker(descriptor: EmbeddingLaneDescriptor, modelDir: string, cuda = false, shortNpu = false): IgpuEmbedder {
    const runtime = cuda ? this.options.cuda! : this.options
    return new IgpuEmbedder({
      python: runtime.python,
      modelDir,
      workerPath: runtime.workerPath,
      device: descriptor.workerDevice,
      timeoutMs: this.timeoutMs,
      ...(descriptor.kind === 'main' ? { deviceEnvironment: (env: NodeJS.ProcessEnv) => this.mainDevice.workerEnv(env) } : {}),
      env: { ...laneEnvironment(this.options, descriptor), DSH_KNOWLEDGE_SHORT_NPU: shortNpu ? '1' : '0' },
      affinity: descriptor.affinity,
    })
  }

  /** Candidate order is explicit CUDA, the configured IR, then a calibrated
   * sibling int8 IR. A pause during a failed compile must not spawn another child. */
  private mainGpuFallbacks(lane: Lane): string[] {
    if (lane.kind !== 'main' || lane.replica > 0) return []
    const modelDir = this.options.mainGpuModelDir ?? this.options.modelDir
    const candidates = new Set([`${modelDir}-int8`, join(dirname(modelDir), 'model-int8')])
    candidates.delete(modelDir)
    return [
      ...(lane.cuda ? [modelDir] : []),
      ...[...candidates].filter(completeIgpuModel),
    ]
  }

  // A chat turn can synchronously await a write tool. Let one CPU drain
  // the queue (including earlier writes holding locks) until the tool exits.
  // On main-only hardware keep operator, memory and OCR admission in force.
  setToolWriteActive(active: boolean): void {
    if (active === this.toolWriteActive) return
    this.toolWriteActive = active
    if (!active && this.cpuPaused) this.preemptForInteractive()
    else this.notify()
  }

  private toolCpu(lane: Lane): boolean {
    return this.toolWriteActive && lane === this.lanes.find(other => other.enabled && other.kind === 'cpu')
  }

  private mainParked(): boolean {
    return this.mainPaused || this.ocrPaused || (this.interactiveMainPaused &&
      (!this.toolWriteActive || this.lanes.some(lane => lane.enabled && lane.kind !== 'main')))
  }

  // The interactive turn holding the GPU may itself be awaiting search.
  // Bulk work can wait for release, but those queries must settle now.
  private queryBlockedByMainHold(): boolean {
    return this.mainParked() && this.lanes.some(lane => lane.enabled && lane.kind === 'main')
      && !this.lanes.some(lane => lane.enabled && lane.kind !== 'main')
  }

  /** Park (false) or resume (true) the GPU.1 lane; its unfinished jobs return to the queue. */
  setMainGpuAllowed(allowed: boolean): void {
    const paused = !allowed
    if (this.mainPaused === paused) return
    this.mainPaused = paused
    if (paused) this.releaseMainGpu('embedding lane disabled by operator')
    else this.mainAdmission.invalidate()
    // Wake the main loop so a paused lane stops pulling and a resumed one
    // starts pulling immediately; the other lanes need no wake-up.
    this.notify()
  }

  pauseMainGpu(): void {
    this.setMainGpuAllowed(false)
  }

  /**
   * Only share with an already-resident OCR engine, and only with a single
   * CUDA worker behind a real VRAM check. A cold OCR model must allocate
   * before CUDA can size its embedding batch against the remaining space.
   */
  setOcrActive(active: boolean, allocation: OcrAllocation = 'cold'): void | Promise<void> {
    const resident = allocation === 'resident'
    const main = this.lanes.filter(lane => lane.enabled && lane.kind === 'main')
    const share = resident && main.length === 1 && main[0]?.cuda === true
      && (this.options.mainGpuMinFreeMiB ?? MAIN_GPU_MIN_FREE_DEFAULT) > 0
    const parkWarm = share && active && this.alternate
    const pause = parkWarm || ((active || allocation !== 'cold') && !share)
    // A cold Ovis process imports and initializes its engine on the host.
    // Saturating memory bandwidth with every CPU model at this point can
    // delay the return of the much faster CUDA worker by more than a minute.
    // Give it a bounded startup window. Never extend it on repeated signals.
    const cold = active && !resident && main.some(lane => lane.cuda)
      && this.lanes.some(lane => lane.kind === 'igpu' && lane.enabled)
    if (this.ocrRunning === active && this.ocrAllocation === allocation && this.ocrPaused === pause && cold === (this.coldOcrUntil !== 0)) return
    this.coldOcrUntil = cold ? this.coldOcrUntil || performance.now() + 90_000 : 0
    // Keep the model warm between nearby scans. Only a shareable, idle
    // allocation can be reclaimed after a full memory-check interval.
    this.idleOcrReleaseAt = share && !active ? performance.now() + MAIN_GPU_MEMORY_CACHE_MS : undefined
    this.ocrRunning = active
    this.ocrAllocation = allocation
    this.ocrPaused = pause
    if (pause && !parkWarm) this.releaseMainGpu('embedding lane preempted for OCR')
    else this.mainAdmission.invalidate()
    this.notify()
    if (parkWarm && this.cudaWork.size) return Promise.allSettled(this.cudaWork).then(() => {})
  }

  // Include qualification and calibration in the handoff, not just bulk work.
  private async runEmbedding(lane: Lane, texts: string[]) {
    const task = lane.worker.embed(texts)
    if (!this.alternate || !lane.cuda) return task
    this.cudaWork.add(task)
    try { return await task }
    finally { this.cudaWork.delete(task) }
  }

  private invalidate(lane: Lane): void {
    lane.qualified = false
    lane.calibrated = false
    lane.cosine = undefined
    lane.generation = undefined
  }

  private current(lane: Lane): boolean {
    return lane.qualified && lane.generation !== undefined && lane.generation === lane.worker.generation
  }

  /** Even an idle or still compiling worker owns VRAM. Requalify on return. */
  private releaseMainGpu(reason: string): void {
    this.mainGeneration++
    this.mainAdmission.invalidate()
    for (const lane of this.lanes) {
      if (lane.kind !== 'main' || !lane.enabled) continue
      if (lane.busy) lane.preempted = true
      this.invalidate(lane)
      lane.worker.interrupt(reason)
    }
  }

  /** Free CPU lanes for local query encoding or reranking. Other lanes can continue in a warm pool.
   * Bulk-only startup waits for the reservation to clear. */
  setSearchActive(active: boolean): void {
    // Searches can overlap; only the last one finishing may resume bulk work.
    this.searchHolders = Math.max(0, this.searchHolders + (active ? 1 : -1))
    const paused = this.searchHolders > 0
    if (this.searchPaused === paused) return
    this.searchPaused = paused
    if (paused) {
      if (!this.startingQueries) this.stopStartup()
      for (const lane of this.lanes) {
        // Never discard a query embedding: the search that owns it is waiting
        // on the result. Only bulk batches yield to the search.
        if (lane.kind !== 'cpu' || !lane.busy || lane.preempted === true) continue
        if (lane.currentPriority === 'query') continue
        lane.preempted = true
        this.invalidate(lane)
        lane.worker.interrupt('embedding lane preempted for local search')
      }
    }
    this.notify()
  }

  /**
   * Drop bulk work from the discrete GPU and the CPU lanes for an interactive
   * model request. In-flight batches are discarded, not completed: their texts
   * go back to the queue and are picked up by the iGPU/NPU lanes or by the
   * paused lanes once the request finishes. A model call needs both the
   * dedicated GPU and CPU cores immediately, so finishing a batch first is not
   * acceptable.
   */
  preemptForInteractive(): void {
    this.cpuPaused = true
    if (!this.startingQueries && !this.toolWriteActive) this.stopStartup()
    this.interactiveMainPaused = true
    if (this.mainParked()) this.releaseMainGpu('embedding lane preempted for an interactive model')
    for (const lane of this.lanes) {
      if (lane.kind !== 'cpu' || !lane.busy || lane.preempted === true) continue
      // A query already in flight keeps its lane: interactive work needs the
      // result, and dropping it would only delay the turn.
      if (lane.currentPriority === 'query' || this.toolCpu(lane)) continue
      lane.preempted = true
      this.invalidate(lane)
      lane.worker.interrupt('embedding lane preempted for an interactive model')
    }
    this.notify()
  }

  /** Resume bulk work on the discrete GPU and CPU lanes after a model request. */
  resumeAfterInteractive(): void {
    if (!this.cpuPaused && !this.interactiveMainPaused) return
    this.cpuPaused = false
    this.interactiveMainPaused = false
    this.notify()
  }

  resumeMainGpu(): void {
    this.setMainGpuAllowed(true)
  }

  /** Snapshot for diagnostics; never spawns a worker. */
  status(): MultiLaneStatus {
    const npu = this.qualifiedNpu()
    return {
      configured: this.options.lanes ?? 'auto',
      modelDir: this.options.modelDir,
      device: this.options.device ?? 'auto',
      lastDevice: this.lastDevice,
      lanes: this.lanes.map(lane => {
        const paused = lane.kind === 'main' && this.mainParked()
        const blockedReason = paused ? (this.ocrPaused ? 'main GPU paused for OCR'
          : this.mainPaused ? 'main GPU paused by operator' : 'main GPU paused for interactive work')
          : this.queryOnlyReason(lane, npu) ?? lane.blockedReason
        return {
          device: lane.device,
          backend: lane.cuda ? 'cuda' : 'openvino',
          ...(lane.worker.runtime ? { runtime: lane.worker.runtime } : {}),
          enabled: lane.enabled,
          qualified: this.current(lane),
          calibrated: this.current(lane) && lane.calibrated,
          ...(lane.cosine !== undefined ? { cosine: lane.cosine } : {}),
          pending: lane.pending,
          completed: lane.completed,
          batches: lane.batches,
          texts: lane.completed,
          textsPerSecond: windowThroughput(lane.completionWindow),
          ...(lane.threads !== undefined ? { threads: lane.threads } : {}),
          ...(blockedReason !== undefined ? { blockedReason } : {}),
          ...(lane.freeMiB !== undefined ? { freeMiB: lane.freeMiB } : {}),
          ...(lane.modelDir !== this.options.modelDir ? { modelDir: lane.modelDir } : {}),
          ...(lane.lastError !== undefined ? { lastError: lane.lastError } : {}),
        }
      }),
      mainGpuAllowed: this.hasMainGpu && !this.mainParked(),
      ocrActive: this.ocrRunning,
      interactivePaused: this.cpuPaused,
      searchActive: this.searchPaused,
      texts: this.totalTexts,
      throughput: this.currentThroughput(),
    }
  }

  async embed(texts: readonly string[], priority: 'bulk' | 'query' = 'bulk', signal?: AbortSignal): Promise<number[][]> {
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    if (texts.length === 0) return []
    if (priority === 'query' && this.queryBlockedByMainHold()) throw parkedQueryError()
    // A query budget starts before initial model load and calibration.
    if (priority === 'query') signal = AbortSignal.any([...(signal ? [signal] : []), AbortSignal.timeout(300_000)])
    if (!this.initialized) await this.awaitStartup(priority, signal)
    signal?.throwIfAborted()
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    if (this.liveFailure !== undefined) throw this.liveFailure
    if (!this.lanes.some(lane => lane.enabled)) {
      throw new Error('multi-lane embedding has no live lanes')
    }
    let resolveCall!: (vectors: number[][]) => void
    let rejectCall!: (error: unknown) => void
    const promise = new Promise<number[][]>((resolve, reject) => {
      resolveCall = resolve
      rejectCall = reject
    })
    const call: CallState = {
      total: texts.length,
      results: new Array<number[]>(texts.length),
      done: 0,
      settled: false,
      resolve: resolveCall,
      reject: rejectCall,
    }
    this.activeCalls.add(call)
    // A query must never wait forever for a lane; a stuck lane would otherwise
    // keep searchActive set and block every later import. Bulk embedding is
    // bounded by each worker call's own timeout and is deliberately not given
    // a 5-minute total: a large document batch can legitimately exceed it.
    const cancel = () => {
      this.fail(call, signal?.reason)
      for (const queue of [this.queryQueue, this.bulkQueue]) {
        for (let i = queue.length - 1; i >= 0; i--) if (queue[i]!.call === call) queue.splice(i, 1)
      }
      // Never interrupt a shared batch that still has a live consumer.
      for (const lane of this.lanes) {
        if (!lane.activeBatch?.some(job => job.call === call) || !lane.activeBatch.every(job => job.call.settled)) continue
        lane.preempted = true
        this.invalidate(lane)
        lane.worker.interrupt('embedding request cancelled')
      }
      this.notify()
    }
    signal?.addEventListener('abort', cancel, { once: true })
    const jobs = texts.map((text, index): Job => ({ call, index, text, priority, attempts: 0 }))
    // Bound the first claim after idle. Further arrivals cannot extend the
    // window while work is queued or a slow memory probe is still running.
    if (!this.queryQueue.length && !this.bulkQueue.length && !this.mainAdmission.probing) {
      this.mainFirstUntil = performance.now() + MAIN_GPU_FIRST_CHANCE_MS
    }
    if (priority === 'query') this.queryQueue.push(...jobs)
    else this.bulkQueue.push(...jobs)
    this.notify()
    try { return await promise } finally { signal?.removeEventListener('abort', cancel) }
  }

  dispose(): Promise<void> {
    if (this.stopping) return this.stopping
    this.disposed = true
    this.calibrationWorker?.interrupt('embedding pool disposed')
    const error = new Error('multi-lane embedder disposed')
    this.failQueued(error)
    for (const call of [...this.activeCalls]) this.fail(call, error)
    this.notify()
    this.stopping = this.stopWorkers().finally(() => { this.stopping = undefined })
    return this.stopping
  }

  private async stopWorkers(): Promise<void> {
    // An interrupted temporary reference still owns a child until exit is
    // confirmed. Join its existing shutdown, or retry a previous failed stop.
    const results = await Promise.allSettled([
      this.temporaryReference ?? this.releaseCalibrationWorker(),
      ...this.lanes.map(lane => lane.worker.dispose()),
    ])
    for (const result of results) if (result.status === 'rejected') throw result.reason
    await Promise.allSettled([this.ready, ...this.lanes.map(lane => lane.loop)])
    this.lanes.length = 0
    this.waiters.length = 0
  }

  private stopStartup(): void {
    if (!this.starting || this.initialized || this.interruptedStartup) return
    this.interruptedStartup = true
    this.calibrationWorker?.interrupt('embedding startup interrupted')
    this.cpuReference = undefined
    this.mainGeneration++
    this.mainAdmission.invalidate()
    for (const lane of this.lanes) {
      this.invalidate(lane)
      lane.worker.interrupt('embedding startup interrupted')
    }
  }

  private async awaitStartup(priority: 'bulk' | 'query', signal?: AbortSignal): Promise<void> {
    this.startingCalls++
    if (priority === 'query') {
      this.startingQueries++
      const hold = this.startupQueryEpoch.signal
      signal = signal ? AbortSignal.any([signal, hold]) : hold
    }
    this.notify()
    let abort: (() => void) | undefined
    try {
      const ready = this.ready ??= this.initialize()
      if (!signal) return await ready
      await new Promise<void>((resolve, reject) => {
        abort = () => reject(signal.reason)
        signal.addEventListener('abort', abort, { once: true })
        ready.then(resolve, reject)
        if (signal.aborted) abort()
      })
    } finally {
      if (abort) signal?.removeEventListener('abort', abort)
      this.startingCalls--
      if (priority === 'query') this.startingQueries--
      if (this.startupBlocked()) this.stopStartup()
    }
  }

  private startupBlocked(): boolean {
    return !this.startingCalls || this.queryBlockedByMainHold()
      || (!this.startingQueries && ((this.cpuPaused && !this.toolWriteActive) || this.searchPaused))
  }

  private async initialize(): Promise<void> {
    while (!this.disposed) {
      if (this.startupBlocked()) {
        await this.waitForWork()
        continue
      }
      this.starting = true
      this.interruptedStartup = false
      try {
        await this.start()
        if (this.initialized) return
      } catch (error) {
        if (!this.interruptedStartup) throw error
      } finally { this.starting = false }
    }
    throw new Error('multi-lane embedder disposed')
  }

  private async start(): Promise<void> {
    if (this.lanes.length === 0) {
      throw new Error('multi-lane embedding is not configured with any lanes')
    }
    if (this.interruptedStartup) return
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    const firstCpu = this.lanes.find(lane => lane.enabled && lane.kind === 'cpu')
    await Promise.all(this.lanes.map(async lane => {
      if (!lane.enabled) return
      if (lane.kind === 'cpu' && (this.cpuPaused || this.searchPaused) && lane !== firstCpu) return
      if (lane.kind === 'main') {
        if (this.mainParked()) return
        const generation = this.mainGeneration
        const admission = this.coldAdmission(lane, await this.mainAdmission.check())
        if (generation !== this.mainGeneration) return
        this.applyMainAdmission(lane, admission)
        if (!admission.allowed || this.mainParked() || this.disposed) return
      }
      await this.qualify(lane)
    }))
    if (this.interruptedStartup) return
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    // Calibration runs once per pool, after every lane is warm and before any
    // lane starts pulling real work. Disabled lanes never serve.
    await this.calibrate()
    if (this.interruptedStartup) return
    if (this.disposed) throw new Error('multi-lane embedder disposed')
    // A memory-blocked main lane stays cold until admission succeeds.
    const live = this.lanes.filter(lane => lane.enabled && (lane.qualified || lane.kind === 'main' || lane.kind === 'cpu'))
    if (live.length === 0) {
      const detail = this.lanes
        .map(lane => `${lane.device}: ${lane.lastError ?? 'unavailable'}`)
        .join('; ')
      throw new Error(`multi-lane embedding is unavailable (${detail})`)
    }
    // Fill the admission cache before the first batch so the main lane can
    // compete for it instead of yielding to CPU/iGPU while nvidia-smi runs.
    const mainLanes = live.filter(lane => lane.kind === 'main' && lane.qualified)
    if (mainLanes.length && !this.mainParked()) {
      this.mainAdmission.invalidate()
      const admission = await this.mainAdmission.check()
      if (this.interruptedStartup) return
      if (this.disposed) throw new Error('multi-lane embedder disposed')
      for (const lane of mainLanes) this.applyMainAdmission(lane, admission)
    }
    this.initialized = true
    for (const lane of live) {
      lane.loop = this.runLane(lane).catch(error => {
        lane.enabled = false
        lane.qualified = false
        lane.lastError = errorMessage(error)
        this.options.logger?.warn(`knowledge: embedding lane ${lane.device} stopped: ${lane.lastError}`)
        if (!this.lanes.some(candidate => candidate.enabled)) this.failQueued(error instanceof Error ? error : new Error(errorMessage(error)))
      })
    }
    this.options.logger?.info?.(`knowledge: multi-lane embedding ready (${live.map(lane => lane.device).join(', ')})`)
  }

  /** Spawn one worker and prove it with a short text; never throws. */
  private async qualify(lane: Lane): Promise<void> {
    const generation = this.mainGeneration
    const interrupted = (): boolean => this.disposed || this.interruptedStartup ||
      (lane.kind === 'main' && (this.mainParked() || generation !== this.mainGeneration))
    let failure: unknown
    try {
      await this.warmLane(lane)
      return
    } catch (error) {
      failure = error
    }
    if (lane.shortNpu && !interrupted()) {
      await this.restoreFullNpu(lane)
      return
    }
    // A failed CUDA runtime or an unsupported IR must not disable the
    // remaining candidates. Each alternative must still pass calibration.
    for (const fallback of this.mainGpuFallbacks(lane)) {
      if (interrupted()) return
      const reason = errorMessage(failure)
      this.options.logger?.warn(`knowledge: embedding lane ${lane.device} failed to qualify with ${lane.modelDir}: ${reason}; retrying with ${fallback}`)
      try { await lane.worker.dispose() } catch (error) {
        this.disableLane(lane, errorMessage(error))
        return
      }
      if (interrupted()) return
      lane.cuda = false
      lane.worker = this.createWorker(lane, fallback)
      lane.modelDir = fallback
      // Only native CUDA qualifies for co-residency. A failed native load
      // must not start an OpenVINO compiler beside a running OCR engine.
      if (this.ocrRunning || this.ocrAllocation !== 'cold') {
        this.setOcrActive(this.ocrRunning, this.ocrAllocation)
        return
      }
      try {
        await this.warmLane(lane)
        this.options.logger?.info?.(`knowledge: embedding lane ${lane.device} qualified on fallback model ${fallback}`)
        return
      } catch (error) {
        failure = error
      }
    }
    if (!interrupted()) this.disableLane(lane, errorMessage(failure))
  }

  private async restoreFullNpu(lane: Lane): Promise<void> {
    lane.qualified = false
    lane.calibrated = false
    lane.shortNpu = false
    try { await lane.worker.dispose() } catch (error) {
      this.disableLane(lane, errorMessage(error))
      return
    }
    if (this.disposed) return
    lane.worker = this.createWorker(lane, lane.modelDir)
    await this.qualify(lane)
    if (lane.qualified) await this.calibrateLane(lane)
    this.notify()
  }

  private async warmLane(lane: Lane): Promise<void> {
    const epoch = this.mainGeneration
    const [vector] = await this.runEmbedding(lane, [WARMUP_TEXT])
    if (lane.kind === 'main' && epoch !== this.mainGeneration) return
    if (this.disposed || this.interruptedStartup || (lane.kind === 'main' && this.mainParked())) return
    if (!validVector(vector)) throw new Error('worker returned an invalid warmup vector')
    if (lane.worker.status().lastDevice !== lane.device) throw new Error('worker returned the wrong embedding device')
    lane.generation = lane.worker.generation
    if (lane.generation === undefined) throw new Error('embedding worker exited during warmup')
    lane.qualified = true
    lane.lastError = undefined
    this.lastDevice = lane.worker.status().lastDevice ?? lane.device
  }

  /**
   * Compare every accelerator lane with a CPU reference on one fixed passage.
   * A lane that is not in the same vector space (cosine below 0.99) is shut
   * down so it can never poison an import; the result is cached for the life
   * of the pool. A CUDA-only layout uses a transient reference worker that
   * never receives document text or takes a place in the scheduler.
   */
  private async calibrate(): Promise<void> {
    const cpus = this.lanes.filter(lane => lane.kind === 'cpu' && lane.enabled)
    if (cpus.length === 0) {
      const needsReference = !this.lanes.some(lane => lane.kind === 'cpu')
        && this.lanes.some(lane => lane.enabled && this.requiresReference(lane))
      if (needsReference) await this.ensureTemporaryReference()
      if (this.interruptedStartup || this.disposed) return
      if (!this.cpuReference) this.disableUnverifiedAlternates()
      else await Promise.all(this.lanes.filter(lane => lane.enabled && lane.qualified).map(lane => this.calibrateLane(lane)))
      return
    }
    let reference: number[] | undefined
    let referenceLane: Lane | undefined
    for (const lane of cpus) {
      if (this.interruptedStartup || this.disposed) return
      // Interactive startup warms only the first CPU. If it failed, try
      // the next worker serially before giving up on CUDA calibration.
      if (!this.current(lane)) await this.qualify(lane)
      if (this.interruptedStartup || this.disposed) return
      if (!lane.enabled || !this.current(lane)) continue
      try {
        const [vector] = await this.runEmbedding(lane, [CALIBRATION_TEXT])
        if (!this.current(lane) || lane.worker.status().lastDevice !== lane.device) throw new Error('CPU worker changed during calibration')
        if (!validVector(vector)) throw new Error('worker returned an invalid calibration vector')
        reference = vector
        referenceLane = lane
        break
      } catch (error) {
        if (this.interruptedStartup || this.disposed) return
        this.disableLane(lane, `calibration reference failed: ${errorMessage(error)}`)
      }
    }
    if (this.interruptedStartup || this.disposed) return
    if (reference === undefined || referenceLane === undefined) {
      this.disableUnverifiedAlternates()
      return
    }
    this.cpuReference = reference
    referenceLane.calibrated = true
    await Promise.all(this.lanes.filter(lane => lane !== referenceLane && lane.enabled && lane.qualified)
      .map(lane => this.calibrateLane(lane)))
  }

  // A standard GPU model may only switch to alternate weights after a
  // memory hold is lifted. Replicas share one temporary CPU calibration.
  private ensureTemporaryReference(): Promise<void> {
    return this.temporaryReference ??= this.loadTemporaryReference().finally(() => { this.temporaryReference = undefined })
  }

  private async releaseCalibrationWorker(): Promise<void> {
    const worker = this.calibrationWorker
    if (!worker) return
    await worker.dispose()
    this.calibrationWorker = undefined
  }

  private async loadTemporaryReference(): Promise<void> {
    if (this.calibrationWorker) await this.releaseCalibrationWorker()
    if (this.disposed || this.interruptedStartup) return
    const worker = this.calibrationWorker = this.createWorker(cpuDescriptor(1), this.options.modelDir, false, false)
    let reference: number[] | undefined
    try {
      const [vector] = await worker.embed([CALIBRATION_TEXT])
      if (worker.status().lastDevice === 'CPU' && validVector(vector)) reference = vector
    } catch (error) {
      this.options.logger?.warn?.(`knowledge: temporary CPU calibration failed: ${errorMessage(error)}`)
    } finally {
      await this.releaseCalibrationWorker()
    }
    if (!this.disposed && !this.interruptedStartup) this.cpuReference = reference
  }

  private requiresReference(lane: Lane): boolean {
    // The same configured main lane may serve either backend after a
    // restart, so require the reference even if it fell back to the base IR.
    return (lane.kind === 'main' && !!this.options.cuda) || lane.modelDir !== this.options.modelDir
  }

  private disableUnverifiedAlternates(): void {
    for (const lane of this.lanes) {
      if (lane.enabled && this.requiresReference(lane)) {
        this.disableLane(lane, 'a CPU reference is required for alternate embedding weights')
      }
    }
  }

  private async calibrateLane(lane: Lane): Promise<void> {
    if (this.disposed || this.interruptedStartup || (lane.kind === 'main' && this.mainParked())) return
    if (!this.cpuReference && this.requiresReference(lane) && !this.lanes.some(other => other.kind === 'cpu')) {
      await this.ensureTemporaryReference()
      if (this.disposed || this.interruptedStartup || !this.current(lane) || (lane.kind === 'main' && this.mainParked())) return
    }
    if (this.cpuReference === undefined) {
      if (this.requiresReference(lane)) {
        this.disableLane(lane, 'a CPU reference is required for alternate embedding weights')
      }
      return
    }
    try {
      const [vector] = await this.runEmbedding(lane, [CALIBRATION_TEXT])
      if (!this.current(lane)) return
      if (lane.worker.status().lastDevice !== lane.device) throw new Error('embedding device changed during calibration')
      if (!validVector(vector)) throw new Error('worker returned an invalid calibration vector')
      const cosine = cosineSimilarity(this.cpuReference, vector)
      if (Number.isFinite(cosine)) lane.cosine = cosine
      if (!Number.isFinite(cosine) || cosine < CALIBRATION_MIN_COSINE) {
        const shown = Number.isFinite(cosine) ? cosine.toFixed(6) : 'invalid'
        this.disableLane(lane, `calibration cosine ${shown} below ${CALIBRATION_MIN_COSINE}`)
        return
      }
      lane.calibrated = true
      this.options.logger?.info?.(`knowledge: accelerator calibration passed (${lane.device} ${cosine.toFixed(6)}; reference CPU)`)
    } catch (error) {
      if (!this.disposed && lane.qualified) this.disableLane(lane, `calibration failed: ${errorMessage(error)}`)
    }
  }

  /**
   * Shut a lane down outside the scheduler (qualification/calibration). Every
   * configured lane that cannot serve is announced with its lastError; a
   * silent disappearance used to make a missing GPU.1 look like a normal run.
   */
  private disableLane(lane: Lane, reason: string): void {
    lane.enabled = false
    lane.qualified = false
    lane.calibrated = false
    lane.lastError = reason
    this.notify()
    this.options.logger?.warn(`knowledge: embedding lane ${lane.device} disabled: ${reason}`)
    void lane.worker.dispose().catch(error => {
      lane.lastError = errorMessage(error)
      this.options.logger?.warn(`knowledge: embedding lane ${lane.device} shutdown failed: ${lane.lastError}`)
    })
  }

  private async runLane(lane: Lane): Promise<void> {
    while (!this.disposed && lane.enabled) {
      if (lane.kind === 'main' && this.cpuPaused && this.mainParked()) {
        await this.waitForWork(250)
        continue
      }
      // While a search or an interactive turn holds CPU capacity, only
      // the first available CPU worker may initialize for a waiting query.
      if (lane.kind === 'cpu' && ((this.cpuPaused && !this.toolCpu(lane)) || this.searchPaused)
        && (!this.hasPending(this.queryQueue) || lane !== this.lanes.find(other => other.enabled && other.kind === 'cpu'))) {
        await this.waitForWork(250)
        continue
      }
      if (!this.hasPendingWork()) {
        await this.waitForWork(1_000, lane.kind === 'main')
        continue
      }
      if (lane.kind !== 'main') {
        const delay = this.mainFirstDelay()
        if (delay > 0) {
          await this.waitForWork(Math.ceil(delay))
          continue
        }
      }
      if (!this.current(lane)) this.invalidate(lane)
      if (lane.kind === 'main') {
        if (this.mainParked()) {
          await this.waitForWork(1_000)
          continue
        }
        // A fresh decision lets the GPU claim work synchronously. On a
        // refresh, release waiting companions as soon as the probe answers.
        const generation = this.mainGeneration
        let admission = this.mainAdmission.peek()
        if (admission === undefined) {
          admission = await this.mainAdmission.check()
          if (generation !== this.mainGeneration || admission !== this.mainAdmission.peek()) continue
          this.notify()
        }
        admission = this.coldAdmission(lane, admission)
        this.applyMainAdmission(lane, admission)
        if (this.disposed) return
        if (!admission.allowed || this.mainParked()) {
          const release = this.options.releaseIdleOcr
          const releaseAt = this.idleOcrReleaseAt
          if (release && releaseAt !== undefined && lane.cuda && !admission.allowed && admission.freeMiB !== undefined
            && this.needsCudaForBulk()) {
            const remaining = releaseAt - performance.now()
            if (remaining > 0) {
              // Keep a GPU-only bulk call alive through the idle grace period.
              // Other workers can continue and any new OCR or query wakes us.
              await this.waitForWork(Math.ceil(remaining), true)
              continue
            }
            // The OCR slot may take a turn of the event loop. Recheck demand
            // and ownership before stopping anything. Never relax the reserve.
            const needed = () => this.idleOcrReleaseAt === releaseAt && generation === this.mainGeneration && this.needsCudaForBulk()
            try {
              if (await release(needed)) {
                this.mainAdmission.invalidate()
                this.options.logger?.info?.('knowledge: released idle OvisOCR3 to retry CUDA embedding admission')
                continue
              }
            } catch (error) {
              this.options.logger?.warn(`knowledge: idle OCR release failed: ${errorMessage(error)}`)
            }
            if (!needed()) continue
            // A retained or foreign model stays put until OCR activity changes.
            this.idleOcrReleaseAt = undefined
          }
          // Queries cannot wait for OCR to unload on a GPU-only pool. Keep
          // a bulk call that can still reclaim memory after search ends.
          if (!admission.allowed && !this.mainParked() && this.lanes.every(other =>
            !other.enabled || (other.kind === 'main' && other.blockedReason !== undefined))) {
            const error = new Error(admission.blockedReason ?? 'main GPU unavailable')
            if (release && this.idleOcrReleaseAt !== undefined && admission.freeMiB !== undefined
              && (this.searchPaused || this.hasPending(this.queryQueue))) {
              for (const job of this.queryQueue.splice(0)) this.fail(job.call, error)
            } else this.failQueued(error)
          }
          await this.waitForWork(1_000)
          continue
        }
        if (!lane.qualified || (this.cpuReference && !lane.calibrated)) {
          if (!lane.qualified) await this.qualify(lane)
          if (this.disposed) return
          if (lane.qualified) {
            await this.calibrateLane(lane)
            // Refill immediately, even if another worker drained the queue
            // during warmup. A fresh decision lets GPU.1 claim the next batch.
            if (generation === this.mainGeneration && lane.enabled && !this.disposed && !this.mainParked()) {
              this.mainAdmission.invalidate()
              const loaded = await this.mainAdmission.check()
              if (generation === this.mainGeneration && !this.disposed) this.applyMainAdmission(lane, loaded)
            }
          }
          if (!lane.enabled && !this.lanes.some(other => other.enabled)) {
            this.failQueued(new Error(lane.lastError ?? 'no live embedding lanes'))
          }
          if (!lane.qualified || !lane.enabled || this.disposed || this.mainParked()) continue
          // Recheck the reserve after the model has allocated its weights.
          continue
        }
      }
      if (!this.current(lane) || (this.cpuReference && !lane.calibrated)) {
        if (!this.current(lane)) await this.qualify(lane)
        if (this.current(lane)) await this.calibrateLane(lane)
        if (!lane.enabled && !this.lanes.some(other => other.enabled)) this.failQueued(new Error(lane.lastError ?? 'no live embedding lanes'))
        continue
      }
      // Some Intel drivers cannot keep two static graphs resident. If the
      // other full-width workers fail, replace the short graph in place.
      // Temporary preemption clears qualification but keeps the lane enabled.
      if (lane.shortNpu && !this.lanes.some(other =>
        other.enabled && (other.kind === 'cpu' || other.kind === 'igpu'))) {
        await this.restoreFullNpu(lane)
        if (!lane.enabled && !this.lanes.some(other => other.enabled)) {
          this.failQueued(new Error(lane.lastError ?? 'no live embedding lanes'))
        }
        continue
      }
      const batch = this.takeBatch(lane)
      if (batch.length === 0) {
        // A bounded recheck closes the lost-wakeup window: work can be
        // enqueued between the pending check and waiter registration, and
        // notify() only wakes waiters that already registered. Without this a
        // lane that keeps losing that race (GPU.1 is admitted last) can sit
        // idle while the other lanes drain the queue.
        await this.waitForWork(1_000, lane.kind === 'main')
        continue
      }
      lane.batches += 1
      lane.busy = true
      lane.pending += batch.length
      lane.currentPriority = batch[0]?.priority
      lane.activeBatch = batch
      if (lane.kind === 'main' && this.hasPendingWork()) this.notify()
      try {
        const vectors = await this.runEmbedding(lane, batch.map(job => job.text))
        if (this.disposed) {
          for (const job of batch) this.fail(job.call, new Error('multi-lane embedder disposed'))
          continue
        }
        if (lane.preempted || !this.current(lane)) {
          lane.preempted = false
          this.invalidate(lane)
          for (const job of batch) if (!job.call.settled) this.enqueue(job)
          continue
        }
        if (lane.worker.status().lastDevice !== lane.device) throw new Error('embedding device changed during inference')
        this.completeBatch(lane, batch, vectors)
      } catch (error) {
        if (lane.preempted === true) {
          lane.preempted = false
          for (const job of batch) if (!job.call.settled) this.enqueue(job)
          continue
        }
        if (error instanceof NeedsFullLength && lane.shortNpu) {
          for (const job of batch) {
            if (job.call.settled) continue
            job.fullLength = true
            this.enqueue(job)
          }
          continue
        }
        this.handleLaneFailure(lane, batch, error)
      } finally {
        lane.pending -= batch.length
        lane.busy = false
        lane.currentPriority = undefined
        lane.activeBatch = undefined
        this.notify()
      }
    }
  }

  private qualifiedNpu(): Lane | undefined {
    return this.lanes.find(candidate => candidate.kind === 'npu' && candidate.enabled && this.current(candidate))
  }

  /** Only a warm, idle GPU gets first chance at a small queue. A backlog
   * keeps all available workers busy even while the GPU renews admission. */
  private mainFirstDelay(): number {
    const remaining = this.mainFirstUntil - performance.now()
    if (remaining <= 0 || this.queryQueue.length + this.bulkQueue.length > MAIN_LANE_BATCH
      || this.mainParked() || this.mainAdmission.peek()?.allowed === false) return 0
    return this.lanes.some(other => other.kind === 'main' && other.enabled && !other.busy
      && this.current(other) && (!this.cpuReference || other.calibrated)) ? remaining : 0
  }

  /** Both scheduling and the panel describe the same bulk reservation.
   * Queries keep their workers. Long inputs can drain on the iGPU once
   * the short queue empties. A missing Intel companion releases both. */
  private queryOnlyReason(lane: Lane, npu: Lane | undefined): string | undefined {
    if (!lane.enabled || (lane.kind !== 'cpu' && lane.kind !== 'igpu')) return undefined
    if (lane.kind === 'cpu') {
      if (this.searchPaused) return 'CPU query only during search'
      if (this.cpuPaused && !this.toolCpu(lane)) return 'CPU query only during interactive work'
    }
    if (!npu || !this.coldOcrUntil || performance.now() >= this.coldOcrUntil
      || !this.lanes.some(other => other.kind === 'igpu' && other.enabled && this.current(other))) return undefined
    if (lane.kind === 'cpu') return 'CPU query only during OCR startup'
    return this.bulkQueue.some(job => !job.call.settled && !job.fullLength)
      ? 'iGPU query only while NPU drains short inputs during OCR startup' : undefined
  }

  /**
   * The admitted main GPU takes queries first. CPU and iGPU workers leave
   * eligible queries to an idle NPU and can continue taking bulk work.
   */
  private takeBatch(lane: Lane): Job[] {
    // A parked or freshly preempted GPU must qualify before claiming work.
    if (!this.current(lane) || (this.cpuReference && !lane.calibrated)) return []
    if (lane.kind === 'main' && this.mainParked()) return []
    const npu = this.qualifiedNpu()
    const preferNpu = (lane.kind === 'cpu' || lane.kind === 'igpu') && npu !== undefined && !npu.busy
      && this.queryQueue.some(job => !job.call.settled && !(npu.shortNpu && job.fullLength))
    const queryOnly = this.queryOnlyReason(lane, npu) !== undefined
    if (queryOnly && !this.hasPending(this.queryQueue)) return []
    // A CPU waiting before a newly idle NPU wakes first. A search hold
    // removes its bulk work but must not give it the NPU's short query.
    if (queryOnly && preferNpu) return []
    const queues = queryOnly ? [this.queryQueue] : preferNpu ? [this.bulkQueue] : [this.queryQueue, this.bulkQueue]
    const batch: Job[] = []
    // CUDA can drain a document in less time than a CPU batch of eight.
    // Bound slow-lane tail latency so every active document cannot get stuck
    // waiting behind a single CPU forward pass while the dGPU sits idle.
    const hasCuda = !this.mainParked() && this.lanes.some(other =>
      other.cuda && other.enabled && other.qualified && other.blockedReason === undefined)
    const reserved = this.options.mainGpuMinFreeMiB ?? MAIN_GPU_MIN_FREE_DEFAULT
    const warmIdle = this.alternate && this.ocrAllocation === 'resident' && !this.ocrRunning
      && (lane.freeMiB ?? 0) >= reserved + 3584
    const cudaCap = lane.reducedBatch ? 8 : warmIdle ? 32 : this.ocrRunning || this.ocrAllocation !== 'cold' ? 8 : 64
    const capacity = lane.cuda ? clampInteger(finiteNumber(this.options.cuda?.batchSize, CUDA_BATCH_DEFAULT), 1, cudaCap)
      : hasCuda && lane.kind === 'cpu' ? 1 : lane.batchSize
    for (const queue of queues) {
      if (lane.shortNpu) {
        let index = queue.findIndex(job => !job.call.settled && !job.fullLength)
        if (index >= 0 && !hasCuda && queue === this.bulkQueue) {
          const end = Math.min(index + 128, queue.length)
          for (let i = index + 1; i < end; i++) {
            const candidate = queue[i]!
            if (!candidate.call.settled && !candidate.fullLength && candidate.text.length < queue[index]!.text.length) index = i
          }
        }
        if (index >= 0) return queue.splice(index, 1)
        continue
      }
      if (queue === this.bulkQueue && !hasCuda && capacity > 1 && capacity < queue.length) {
        const similar = takeSimilar(queue, capacity)
        if (similar.length > 0) return similar
      }
      while (batch.length < capacity && queue.length > 0) {
        const job = queue.shift()
        if (job === undefined) break
        if (!job.call.settled) batch.push(job)
      }
      if (batch.length > 0) break
    }
    return batch
  }

  private hasPending(queue: readonly Job[]): boolean {
    return queue.some(job => !job.call.settled)
  }

  private hasPendingWork(): boolean {
    return this.hasPending(this.queryQueue) || this.hasPending(this.bulkQueue)
  }

  private needsCudaForBulk(): boolean {
    return !this.disposed && !this.mainParked() && !this.cpuPaused && !this.searchPaused
      && !this.hasPending(this.queryQueue) && this.hasPending(this.bulkQueue)
  }

  /** Budget for weights and scratch space before concurrently loading more
   * copies. A zero reserve explicitly disables all nvidia-smi probing. */
  private coldAdmission(lane: Lane, result: MainGpuAdmissionResult): MainGpuAdmissionResult {
    if (!result.allowed || result.freeMiB === undefined || !lane.cuda || lane.qualified) return result
    const reserve = clampInteger(finiteNumber(this.options.mainGpuMinFreeMiB, MAIN_GPU_MIN_FREE_DEFAULT), 0, MAIN_GPU_MIN_FREE_MAX)
    // An eight-row packed batch fits in a smaller budget. Do not borrow
    // from the operator reserve, even for the primary worker. Large batches
    // and secondary processes need room for their own activation buffers.
    const requested = clampInteger(finiteNumber(this.options.cuda?.batchSize, CUDA_BATCH_DEFAULT), 1, 64)
    const perWorker = requested > 32 ? 4608 : requested > 16 ? 3584 : 3072
    lane.reducedBatch = lane.replica === 0 && result.freeMiB < reserve + perWorker
    const required = reserve + (lane.reducedBatch ? 2560 : (lane.replica + 1) * perWorker)
    if (result.freeMiB >= required) return result
    return { allowed: false, freeMiB: result.freeMiB,
      blockedReason: `CUDA worker ${lane.replica + 1} needs ${required} MiB free including the ${reserve} MiB reserve` }
  }

  private applyMainAdmission(lane: Lane, result: MainGpuAdmissionResult): void {
    // Clear stale values when a probe fails; status must not report an old
    // free-memory figure as if it were current.
    if (lane.reducedBatch && lane.qualified && result.freeMiB !== undefined
      && result.freeMiB >= (this.options.mainGpuMinFreeMiB ?? MAIN_GPU_MIN_FREE_DEFAULT) + 4608) {
      lane.reducedBatch = false
    }
    lane.freeMiB = result.freeMiB
    lane.blockedReason = result.allowed ? undefined : result.blockedReason
    if (!result.allowed && this.lastMainAdmissionAllowed !== false) {
      this.options.logger?.warn(`knowledge: embedding lane ${lane.device} blocked: ${result.blockedReason ?? 'admission denied'}`)
    } else if (result.allowed && this.lastMainAdmissionAllowed === false) {
      this.options.logger?.info?.(`knowledge: embedding lane ${lane.device} admitted (${result.freeMiB ?? 'unknown'} MiB free)`)
    }
    this.lastMainAdmissionAllowed = result.allowed
  }

  private async waitForWork(timeoutMs?: number, main = false): Promise<void> {
    if (this.disposed) return
    await new Promise<void>(resolve => {
      let timer: NodeJS.Timeout | undefined
      let done = false
      const entry = {
        main,
        wake: (): void => finish(),
      }
      const finish = (): void => {
        if (done) return
        done = true
        if (timer !== undefined) clearTimeout(timer)
        const index = this.waiters.indexOf(entry)
        if (index >= 0) this.waiters.splice(index, 1)
        resolve()
      }
      this.waiters.push(entry)
      if (timeoutMs !== undefined && timeoutMs > 0) timer = setTimeout(finish, timeoutMs)
    })
  }

  /**
   * Wake every waiting lane, GPU.1 first. Without the priority the lane that
   * registered first (GPU.0) can take an entire 32-text producer batch on every
   * wake-up, leaving the main lane with no batch to claim indefinitely; the
   * main lane is a separate fast worker and must win some wakes.
   */
  private notify(): void {
    if ((this.startingCalls || this.queryQueue.length) && this.queryBlockedByMainHold()) {
      const error = parkedQueryError()
      // Cold queries have no job in the queue yet. Release them without
      // rejecting the shared startup promise that parked bulk calls await.
      if (this.startingQueries) {
        this.startupQueryEpoch.abort(error)
        this.startupQueryEpoch = new AbortController()
      }
      this.stopStartup()
      for (const job of this.queryQueue.splice(0)) this.fail(job.call, error)
    }
    const waiters = this.waiters.splice(0)
    for (const entry of waiters) {
      if (entry.main) entry.wake()
    }
    for (const entry of waiters) {
      if (!entry.main) entry.wake()
    }
  }

  private completeBatch(lane: Lane, batch: readonly Job[], vectors: number[][]): void {
    if (!Array.isArray(vectors) || vectors.length !== batch.length) {
      throw new Error(`embedding lane ${lane.device} returned ${Array.isArray(vectors) ? vectors.length : 'invalid'} vectors for ${batch.length} texts`)
    }
    const dimension = vectors[0]?.length
    if (this.cpuReference !== undefined && dimension !== this.cpuReference.length) {
      throw new EmbeddingDimensionError(`embedding lane ${lane.device} returned a different width from the CPU reference`)
    }
    if (vectors.some(vector => Array.isArray(vector) && vector.length !== dimension)) {
      throw new EmbeddingDimensionError(`embedding lane ${lane.device} returned inconsistent vector dimensions`)
    }
    if (vectors.some(vector => !validVector(vector))) {
      throw new Error(`embedding lane ${lane.device} returned invalid vectors for ${batch.length} texts`)
    }
    const previous = lane.completed
    for (let index = 0; index < batch.length; index++) {
      const job = batch[index]
      const vector = vectors[index]
      if (job === undefined || vector === undefined || job.call.settled) continue
      job.call.results[job.index] = vector
      job.call.done += 1
      lane.completed += 1
      this.totalTexts += 1
      if (job.call.done === job.call.total) this.succeed(job.call)
    }
    const delivered = lane.completed - previous
    pushCompletion(lane.completionWindow, delivered)
    this.recordThroughput(delivered)
    this.lastDevice = lane.worker.status().lastDevice ?? lane.device
  }

  private recordThroughput(count: number): void {
    pushCompletion(this.completionWindow, count)
  }

  /**
   * Aggregate texts/second over a short sliding window, not one lane's batch
   * rate: with several lanes completing concurrently, a per-batch EMA would
   * report one worker's throughput instead of the pool's. Computed on read so
   * an idle pool decays to zero instead of reporting a stale burst forever.
   */
  private currentThroughput(now = Date.now()): number {
    return windowThroughput(this.completionWindow, now)
  }

  private handleLaneFailure(lane: Lane, batch: readonly Job[], error: unknown): void {
    const message = errorMessage(error)
    if (this.disposed) {
      for (const job of batch) this.fail(job.call, error instanceof Error ? error : new Error(message))
      return
    }
    lane.enabled = false
    lane.qualified = false
    lane.lastError = message
    this.options.logger?.warn(`knowledge: embedding lane ${lane.device} failed and was disabled: ${message}`)
    void lane.worker.dispose().catch(error => {
      lane.lastError = errorMessage(error)
      this.options.logger?.warn(`knowledge: embedding lane ${lane.device} shutdown failed: ${lane.lastError}`)
    })
    const live = this.lanes.filter(candidate => candidate !== lane && candidate.enabled)
    for (const job of batch) {
      if (job.call.settled) continue
      if (live.length > 0 && job.attempts < 1) {
        job.attempts += 1
        this.enqueue(job)
      } else {
        this.fail(job.call, error instanceof Error ? error : new Error(message))
      }
    }
    this.notify()
    if (!this.lanes.some(candidate => candidate.enabled)) {
      // Remember the terminal state: a later embed() must reject immediately
      // instead of enqueuing work that no lane can ever drain.
      this.liveFailure = new Error(`multi-lane embedding has no live lanes: ${message}`)
      this.failQueued(this.liveFailure)
    }
  }

  private enqueue(job: Job): void {
    if (job.priority === 'query') this.queryQueue.push(job)
    else this.bulkQueue.push(job)
  }

  private failQueued(error: Error): void {
    for (const queue of [this.queryQueue, this.bulkQueue]) {
      for (const job of queue.splice(0)) this.fail(job.call, error)
    }
  }

  private succeed(call: CallState): void {
    if (call.settled) return
    call.settled = true
    this.activeCalls.delete(call)
    call.resolve(call.results)
  }

  private fail(call: CallState, error: unknown): void {
    if (call.settled) return
    call.settled = true
    this.activeCalls.delete(call)
    call.reject(error)
  }
}
