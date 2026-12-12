import { describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { exchange, serveIndex } from '../src/tool-knowledge/index-channel.js'

describe.runIf(process.platform !== 'win32')('private index connection', () => {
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
