import { createHash, randomUUID } from 'node:crypto'
import { open, link, unlink, realpath, stat } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { crc32, createDeflateRaw } from 'node:zlib'
import { recordExport } from './export-recovery.js'
import { InvalidRequestError } from './service-errors.js'

export type ArchiveEntry = { name: string; bytes: Uint8Array }
  | { name: string; size: number; stream: AsyncIterable<Uint8Array> }

// Only generated, short ASCII paths enter the archive. User filenames live
// in metadata, so arbitrary Unicode names never need a tar path extension.
function tarHeader(name: string, size: number, mtime: number): Buffer {
  if (!/^[A-Za-z0-9_/-]+[.][A-Za-z0-9]+$/.test(name) || name.startsWith('/') || name.length > 99 || size >= 8 ** 11) {
    throw new Error('Invalid export member')
  }
  const block = Buffer.alloc(512)
  const octal = (value: number, width: number) => value.toString(8).padStart(width - 1, '0') + '\0'
  block.write(name)
  block.write(octal(0o600, 8) + octal(0, 8) + octal(0, 8) + octal(size, 12) + octal(mtime, 12) + '        0', 100)
  block.write('ustar\0' + '00', 257)
  block.write(octal(block.reduce((sum, byte) => sum + byte, 0), 7) + ' ', 148)
  return block
}

async function* tar(entries: AsyncIterable<ArchiveEntry>, signal: AbortSignal) {
  const now = Math.floor(Date.now() / 1000)
  for await (const item of entries) {
    signal.throwIfAborted()
    const size = 'bytes' in item ? item.bytes.byteLength : item.size
    yield tarHeader(item.name, size, now)
    let remaining = size
    for await (const chunk of 'bytes' in item ? [item.bytes] : item.stream) {
      signal.throwIfAborted()
      remaining -= chunk.byteLength
      if (remaining < 0) throw new Error('Export member exceeded its declared size')
      if (chunk.byteLength) yield chunk
    }
    if (remaining) throw new Error('Export member was truncated')
    if (size % 512) yield Buffer.alloc(512 - size % 512)
  }
  yield Buffer.alloc(1024)
}

function le(value: number, width: 4 | 8) {
  const b = Buffer.alloc(width)
  if (width === 4) b.writeUInt32LE(value)
  else b.writeBigUInt64LE(BigInt(value))
  return b
}

// 7z, one stream, one file, uncompressed header. 0xff introduces a full
// eight-byte encoded integer. DEFLATE (04 01 08) runs in Node's zlib pool.
function sevenHeaders(packed: number, size: number, checksum: number) {
  const name = Buffer.from('knowledge.tar\0', 'utf16le')
  const next = Buffer.from([
    1, 4,                                 // Header, MainStreamsInfo
    6, 0, 1, 9, 255, ...le(packed, 8), 0, // PackInfo, offset 0, one size
    7, 11, 1, 0, 1, 3, 4, 1, 8,           // UnpackInfo, one folder, one coder
    12, 255, ...le(size, 8), 10, 1, ...le(checksum, 4), 0,
    8, 0, 0,                              // SubStreamsInfo, end streams
    5, 1, 17, name.length + 1, 0, ...name, 0, 0,
  ])
  const start = Buffer.concat([le(packed, 8), le(next.length, 8), le(crc32(next), 4)])
  return { next, signature: Buffer.from([55, 122, 188, 175, 39, 28, 0, 4, ...le(crc32(start), 4), ...start]) }
}

export async function exportDirectory(directory: string): Promise<string> {
  if (!isAbsolute(directory) || directory.includes('\0')) throw new InvalidRequestError('Choose an absolute directory on the indexing server.')
  const path = await realpath(directory).catch(() => undefined)
  if (!path || !(await stat(path)).isDirectory()) throw new InvalidRequestError('Choose an existing directory on the indexing server.')
  return path
}

/** Stream directly to a private sibling. A hard link publishes the fully
 * synced archive without ever replacing an existing file. */
export async function writeTar7z(directory: string, entries: AsyncIterable<ArchiveEntry>, signal: AbortSignal,
  validate: () => Promise<void>, recoveryRoot?: string) {
  const token = randomUUID()
  const path = join(directory, 'knowledge-' + token + '.tar.7z')
  const temp = join(directory, '.knowledge-' + token + '.part')
  const file = await open(temp, 'wx', 0o600)
  let size = 0, packed = 0, checksum = 0
  const digest = createHash('sha256')
  async function* source() {
    for await (const bytes of tar(entries, signal)) {
      size += bytes.length
      checksum = crc32(bytes, checksum)
      digest.update(bytes)
      yield bytes
    }
  }
  async function put(bytes: Buffer, position: number) {
    for (let at = 0; at < bytes.length;) {
      signal.throwIfAborted()
      const { bytesWritten } = await file.write(bytes, at, bytes.length - at, position + at)
      if (!bytesWritten) throw new Error('Could not write export')
      at += bytesWritten
    }
  }
  let record: string | undefined
  let archiveBytes = 0
  let published = false
  let cleanupPending = false
  let closed = false
  let failed = false
  try {
    if (recoveryRoot) record = await recordExport(recoveryRoot, directory, token, file)
    await pipeline(Readable.from(source(), { objectMode: false }), createDeflateRaw({ level: 3, chunkSize: 128 * 1024 }),
      async (compressed: AsyncIterable<Buffer>) => {
        for await (const bytes of compressed) {
          await put(bytes, 32 + packed)
          packed += bytes.length
        }
      }, { signal })
    const { next, signature } = sevenHeaders(packed, size, checksum)
    archiveBytes = 32 + packed + next.length
    await put(next, 32 + packed)
    await put(signature, 0)
    await file.sync()
    await file.close()
    closed = true
    await validate()
    signal.throwIfAborted()
    await link(temp, path)
    published = true
  } catch (error) {
    failed = true
    throw error
  } finally {
    if (!closed) {
      try { await file.close() } catch { /* preserve original export error */ }
    }
    try {
      await unlink(temp)
      if (record) await unlink(record)
    } catch (error) {
      // Publication is final. Preserve the receipt and leave the journal
      // for recovery if the destination becomes unavailable afterwards.
      // When the export already failed, never mask the original error with
      // a cleanup unlink failure.
      if (published) {
        cleanupPending = true
      } else if (!failed) {
        throw error
      }
    }
  }
  return { path, bytes: archiveBytes, tarBytes: size, tarSha256: digest.digest('hex'), cleanupPending }
}
