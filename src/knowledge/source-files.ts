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

export async function sourceDirectory(path: string): Promise<Dirent[]> {
  if (process.platform !== 'linux') {
    if (!same(await realpath(path), path)) throw changed()
    const before = await stat(path)
    const entries = await readdir(path, { withFileTypes: true })
    const [name, after] = await Promise.all([realpath(path), stat(path)])
    if (!same(name, path) || before.dev !== after.dev || before.ino !== after.ino) throw changed()
    return entries
  }
  const handle = await openSource(path, true)
  try {
    await verifySource(handle, path, true)
    const entries = await readdir(`/proc/self/fd/${handle.fd}`, { withFileTypes: true })
    await verifySource(handle, path, true)
    return entries
  } finally {
    await handle.close()
  }
}

/** Capture metadata with the same bytes, before a potentially long OCR run. */
export async function readPathSnapshot(path: string) {
  const handle = await openSource(path, false)
  try {
    const before = await verifySource(handle, path, false)
    const bytes = await handle.readFile()
    const after = await verifySource(handle, path, false)
    if (before.size !== bytes.length || after.size !== bytes.length || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs || before.ino !== after.ino || before.dev !== after.dev) throw changed()
    return { bytes, sourceHash: createHash('sha256').update(bytes).digest('hex'), fileSize: bytes.length, fileMtime: Math.floor(before.mtimeMs) }
  } finally {
    await handle.close()
  }
}
