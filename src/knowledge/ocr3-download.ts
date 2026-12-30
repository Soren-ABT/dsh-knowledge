/**
 * Resumable, content-pinned downloads for the managed OvisOCR3 installer.
 *
 * Every download has a published byte length and SHA-256 in
 * `runtime/ocr3/release.json` (or `bootstrap.json`). A file only becomes
 * visible under its final name after both match, so a proxy error page, a
 * truncated transfer or a swapped asset can never be handed to Python.
 * @module dsh-knowledge/knowledge/ocr3-download
 */

import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { type FileHandle, lstat, mkdir, open, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { httpFetchPinned, resolveAllAddresses, withValidatedHost } from './net.js'
import type { Ocr3PinnedAsset } from './ocr3-release.js'
import { untilAbort } from './shared-work.js'
import { isBlockedUrlHost } from './url-host.js'

export type DownloadProgress = (receivedBytes: number) => void

class DownloadFailure extends Error {
  constructor(message: string, readonly permanent = false) { super(message) }
}

const DOWNLOAD_TIMEOUT = 45 * 60_000
const sources = new Set(['github.com', 'raw.githubusercontent.com', 'files.pythonhosted.org'])
const releaseAssets = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com'])

// Only GitHub release downloads need a cross-origin redirect. A fresh DNS
// check and direct pinned connection are required even for same-origin hops.
async function downloadResponse(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  const source = URL.parse(url)
  if (!source || !sources.has(source.hostname)) throw new DownloadFailure('Unsupported OCR3 download source', true)
  let target = source
  for (let hop = 0; hop <= 4; hop++) {
    signal.throwIfAborted()
    if (target.protocol !== 'https:' || target.username || target.password || target.port ||
        (target.hostname !== source.hostname && !(source.hostname === 'github.com' && releaseAssets.has(target.hostname)))) break
    const addresses = await untilAbort(resolveAllAddresses(target.hostname, address => {
      if (isBlockedUrlHost(address)) throw new DownloadFailure('OCR3 download source resolves to a private address', true)
      return false
    }), signal)
    signal.throwIfAborted()
    const response = await withValidatedHost(target.href, addresses, () => httpFetchPinned(target.href, {
      headers, signal, redirect: 'manual', retries: 0, timeoutMs: DOWNLOAD_TIMEOUT,
    }))
    if (response.status < 300 || response.status >= 400) return response
    await response.body?.cancel().catch(() => {})
    const location = response.headers.get('location')
    if (!location || ![301, 302, 303, 307, 308].includes(response.status)) break
    const next = URL.parse(location, target)
    if (!next) break
    target = next
  }
  throw new DownloadFailure('Unsupported OCR3 download source or redirect', true)
}

async function fileSize(path: string, partial = false): Promise<number> {
  try {
    const file = partial ? await lstat(path) : await stat(path)
    if (partial && (!file.isFile() || file.nlink !== 1)) throw new DownloadFailure('Unsafe OCR3 partial download', true)
    return file.size
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
}

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path, signal === undefined ? {} : { signal })) hash.update(chunk as Buffer)
  return hash.digest('hex')
}

/** True when `path` exists with exactly the pinned length and SHA-256. */
export async function verifyPinnedAsset(path: string, asset: Ocr3PinnedAsset, signal?: AbortSignal): Promise<boolean> {
  try {
    if (await fileSize(path) !== asset.bytes) return false
    return await sha256File(path, signal) === asset.sha256
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

function rangeHeader(value: string | null, offset: number, bytes: number): boolean {
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(value ?? '')
  return match !== null && Number(match[1]) === offset && Number(match[2]) >= offset &&
    Number(match[2]) < bytes && Number(match[3]) === bytes
}

/**
 * Download one pinned asset into `path`. Existing partial bytes are resumed
 * with a Range request; a distributor that ignores Range is handled by reusing
 * the 200 response as a clean full transfer. On a complete checksum mismatch
 * the corrupt file is discarded; a truncated transfer stays for the next try.
 */
export async function downloadPinnedAsset(
  url: string,
  path: string,
  asset: Ocr3PinnedAsset,
  report: DownloadProgress,
  signal: AbortSignal,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  if (await verifyPinnedAsset(path, asset, signal)) {
    report(asset.bytes)
    return
  }
  const partial = path + '.part'
  const label = basename(path)
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted()
    let offset = await fileSize(partial, true)
    if (offset > asset.bytes) {
      await rm(partial, { force: true })
      offset = 0
    }
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(DOWNLOAD_TIMEOUT)])
    const headers: Record<string, string> = { 'accept-encoding': 'identity' }
    if (offset > 0) headers.Range = `bytes=${offset}-`
    try {
      const response = await downloadResponse(url, headers, timeout)
      if (!response.ok || response.body === null) {
        await response.body?.cancel()
        if (response.status === 416) {
          // The partial is at/over the expected length: restart from zero.
          await rm(partial, { force: true })
          throw new DownloadFailure(`Download range rejected for ${label} (HTTP 416)`)
        }
        const permanent = response.status >= 400 && response.status < 500 && ![408, 429].includes(response.status)
        throw new DownloadFailure(`Download failed for ${label} (HTTP ${response.status})`, permanent)
      }
      if (response.status === 206) {
        if (!rangeHeader(response.headers.get('content-range'), offset, asset.bytes)) {
          await response.body.cancel()
          throw new DownloadFailure(`Unexpected download range for ${label}`)
        }
      } else if (response.status === 200) {
        // Range ignored: the response is a clean full body.
        offset = 0
      } else {
        await response.body.cancel()
        throw new DownloadFailure(`Unexpected download status ${response.status} for ${label}`)
      }
      let size = offset
      let nextReport = 0
      report(size)
      const meter = new Transform({
        transform(chunk: Buffer, _encoding, done) {
          size += chunk.length
          if (size > asset.bytes) {
            done(new DownloadFailure(`Download exceeds the pinned size for ${label}`))
            return
          }
          if (Date.now() >= nextReport) {
            report(size)
            nextReport = Date.now() + 250
          }
          done(null, chunk)
        },
      })
      // A path checked before the network request may have changed. Verify
      // the open handle before truncating or appending to any existing file.
      const flags = constants.O_CREAT | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0) | (offset > 0 ? constants.O_APPEND : 0)
      let handle: FileHandle | undefined
      try {
        handle = await open(partial, flags, 0o600)
        const file = await handle.stat()
        if (!file.isFile() || file.nlink !== 1 || (offset > 0 && file.size !== offset)) {
          throw new DownloadFailure('Unsafe or changed OCR3 partial download', true)
        }
        if (offset === 0) await handle.truncate()
        await pipeline(
          Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>),
          meter, handle.createWriteStream(), { signal: timeout },
        )
      } finally {
        await handle?.close()
        if (!response.body.locked) await response.body.cancel().catch(() => {})
      }
      const complete = await fileSize(partial, true)
      if (complete !== asset.bytes) throw new DownloadFailure(`Incomplete download for ${label}`)
      if (!(await verifyPinnedAsset(partial, asset, signal))) {
        await rm(partial, { force: true })
        throw new DownloadFailure(`Checksum mismatch for ${label}; the download was discarded.`, true)
      }
      await rename(partial, path)
      report(asset.bytes)
      return
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof DownloadFailure && error.permanent) throw error
      if (attempt >= 4) throw error instanceof Error ? error : new DownloadFailure(String(error))
      await delay(500 * 2 ** attempt, undefined, { signal })
    }
  }
}
