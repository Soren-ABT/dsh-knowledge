import { DocumentChangedError } from './service-errors.js'
import { Capacity } from './shared-work.js'
import { constants, type Dirent } from 'node:fs'
import { open, readdir, readlink, realpath, stat, type FileHandle } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'
import { createHash } from 'node:crypto'

function changed(): Error {
  return new Error('Source path or contents changed. Retry the import.')
}

const same = (a: string, b: string) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b

/** Linux openat equivalent. Resolve each component against a pinned directory
 * descriptor. Never open a swapped FIFO in blocking mode or traverse a link
 * inserted between enumeration and parsing. */
async function openSource(path: string, directory: boolean): Promise<FileHandle> {
  if (!isAbsolute(path) || !same(resolve(path), path)) throw changed()
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)
  if (process.platform !== 'linux') {
    if (!same(await realpath(path), path)) throw changed()
    return open(path, flags | (directory ? (constants.O_DIRECTORY ?? 0) : 0))
  }
  const components = path.split('/').filter(Boolean)
  // O_PATH permits a search-only directory without requiring list access.
  const anchor = 0o10000000 | constants.O_NOFOLLOW | constants.O_DIRECTORY
  let handle = await open('/', anchor)
  try {
    for (const [i, part] of components.entries()) {
      const child = await open(`/proc/self/fd/${handle.fd}/${part}`,
        i < components.length - 1 || directory ? anchor : flags)
      const previous = handle
      handle = child
      await previous.close()
    }
    return handle
  } catch (error) {
    await handle.close()
    throw error
  }
}

async function verifySource(handle: FileHandle, path: string, directory: boolean) {
  const info = await handle.stat()
  if (directory ? !info.isDirectory() : !info.isFile()) throw changed()
  if (process.platform === 'linux') {
    if (await readlink(`/proc/self/fd/${handle.fd}`) !== path) throw changed()
  } else {
    const [name, current] = await Promise.all([realpath(path), stat(path)])
    if (!same(name, path) || current.dev !== info.dev || current.ino !== info.ino) throw changed()
  }
  return info
}

/** Read file metadata through the same pinned path as an authenticated import. */
export async function sourceFileStat(path: string) {
  const handle = await openSource(path, false)
  try { return await verifySource(handle, path, false) }
  finally { await handle.close() }
}

/** Use full-width identifiers. An empty mountpoint has the same realpath
 * as the mounted share, but is a different filesystem object. */
export async function sourceDirectoryIdentity(path: string, expected?: string): Promise<string> {
  const info = await stat(path, { bigint: true })
  if (!info.isDirectory()) throw changed()
  const id = createHash('sha256').update([info.dev, info.ino, info.birthtimeNs].join(':')).digest('hex')
  if (expected && expected !== id) throw new Error('The source directory was replaced or unmounted. Verify the mount and rebind the source path.')
  return id
}

export class DirectoryChangedError extends Error {
  readonly code = 'directory_changed'
  constructor(cause: unknown) {
    super('The source directory was replaced or unmounted. Restore the original mount before retrying.', { cause })
  }
}

/** Once a mount changes, all sibling workers in this pass must stop using it,
 * even if the original path comes back before the next file is claimed. */
export class DirectoryBinding {
  private failure?: DirectoryChangedError

  constructor(private readonly path: string, private readonly identity: string, private readonly root?: DirectoryBinding) {}

  covers(path: string, identity: string): boolean {
    return (this.path === path && this.identity === identity) || !!this.root?.covers(path, identity)
  }

  get changed(): boolean { return !!this.failure || !!this.root?.changed }

  async verify(): Promise<void> {
    if (this.failure) throw this.failure
    try {
      await Promise.all([this.root?.verify(), sourceDirectoryIdentity(this.path, this.identity)])
    } catch (error) {
      this.failure = error instanceof DirectoryChangedError ? error : new DirectoryChangedError(error)
      throw this.failure
    }
  }

  async capture<T>(read: () => Promise<T>): Promise<T> {
    await this.verify()
    try { return await read() } finally { await this.verify() }
  }
}

