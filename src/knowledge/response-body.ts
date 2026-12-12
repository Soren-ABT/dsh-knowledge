/** Bound the actual decoded response bytes even when the declared length is absent or incorrect. */
export async function readResponseBytes(
  response: Response, maximum: number, signal: AbortSignal, tooLarge: () => Error, preallocated = false,
): Promise<Uint8Array> {
  signal.throwIfAborted()
  // Fetch decodes compressed bodies but keeps their wire length. Only
  // identity lengths are comparable with the decoded byte budget below.
  const encoding = response.headers.get('content-encoding')?.trim().toLowerCase()
  const declared = !encoding || encoding === 'identity' ? response.headers.get('content-length') : null
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maximum)) {
    await response.body?.cancel().catch(() => {})
    throw tooLarge()
  }
  if (!response.body) return new Uint8Array()
  const reader = response.body.getReader()
  let bytes = new Uint8Array(preallocated ? maximum : 0)
  let size = 0
  const cancel = () => { void reader.cancel().catch(() => undefined) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      const end = size + value.byteLength
      if (end > maximum) throw tooLarge()
      if (end > bytes.byteLength) {
        const larger = new Uint8Array(Math.min(maximum, Math.max(end, bytes.byteLength * 2)))
        larger.set(bytes)
        bytes = larger
      }
      bytes.set(value, size)
      size = end
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
  return bytes.subarray(0, size)
}

/** Shared safety ceiling for provider JSON bodies (embeddings, captions). */
export const MAX_PROVIDER_JSON_BYTES = 8 * 1024 * 1024

/**
 * Read and parse a provider JSON response under a byte ceiling. `response.json()`
 * buffers whatever the endpoint sends (or streams, when the length is absent),
 * so a broken or hostile provider could exhaust the host heap before any model
 * output is validated.
 */
export async function readJsonResponse<T>(
  response: Response,
  maximum: number = MAX_PROVIDER_JSON_BYTES,
  signal?: AbortSignal,
): Promise<T> {
  // A body can outlive the request timeout; bound the read itself as well.
  const readSignal = signal ?? AbortSignal.timeout(30_000)
  const bytes = await readResponseBytes(response, maximum, readSignal, () =>
    new Error(`provider JSON response exceeds the ${Math.round(maximum / (1024 * 1024))} MiB limit`))
  let text: string
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    throw new Error('provider JSON response is not valid UTF-8')
  }
  try {
    return JSON.parse(text) as T
  } catch {
    throw new Error('provider JSON response is not valid JSON')
  }
}
