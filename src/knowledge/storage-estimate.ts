/**
 * Storage-size arithmetic shared by per-user storage quota pre-checks.
 * @module dsh-knowledge/knowledge/storage-estimate
 */

/** Row/metadata overhead charged to every stored document. */
export const DOCUMENT_ROW_BYTES = 512
/** 1024-dim float32 vector plus the chunk row/text overhead. */
export const CHUNK_STORAGE_BYTES = 1024 * 4 + 256
/** Per-file row/FTS overhead matching {@link DOCUMENT_ROW_BYTES}. */
export const UPLOAD_FILE_OVERHEAD_BYTES = DOCUMENT_ROW_BYTES
/** Fallback when a caller has no resolved configuration. */
export const DEFAULT_CHUNK_SIZE = 1024
/** Characters per token assumed when converting a token budget to characters. */
export const ESTIMATE_CHARS_PER_TOKEN = 3.5

/** The effective chunk target, clamped the way the config schema does. */
export function storageChunkSize(value: number | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 1
    ? Math.floor(value)
    : DEFAULT_CHUNK_SIZE
}

/** Characters one chunk can hold at the configured token budget. */
export function chunkCharacterBudget(chunkSize: number | undefined): number {
  return Math.max(1, Math.round(storageChunkSize(chunkSize) * ESTIMATE_CHARS_PER_TOKEN))
}

/** Expected chunks for one file; empty content stores no chunks. */
export function estimateFileChunkCount(bytes: number, chunkSize: number | undefined): number {
  if (!(bytes > 0)) return 0
  return Math.max(1, Math.ceil(bytes / chunkCharacterBudget(chunkSize)))
}

/** One incoming file: raw upload + extracted text + vectors + row overhead. */
export function estimateFileStorageBytes(bytes: number, chunkSize: number | undefined): number {
  const raw = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  return raw * 2 + estimateFileChunkCount(raw, chunkSize) * CHUNK_STORAGE_BYTES + UPLOAD_FILE_OVERHEAD_BYTES
}

/** Stored size estimate for an existing document row. */
export function storedDocumentBytes(rawBytes: number | undefined, charCount: number, chunkCount: number): number {
  const raw = rawBytes === undefined || !Number.isFinite(rawBytes) ? charCount : rawBytes
  const chars = Number.isFinite(charCount) && charCount > 0 ? charCount : 0
  const chunks = Number.isFinite(chunkCount) && chunkCount > 0 ? chunkCount : 0
  return raw + chars + chunks * CHUNK_STORAGE_BYTES + DOCUMENT_ROW_BYTES
}
