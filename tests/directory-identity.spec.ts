import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { directoryDigest, sourceDirectoryIdentity } from '../src/knowledge/directory-identity.js'

const info = { dev: 4n, ino: 25n, birthtimeNs: 1000n }
let mount = 1
let outcome = 0
vi.mock('node:fs/promises', () => ({
  open: async () => ({ fd: 9, stat: async () => info, close: async () => {} }),
  readFile: async () => 'mnt_id: ' + mount,
}))
vi.mock('node:child_process', () => ({
  spawn: vi.fn(() => {
    const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() })
    queueMicrotask(() => {
      child.stdout.end('794c7630:aabbcc\n') // overlayfs
      child.emit('close', outcome)
    })
    return child
  }),
}))

describe.runIf(process.platform === 'linux')('volume probe cache', () => {
  it('probes an unsupported filesystem only once across parallel and sequential reads', async () => {
    mount = 1
    outcome = 0
    vi.clearAllMocks()
    const fallback = directoryDigest(info)
    await Promise.all(Array.from({ length: 10 }, () => sourceDirectoryIdentity('/data', fallback)))
    expect(await sourceDirectoryIdentity('/data', fallback)).toBe(fallback)
    expect(spawn).toHaveBeenCalledTimes(1)
    await expect(sourceDirectoryIdentity('/data', directoryDigest(info, 'ef53:1234'))).rejects.toThrow(/replaced/)
  })

  it('backs off after a failed probe but tries again after the cooldown', async () => {
    mount = 2
    outcome = 1
    vi.clearAllMocks()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await sourceDirectoryIdentity('/other')
      await sourceDirectoryIdentity('/other')
      expect(spawn).toHaveBeenCalledTimes(1)
      vi.setSystemTime(Date.now() + 31_000)
      await sourceDirectoryIdentity('/other')
      expect(spawn).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })
})
