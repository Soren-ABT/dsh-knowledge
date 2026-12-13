import { setImmediate as yieldThread } from 'node:timers/promises'

export type FileCheck = 'verified' | 'repaired' | 'deferred' | 'attention' | 'driveRepair' | 'driveTracked'

interface IntegrityHost {
  signal: AbortSignal
  ready(): Promise<void>
  bases(): { id: string; drive?: string }[]
  files(base: string): string[]
  check(base: string, id: string): Promise<FileCheck>
  sync(base: string, drive: string, repair: boolean): Promise<boolean>
  report(base: string, id: string, result: 'attention' | 'driveRepair'): void
}

function counters() {
  return { verified: 0, repaired: 0, deferred: 0, attention: 0, driveTracked: 0, driveRepair: 0, drivesCompleted: 0, drivesPending: 0 }
}

/** A single low-priority pass. Only one file is admitted at a time and
 * the next timer starts after the previous pass has settled. */
export class IntegrityWorker {
  private active?: Promise<void>
  private state = { running: false, startedAt: 0, finishedAt: 0, ...counters() }

  constructor(readonly minutes: number, private readonly host: IntegrityHost) {
    if (!Number.isInteger(minutes) || minutes < 1 || minutes > 10080) throw new RangeError('Invalid integrity interval')
  }

  status() { return { intervalMinutes: this.minutes, ...this.state } }

  start(track: (work: Promise<void>) => void): () => void {
    let timer: ReturnType<typeof setTimeout> | undefined
    let stopped = false
    const arm = () => {
      if (stopped || this.host.signal.aborted) return
      timer = setTimeout(() => {
        if (!this.host.signal.aborted) track(this.run().finally(arm))
      }, this.minutes * 60_000)
      timer.unref?.()
    }
    arm()
    return () => { stopped = true; clearTimeout(timer) }
  }

  run(): Promise<void> {
    if (this.active) return this.active
    this.state = { running: true, startedAt: Date.now(), finishedAt: 0, ...counters() }
    this.active = this.scan().catch(error => {
      if (!this.host.signal.aborted) this.state.attention++
      throw error
    }).finally(() => {
      this.state.finishedAt = Date.now()
      this.state.running = false
      this.active = undefined
    })
    return this.active
  }

  private async scan(): Promise<void> {
    const host = this.host
    await host.ready()
    for (const base of host.bases()) {
      await host.ready()
      let repair = false
      const ids = host.files(base.id)
      for (const id of ids) {
        await yieldThread(undefined, { signal: host.signal })
        await host.ready()
        let result: FileCheck
        try { result = await host.check(base.id, id) }
        catch { host.signal.throwIfAborted(); result = 'attention' }
        this.state[result]++
        if (result === 'driveRepair') repair = true
        if (result === 'attention' || result === 'driveRepair') host.report(base.id, id, result)
      }
      if (base.drive) {
        await host.ready()
        let complete = false
        try { complete = await host.sync(base.id, base.drive, repair) }
        catch { host.signal.throwIfAborted() }
        if (complete) this.state.drivesCompleted++
        else {
          this.state.drivesPending++
          host.report(base.id, 'drive', 'attention')
        }
      }
    }
  }
}
