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
import { createReadStream, createWriteStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import { basename, dirname } from 'node:path'
import { Readable, Transform } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { applyGlobalProxy } from './net.js'
import type { Ocr3PinnedAsset } from './ocr3-release.js'

export type DownloadProgress = (receivedBytes: number) => void

class DownloadFailure extends Error {
  /** A 4xx (except timeout/range) is not worth retrying. */
  permanent = false
}

async function fileSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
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
  applyGlobalProxy()
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  if (await verifyPinnedAsset(path, asset, signal)) {
    report(asset.bytes)
    return
  }
  const partial = path + '.part'
  const label = basename(path)
  for (let attempt = 0; ; attempt += 1) {
    signal.throwIfAborted()
    let offset = await fileSize(partial)
    if (offset > asset.bytes) {
      await rm(partial, { force: true })
      offset = 0
    }
    const timeout = AbortSignal.any([signal, AbortSignal.timeout(45 * 60_000)])
    const headers: Record<string, string> = { 'accept-encoding': 'identity' }
    if (offset > 0) headers.Range = `bytes=${offset}-`
    try {
      const response = await fetch(url, { headers, signal: timeout })
      if (!response.ok || response.body === null) {
        await response.body?.cancel()
        if (response.status === 416) {
          // The partial is at/over the expected length: restart from zero.
          await rm(partial, { force: true })
          throw new DownloadFailure(`Download range rejected for ${label} (HTTP 416)`)
        }
        const failure = new DownloadFailure(`Download failed for ${label} (HTTP ${response.status})`)
        failure.permanent = response.status >= 400 && response.status < 500 && ![408, 416, 429].includes(response.status)
        throw failure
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
      await pipeline(
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>),
        meter,
        createWriteStream(partial, { flags: offset > 0 ? 'a' : 'w', mode: 0o600 }),
        { signal: timeout },
      )
      const complete = await fileSize(partial)
      if (complete !== asset.bytes) throw new DownloadFailure(`Incomplete download for ${label}`)
      if (!(await verifyPinnedAsset(partial, asset, signal))) {
        await rm(partial, { force: true })
        const failure = new DownloadFailure(`Checksum mismatch for ${label}; the download was discarded.`)
        failure.permanent = true
        throw failure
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
