// 90 MiB of raw files expands to 120 MiB of base64. Leave 8 MiB for
// filenames, metadata and JSON framing within the 128 MiB request limit.
export const MAX_UPLOAD_BYTES = 90 * 1024 * 1024

/** Keep the conflict decision and submission order across bounded requests. */
export function uploadBatches<T extends { size: number }>(files: readonly T[]): T[][] {
  const result: T[][] = []
  let batch: T[] = []
  let size = 0
  for (const file of files) {
    if (file.size > MAX_UPLOAD_BYTES) throw new RangeError('File exceeds the browser upload limit')
    if (size + file.size > MAX_UPLOAD_BYTES) {
      result.push(batch)
      batch = []
      size = 0
    }
    batch.push(file)
    size += file.size
  }
  if (batch.length) result.push(batch)
  return result
}

/** Filter before creating a base or constructing a directory tree. */
export function uploadSelection<T extends { name: string; size: number; webkitRelativePath?: string }>(
  files: readonly T[], extensions: ReadonlySet<string>, directory = false,
) {
  const accepted: T[] = [], oversized: T[] = []
  let unsupported = 0, empty = 0
  for (const file of files) {
    const dot = file.name.lastIndexOf('.')
    if ((directory && (file.webkitRelativePath || file.name).split('/').some(part => part.startsWith('.')))
      || dot < 0 || !extensions.has(file.name.slice(dot + 1).toLowerCase())) unsupported++
    else if (file.size === 0) empty++
    else if (file.size > MAX_UPLOAD_BYTES) oversized.push(file)
    else accepted.push(file)
  }
  return { accepted, oversized, unsupported, empty }
}
