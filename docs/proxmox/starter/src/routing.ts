export type Worker = {
  id: string
  host: string
  devices: readonly string[]
  model: string
  state: 'warming' | 'ready' | 'draining' | 'offline'
  slots: number
  context: number
  tools: boolean
  vision: boolean
  healthyUntil: number
}
export type Request = {
  id: string
  preferred: string
  approvedFallback?: string
  pinned: boolean
  tools: boolean
  vision: boolean
  tokens: number
}
export type Lease = Readonly<{ worker: string; request: string; model: string }>

const positive = (v: number) => Number.isSafeInteger(v) && v > 0

// Single-process example. Production must reserve against live worker epochs,
// token capacity and device groups atomically. The caller owns the fair queue.
export class Pool {
  private readonly workers = new Map<string, Worker>()
  private readonly active = new Map<string, Lease>()

  register(w: Worker) {
    if (
      !w.id ||
      !w.host ||
      !w.model ||
      !w.devices.length ||
      w.devices.some((d) => !d) ||
      !positive(w.slots) ||
      !positive(w.context) ||
      !positive(w.healthyUntil) ||
      new Set(w.devices).size !== w.devices.length ||
      this.workers.has(w.id)
    )
      throw new Error('Invalid or duplicate worker')
    for (const other of this.workers.values()) {
      if (other.host === w.host && other.devices.some((d) => w.devices.includes(d)))
        throw new Error('Device already assigned')
    }
    this.workers.set(w.id, { ...w, devices: [...w.devices] })
  }

  reserve(r: Request, now: number): Lease | undefined {
    if (
      !r.id ||
      !r.preferred ||
      !positive(r.tokens) ||
      !Number.isSafeInteger(now) ||
      this.active.has(r.id)
    )
      throw new Error('Invalid or duplicate request')
    const choices = [r.preferred]
    if (!r.pinned && r.approvedFallback) choices.push(r.approvedFallback)
    for (const model of choices) {
      for (const w of this.workers.values()) {
        if (
          w.state !== 'ready' ||
          w.healthyUntil <= now ||
          model !== w.model ||
          r.tokens > w.context ||
          (r.tools && !w.tools) ||
          (r.vision && !w.vision) ||
          this.count(w.id) >= w.slots
        )
          continue
        const lease = Object.freeze({ worker: w.id, request: r.id, model })
        this.active.set(r.id, lease)
        return lease
      }
    }
    return undefined
  }

  release(lease: Lease) {
    // A late release from a former attempt cannot free a replacement lease.
    if (this.active.get(lease.request) === lease) this.active.delete(lease.request)
  }

  drain(id: string) {
    const w = this.workers.get(id)
    if (!w) throw new Error('Unknown worker')
    w.state = 'draining'
    return this.count(id)
  }

  remove(id: string) {
    if (this.workers.get(id)?.state !== 'draining' || this.count(id))
      throw new Error('Drain worker first')
    this.workers.delete(id)
  }

  private count(id: string) {
    return [...this.active.values()].filter((l) => l.worker === id).length
  }
}
