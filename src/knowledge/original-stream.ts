import { createHash, timingSafeEqual } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import { originalContentSniffer } from './text-encoding.js'

export function openStoredOriginal(path: string) {
  return open(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0))
}

const BLOCK = 256 * 1024
export const downloadStreamCost = (size: number) => 3 * 1024 * 1024 + 32 * Math.ceil(size / BLOCK)

export interface OriginalStream {
  stream: AsyncIterable<Uint8Array>
  size: number
  contentType: string
  release(): Promise<void>
}

/** Verify the entire pinned file before headers. Verify each block again
 * before yielding it so an in-place rewrite cannot expose changed bytes. */
export async function openOriginalStream(path: string, size: number, digest: string | undefined, mime: string, signal?: AbortSignal): Promise<OriginalStream | undefined> {
  signal?.throwIfAborted()
  let handle
  try { handle = await openStoredOriginal(path) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const file = handle
  let retained = false
  try {
    const before = await file.stat()
    if (!before.isFile() || before.size !== size) return undefined
    const hashes = Buffer.allocUnsafe(32 * Math.ceil(size / BLOCK))
    const hash = createHash('sha256'), type = originalContentSniffer(mime)
    const read = async (bytes: Buffer, at: number) => {
      for (let read = 0; read < bytes.length;) {
        signal?.throwIfAborted()
        const { bytesRead } = await file.read(bytes, read, bytes.length - read, at + read)
        if (!bytesRead) throw new Error('Stored original changed while reading')
        read += bytesRead
      }
      signal?.throwIfAborted()
    }
    const buffer = Buffer.allocUnsafe(Math.min(size, BLOCK))
    for (let at = 0; at < size; at += BLOCK) {
      const bytes = buffer.subarray(0, Math.min(BLOCK, size - at))
      await read(bytes, at)
      hash.update(bytes)
      type.update(bytes)
      createHash('sha256').update(bytes).digest().copy(hashes, at / BLOCK * 32)
    }
    const after = await file.stat()
    if ((digest && hash.digest('hex') !== digest) || after.size !== size || after.ctimeMs !== before.ctimeMs) return undefined
    const contentType = type.finish()
    async function* blocks() {
      for (let at = 0; at < size; at += BLOCK) {
        const bytes = Buffer.allocUnsafe(Math.min(BLOCK, size - at))
        await read(bytes, at)
        const start = at / BLOCK * 32
        if (!timingSafeEqual(createHash('sha256').update(bytes).digest(), hashes.subarray(start, start + 32))) throw new Error('Stored original changed during download')
        yield bytes
      }
    }
    retained = true
    return { stream: blocks(), size, contentType, release: () => file.close() }
  } finally { if (!retained) await file.close() }
}
