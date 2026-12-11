import type { ChildProcess } from 'node:child_process'

/** Retain ownership after a failed signal or deadline. Only OS exit/close
 * confirms a stopped native worker. A subsequent attempt can retry it. */
export class ChildShutdown {
  private readonly children = new Set<ChildProcess>()
  private readonly stopping = new Map<ChildProcess, Promise<void>>()
  private readonly closed = new WeakSet<ChildProcess>()
  constructor(private readonly name: string, private readonly graceMs = 2_000, private readonly timeoutMs = 8_000) {}

  observe(child: ChildProcess): void {
    const done = () => {
      this.closed.add(child)
      this.children.delete(child)
      child.off('exit', done)
      child.off('close', done)
    }
    child.once('exit', done)
    child.once('close', done)
  }

  get pending(): boolean { return this.children.size > 0 }

  stop(child: ChildProcess, signal: NodeJS.Signals): Promise<void> {
    if (this.closed.has(child) || child.exitCode != null || child.signalCode != null) {
      this.children.delete(child)
      return Promise.resolve()
    }
    const running = this.stopping.get(child)
    if (running) return running
    this.children.add(child)
    const attempt = new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        child.off('exit', done)
        child.off('close', done)
        clearTimeout(force)
        clearTimeout(deadline)
      }
      const done = () => { cleanup(); this.children.delete(child); resolve() }
      const force = setTimeout(() => { try { child.kill('SIGKILL') } catch { /* deadline reports failure */ } }, this.graceMs)
      const deadline = setTimeout(() => {
        cleanup()
        reject(new Error(`${this.name} worker exit was not confirmed. Retry shutdown.`))
      }, this.timeoutMs)
      child.once('close', done)
      child.once('exit', done)
      try { child.kill(signal) } catch (error) { cleanup(); reject(error) }
    }).finally(() => { this.stopping.delete(child) })
    this.stopping.set(child, attempt)
    return attempt
  }

  async drain(): Promise<void> {
    const results = await Promise.allSettled([...this.children].map(child => this.stop(child, 'SIGKILL')))
    for (const result of results) if (result.status === 'rejected') throw result.reason
  }
}

