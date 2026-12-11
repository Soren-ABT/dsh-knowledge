/**
 * Storage-size arithmetic shared by the admin usage overview and the import
 * quota pre-checks.
 *
 * `usageOverview` charges a document's raw source bytes, its extracted text,
 * and a per-chunk term for the float vector plus the chunk row. Quota checks
 * used to charge only twice the raw bytes, which underestimated a text-heavy
 * import by the vector cost (~3-4x). Both paths use this module so the
 * estimate cannot silently drift from the reported usage again.
 * @module dsh-knowledge/knowledge/storage-estimate
 */

/** Row/metadata overhead charged to every stored document. */
export const DOCUMENT_ROW_BYTES = 512
/** 1024-dim float32 vector plus the chunk row/text overhead. */
export const CHUNK_STORAGE_BYTES = 1024 * 4 + 256
/** Per-file upload overhead (row, FTS entry, filesystem block slack). */
export const UPLOAD_FILE_OVERHEAD_BYTES = 8192
/** Fallback when a caller has no resolved configuration. */
export const DEFAULT_CHUNK_SIZE = 1024

/** The effective chunk target, clamped the way the config schema does. */
export function storageChunkSize(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : DEFAULT_CHUNK_SIZE
}

/** Expected chunks for one file; empty content stores no chunks. */
export function estimateFileChunkCount(bytes: number, chunkSize: number | undefined): number {
  if (!(bytes > 0)) return 0
  return Math.max(1, Math.ceil(bytes / storageChunkSize(chunkSize)))
}

/**
 * Conservative chunk total for an aggregate path import. Each file can add at
 * least one chunk, and the aggregate text cannot need fewer than
 * ceil(bytes / chunkSize); summing both over-counts rather than under-counts.
 */
export function estimatePathChunkCount(files: number, bytes: number, chunkSize: number | undefined): number {
  const count = Number.isFinite(files) && files > 0 ? Math.ceil(files) : 0
  if (!(bytes > 0)) return 0
  return count + Math.ceil(bytes / storageChunkSize(chunkSize))
}

/** One incoming file: raw upload + extracted text + vectors + row overhead. */
export function estimateFileStorageBytes(bytes: number, chunkSize: number | undefined): number {
  const raw = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  return raw * 2 + estimateFileChunkCount(raw, chunkSize) * CHUNK_STORAGE_BYTES + UPLOAD_FILE_OVERHEAD_BYTES
}

/** Incoming path import: aggregate bytes and file count plus their chunks. */
export function estimatePathImportBytes(files: number, bytes: number, chunkSize: number | undefined): number {
  const raw = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  const count = Number.isFinite(files) && files > 0 ? Math.ceil(files) : 0
  return raw * 2 + count * UPLOAD_FILE_OVERHEAD_BYTES + estimatePathChunkCount(count, raw, chunkSize) * CHUNK_STORAGE_BYTES
}

/**
 * Exactly the per-document expression `usageOverview` reports. Kept here so a
 * test can compare the quota estimate against the usage figure instead of
 * duplicating the constants.
 */
export function storedDocumentBytes(rawBytes: number | undefined, charCount: number, chunkCount: number): number {
  const raw = rawBytes === undefined || !Number.isFinite(rawBytes) ? charCount : rawBytes
  const chars = Number.isFinite(charCount) && charCount > 0 ? charCount : 0
  const chunks = Number.isFinite(chunkCount) && chunkCount > 0 ? chunkCount : 0
  return raw + chars + chunks * CHUNK_STORAGE_BYTES + DOCUMENT_ROW_BYTES
}
