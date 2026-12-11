import { WorkerLines } from './worker-lines.js'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { endianness, homedir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Batch-level OpenVINO embedding worker pinned to the Intel iGPU. */
export interface IgpuEmbedderOptions {
  readonly python: string
  readonly modelDir: string
  readonly workerPath: string
  readonly device?: string
  readonly timeoutMs?: number
  /** Extra worker environment; defaults to the parent process environment. */
  readonly env?: NodeJS.ProcessEnv
  /** Linux CPU set for the worker (e.g. `4-7`); applied with taskset. */
  readonly affinity?: string
}

/** A scheduling response, not a worker failure or a partial embedding. */
export class NeedsFullLength extends Error {
  constructor() { super('Input exceeds the short NPU shape') }
}

interface Pending {
  readonly rows: number
  readonly resolve: (vectors: number[][]) => void
  readonly reject: (error: Error) => void
  readonly timer: NodeJS.Timeout
}

// Both bundled runtimes produce FP32. Keep older JSON workers compatible,
// while avoiding thousands of decimal conversions per inference request.
function unpackVectors(encoded: string, dims: number | undefined, rows: number): number[][] {
  if (!dims || !Number.isSafeInteger(dims) || dims < 1 || dims > 65536) throw new Error('invalid worker vector dimensions')
  const buffer = Buffer.from(encoded, 'base64')
  if (buffer.length !== rows * dims * 4) throw new Error('invalid worker vector payload length')
  if (endianness() === 'BE') buffer.swap32()
  const floats = new Float32Array(buffer.buffer, buffer.byteOffset, rows * dims)
  return Array.from({ length: rows }, (_, i) => Array.from(floats.subarray(i * dims, (i + 1) * dims)))
}

export class IgpuEmbedder {
  private child: ChildProcess | undefined
  private readonly pending = new Map<number, Pending>()
  private lastDevice: string | undefined
  runtime?: { versions: Record<string, string>; affinity: number[]; execution?: { attention: string; fused: boolean; graphs: boolean; replayedTexts: number } }
  private sequence = 0
  private incarnation = 0
  private readonly retiring = new Set<Promise<void>>()

  /** A calibration belongs to one live child, never to its replacement. */
  get generation(): number | undefined {
    return this.child && this.child.exitCode === null && this.child.signalCode === null ? this.incarnation : undefined
  }
  private disposed = false
  private readonly closed = new WeakSet<ChildProcess>()

  constructor(private readonly options: IgpuEmbedderOptions) {}

  static available(options: IgpuEmbedderOptions): boolean {
    return existsSync(options.python) && existsSync(options.modelDir) && existsSync(options.workerPath)
  }

  private ensure(): ChildProcess {
    if (this.disposed) throw new Error('iGPU embedder disposed')
    if (this.child !== undefined && this.child.exitCode === null && this.child.signalCode === null) return this.child
    const device = this.options.device ?? 'GPU.0'
    let command = this.options.python
    let args = [this.options.workerPath, this.options.modelDir, device]
    // OpenVINO pins its threads to the first N cores of its allowed set, so
    // every sibling worker would otherwise pile onto cores 0-3. Restricting
    // each pool worker to a disjoint CPU set is what makes several CPU lanes
    // scale instead of contending.
    const taskset = this.options.affinity !== undefined && process.platform === 'linux' ? tasksetExecutable() : undefined
    if (taskset !== undefined) {
      command = taskset
      args = ['-c', this.options.affinity!, this.options.python, this.options.workerPath, this.options.modelDir, device]
    }
    const child = spawn(command, args, {
      // Keep stderr: an OpenVINO worker that exits during compile reports the
      // real cause there, and a bare "worker exited" hides an unsupported
      // device/op from the lane status and the operator log.
      stdio: ['pipe', 'pipe', 'pipe'],
      env: this.options.affinity && process.platform === 'linux'
        ? { ...(this.options.env ?? process.env), DSH_KNOWLEDGE_CPU_AFFINITY: this.options.affinity }
        : this.options.env ?? process.env,
    })
    if (child.stdout === null || child.stdin === null) throw new Error('iGPU worker stdio unavailable')
    let stderr = ''
    child.stderr?.setEncoding('utf8')
    child.stderr?.on('data', (chunk: string) => {
      stderr = (stderr + chunk).slice(-4_000)
    })
    const exitError = (): Error => {
      const detail = stderr.replace(/\s+/g, ' ').trim()
      const summary = detail === '' ? '' : `: ${detail.slice(0, 2_000)}`
      return new Error(`iGPU embedding worker exited${summary}`)
    }
    const reader = new WorkerLines(16 * 1024 ** 2)
    child.stdout.setEncoding('utf8')
    // Bind every handler to this child. A superseded child can exit after a
    // replacement spawned; its exit must not fail the new child's requests.
    child.stdout.on('data', (chunk: string) => {
      if (this.child !== child) return
      try { reader.feed(chunk, line => this.onLine(line)) }
      catch (error) { this.interrupt(error instanceof Error ? error.message : 'Invalid embedding response') }
    })
    // A worker that exits immediately (unsupported device, missing model) can
    // make a late stdin write fail with EPIPE; surface it as a request error
    // instead of an unhandled stream event.
    child.stdin.on('error', error => {
      if (this.child !== child) return
      this.failAll(error)
    })
    child.on('exit', () => {
      if (this.child !== child) return
      this.child = undefined
      this.failAll(exitError())
    })
    child.on('error', error => {
      if (this.child !== child) return
      this.failAll(error)
    })
    child.once('close', () => { this.closed.add(child) })
    this.child = child
    this.runtime = undefined
    this.incarnation++
    this.lastDevice = undefined
    return child
  }

  private onLine(line: string): void {
    const message = JSON.parse(line) as {
      runtime?: IgpuEmbedder['runtime']
      id?: number; needsFullLength?: boolean; vectors?: number[][]; vectorsF32?: string; dims?: number; error?: string; device?: string
    }
    if (!message || !Number.isSafeInteger(message.id)) throw new Error('Invalid embedding worker envelope')
    const id = message.id!
    const pending = this.pending.get(id)
    if (!pending) return // cancelled or superseded
    if (typeof message.error === 'string') pending.reject(new Error(message.error))
    else if (message.needsFullLength === true) pending.reject(new NeedsFullLength())
    else {
      const vectors = typeof message.vectorsF32 === 'string'
        ? unpackVectors(message.vectorsF32, message.dims, pending.rows) : message.vectors
      const width = message.dims ?? vectors?.[0]?.length
      if (!Array.isArray(vectors) || vectors.length !== pending.rows || !width || width > 65536 ||
        vectors.some(row => !Array.isArray(row) || row.length !== width || !row.every(Number.isFinite))) {
        throw new Error('Invalid embedding worker vectors')
      }
      if (typeof message.device === 'string') {
        if (message.device !== this.lastDevice) console.error(`[kb-embed] worker device ${message.device}`)
        this.lastDevice = message.device
      }
      if (message.runtime && process.env.DSH_KNOWLEDGE_BENCHMARK_NONCE) this.runtime = message.runtime
      pending.resolve(vectors)
    }
    clearTimeout(pending.timer)
    this.pending.delete(id)
  }

  private failAll(error: Error): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(error)
    }
    this.pending.clear()
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<number[][]> {
    signal?.throwIfAborted()
    if (texts.length === 0) return []
    const child = this.ensure()
    const id = ++this.sequence
    const timeoutMs = this.options.timeoutMs ?? 300_000
    const response = new Promise<number[][]>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.child === child && this.pending.has(id)) this.interrupt(`iGPU embedding timed out after ${timeoutMs}ms`)
      }, timeoutMs)
      timer.unref()
      this.pending.set(id, { rows: texts.length, resolve, reject, timer })
    })
    const abort = () => {
      const task = this.pending.get(id)
      if (!task) return
      clearTimeout(task.timer)
      this.pending.delete(id)
      task.reject(signal?.reason)
      if (!this.pending.size && this.child === child) this.interrupt('embedding request cancelled')
    }
    signal?.addEventListener('abort', abort, { once: true })
    if (child.stdin === null) throw new Error('iGPU worker stdin unavailable')
    child.stdin.write(JSON.stringify({ id, texts, format: 'f32le' }) + '\n')
    try { return await response } finally { signal?.removeEventListener('abort', abort) }
  }

  status(): { modelDir: string; device: string | undefined; lastDevice: string | undefined } {
    return { modelDir: this.options.modelDir, device: this.options.device, lastDevice: this.lastDevice }
  }

  /**
   * Stop the current worker and reject its in-flight requests so the lane can
   * be rebuilt for the next batch. Unlike dispose(), the embedder stays usable:
   * the next embed() spawns a fresh worker.
   */
  interrupt(reason: string): void {
    this.failAll(new Error(reason))
    const child = this.child
    this.child = undefined
    if (child === undefined || this.closed.has(child) || child.exitCode !== null || child.signalCode !== null) return
    const closed = new Promise<void>(resolve => { child.once('close', () => resolve()) })
    this.retiring.add(closed)
    void closed.then(() => this.retiring.delete(closed))
    try { child.kill('SIGKILL') } catch { /* already gone */ }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    if (this.retiring.size) await Promise.all(this.retiring)
    this.failAll(new Error('iGPU embedder disposed'))
    const child = this.child
    this.child = undefined
    if (child === undefined || this.closed.has(child) || child.exitCode !== null || child.signalCode !== null) return
    await new Promise<void>(resolve => {
      let escalation: NodeJS.Timeout | undefined
      let fallback: NodeJS.Timeout | undefined
      const finish = (): void => {
        if (escalation !== undefined) clearTimeout(escalation)
        if (fallback !== undefined) clearTimeout(fallback)
        resolve()
      }
      // `close` also fires when spawn itself failed (ENOENT), where `exit`
      // never does; without it teardown would wait forever.
      child.once('close', finish)
      escalation = setTimeout(() => { child.kill('SIGKILL') }, 2_000)
      escalation.unref?.()
      // A missed close (already emitted before this listener) must not hang
      // plugin teardown forever.
      fallback = setTimeout(finish, 3_000)
      fallback.unref?.()
      try { child.kill('SIGTERM') } catch { finish() }
    })
  }
}

