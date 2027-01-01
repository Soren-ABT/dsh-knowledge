/** Stream Hub artifacts to Transformers.js without buffering weights
 * in the host. A reconnect is part of the same explicit download. */
import { setTimeout as delay } from 'node:timers/promises'

type FetchFile = (headers: Headers, signal: AbortSignal) => Promise<Response>
const BACKOFF = [250, 750, 1500, 3000] as const

/** Transformers emits a "total" even before the weights have been seen.
 * An early 100% may describe just config.json. Only count ONNX bytes. */
export interface HubProgress {
  status?: string
  file?: string
  total?: number
  files?: Record<string, { loaded: number; total: number }>
}

export function weightProgress(info: HubProgress): number | undefined {
  if (info.status !== 'progress_total' || !info.files) return
  let loaded = 0
  let total = 0
  for (const [name, file] of Object.entries(info.files)) {
    if (!/\.onnx(?:_data(?:_\d+)?|\.data)?$/i.test(name)) continue
    if (!Number.isFinite(file.total) || file.total <= 0 || !Number.isFinite(file.loaded)) return 0
    loaded += file.loaded
    total += file.total
  }
  if (!total) return
  return Math.max(0, Math.min(99, loaded / total * 100))
}

function identity(response: Response): boolean {
  const encoding = response.headers.get('content-encoding')
  return !encoding || encoding.toLowerCase() === 'identity'
}

export async function streamHubFile(options: RequestInit, request: FetchFile): Promise<Response> {
  const stop = new AbortController()
  const signal = options.signal ? AbortSignal.any([stop.signal, options.signal]) : stop.signal
  const headers = new Headers(options.headers)
  headers.set('accept-encoding', 'identity')
  let attempts = 0

  async function reconnect(): Promise<void> {
    signal.throwIfAborted()
    const ms = BACKOFF[attempts++]
    if (ms === undefined) throw new Error('Model download was interrupted too many times. Retry the download.')
    await delay(ms, undefined, { signal })
  }

  async function open(): Promise<Response> {
    for (;;) {
      signal.throwIfAborted()
      try {
        const response = await request(new Headers(headers), signal)
        if (attempts >= BACKOFF.length || ![502, 503, 504].includes(response.status)
          || response.headers.has('retry-after')) return response
        await response.body?.cancel().catch(() => {})
      }
      catch (error) {
        if (attempts >= BACKOFF.length) throw error
      }
      await reconnect()
    }
  }

  const first = await open()
  const length = Number(first.headers.get('content-length'))
  if (first.status !== 200 || !first.body || !identity(first) || !Number.isSafeInteger(length) || length <= 0) return first
  const tag = first.headers.get('etag')
  const canResume = tag !== null && /^"[^"]+"$/.test(tag) && first.headers.get('accept-ranges')?.toLowerCase() === 'bytes'
  let reader = first.body.getReader()
  let received = 0

  async function resume(): Promise<void> {
    // RFC 9110 §§13.1.5, 15.3.7.3. Never combine responses from different
    // revisions or append a full 200 response to a partial file.
    if (!canResume) throw new Error('Model download interrupted. The source cannot safely resume this file. Retry the download.')
    await reconnect()
    const end = length - 1
    headers.set('range', 'bytes=' + received + '-' + end)
    headers.set('if-range', tag)
    const next = await open()
    if (next.status !== 206 || !identity(next) || !next.body || next.headers.get('etag') !== tag
      || next.headers.get('content-range') !== 'bytes ' + received + '-' + end + '/' + length
      || (next.headers.has('content-length') && Number(next.headers.get('content-length')) !== length - received)) {
      await next.body?.cancel().catch(() => {})
      throw new Error('The model file changed or the server refused the requested byte range. Retry the download.')
    }
    reader = next.body.getReader()
  }

  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      for (;;) {
        signal.throwIfAborted()
        let part: ReadableStreamReadResult<Uint8Array>
        try { part = await reader.read() }
        catch (error) {
          if (signal.aborted || received >= length) throw error
          await resume()
          continue
        }
        if (part.done) {
          if (received === length) { controller.close(); return }
          await resume()
          continue
        }
        received += part.value.byteLength
        if (received > length) {
          await reader.cancel().catch(() => {})
          throw new Error('Model file is larger than its declared length')
        }
        controller.enqueue(part.value)
        return
      }
    },
    async cancel(reason) {
      stop.abort(reason)
      await reader.cancel(reason).catch(() => {})
    },
  })
  return new Response(body, { status: first.status, statusText: first.statusText, headers: first.headers })
}
