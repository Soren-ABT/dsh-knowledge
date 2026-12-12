import { describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exchange, serveIndex } from '../src/tool-knowledge/index-channel.js'

describe.runIf(process.platform !== 'win32')('private index connection', () => {
  it('reclaims a crashed listener without replacing a live server or regular file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-restart-'))
    const path = join(dir, 'index.sock')
    const handle = async (peer: import('../src/tool-knowledge/index-channel.js').Channel) => {
      await peer.read()
      peer.send({ ok: true })
    }
    try {
      const crash = spawnSync(process.execPath, ['-e',
        "require('node:net').createServer().listen(process.argv[1], () => process.exit(0))", path], { timeout: 5000 })
      expect(crash.status).toBe(0)
      const close = await serveIndex(path, handle)
      try {
        await expect(serveIndex(path, handle)).rejects.toThrow('already listening')
        expect(await exchange(path, AbortSignal.timeout(2000), async peer => {
          peer.send({ request: true })
          return peer.read()
        })).toEqual({ ok: true })
      } finally { await close() }
      await writeFile(path, 'preserve')
      await expect(serveIndex(path, handle)).rejects.toThrow('occupied')
      expect(await readFile(path, 'utf8')).toBe('preserve')
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  it('aborts outstanding inference on Stop even while nobody is reading', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-stop-'))
    const path = join(dir, 'channel.sock')
    const stop = new AbortController()
    let resolve!: () => void
    const disconnected = new Promise<void>(done => { resolve = done })
    const close = await serveIndex(path, async peer => {
      await peer.read()
      peer.signal.addEventListener('abort', () => resolve(), { once: true })
      peer.send({ waiting: true })
      await disconnected
    })
    try {
      await expect(exchange(path, stop.signal, async peer => {
        peer.send({ request: true })
        await peer.read()
        stop.abort()
        await peer.read()
      })).rejects.toMatchObject({ name: 'AbortError' })
      await disconnected
    } finally {
      await close()
      await rm(dir, { recursive: true, force: true })
    }
  })
})