export async function sourceDirectory(path: string, expected?: string): Promise<Dirent[]> {
  if (process.platform !== 'linux') {
    if (!same(await realpath(path), path)) throw changed()
    const before = await stat(path)
    if (expected) await sourceDirectoryIdentity(path, expected)
    const entries = await readdir(path, { withFileTypes: true })
    const [name, after] = await Promise.all([realpath(path), stat(path)])
    if (!same(name, path) || before.dev !== after.dev || before.ino !== after.ino) throw changed()
    return entries
  }
  const handle = await openSource(path, true)
  try {
    await verifySource(handle, path, true)
    if (expected) await sourceDirectoryIdentity(`/proc/self/fd/${handle.fd}`, expected)
    const entries = await readdir(`/proc/self/fd/${handle.fd}`, { withFileTypes: true })
    await verifySource(handle, path, true)
    return entries
  } finally {
    await handle.close()
  }
}

const configuredMiB = Number(process.env.DSH_KNOWLEDGE_SOURCE_BUFFER_MIB ?? 512)
export const sourceBufferBudget = new Capacity((Number.isSafeInteger(configuredMiB) && configuredMiB >= 1 && configuredMiB <= 4096 ? configuredMiB : 512) * 1024 * 1024)
const sourceHandles = new Capacity(64)
const viewerHandles = new Capacity(12)
type SnapshotBudget = Capacity | { reserved: number }
const BLOCK = 512 * 1024
const EMPTY = Buffer.alloc(0)

/** Pin the open file, hash sequential blocks, and verify the same identity
 * before publishing. An import keeps its byte reservation through parsing. */
async function capture(path: string, signal: AbortSignal | undefined, budget: SnapshotBudget, keep: boolean) {
  const closeSlot = await ('reserved' in budget ? viewerHandles : sourceHandles).acquire(1, signal)
  let handle: FileHandle | undefined
  let release: (() => void) | undefined
  try {
    signal?.throwIfAborted()
    handle = await openSource(path, false)
    const before = await verifySource(handle, path, false)
    const cost = Math.max(1, keep ? before.size : Math.min(BLOCK, before.size))
    if ('reserved' in budget) {
      // The viewer already holds the exact published size until the last
      // consumer closes. Refuse changes before allocating the buffer.
      if (before.size !== budget.reserved) throw new DocumentChangedError(true)
    } else {
      if (cost > budget.limit) throw new Error('Source exceeds the path import memory budget. Split the file or increase DSH_KNOWLEDGE_SOURCE_BUFFER_MIB.')
      release = await budget.acquire(cost, signal)
    }
    signal?.throwIfAborted()
    const bytes = Buffer.allocUnsafe(keep ? before.size : Math.min(BLOCK, before.size))
    const digest = createHash('sha256')
    for (let offset = 0; offset < before.size;) {
      signal?.throwIfAborted()
      const into = keep ? offset : 0
      const { bytesRead } = await handle.read(bytes, into, Math.min(BLOCK, before.size - offset), offset)
      if (!bytesRead) throw changed()
      digest.update(bytes.subarray(into, into + bytesRead))
      offset += bytesRead
    }
    const after = await verifySource(handle, path, false)
    signal?.throwIfAborted()
    if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs
      || before.ino !== after.ino || before.dev !== after.dev) throw changed()
    await handle.close()
    handle = undefined
    const giveBack = release
    const result = { bytes, sourceHash: digest.digest('hex'), fileSize: before.size, fileMtime: Math.floor(before.mtimeMs),
      release() {
        result.bytes = EMPTY
        giveBack?.()
      } }
    release = undefined
    return result
  } finally { release?.(); try { await handle?.close() } finally { closeSlot() } }
}

export function readPathSnapshot(path: string, signal?: AbortSignal, budget: SnapshotBudget = sourceBufferBudget) {
  return capture(path, signal, budget, true)
}

export async function readPathDigest(path: string, signal?: AbortSignal) {
  const { fileSize, fileMtime, sourceHash, release } = await capture(path, signal, sourceBufferBudget, false)
  release()
  return { fileSize, fileMtime, sourceHash }
}
