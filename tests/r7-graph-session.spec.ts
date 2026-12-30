import { EventEmitter } from 'node:events'
import { fork, type ChildProcess } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { GraphSession, type GraphMessage } from '../src/knowledge/graph-session.js'
import type { GraphNetwork } from '../src/knowledge/graph-inference.js'

vi.mock('node:child_process', () => ({ fork: vi.fn() }))
const jobs = [{ prefix: [21], body: [4000, 3000] }]
const guard = () => {}
class Child extends EventEmitter {
  pid = 400
  exitCode: number | null = null
  signalCode = null
  channel = { ref: vi.fn(), unref: vi.fn() }
  unref = vi.fn()
  kill = vi.fn(() => {
    this.exitCode = 1
    this.emit('exit', 1)
  })
  send = vi.fn((req: GraphMessage, done: (e?: Error) => void) => {
    done()
    this.reply(
      req,
      req.op === 'start'
        ? true
        : req.op === 'score'
          ? [2]
          : req.op === 'embed'
            ? [new Float32Array(384)]
            : [{ relevance: 1, final: 1, bridge: 0, span: { margin: 2, offset: 1, term: [3000] } }],
    )
  })
  reply(req: GraphMessage, value: unknown) {
    this.emit('message', { id: req.id, version: 1, op: req.op, value })
  }
}
let session: GraphSession
let net: GraphNetwork
let child: Child
beforeEach(async () => {
  vi.useFakeTimers()
  vi.mocked(fork).mockImplementation(() => {
    child = new Child()
    return child as unknown as ChildProcess
  })
  session = new GraphSession({ dir: process.cwd(), device: 'cpu', contextual: true })
  net = await session.network(() => [])
})
afterEach(async () => {
  await session.dispose()
  vi.clearAllMocks()
  vi.useRealTimers()
})
describe('local graph session', () => {
  it('validates and serializes data, and lets the host exit after each result', async () => {
    const rows = await Promise.all([net.score(jobs, guard), net.read(jobs, guard), net.embed!([[5]], 136, guard)])
    expect(rows[0]).toEqual([2])
    expect(rows[1][0].span?.term).toEqual([3000])
    expect(rows[2][0]).toHaveLength(384)
    expect(child.send.mock.calls.map(([r]) => r.op)).toEqual(['start', 'score', 'read', 'embed'])
    expect(child.channel.ref).toHaveBeenCalledTimes(4)
    expect(child.channel.unref).toHaveBeenCalledTimes(4)
    expect(child.listenerCount('message')).toBe(0)
    expect(vi.mocked(fork).mock.calls[0][2]).toMatchObject({ windowsHide: true, serialization: 'advanced' })
  })
  it('retires idle children and allows fresh calls', async () => {
    const first = child
    await vi.advanceTimersByTimeAsync(120001)
    expect(first.kill).toHaveBeenCalledOnce()
    expect(await net.score(jobs, guard)).toEqual([2])
    expect(child).not.toBe(first)
  })
  it('terminates a timed-out child, limits retries, then recovers', async () => {
    child.send.mockImplementationOnce(() => {})
    const error = expect(net.score(jobs, guard)).rejects.toThrow('unavailable')
    await vi.advanceTimersByTimeAsync(90001)
    await error
    expect(child.kill).toHaveBeenCalledOnce()
    await expect(net.read(jobs, guard)).rejects.toThrow()
    expect(fork).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(10001)
    await expect(net.score(jobs, guard)).resolves.toEqual([2])
    expect(fork).toHaveBeenCalledTimes(2)
  })
  it.each(['disconnect', 'exit', 'error'])('handles child %s and rejects stale queued calls', async (event) => {
    child.send.mockImplementationOnce(() => {
      child.emit(event, new Error('private inference detail'))
    })
    const calls = await Promise.allSettled([net.read(jobs, guard), net.score(jobs, guard)])
    expect(calls.map((c) => c.status)).toEqual(['rejected', 'rejected'])
    for (const c of calls)
      if (c.status === 'rejected') expect(c.reason.message).toBe('Local graph inference unavailable')
    expect(child.send).toHaveBeenCalledTimes(2)
  })
  it('does not propagate send errors or accept a later successful response', async () => {
    child.send.mockImplementationOnce((req, cb) => {
      cb(new Error('unavailable filepath'))
      child.reply(req, [1])
    })
    await expect(net.score(jobs, guard)).rejects.toThrow('Local graph inference unavailable')
  })
  it('revocation skips queued work and does not destroy an unrelated request', async () => {
    let send!: () => void
    child.send.mockImplementationOnce((r) => {
      send = () => child.reply(r, [2])
    })
    const owner = net.score(jobs, guard)
    await vi.advanceTimersByTimeAsync(0)
    const second = net.score(jobs, () => {
      throw new Error('cancelled')
    })
    send()
    await expect(owner).resolves.toEqual([2])
    await expect(second).rejects.toThrow('cancelled')
    expect(child.send).toHaveBeenCalledTimes(2)
  })
  it('shutdown resolves while an RPC and its follower are pending', async () => {
    child.send.mockImplementationOnce(() => {})
    const joined = Promise.allSettled([net.read(jobs, guard), net.read(jobs, guard)])
    await vi.advanceTimersByTimeAsync(0)
    await session.dispose()
    expect((await joined).every((x) => x.status === 'rejected')).toBe(true)
    expect(child.kill).toHaveBeenCalledOnce()
    await expect(net.score(jobs, guard)).rejects.toThrow('unavailable')
  })
  it('bounds pending work and releases its timers during shutdown', async () => {
    child.send.mockImplementationOnce(() => {})
    const queued = Promise.allSettled(Array.from({ length: 32 }, () => net.score(jobs, guard)))
    await expect(net.score(jobs, guard)).rejects.toThrow()
    await session.dispose()
    expect((await queued).length).toBe(32)
    expect(vi.getTimerCount()).toBe(0)
  })
  it.each(['wrong-id', 'score', 'length', 'span', 'vector'])(
    'discards inconsistent %s responses',
    async (which) => {
      child.send.mockImplementationOnce((req) => {
        if (which === 'wrong-id') return child.reply({ ...req, id: req.id + 1 }, [1])
        const value =
          which === 'score'
            ? [NaN]
            : which === 'length'
              ? []
              : which === 'span'
                ? [{ relevance: 1, final: 1, bridge: 0, span: { margin: 2, offset: 1, term: [4000] } }]
                : [new Float32Array(99)]
        child.reply(req, value)
      })
      const call =
        which === 'vector'
          ? net.embed!([[2]], 136, guard)
          : which === 'span'
            ? net.read(jobs, guard)
            : net.score(jobs, guard)
      await expect(call).rejects.toThrow('unavailable')
      expect(child.kill).toHaveBeenCalledOnce()
    },
  )
})
