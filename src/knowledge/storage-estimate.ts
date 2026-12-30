/**
 * Storage-size arithmetic shared by the admin usage overview and the import
 * quota pre-checks.
 *
 * `usageOverview` charges a document's raw source bytes, its extracted text,
 * and a per-chunk term for the float vector plus the chunk row. Quota checks
 * used to charge only twice the raw bytes, which underestimated a text-heavy
 * import by the vector cost (~3-4x). The first correction divided the byte
 * size by `chunkSize`, but `chunkSize` is a TOKEN budget, not a character
 * budget: that over-estimated a Latin text import by another ~2x. Both paths
 * now use this module and the chunker's chars-per-token assumption, so the
 * estimate cannot silently drift from the reported usage again.
 * @module dsh-knowledge/knowledge/storage-estimate
 */

/** Row/metadata overhead charged to every stored document. */
export const DOCUMENT_ROW_BYTES = 512
/** 1024-dim float32 vector plus the chunk row/text overhead. */
export const CHUNK_STORAGE_BYTES = 1024 * 4 + 256
/** Per-file row/FTS overhead. Kept equal to {@link DOCUMENT_ROW_BYTES} so the
 *  quota estimate mirrors the per-document expression usageOverview reports;
 *  an inflated multi-KiB margin made a small-file import look several times
 *  larger than the usage figure it was compared against. */
export const UPLOAD_FILE_OVERHEAD_BYTES = DOCUMENT_ROW_BYTES
/** Fallback when a caller has no resolved configuration. */
export const DEFAULT_CHUNK_SIZE = 1024

/**
 * Characters per token assumed when converting the configured token budget to
 * a character budget. `src/knowledge/chunk.ts` measures the actual ratio per
 * document; the quota paths only have the raw byte count, so they use this
 * documented middle-ground (≈4 for Latin, ≈1.5 for CJK). Treating a byte as a
 * character is conservative for UTF-8: more bytes means more chunks, never
 * fewer than the chunker produces for the decoded text.
 */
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

/**
 * Expected chunks for one file; empty content stores no chunks. `bytes` is the
 * character-count proxy: text files are decoded almost one-for-one, and a
 * binary document's extracted text is assumed to be of the same order as its
 * byte size (the chunker's 3.5-chars/token budget absorbs the difference).
 */
export function estimateFileChunkCount(bytes: number, chunkSize: number | undefined): number {
  if (!(bytes > 0)) return 0
  return Math.max(1, Math.ceil(bytes / chunkCharacterBudget(chunkSize)))
}

/**
 * Chunk total for an aggregate path import. When the caller has the per-file
 * byte sizes, sum a ceiling per file: `ceil(sum(bytes) / budget)` can undershoot
 * by up to one chunk per file (three 3,200-byte files at a 3,000-character
 * budget need six chunks, not four). The aggregate fallback keeps the old
 * conservative file-count floor, which must not be added on top of the text
 * estimate or every document is double-counted.
 */
export function estimatePathChunkCount(
  files: number,
  bytes: number,
  chunkSize: number | undefined,
  fileBytes?: readonly number[],
): number {
  if (fileBytes !== undefined && fileBytes.length > 0) {
    return fileBytes.reduce((sum, size) => sum + estimateFileChunkCount(size, chunkSize), 0)
  }
  const count = Number.isFinite(files) && files > 0 ? Math.ceil(files) : 0
  if (!(bytes > 0)) return 0
  return Math.max(count, Math.ceil(bytes / chunkCharacterBudget(chunkSize)))
}

/** One incoming file: raw upload + extracted text + vectors + row overhead. */
export function estimateFileStorageBytes(bytes: number, chunkSize: number | undefined): number {
  const raw = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  return raw * 2 + estimateFileChunkCount(raw, chunkSize) * CHUNK_STORAGE_BYTES + UPLOAD_FILE_OVERHEAD_BYTES
}

/** Directory containers are document rows too: 512 bytes each, no chunks. */
export interface PathImportEstimateOptions {
  /** New directory rows the import will create. */
  readonly directories?: number
  /** Bytes of each new/changed file, for per-file chunk ceilings. */
  readonly fileBytes?: readonly number[]
}

/**
 * Incoming path import: aggregate bytes and new/changed file count plus their
 * chunks and any new directory rows.
 */
export function estimatePathImportBytes(
  files: number,
  bytes: number,
  chunkSize: number | undefined,
  options: PathImportEstimateOptions = {},
): number {
  const raw = Number.isFinite(bytes) && bytes > 0 ? bytes : 0
  const count = Number.isFinite(files) && files > 0 ? Math.ceil(files) : 0
  const directories = Number.isFinite(options.directories) && (options.directories ?? 0) > 0
    ? Math.ceil(options.directories!)
    : 0
  return raw * 2
    + (count + directories) * UPLOAD_FILE_OVERHEAD_BYTES
    + estimatePathChunkCount(count, raw, chunkSize, options.fileBytes) * CHUNK_STORAGE_BYTES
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
