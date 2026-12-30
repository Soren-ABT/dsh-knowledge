import { randomUUID } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { mkdir, rename, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { localModelPin, matchesLocalModelPin, validateHfEndpoint } from './local-model-runtime.js'
import { fetchHubModelFile } from './model-hub-download.js'

/**
 * Transformers' download APIs also construct native sessions. Fetch only the
 * pinned files here, then let the workers open them in local-only mode. A
 * retry can reuse verified artifacts, even after an interrupted transfer.
 */
export async function downloadPinnedLocalModelFiles(
  root: string,
  modelId: string,
  remoteHost: string | undefined,
  report: (progress: number) => void,
): Promise<void> {
  const pin = localModelPin(modelId)
  if (!pin) throw new Error('Cannot download an unpinned model with the pinned downloader')
  const host = validateHfEndpoint(remoteHost ?? 'https://huggingface.co')
  for (const [name, expected] of Object.entries(pin.files)) {
    const path = join(root, name)
    if (await matchesLocalModelPin(path, expected)) continue
    await mkdir(dirname(path), { recursive: true })
    const temp = path + '.tmp-' + randomUUID()
    const response = await fetchHubModelFile(`${host}/${modelId}/resolve/${pin.revision}/${name}`, {
      signal: AbortSignal.timeout(30 * 60_000), authenticate: true,
    })
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel()
      throw new Error(`Failed to download ${modelId}/${name} (HTTP ${response.status})`)
    }
    const total = Number(response.headers.get('content-length'))
    // The largest pinned ONNX is under 600 MiB. Bound writes even when the
    // configured mirror omits or misreports the content length.
    const limit = name.endsWith('.onnx') ? 1024 ** 3 : 64 * 1024 ** 2
    try {
      await pipeline(
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>),
        async function* (chunks: AsyncIterable<Buffer>) {
          let size = 0
          for await (const chunk of chunks) {
            size += chunk.length
            if (size > limit) throw new Error(`Download exceeds the size limit for ${modelId}/${name}`)
            report(name.endsWith('.onnx') && total > 0 ? Math.min(100, 100 * size / total) : 0)
            yield chunk
          }
        },
        createWriteStream(temp, { flags: 'wx', mode: 0o600 }),
      )
      if (!await matchesLocalModelPin(temp, expected)) {
        throw new Error(`local model ${modelId} failed integrity verification for ${name}; refusing to use the download`)
      }
      await rename(temp, path)
    } finally {
      await rm(temp, { force: true })
    }
  }
}
