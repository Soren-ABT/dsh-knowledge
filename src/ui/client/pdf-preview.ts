// Limit the transfer itself. Waiting until response.blob() has materialized
// an oversized attachment retains the whole file in the renderer process.
export const PDF_PREVIEW_MAX_BYTES = 100 * 1024 * 1024

export async function readPreviewPdf(
  response: Response,
  tooLarge: string,
  unknownFormat: string,
  limit = PDF_PREVIEW_MAX_BYTES,
): Promise<Blob> {
  if (!response.ok || Number(response.headers.get('content-length')) > limit) {
    await response.body?.cancel().catch(() => {})
    throw new Error(response.ok ? tooLarge : `HTTP ${response.status}`)
  }
  const reader = response.body?.getReader()
  if (!reader) throw new Error(unknownFormat)
  const parts: BlobPart[] = []
  let size = 0
  try {
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > limit) {
        await reader.cancel().catch(() => {})
        throw new Error(tooLarge)
      }
      parts.push(next.value as Uint8Array<ArrayBuffer>)
    }
  } finally {
    reader.releaseLock()
  }
  const blob = new Blob(parts, { type: 'application/pdf' })
  if (!(await blob.slice(0, 1024).text()).includes('%PDF-')) throw new Error(unknownFormat)
  return blob
}
