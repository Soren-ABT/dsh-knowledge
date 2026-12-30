/** Host end of the optional graph inference channel. Only tokens cross the channel. */
import { fork, type ChildProcess, type ForkOptions } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import type { GraphNetwork, GraphPair, Guard, Pieces, Reading } from './graph-inference.js'

export type GraphConfig = { dir: string; device: 'cpu' | 'dml'; contextual: boolean }
export type GraphOperation =
  | { op: 'start' }
  | { op: 'read' | 'score'; pairs: readonly GraphPair[] }
  | { op: 'embed'; rows: readonly Pieces[]; limit: 136 | 192 }
export type GraphMessage = GraphOperation & { id: number; config: GraphConfig; version: 1 }

function checkReading(v: Reading, body: Pieces) {
  if (!v || ![v.relevance, v.final, v.bridge].every(Number.isFinite)) return false
  if (v.span === undefined) return true
  const { margin, offset, term } = v.span
  return (
    Number.isFinite(margin) &&
    Number.isInteger(offset) &&
    offset >= 0 &&
    Array.isArray(term) &&
    term.length > 0 &&
    term.length <= 16 &&
    term.every((k, i) => k === body[offset + i])
  )
}
function valid(message: GraphOperation, value: unknown) {
  if (message.op === 'start') return value === true
  if (!Array.isArray(value)) return false
  if (message.op === 'embed')
    return (
      value.length === message.rows.length &&
      value.every((v) => v instanceof Float32Array && v.length === 384 && v.every(Number.isFinite))
    )
  if (value.length !== message.pairs.length) return false
  return message.op === 'score'
    ? value.every(Number.isFinite)
    : value.every((v, i) => checkReading(v, message.pairs[i].body))
}
function failure() {
  return new Error('Local graph inference unavailable')
}

export class GraphSession {
  private child?: ChildProcess
  private queue = Promise.resolve()
  private waiting = 0
  private disposed = false
  private idle?: ReturnType<typeof setTimeout>
  private sequence = 0
  private cooldown = 0
  private fail?: () => void
  private closing = new Set<Promise<void>>()
  constructor(private readonly config: GraphConfig) {}
  private stop(worker: ChildProcess) {
    if (this.child !== worker) return
    this.child = undefined
    clearTimeout(this.idle)
    this.fail?.()
    if (worker.exitCode !== null || worker.signalCode !== null || worker.pid === undefined) return
    const finished = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 5000)
      worker.once('exit', () => {
        clearTimeout(timer)
        resolve()
      })
      try {
        worker.kill()
      } catch {
        /* An exit may already have raced disposal. */
      }
    })
    this.closing.add(finished)
    void finished.then(() => this.closing.delete(finished))
  }
  async dispose() {
    this.disposed = true
    if (this.child) this.stop(this.child)
    await Promise.allSettled([this.queue, ...this.closing])
  }
  private getWorker() {
    if (this.disposed || Date.now() < this.cooldown) throw failure()
    if (this.child) return this.child
    const options: ForkOptions & { windowsHide: boolean } = {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      serialization: 'advanced',
      execArgv: [],
      windowsHide: true,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
    }
    const worker = fork(fileURLToPath(new URL('./graph-process.mjs', import.meta.url)), [], options)
    this.child = worker
    worker.unref()
    const abort = () => {
      if (this.child !== worker) return
      this.cooldown = Date.now() + 10000
      this.stop(worker)
    }
    worker.on('error', abort)
    worker.once('exit', abort)
    worker.once('disconnect', abort)
    return worker
  }
  private send(message: GraphOperation) {
    clearTimeout(this.idle)
    const worker = this.getWorker()
    const id = ++this.sequence
    const req: GraphMessage = { ...message, id, config: this.config, version: 1 }
    return new Promise<unknown>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer)
        worker.off('message', receive)
        worker.channel?.unref()
        this.fail = undefined
      }
      const abort = () => {
        if (this.fail !== abort) return
        cleanup()
        this.cooldown = Date.now() + 10000
        this.stop(worker)
        reject(failure())
      }
      const receive = (data: unknown) => {
        const result = data as { id: number; op: string; version: number; value: unknown }
        if (
          !result ||
          result.id !== id ||
          result.version !== 1 ||
          result.op !== req.op ||
          !valid(req, result.value)
        ) {
          abort()
          return
        }
        cleanup()
        this.idle = setTimeout(() => this.stop(worker), 120000)
        this.idle.unref()
        resolve(result.value)
      }
      const timer = setTimeout(abort, 90000)
      this.fail = abort
      worker.once('message', receive)
      worker.channel?.ref()
      try {
        worker.send(req, (error) => {
          if (error) abort()
        })
      } catch {
        abort()
      }
    })
  }
  private call<T>(message: GraphOperation, guard: Guard): Promise<T> {
    if (this.disposed || this.waiting >= 32) return Promise.reject(failure())
    this.waiting++
    const run = this.queue.then(async () => {
      guard()
      const y = await this.send(message)
      guard()
      return y as T
    })
    const done = () => {
      this.waiting--
    }
    this.queue = run.then(done, done)
    return run
  }
  async network(tokens: GraphNetwork['tokens']): Promise<GraphNetwork> {
    await this.call({ op: 'start' }, () => {})
    return {
      tokens,
      ...(this.config.contextual
        ? {
            embed: (rows: readonly Pieces[], limit: 136 | 192, guard: Guard) =>
              this.call<Float32Array[]>({ op: 'embed', rows, limit }, guard),
          }
        : {}),
      read: (pairs, guard) => this.call<Reading[]>({ op: 'read', pairs }, guard),
      score: (pairs, guard) => this.call<number[]>({ op: 'score', pairs }, guard),
    }
  }
}
