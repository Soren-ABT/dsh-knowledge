import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { openStoredOriginal } from './original-stream.js'

const hash = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex')
type CachedFile = { path: string; name: string; size: number; stamp: number }
type Key = { base: string; item: string; revision: string; digest: string; bytes: number }

/**
 * Separate from the authoritative raw store. Loads and eviction run under a
 * per-library queue. After the read, the caller's reserved byte buffer owns
 * the stream, so later eviction cannot truncate an in-flight response.
 */
export class OriginalCache {
  readonly root: string
  private readonly tails = new Map<string, Promise<void>>()

  constructor(root: string) { this.root = root }

  private async exclusive<T>(base: string, work: (dir: string) => Promise<T>): Promise<T> {
    const before = this.tails.get(base) ?? Promise.resolve()
    const task = before.then(() => work(join(this.root, hash(base))))
    const done = task.then(() => {}, () => {})
    this.tails.set(base, done)
    try { return await task } finally {
      if (this.tails.get(base) === done) this.tails.delete(base)
    }
  }

  purge(base: string) {
    return this.exclusive(base, dir => rm(dir, { recursive: true, force: true }))
  }

  // Run before admitting reads so a smaller operator budget also applies
  // to cold libraries. This directory contains only recoverable originals.
  async reconcile(cap: number): Promise<void> {
    if (!Number.isSafeInteger(cap) || cap < 0) throw new Error('Invalid cache size.')
    const folders = await readdir(this.root, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error
      return []
    })
    for (const entry of folders) {
      if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue
      const dir = join(this.root, entry.name)
      if (!cap) await rm(dir, { force: true, recursive: true })
      else await this.trim(await this.inventory(dir), cap)
    }
  }

  private async trim(files: CachedFile[], cap: number) {
    let used = files.reduce((sum, file) => sum + file.size, 0)
    let remove = 0
    while (used > cap && remove < files.length) {
      const file = files[remove++]!
      await unlink(file.path)
      used -= file.size
    }
    return files.slice(remove)
  }

  async load(key: Key, cap: number, signal: AbortSignal, check: () => Promise<void>,
    fetch: () => Promise<Uint8Array>): Promise<Uint8Array> {
    signal.throwIfAborted()
    if (!Number.isSafeInteger(cap) || cap <= 0 || key.bytes > cap) return fetch()
    return this.exclusive(key.base, async dir => {
      signal.throwIfAborted()
      await check()
      const name = hash(JSON.stringify([key.item, key.revision, key.digest]))
      const files = await this.inventory(dir).then(items => this.trim(items, cap)).catch(() => undefined)
      if (!files) return fetch()
      const hit = files.find(f => f.name === name)
      if (hit && hit.size === key.bytes) {
        const file = await openStoredOriginal(hit.path).catch(() => undefined)
        if (file) {
          try {
            const bytes = Buffer.alloc(key.bytes)
            let offset = 0
            while (offset < bytes.length) {
              signal.throwIfAborted()
              const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
              if (!bytesRead) break
              offset += bytesRead
            }
            if (offset === key.bytes && hash(bytes) === key.digest) return bytes
          } finally { await file.close() }
        }
      }
      const bytes = await fetch()
      signal.throwIfAborted()
      if (bytes.length !== key.bytes || hash(bytes) !== key.digest) return bytes // caller reports a changed source
      await check()
      const temp = join(dir, randomUUID() + '.part')
      try {
        // A corrupt copy is being replaced. Discount it before FIFO eviction.
        for (const file of files) if (file.name === name) await unlink(file.path)
        await this.trim(files.filter(file => file.name !== name), cap - bytes.length)
        await writeFile(temp, bytes, { flag: 'wx', mode: 0o600, signal })
        const stamp = Math.max(Date.now(), (files.at(-1)?.stamp ?? 0) + 1)
        await rename(temp, join(dir, stamp + '-' + name))
      } catch {
        await unlink(temp).catch(() => {})
        signal.throwIfAborted()
        // A full or unavailable cache must not prevent a verified source read.
      }
      return bytes
    })
  }

  private async inventory(dir: string) {
    await mkdir(dir, { recursive: true, mode: 0o700 })
    const files = []
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (!entry.isFile()) continue
      const path = join(dir, entry.name)
      if (/^[a-f0-9-]{36}\.part$/.test(entry.name)) { await unlink(path); continue }
      const match = /^(\d{13})-([a-f0-9]{64})$/.exec(entry.name)
      if (!match) continue
      const handle = await openStoredOriginal(path)
      try {
        files.push({ path, stamp: Number(match[1]), name: match[2], size: (await handle.stat()).size })
      } finally { await handle.close() }
    }
    return files.sort((a,b) => a.stamp - b.stamp)
  }
}