function tasksetExecutable(): string | undefined {
  for (const candidate of ['/usr/bin/taskset', '/bin/taskset']) {
    if (existsSync(candidate)) return candidate
  }
  return undefined
}

/** Nearest directory containing package.json (works from src/ and lib/). */
function packageRoot(): string {
  let directory = dirname(fileURLToPath(import.meta.url))
  for (let depth = 0; depth < 8; depth++) {
    if (existsSync(join(directory, 'package.json'))) return directory
    directory = dirname(directory)
  }
  return process.cwd()
}

/** Bundled OpenVINO worker (src/ in a checkout, lib/ in a packed install). */
export function defaultIgpuWorkerPath(): string {
  const root = packageRoot()
  for (const relativePath of [join('lib', 'runtime', 'embed', 'ov_embed.py'), join('src', 'runtime', 'embed', 'ov_embed.py')]) {
    const candidate = join(root, relativePath)
    if (existsSync(candidate)) return candidate
  }
  return join(root, 'lib', 'runtime', 'embed', 'ov_embed.py')
}

/** Managed location for the OpenVINO model and its virtual environment. */
function managedIgpuRoot(): string {
  const home = process.env.DSH_HOME?.trim() !== undefined && process.env.DSH_HOME?.trim() !== ''
    ? process.env.DSH_HOME.trim()
    : join(homedir(), '.dsh')
  return join(home, 'storages', 'knowledge-igpu')
}

