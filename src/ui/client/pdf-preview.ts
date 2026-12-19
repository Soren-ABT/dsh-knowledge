/** Bound the preview by decoded bytes, even if a proxy omits or rewrites
 * Content-Length. A too-large response is cancelled as soon as we know. */
export async function readPreviewBlob(response: Response, limit: number): Promise<Blob | undefined> {
  if (Number(response.headers.get('content-length')) > limit) {
    void response.body?.cancel().catch(() => {})
    return undefined
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error('Missing PDF response body')
  const parts: BlobPart[] = []
  let bytes = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > limit) {
        void reader.cancel().catch(() => {})
        return undefined
      }
      parts.push(value)
    }
  } finally { reader.releaseLock() }
  return new Blob(parts, { type: response.headers.get('content-type') ?? '' })
}