export function completeIgpuModel(directory: string): boolean {
  const present = (file: string) => {
    try { const info = statSync(join(directory, file)); return info.isFile() && info.size > 0 } catch { return false }
  }
  if (!['openvino_model.xml', 'openvino_model.bin', 'tokenizer_config.json'].every(present)
    || !(present('tokenizer.json') || (present('vocab.json') && present('merges.txt')))) return false
  // An exported IR already describes the network. Many working exports
  // name their tokenizer class directly and have no Transformers config.
  try {
    const tokenizer = JSON.parse(readFileSync(join(directory, 'tokenizer_config.json'), 'utf8')) as { tokenizer_class?: string }
    return !!tokenizer.tokenizer_class || present('config.json')
  } catch { return false }
}

export function resolveIgpuModelDir(configured: string): string | undefined {
  const selected = configured.trim()
  const directory = selected || join(managedIgpuRoot(), 'model')
  if (completeIgpuModel(directory)) return directory
  if (selected) throw new Error('The configured OpenVINO model is incomplete. Run the local embedding setup or select a complete model directory.')
  return undefined
}

export function resolveIgpuPython(configured: string): string {
  // Only a configured interpreter or the managed virtual environment is
  // trusted. A world-writable path such as /tmp/ov/bin/python would let any
  // local user replace the embedding worker and run code as this service.
  const candidates: string[] = []
  if (configured.trim() !== '') candidates.push(configured.trim())
  candidates.push(join(managedIgpuRoot(), 'venv', 'bin', 'python'))
  for (const executable of candidates) {
    if (existsSync(executable)) return executable
  }
  return ''
}
