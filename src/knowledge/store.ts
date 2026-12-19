/**
 * DomainStore keeps bases and settings in the host domain. ChunkDatabase
 * stores documents, passages and vectors in SQLite. At startup the store
 * verifies legacy document IDs before clearing migrated domain rows.
 *
 * MemoryStore requires both an absent host facility and explicit allowMemory
 * for tests or headless development. Failures opening or migrating durable
 * storage surface as errors so writes cannot silently become temporary.
 * @module dsh-knowledge/knowledge/store
 */

import { storageLimitBytes } from './bounds.js'
import { materialRoot } from './storage-owner.js'
import type { StagedHeader } from './chunkdb.js'

import { createHash } from 'node:crypto'
import { openOriginalStream, openStoredOriginal, type OriginalStream } from './original-stream.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import type { Domain, DomainSpec } from '@deepseek-ai/dsh-storage-domain'
import { lstat, mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { OriginalCache } from './original-cache.js'
import { ArtifactRepository } from './artifacts.js'
import { documentHeader, type DocumentHeader } from './document-header.js'
import { knowledgeDomainSpec, TABLES } from './domain.js'
import type { ConfigOverrides } from './domain.js'
import { documentWriteFailure, isMetadataWriteFailure, MetadataWriteError, MetadataWriter } from './metadata-write.js'
import type { ResearchJournal } from './research-journal.js'
import { ChunkDatabase, validateRebuildTarget, hashEmbeddingText, legacyChunkFilePath, migrateLegacyChunkFile, resolveChunkStorePath, searchTextOf, validateDocumentGeneration } from './chunkdb.js'
import type { RetrievalDocumentFilter, RetrievalLane, StagedDocumentGeneration, UsageTimeseriesPoint } from './chunkdb.js'
import type {
  KnowledgeBase,
  KnowledgeChunk,
  KnowledgeDocument,
} from './types.js'

/** An explicit false distinguishes a finished empty index from legacy
 *  source-only rows that still need crash recovery. */
export function completedChunkState(chunkCount: number): Pick<KnowledgeDocument, 'chunkCount' | 'incomplete'> {
  return chunkCount === 0 ? { chunkCount, incomplete: false } : { chunkCount }
}

/** Older opt-out writes removed the incomplete flag but retained the
 * delegated actor. Explicit cancellation clears the actor and sets false. */
export function resumableGeneration(doc: KnowledgeDocument | DocumentHeader): boolean {
  return doc.incomplete === true || (doc.incomplete === undefined && doc.errorCode === 'interrupted' && !!doc.processingAccountId)
}

export function hasCompletedEmptyIndex(doc: KnowledgeDocument | DocumentHeader): boolean {
  return doc.chunkCount === 0 && doc.incomplete === false && ('hasRawText' in doc ? doc.hasRawText : doc.rawText !== undefined)
    && doc.embeddingError === undefined && doc.errorCode === undefined
}

// One recovery decision for both stores. The incomplete marker describes
// intent, not evidence that a source survived. Keep external bindings and
// staged work for the owner that can actually resume them.
function interruptedAction(store: Store, doc: KnowledgeDocument | DocumentHeader, chunks: number,
  startedAt: number): 'resume' | 'keep' | 'remove' {
  if (doc.sourceType === 'directory' || hasCompletedEmptyIndex(doc)) return 'keep'
  if (doc.sharePointWithheld && doc.sharePointItemId && !doc.sourceHash) return 'keep'
  if (doc.errorCode === 'parse_failed' && !(doc.incomplete && store.getStagedHeader(doc.id)?.revision)) return 'keep'
  const interrupted = resumableGeneration(doc)
  if (!interrupted && (doc.embeddingError !== undefined || doc.errorCode !== undefined)) return 'keep'
  const source = doc.rawFilePath !== undefined || ('hasRawText' in doc ? doc.hasRawText : doc.rawText !== undefined)
  if (interrupted && source) return 'resume'
  if (chunks > 0) return chunks < doc.chunkCount && source ? 'resume' : 'keep'
  if ((doc.updatedAt ?? doc.createdAt) >= startedAt) return 'keep'
  if (source) return 'resume'
  if (doc.sourcePath || doc.url || doc.sharePointItemId || doc.sharePointDriveId || doc.processing
    || doc.reindexPrior || doc.errorCode || doc.embeddingError || store.getStagedHeader(doc.id)) return 'keep'
  return 'remove'
}

/** True only when a document has a settled, fully usable index.
 *
 * "Unchanged" shortcuts compare a source file with the stored copy, but bytes
 * matching does not prove the index is finished: a crash can leave the row
 * incomplete (or with zero chunks) while the raw snapshot is intact, and a
 * terminal embedding/parse error leaves `embeddingError`/`errorCode` set. Such
 * a row must be reindexed, not skipped, or the shortcut would preserve a
 * document the user can never retrieve from. */
export function hasCompleteIndex(doc: KnowledgeDocument): boolean {
  if (hasCompletedEmptyIndex(doc)) return true
  return doc.chunkCount > 0
    && doc.incomplete !== true
    && doc.embeddingError === undefined
    && doc.errorCode === undefined
}

export interface ChunkStats {
  count: number
  embedded: boolean
  dimensions?: number
  /** Distinct embedding-model tags on embedded chunks (count per base+model). */
  embeddingModelCounts: Array<{ baseId: string; model: string; count: number }>
}

/**
 * Original source bytes of uploaded documents (Cherry's `raw/` material store):
 * "import means copy" — the base keeps its own stable copy, and reindex can
 * re-read + re-parse the source instead of only reusing the persisted text.
 * Stored under `<chunkStorePath dir>/knowledge-raw/<baseId>/<docId><ext>`.
 */
export interface RawFileStore {
  /** Persist one document's source bytes; returns the base-relative path. */
  write(baseId: string, docId: string, ext: string, bytes: Uint8Array): Promise<string>
  /**
   * Persist bytes at a caller-chosen base-relative path (e.g. a directory
   * import's `sub/name.pdf`), preserving the on-disk tree. Returns the
   * base-relative path.
   */
  writeRel(baseId: string, relativePath: string, bytes: Uint8Array): Promise<string>
  /** Read a document's source bytes back (null when absent). */
  read(relativePath: string, signal?: AbortSignal, expectedSize?: number): Promise<Uint8Array | null>
  prefix(path: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; size: number } | null>
  openDownload?(path: string, size: number, digest: string | undefined, mime: string, signal?: AbortSignal): Promise<OriginalStream | undefined>
  /** Stream the digest without materializing a second source buffer. */
  digest?(relativePath: string, signal?: AbortSignal): Promise<string | null>
  /** Stored byte size (null when absent). */
  size(relativePath: string): Promise<number | null>
  /** Every stored base-relative path (for orphan-raw reconciliation). */
  listAll(): Promise<string[]>
  /** Remove one document's source file by its stored relative path (missing = no-op). */
  delete(relativePath: string): Promise<void>
  /** Remove every source file of a base. */
  deleteBase(baseId: string): Promise<void>
}

/** Filesystem-backed {@link RawFileStore}. */
export class RawFileStorage implements RawFileStore {
  constructor(private readonly root: string) {}

  private pathOf(relativePath: string): string {
    const rel = relativePath.replace(/\\/g, '/')
    const resolved = resolve(this.root, rel)
    const inside = relative(this.root, resolved)
    if (!inside || isAbsolute(inside) || inside === '..' || inside.startsWith('..' + sep)
        || isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split('/').includes('..')) {
      throw new Error(`unsafe raw file path: ${relativePath}`)
    }
    return resolved
  }

  async write(baseId: string, docId: string, ext: string, bytes: Uint8Array): Promise<string> {
    const relativePath = `${baseId}/${docId}${ext}`
    const full = this.pathOf(relativePath)
    await mkdir(dirname(full), { recursive: true, mode: 0o700 })
    await writeFile(full, bytes, { mode: 0o600 })
    return relativePath
  }

  async writeRel(baseId: string, relativePath: string, bytes: Uint8Array): Promise<string> {
    const full = this.pathOf(`${baseId}/${relativePath.replace(/\\/g, '/')}`)
    await mkdir(dirname(full), { recursive: true, mode: 0o700 })
    await writeFile(full, bytes, { mode: 0o600 })
    return `${baseId}/${relativePath.replace(/\\/g, '/')}`
  }

  async read(relativePath: string, signal?: AbortSignal, expectedSize?: number): Promise<Uint8Array | null> {
    try {
      signal?.throwIfAborted()
      const handle = await openStoredOriginal(this.pathOf(relativePath))
      try {
        const before = await handle.stat()
        expectedSize ??= before.size
        if (!before.isFile() || before.size !== expectedSize) throw new Error('stored source changed before reading')
        const bytes = Buffer.allocUnsafe(expectedSize)
        for (let at = 0; at < expectedSize;) {
          signal?.throwIfAborted()
          const { bytesRead } = await handle.read(bytes, at, Math.min(512 * 1024, expectedSize - at), at)
          if (!bytesRead) throw new Error('stored source changed while reading')
          at += bytesRead
        }
        const after = await handle.stat()
        if (before.size !== after.size || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs) throw new Error('stored source changed while reading')
        signal?.throwIfAborted()
        return bytes
      } finally { await handle.close() }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async prefix(path: string, signal?: AbortSignal): Promise<{ bytes: Uint8Array; size: number } | null> {
    signal?.throwIfAborted()
    let handle
    try { handle = await openStoredOriginal(this.pathOf(path)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    try {
      const info = await handle.stat()
      if (!info.isFile()) return null
      const bytes = Buffer.allocUnsafe(Math.min(info.size, 1024))
      let at = 0
      while (at < bytes.length) {
        signal?.throwIfAborted()
        const chunk = await handle.read(bytes, at, bytes.length - at, at)
        if (!chunk.bytesRead) return null
        at += chunk.bytesRead
      }
      return { bytes, size: info.size }
    } finally { await handle.close() }
  }

  openDownload(path: string, size: number, digest: string | undefined, mime: string, signal?: AbortSignal) {
    return openOriginalStream(this.pathOf(path), size, digest, mime, signal)
  }

  async digest(relativePath: string, signal?: AbortSignal): Promise<string | null> {
    signal?.throwIfAborted()
    let handle
    try { handle = await openStoredOriginal(this.pathOf(relativePath)) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
    try {
      const hash = createHash('sha256')
      const before = await handle.stat()
      const block = Buffer.allocUnsafe(Math.min(256 * 1024, before.size))
      for (let at = 0; at < before.size;) {
        signal?.throwIfAborted()
        const { bytesRead } = await handle.read(block, 0, Math.min(block.length, before.size - at), at)
        if (!bytesRead) return null
        hash.update(block.subarray(0, bytesRead)); at += bytesRead
      }
      const after = await lstat(this.pathOf(relativePath))
      signal?.throwIfAborted()
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeMs !== after.ctimeMs || before.mtimeMs !== after.mtimeMs) return null
      return hash.digest('hex')
    } finally { await handle.close() }
  }

  async size(relativePath: string): Promise<number | null> {
    try {
      const info = await lstat(this.pathOf(relativePath))
      return info.isFile() ? info.size : null
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
      throw error
    }
  }

  async listAll(): Promise<string[]> {
    const out: string[] = []
    const walk = async (dir: string): Promise<void> => {
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch {
        return
      }
      for (const entry of entries) {
        const full = join(dir, entry.name)
        if (entry.isDirectory()) await walk(full)
        else out.push(relative(this.root, full).replace(/\\/g, '/'))
      }
    }
    await walk(this.root)
    return out
  }

  async delete(relativePath: string): Promise<void> {
    await rm(this.pathOf(relativePath), { force: true })
  }

  async deleteBase(baseId: string): Promise<void> {
    // A base owns one direct child directory. Never delete the storage root
    // or a nested path supplied as a base id, including Win32 dot/space aliases.
    if (!baseId || /[\\/:]|[. ]$/.test(baseId)) throw new Error('invalid raw storage base id')
    await rm(this.pathOf(baseId), { recursive: true, force: true })
  }
}

interface InterruptedImportRecovery {
  removed: number
  resume: string[]
}

/** Omitting the destination removes the label and clears membership. */
interface GroupChange { from: string; to?: string }

export interface Store {
  /** Recovery completed while opening the durable store, reused by the service. */
  readonly startupRecovery?: InterruptedImportRecovery
  listBases(): KnowledgeBase[]
  getBase(id: string): KnowledgeBase | undefined
  putBase(base: KnowledgeBase): Promise<void>
  patchBase(id: string, patch: (base: KnowledgeBase) => KnowledgeBase | undefined): Promise<KnowledgeBase | undefined>
  withDraftBase<T>(base: KnowledgeBase, work: () => Promise<T>): Promise<T>
  deleteBase(id: string): Promise<void>

  /** With no base filter, enumerate the metadata table once (including journal overlays). */
  listDocuments(baseId?: string): KnowledgeDocument[]
  childDocumentIds?(baseId: string, parentId: string): string[]
  headerGeneration?(): string
  hasWithheldGraphDocuments?(baseId: string): boolean
  hasForeignDriveDocuments?(baseId: string, driveId?: string): boolean
  documentPageIds?(baseId: string, offset: number, limit: number): { totalItems: number; ids: string[] }
  getDocumentHeadersByIds?(ids: readonly string[]): DocumentHeader[]
  listDocumentHeaders?(baseId?: string): DocumentHeader[]
  readonly citationWords?: ChunkDatabase['citationWords']
  citationBatch?(after: string): DocumentHeader[]
  citationSample?(id: string, page: number): string
  getDocumentHeader?(id: string): DocumentHeader | undefined
  vectorProgress(baseId: string, documentIds?: readonly string[]): { chunks: number; vectors: number }
  chunklessFileIds?(baseId: string): string[]
  documentProgress?(baseId: string): { documents: number; chunks: number; chunkless: number }
  getDocument(id: string): KnowledgeDocument | undefined
  /** Indexed dedupe lookups: never scan every document payload per imported file. */
  findDocumentBySourcePath(baseId: string, path: string): KnowledgeDocument | undefined
  findDocumentBySourceHash(baseId: string, sourceHash: string): KnowledgeDocument | undefined
  findDocumentByContentHash(baseId: string, contentHash: string): KnowledgeDocument | undefined
  findDocumentByFileName(baseId: string, fileName: string, parentDirectoryId?: string): KnowledgeDocument | undefined
  listDocumentFileNames(baseId: string): string[]
  /** Omit the candidate to keep staging, pass a document to replace it,
   * or pass null to clear staging atomically with the restored row. */
  putDocument(doc: KnowledgeDocument, candidate?: KnowledgeDocument | null, validate?: () => void): Promise<void>
  deleteDocument(id: string): Promise<void>
  /** Delete every document row of one base (chunk rows are swept separately). */
  deleteDocumentsByBase(baseId: string): Promise<void>
  /** Incremental candidate batches, invisible until commit; same revision upserts. */
  stageDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[]): Promise<void>
  discardStagedDocumentGeneration(docId: string): Promise<void>
  getStagedDocument(docId: string): KnowledgeDocument | undefined
  getStagedHeader(docId: string): StagedHeader | undefined
  getStagedDocumentGeneration(docId: string): StagedDocumentGeneration | undefined
  /** Publish complete chunks + recovery metadata, then persist the document row. */
  commitDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[], options?: { validate?: () => void; expectedUpdatedAt?: number; replace?: Pick<KnowledgeDocument, 'id' | 'createdAt'> }): Promise<void>
  recoverDocumentGenerations(): Promise<number>

  listChunks(baseId: string): KnowledgeChunk[]
  hasCandidates?(baseId: string, filter?: RetrievalDocumentFilter): boolean
  getChunk(id: string, includeEmbeddings?: boolean): KnowledgeChunk | undefined
  precedingChunkTexts(docId: string, index: number): Iterable<string>
  chunkIndexBounds(docId: string): { first: number; last: number } | undefined
  listChunksByDoc(docId: string, limit?: number, offset?: number, includeEmbeddings?: boolean): KnowledgeChunk[]
  /** Chunks of one document whose index falls in `[fromIdx, toIdx]` (sibling context around a search hit). */
  listChunksByIndexRange(docId: string, fromIdx: number, toIdx: number, includeEmbeddings?: boolean): KnowledgeChunk[]
  /** Several merged document ranges fetched as one storage operation. */
  listChunksByIndexRanges(ranges: readonly { docId: string; fromIdx: number; toIdx: number }[]): KnowledgeChunk[]
  putChunks(chunks: KnowledgeChunk[]): Promise<void>
  /**
   * Incrementally persist a batch of chunks WITHOUT clearing the document's
   * other rows (the crash-recovery write path — each embedded batch lands
   * here, so a mid-embedding crash keeps every completed batch).
   */
  putChunkBatch(chunks: KnowledgeChunk[]): Promise<void>
  /** Delete a document's chunks; pass `baseId` to scope the delete to one base. */
  deleteChunks(docId: string, baseId?: string): Promise<void>
  checkpoint(): void
  drainCheckpoint?(): Promise<void>
  /** Drop every chunk of a base in one operation (used by deleteBase). */
  deleteChunksByBase(baseId: string): Promise<void>
  /**
   * Library-wide vector reuse: stored vectors for the given embedding-text
   * hashes under one embedding model (Cherry's `listExistingEmbeddingHashes` /
   * decision A4). The caller embeds only the hashes missing from the result,
   * so re-embedding unchanged chunk text reuses the stored vector.
   */
  migrateEncoderTag(previous: string, next: string): Promise<void>
  embeddingWidthFor(model: string): number | undefined
  listEmbeddingVectorsByHashes(hashes: readonly string[], embeddingModel: string): Map<string, number[]>
  /** Actual chunk count per document, for reconciling stale document metadata. */
  chunkCountsByDoc(baseIds: readonly string[]): Map<string, number>
  readonly researchJournal?: ResearchJournal
  recordResearch(runId: string, userId: string | null, at: number): void
  researchUsage(): Array<{ userId: string | null; runs: number; lastAt: number }>
  recordUsage(userId: string, kind: string, tokens: number, ms: number): void
  usageSummary(): Array<{ userId: string; kind: string; count: number; tokens: number; totalMs: number; lastAt: number }>
  managedUser(userId: string): { userId: string; disabled: boolean; storageLimitBytes?: number } | undefined
  listManagedUsers(): Array<{ userId: string; disabled: boolean; storageLimitBytes?: number }>
  setManagedUser(userId: string, controls: { disabled?: boolean; storageLimitBytes?: number | null }): void
  addNotification(notification: { id: string; userId: string; kind: string; title: string; body: string; at: number }): void
  listNotifications(userId: string, limit?: number): Array<{ id: string; userId: string; kind: string; title: string; body: string; at: number; read: boolean }>
  recordAuthEvent(event: { userId: string; kind: string; ok: boolean; detail: string; at: number }): void
  listAuthEvents(limit?: number): Array<{ userId: string; kind: string; ok: boolean; detail: string; at: number }>
  markNotificationRead(id: string, userId: string): void
  usageTimeseries(days: number): UsageTimeseriesPoint[]
  /** Per-doc chunk presence + embedding coverage in one pass (document lists). */
  docChunkStatus(baseId: string): { withChunks: Set<string>; missingEmbedding: Set<string> }
  /**
   * Startup self-healing, returning:
   * - `removed`: documents a crashed import left behind with nothing to
   *   recover — non-directory items with no chunks, no rawText AND no raw
   *   source file whose last update predates this process's start.
   * - `resume`: documents that hold recoverable material — rawText (crash
   *   mid-embedding, chunks partial) or a persisted raw source file (crash
   *   before/during parse) — re-indexed by the service after startup.
   */
  recoverInterruptedImports(startedAt: number): Promise<InterruptedImportRecovery>
  /** Remove raw source copies no document references (orphans from failed/duplicate imports). */
  reconcileOrphanRaws(): Promise<number>
  /** Remove chunk rows whose document no longer exists — the mirror of
   *  {@link reconcileOrphanRaws} for the chunk store. Returns how many orphaned
   *  documents had their chunks removed. A delete that lands while a batch is
   *  in flight can leave rows behind that keep matching the retrieval lanes
   *  (they scope by base, not by document existence). */
  reconcileOrphanChunks(): Promise<number>
  /** Aggregate chunk stats without loading chunk rows. */
  chunkStats(baseIds: readonly string[], documentIds?: readonly string[]): ChunkStats
  firstEmbeddingDimension(baseId: string, documentIds?: readonly string[]): number | undefined
  documentsWithoutChunks(baseIds: readonly string[]): number
  /** SQL-backed retrieval lanes (FTS5 + vector scan); absent on in-memory stores. */
  readonly retrievalLane?: RetrievalLane
  /** Original source bytes of uploaded documents (absent on in-memory stores). */
  readonly materialDirectory?: string
  readonly artifactRepository?: ArtifactRepository
  readonly firstOpen?: boolean
  readonly startupGuard?: string
  readonly raw?: RawFileStore
  /**
   * Return space a large delete freed back to the OS (Cherry's
   * `reclaimSpace`): WAL checkpoint, threshold-gated VACUUM + FTS optimize.
   * Absent on in-memory stores.
   */
  readonly reclaimSpace?: () => { vacuumed: boolean; reclaimedBytes: number }

  getConfigOverrides(): ConfigOverrides
  setConfigOverrides(overrides: ConfigOverrides): Promise<void>

  getGroups(): string[]
  setGroups(groups: string[]): Promise<void>
  /** Start a move, or finish an interrupted move when called without arguments. */
  reconcileGroupChange(change?: GroupChange): Promise<void>

  getEnabled(): boolean
  getEnabledBaseIds(): string[] | null
  setInvocationSettings(patch: { enabled?: boolean; enabledBaseIds?: string[] | null }): Promise<void>
  /** Base that receives imports made without an explicit base selection. */
  getDefaultBaseId(): string | undefined
  /** Explicitly cleared durable preference. Absence predates default selection. */
  defaultBaseCleared?(): boolean
  setDefaultBaseId(baseId: string | undefined): Promise<void>

  /** scrypt hash of the local admin password; absent until first-run setup. */
  getAdminPasswordHash(): string | undefined
  setAdminPasswordHash(hash: string | undefined): Promise<void>

  close(): Promise<void>
}

/** Facility surface the store needs — typed locally because the class type is package-private. */
export interface StorageDomainFacility {
  open<S extends DomainSpec>(spec: S): Promise<Domain<S>>
}

export interface OpenStoreOptions {
  originalCache?: OriginalCache
  /** Chunk SQLite file; default `<DSH_HOME>/storages/knowledge-chunks.sqlite`. */
  chunkStorePath?: string
  /** Legacy JSON unit file to migrate chunks from; default `<DSH_HOME>/storages/knowledge.json`. */
  legacyJsonPath?: string
  /**
   * Explicit opt-in for the ephemeral `MemoryStore` when no storage-domain
   * facility was injected. Tests and headless development set this through
   * `DSH_KNOWLEDGE_ALLOW_MEMORY=1`; a production host must not silently lose
   * every write on restart, so its absence is a hard `StorageUnavailableError`.
   */
  allowMemory?: boolean
}

/** The durable backend exists but could not be opened or healed. Callers must
 *  report this rather than pretend the library is empty: the data is intact on
 *  disk, and an ephemeral store would silently discard every later write. */
export class StorageUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options)
    this.name = 'StorageUnavailableError'
  }
}

/** SQL publication succeeded. Do not roll back sources or overwrite metadata. */
export class DocumentGenerationCommitError extends Error {
  readonly published = true
  constructor(options?: { cause?: unknown }) {
    super('document generation published; metadata recovery is pending', options)
    this.name = 'DocumentGenerationCommitError'
  }
}

/**
 * Open a durable store. Business state comes from the domain facility; chunks
 * live in a plugin-owned SQLite file (`chunkStorePath`, defaulted under
 * `<DSH_HOME>/storages`). A one-time migration moves any chunks still stored
 * in the legacy JSON unit file into the SQLite store.
 *
 * Falls back to memory only when there is no facility at all AND the caller
 * explicitly opted in (`allowMemory`, wired to
 * `DSH_KNOWLEDGE_ALLOW_MEMORY=1` for tests/headless development). A production
 * host without `storageDomain` is a misconfiguration: it throws
 * {@link StorageUnavailableError} so the panel answers 503 instead of showing
 * an empty library whose writes would be lost on restart. Once the durable
 * backend has been opened, a later failure — a failed migration or an
 * unreadable file — throws the same error instead of degrading.
 */
export async function openStore(
  facility: StorageDomainFacility | undefined,
  options?: OpenStoreOptions,
): Promise<Store> {
  if (facility === undefined) {
    // Never let a missing host facility look like an empty durable library:
    // the deployment is misconfigured, and every write would be discarded on
    // restart. The in-memory fallback is an explicit test/headless opt-in.
    if (options?.allowMemory !== true) {
      throw new StorageUnavailableError(
        'knowledge storage is unavailable: the host did not provide the storageDomain service '
        + '(set DSH_KNOWLEDGE_ALLOW_MEMORY=1 only for tests or headless development)',
      )
    }
    return new MemoryStore()
  }
  const domain = await facility.open(knowledgeDomainSpec)
  let chunkDb: ChunkDatabase | undefined
  try {
    const chunkStorePath = resolveChunkStorePath(options?.chunkStorePath)
    chunkDb = new ChunkDatabase(chunkStorePath)
    const root = await materialRoot(chunkStorePath, chunkDb.storageIdentity(), chunkDb.hasStoredContent() || (domain.table(TABLES.documents)?.size ?? 0) > 0)
    // Original source bytes live next to the chunk store (Cherry's `raw/`
    // material store): `<chunkStoreDir>/knowledge-raw`.
    const raw = new RawFileStorage(join(root, 'knowledge-raw'))
    const store = new DomainStore(domain, chunkDb, raw, root, options?.originalCache)
    let recovery: InterruptedImportRecovery | undefined
    store.startupGuard = store.inventoryProblem()
    if (!store.startupGuard) {
      await migrateLegacyChunkFile(options?.legacyJsonPath ?? legacyChunkFilePath(), chunkDb, message => console.warn(message),
        new Set(store.listBases().map(base => base.id)))
      await store.initialize()
      store.startupGuard = store.inventoryProblem()
    }
    if (store.startupGuard) console.warn('dsh-knowledge: ' + store.startupGuard)
    else try {
      await store.recoverDocumentGenerations()
      await store.finishDocumentRemovals()
      // Startup self-healing: drop documents a crashed import left behind
      // (pure placeholders with no recoverable text), then reconcile stale
      // chunkCount metadata. Resume candidates (rawText present, chunks
      // partial) are re-indexed by the service after openStore returns.
      const counts = store.chunkCountsByDoc(store.listBases().map(base => base.id))
      recovery = await store.recoverInterruptedImports(Date.now(), counts)
      if (recovery.removed > 0) console.warn(`dsh-knowledge: removed ${recovery.removed} incomplete import(s) left by an interrupted run`)
      // Recovery only removes chunks for documents it deletes, so the retained
      // documents still have the same counts.
      await store.reconcileChunkCounts(counts)
      const orphaned = await store.reconcileOrphanRaws()
      if (orphaned > 0) console.warn(`dsh-knowledge: removed ${orphaned} orphaned raw source file(s) no document referenced`)
      const orphanChunks = await store.reconcileOrphanChunks()
      if (orphanChunks > 0) console.warn(`dsh-knowledge: removed chunks left by ${orphanChunks} deleted document(s)`)
    } catch (error) {
      // Loaded state remains usable. Do not replace it with an empty store or
      // continue destructive cleanup while metadata reconciliation is pending.
      if (!isMetadataWriteFailure(error)) throw error
      console.warn(`dsh-knowledge: startup metadata repair deferred: ${error instanceof Error ? error.message : String(error)}`)
    }
    if (recovery !== undefined) {
      // A completed empty document with a stale positive count can look
      // interrupted until reconciliation restores its zero count.
      store.startupRecovery = {
        removed: recovery.removed,
        resume: recovery.resume.filter(id => {
          const doc = store.getDocument(id)
          return doc !== undefined && !hasCompletedEmptyIndex(doc)
        }),
      }
    }
    return store
  } catch (error) {
    // Close what was already opened — a leaked SQLite handle also keeps the
    // write lock and can block the file on Windows — then fail loudly.
    try {
      chunkDb?.close()
    } catch {
      // best effort: the original failure is the one worth reporting
    }
    await (domain as { close?: () => Promise<void> } | undefined)?.close?.().catch(() => {})
    throw new StorageUnavailableError(
      `knowledge storage could not be opened: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    )
  }
}

class DomainStore implements Store {
  get citationWords() { return this.chunkDb.citationWords }
  citationBatch(after: string) { return this.chunkDb.citationBatch(after) }
  citationSample(id: string, page: number) { return this.chunkDb.citationSample(id, page) }
  firstOpen = false
  startupGuard?: string
  startupRecovery?: InterruptedImportRecovery
  private readonly metadata = new MetadataWriter()
  private stagingBatch?: { draft?: KnowledgeBase; bytes: number; items: Array<{ doc: KnowledgeDocument; chunks: KnowledgeChunk[]; resolve(): void; reject(error: unknown): void }> }
  private documentWriteChain: Promise<void> = Promise.resolve()
  constructor(
    private readonly domain: Domain<typeof knowledgeDomainSpec>,
    private readonly chunkDb: ChunkDatabase,
    private readonly rawStore: RawFileStorage,
    readonly materialDirectory: string,
    private readonly originalCache?: OriginalCache,
    readonly artifactRepository = new ArtifactRepository(join(materialDirectory, 'knowledge-artifacts')),
  ) {}

  private get bases() {
    return this.domain.table(TABLES.bases)
  }

  /** Legacy document unit, read only by the one-time migration. */
  private get legacyDocuments() {
    return this.domain.table(TABLES.documents)
  }

  inventoryProblem(): string | undefined {
    const saved = this.readGlobal().storageIdentity
    if (saved && saved !== this.chunkDb.storageIdentity()) return 'The domain metadata belongs to a different SQLite database. Restore its matching database and material tree.'
    const bases = new Set(this.listBases().map(base => base.id))
    const removals = new Set(saved ? this.chunkDb.baseRemovals() : [])
    const stored = this.chunkDb.storedBaseIds()
    if (stored.some(id => !bases.has(id) && !removals.has(id))
        || (!this.chunkDb.documentsMigrated() && [...this.legacyDocuments.entries()].some(([, doc]) => !bases.has(doc.baseId)))) {
      return (bases.size ? 'Base metadata does not cover the indexed sources.' : 'Base metadata is empty while indexed content exists.')
        + ' Restore the matching domain metadata and reopen the profile.'
    }
    // Never let a healthy base authorize deleting another base's last
    // passages or recovery journal. Legacy document rows migrate first.
    if ((this.chunkDb.documentsMigrated() || !this.legacyDocuments.size) && stored.some(id => bases.has(id) && this.chunkDb.countDocumentRows(id) === 0)) {
      return 'Document metadata is empty for a base with saved passages or recovery records. Restore the matching database and catalog.'
    }
    return undefined
  }

  /**
   * Called by {@link openStore} before any recovery pass reads documents.
   * Moves the rows an old build kept in the domain JSON unit into SQLite and
   * then clears them from the unit: leaving them there would keep the 27 MB
   * (1k-document) JSON file on every `putBase` — `touchBase` runs once per
   * imported document, which is exactly the O(n²) this move removes.
   */
  async initialize(): Promise<void> {
    if (!this.readGlobal().storageIdentity) {
      this.firstOpen = !this.bases.size && !this.chunkDb.hasStoredContent()
      await this.writeGlobal({ storageIdentity: this.chunkDb.storageIdentity() })
    }
    for (const id of this.chunkDb.baseRemovals()) {
      if (this.bases.get(id)) this.chunkDb.forgetBaseRemoval(id)
      else await this.finishBaseRemoval(id)
    }
    await this.reconcileGroupChange()
    await this.migrateLegacyDocuments()
  }

  /** Copy missing legacy IDs while preserving authoritative SQLite rows.
   * The marker is published only after every legacy ID has been verified. */
  private async migrateLegacyDocuments(): Promise<number> {
    let migrated = 0
    if (!this.chunkDb.documentsMigrated()) {
      const legacy = [...this.legacyDocuments.entries()]
      if (!legacy.length) return 0
      if (legacy.some(([key, doc]) => key !== doc.id)) throw new Error('Legacy document identity mismatch')
      migrated = this.chunkDb.insertDocumentRows(legacy.map(([, doc]) => doc), undefined, true)
      this.chunkDb.markDocumentsMigrated(legacy.map(([id]) => id))
      if (migrated) console.warn(`dsh-knowledge: migrated ${migrated} document(s) from the domain unit to the SQLite store`)
    }
    await this.clearLegacyDocuments()
    return migrated
  }

  /**
   * Drop the copied rows from the domain unit in ONE write (`deleteMany` is a
   * single backend slot). Best-effort: the rows are already durable in SQLite,
   * so a locked unit must not block startup — the next open retries.
   */
  private async clearLegacyDocuments(): Promise<void> {
    const count = this.legacyDocuments.size
    if (count === 0) return
    const keys = [...this.legacyDocuments.keys()]
    try {
      await this.metadata.run(() => this.legacyDocuments.deleteMany(keys))
      console.warn(`dsh-knowledge: removed ${count} migrated document row(s) from the domain unit`)
    } catch (error) {
      console.warn(`dsh-knowledge: could not remove migrated document rows from the domain unit; will retry on the next start: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  listBases(): KnowledgeBase[] {
    return [...this.bases.entries()].map(([, value]) => value)
  }

  private readonly draft = new AsyncLocalStorage<KnowledgeBase>()
  async withDraftBase<T>(base: KnowledgeBase, work: () => Promise<T>): Promise<T> {
    // A restore writes private rows and files before the catalog can expose
    // them. A crash in that interval must leave a recoverable cleanup intent.
    if (this.bases.get(base.id)) throw new Error('Restore destination already exists')
    this.chunkDb.recordBaseRemoval(base.id)
    try {
      return await this.draft.run(base, work)
    } finally {
      // Only a durable catalog entry wins. The draft is visible through
      // getBase inside this context even when publication never happened.
      if (this.bases.get(base.id)) this.chunkDb.forgetBaseRemoval(base.id)
    }
  }

  getBase(id: string): KnowledgeBase | undefined {
    const pending = this.draft.getStore()
    return this.bases.get(id) ?? (pending?.id === id ? pending : undefined)
  }

  patchBase(id: string, patch: (base: KnowledgeBase) => KnowledgeBase | undefined): Promise<KnowledgeBase | undefined> {
    // Re-read inside the queue, including on retry. Only explicit creation
    // can insert a base. A late update must never undo another patch or delete.
    return this.metadata.run(async () => {
      const current = this.bases.get(id)
      const next = current && patch(current)
      if (next) await this.bases.put(id, next)
      return next
    })
  }

  putBase(base: KnowledgeBase): Promise<void> {
    return this.metadata.run(() => this.bases.put(base.id, base))
  }

  deleteBase(id: string): Promise<void> {
    return this.writeDocuments(async () => {
      // Only an explicit removal can authorize startup to finish a missing scope.
      this.chunkDb.recordBaseRemoval(id)
      try { await this.metadata.run(() => this.bases.delete(id)) } catch (error) {
        if (this.bases.get(id)) this.chunkDb.forgetBaseRemoval(id)
        throw error
      }
      // Collect the base's document rows too. Removing only the base row
      // would leave unreachable records behind that startup recovery would
      // re-queue forever.
      await this.finishBaseRemoval(id)
    })
  }

  private async finishBaseRemoval(id: string): Promise<void> {
    if (this.getDefaultBaseId() === id) await this.setDefaultBaseId(undefined)
    await this.removeDocumentsByBase(id)
    await this.chunkDb.deleteChunksByBase(id)
    this.chunkDb.clearBaseGenerations(id)
    // The same repository also owns ongoing saves. Keep the removal intent
    // until all private material is gone, including after a crash.
    const cleanup = await Promise.allSettled([this.rawStore.deleteBase(id), this.artifactRepository.deleteBase(id),
      this.originalCache?.purge(id)])
    if (cleanup.some(result => result.status === 'rejected')) {
      console.warn('dsh-knowledge: private file cleanup for a deleted base will retry on the next startup')
      return
    }
    this.chunkDb.forgetBaseRemoval(id)
  }

  deleteDocumentsByBase(baseId: string): Promise<void> {
    return this.writeDocuments(() => this.removeDocumentsByBase(baseId))
  }

  /** Drop every document row of a base plus its staged/published generations. */
  private async removeDocumentsByBase(baseId: string): Promise<void> {
    // Ids only: a large base delete must not decode every document payload.
    const ids = this.chunkDb.documentIdsByBase(baseId)
    for (let start = 0; start < ids.length; start += 128) {
      if (start) await new Promise<void>(resolve => setImmediate(resolve))
      const batch = ids.slice(start, start + 128)
      try {
        await this.metadata.run(() => this.chunkDb.deleteDocumentRows(baseId, batch))
      } catch (error) {
        if (isMetadataWriteFailure(error)) throw error
        throw new MetadataWriteError(error)
      }
    }
  }

  vectorProgress(baseId: string, documentIds?: readonly string[]) { return this.chunkDb.vectorProgress(baseId, documentIds) }
  chunklessFileIds(baseId: string) { return this.chunkDb.chunklessFileIds(baseId) }

  documentProgress(baseId: string): { documents: number; chunks: number; chunkless: number } {
    return this.chunkDb.documentProgress(baseId)
  }

  listDocuments(baseId?: string): KnowledgeDocument[] {
    const pending = new Map(this.chunkDb.pendingDocumentGenerations().map(item => [item.document.id, item]))
    const documents: KnowledgeDocument[] = []
    for (const value of this.chunkDb.listDocumentRows(baseId)) {
      const next = pending.get(value.id)
      documents.push(next !== undefined && next.previousCreatedAt === value.createdAt && next.document.baseId === value.baseId
        ? next.document : value)
    }
    return documents
  }

  childDocumentIds(baseId: string, parentId: string) { return this.chunkDb.childDocumentIds(baseId, parentId) }
  headerGeneration() { return this.chunkDb.headerGeneration() }
  hasWithheldGraphDocuments(baseId: string): boolean {
    if (this.chunkDb.hasWithheldGraphDocuments(baseId)) return true
    for (const { document } of this.chunkDb.pendingDocumentHeaders(baseId).values()) if (document.sharePointWithheld) return true
    return false
  }
  hasForeignDriveDocuments(baseId: string, driveId?: string) {
    if (this.chunkDb.hasForeignDriveDocuments(baseId, driveId)) return true
    for (const { document } of this.chunkDb.pendingDocumentHeaders(baseId).values()) {
      if ((document.sharePointDriveId !== undefined || document.sharePointItemId !== undefined)
        && (!driveId || document.sharePointDriveId !== driveId)) return true
    }
    return false
  }
  documentPageIds(baseId: string, offset: number, limit: number) { return this.chunkDb.documentPageIds(baseId, offset, limit) }
  listDocumentHeaders(baseId?: string): DocumentHeader[] {
    const pending = this.chunkDb.pendingDocumentHeaders(baseId)
    const headers = this.chunkDb.listDocumentHeaders(baseId)
    if (pending.size === 0) return headers
    return headers.map(header => {
      const next = pending.get(header.id)
      return next !== undefined && next.previousCreatedAt === header.createdAt && next.document.baseId === header.baseId
        ? next.document : header
    })
  }

  getDocumentHeadersByIds(ids: readonly string[]): DocumentHeader[] {
    const result: DocumentHeader[] = []
    for (let at = 0; at < ids.length; at += 500) {
      const batch = ids.slice(at, at + 500)
      const pending = this.chunkDb.pendingDocumentHeaders(undefined, batch)
      for (const row of this.chunkDb.listDocumentHeaders(undefined, batch)) {
        const next = pending.get(row.id)
        result.push(next && next.previousCreatedAt === row.createdAt && next.document.baseId === row.baseId ? next.document : row)
      }
    }
    return result
  }

  getDocumentHeader(id: string): DocumentHeader | undefined {
    const current = this.chunkDb.getDocumentHeaderRow(id)
    if (current === undefined) return undefined
    const pending = this.chunkDb.pendingDocumentHeader(id)
    return pending?.previousCreatedAt === current.createdAt && pending.document.baseId === current.baseId ? pending.document : current
  }

  getDocument(id: string): KnowledgeDocument | undefined {
    const current = this.chunkDb.getDocumentRow(id)
    if (current === undefined) return undefined
    const pending = this.chunkDb.pendingDocumentGeneration(id)
    return pending !== undefined && pending.previousCreatedAt === current.createdAt && pending.document.baseId === current.baseId
      ? pending.document : current
  }

  findDocumentBySourcePath(baseId: string, path: string): KnowledgeDocument | undefined {
    // Callers supply the canonical filesystem spelling, including on Windows.
    const ids = this.chunkDb.documentIdsBySourcePath(baseId, path)
    if (ids.length > 1) throw new Error('Multiple documents already track this source path. Resolve the duplicates before importing.')
    if (ids[0]) return this.getDocument(ids[0])
    return undefined
  }

  findDocumentBySourceHash(baseId: string, sourceHash: string): KnowledgeDocument | undefined {
    const id = this.chunkDb.documentIdBySourceHash(baseId, sourceHash)
    return id === undefined ? undefined : this.getDocument(id)
  }

  findDocumentByContentHash(baseId: string, contentHash: string): KnowledgeDocument | undefined {
    const id = this.chunkDb.documentIdByContentHash(baseId, contentHash)
    return id === undefined ? undefined : this.getDocument(id)
  }

  findDocumentByFileName(baseId: string, fileName: string, parentDirectoryId?: string): KnowledgeDocument | undefined {
    const id = this.chunkDb.documentIdByFileName(baseId, fileName, parentDirectoryId)
    return id === undefined ? undefined : this.getDocument(id)
  }

  listDocumentFileNames(baseId: string): string[] {
    return this.chunkDb.documentFileNames(baseId)
  }

  /**
   * Document rows are the authoritative knowledge metadata now, so their
   * failures share the domain write contract: transient filesystem locks are
   * retried, and the caller sees a {@link MetadataWriteError} that means
   * "previous metadata retained".
   */
  private async writeDocumentRow(doc: KnowledgeDocument, acknowledge = false, candidate?: KnowledgeDocument | null, validate?: () => void): Promise<void> {
    await this.metadata.run(async () => {
      // Recheck admission on every queued attempt. A policy rejection
      // must reach the caller without being wrapped as a disk failure.
      validate?.()
      try { await this.chunkDb.putDocumentRow(doc, acknowledge, candidate) }
      catch (error) {
        if (isMetadataWriteFailure(error)) throw error
        throw new MetadataWriteError(error)
      }
    })
  }

  private async writeDocumentRowDeletion(id: string): Promise<void> {
    try {
      await this.metadata.run(() => this.chunkDb.deleteDocumentRow(id, true))
    } catch (error) {
      if (isMetadataWriteFailure(error)) throw error
      throw new MetadataWriteError(error)
    }
  }

  /** A deletion intent names only material whose row was atomically
   * removed. Replay it even when the base has no remaining documents. */
  async finishDocumentRemovals(id?: string): Promise<void> {
    const removals = this.chunkDb.documentRemovals(id)
    if (!removals.length) return
    const retained = new Set<string>()
    if (id === undefined) {
      for (const doc of this.listDocumentHeaders()) if (doc.rawFilePath) retained.add(doc.rawFilePath)
      for (const doc of this.chunkDb.stagedDocumentHeaders()) if (doc.rawFilePath) retained.add(doc.rawFilePath)
    }
    for (const removal of removals) {
      try {
        if (!this.chunkDb.getDocumentHeaderRow(removal.id)) {
          for (const path of removal.paths) {
            if (path.startsWith(removal.baseId + '/') && !retained.has(path)) await this.rawStore.delete(path)
          }
          await this.artifactRepository.deleteDocument(removal.baseId, removal.id)
        }
        this.chunkDb.forgetDocumentRemoval(removal.id)
      } catch {
        console.warn(`dsh-knowledge: document material cleanup deferred for ${removal.id}`)
      }
    }
  }

  putDocument(doc: KnowledgeDocument, candidate?: KnowledgeDocument | null, validate?: () => void): Promise<void> {
    return this.writeDocuments(async () => {
      const pending = this.chunkDb.pendingDocumentGeneration(doc.id)
      if (pending !== undefined && doc.processing?.revision !== pending.document.processing?.revision) {
        throw new Error('stale_document_generation')
      }
      await this.writeDocumentRow(doc, pending !== undefined, candidate, validate)
    })
  }

  deleteDocument(id: string): Promise<void> {
    return this.writeDocuments(async () => {
      await this.writeDocumentRowDeletion(id)
      await this.finishDocumentRemovals(id)
    })
  }

  private writeDocuments<T>(operation: () => Promise<T>): Promise<T> {
    // A non-checkpoint operation is a FIFO barrier between staging batches.
    this.stagingBatch = undefined
    const next = this.documentWriteChain.then(operation).catch(error => {
      throw documentWriteFailure(error)
    })
    this.documentWriteChain = next.then(() => {}, () => {})
    return next
  }

  stageDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[]): Promise<void> {
    const bytes = (doc.rawText?.length ?? 0) * 2 + chunks.reduce((n, c) => n + c.text.length * 2 + (c.embedding?.length ?? 0) * 8 + 1024, 2048)
    // The write callback inherits the first caller's draft scope. Only
    // coalesce requests that share that same publication boundary.
    const draft = this.draft.getStore()
    let batch = this.stagingBatch
    if (!batch || batch.draft !== draft || batch.items.length >= 128 || batch.bytes + bytes > 16 * 1024 ** 2) {
      batch = { draft, bytes: 0, items: [] }
      const currentBatch = batch
      void this.writeDocuments(async () => {
        if (this.stagingBatch === currentBatch) this.stagingBatch = undefined
        const valid: typeof currentBatch.items = []
        for (const item of currentBatch.items) {
          const current = this.chunkDb.getDocumentRow(item.doc.id)
          if (!current || current.baseId !== item.doc.baseId || current.createdAt !== item.doc.createdAt || !this.getBase(item.doc.baseId)) {
            item.reject(new Error('document_generation_target_missing'))
          } else valid.push(item)
        }
        const errors = this.chunkDb.stageDocumentGenerations(valid)
        valid.forEach((item, index) => errors[index] ? item.reject(documentWriteFailure(errors[index])) : item.resolve())
      }).catch(error => { for (const item of currentBatch.items) item.reject(error) })
      this.stagingBatch = batch
    }
    return new Promise<void>((resolve, reject) => {
      batch!.items.push({ doc, chunks, resolve, reject }); batch!.bytes += bytes
    })
  }

  getStagedDocument(docId: string): KnowledgeDocument | undefined {
    const live = this.chunkDb.getDocumentHeaderRow(docId), staged = this.chunkDb.stagedDocument(docId)
    return live && staged && live.createdAt === staged.createdAt && live.baseId === staged.baseId && this.getBase(live.baseId) ? staged : undefined
  }

  getStagedHeader(docId: string): StagedHeader | undefined {
    const live = this.chunkDb.getDocumentHeaderRow(docId), staged = this.chunkDb.stagedDocumentHeaders(docId)[0]
    return live && staged && live.createdAt === staged.createdAt && live.baseId === staged.baseId && this.getBase(live.baseId) ? staged : undefined
  }

  getStagedDocumentGeneration(docId: string): StagedDocumentGeneration | undefined {
    const current = this.getDocument(docId)
    if (current === undefined || this.getBase(current.baseId) === undefined) return undefined
    const staged = this.chunkDb.getStagedDocumentGeneration(docId)
    return staged?.document.createdAt === current.createdAt && staged.document.baseId === current.baseId ? staged : undefined
  }

  discardStagedDocumentGeneration(docId: string): Promise<void> {
    return this.writeDocuments(async () => { this.chunkDb.discardStagedDocumentGeneration(docId) })
  }

  commitDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[], options?: { validate?: () => void; expectedUpdatedAt?: number; replace?: Pick<KnowledgeDocument, 'id' | 'createdAt'> }): Promise<void> {
    return this.writeDocuments(async () => {
      options?.validate?.()
      const current = this.chunkDb.getDocumentRow(options?.replace?.id ?? doc.id)
      if (current === undefined || current.baseId !== doc.baseId || current.createdAt !== (options?.replace?.createdAt ?? doc.createdAt) || this.getBase(doc.baseId) === undefined) {
        throw new Error('document_generation_target_missing')
      }
      if (options?.expectedUpdatedAt !== undefined && current.updatedAt !== options.expectedUpdatedAt) {
        throw new Error('document_changed_during_generation')
      }
      if (!options?.replace) this.chunkDb.stageDocumentGeneration(doc, chunks)
      // Chunks, the recovery journal and the document row publish in one
      // SQLite transaction: a document can never be marked ready without its
      // passages. Only the journal acknowledgement can fail afterwards, and
      // that case is replayed idempotently by openStore before imports resume.
      this.chunkDb.publishDocumentGeneration(doc, chunks, doc.createdAt, doc, options?.replace?.id)
      try {
        this.chunkDb.acknowledgeDocumentGeneration(doc.id)
      } catch (error) { throw new DocumentGenerationCommitError({ cause: error }) }
    })
  }

  recoverDocumentGenerations(): Promise<number> {
    const documentCount = this.chunkDb.countDocumentRows()
    const bases = this.listBases()
    if (this.startupGuard || this.inventoryProblem()) {
      console.warn('dsh-knowledge: refusing generation recovery: base inventory is incomplete')
      return Promise.resolve(0)
    }
    // Generation recovery deletes chunks for rows whose document is
    // missing. With no documents loaded but live bases or journals, that
    // "missing" is a transient metadata read, not deleted content.
    if (documentCount === 0
      && (bases.length > 0 || this.chunkDb.hasGenerationJournal())) {
      console.warn('dsh-knowledge: refusing generation recovery: document metadata is empty')
      return Promise.resolve(0)
    }
    return this.writeDocuments(async () => {
      let recovered = 0
      for (const pending of this.chunkDb.pendingDocumentGenerations()) {
        const doc = pending.document
        const current = this.chunkDb.getDocumentRow(doc.id)
        if (this.getBase(doc.baseId) === undefined) continue
        if (current === undefined) {
          await this.chunkDb.deleteChunks(doc.id, doc.baseId)
          this.chunkDb.discardDocumentGenerations(doc.id)
          continue
        }
        if (current.baseId !== doc.baseId || current.createdAt !== pending.previousCreatedAt) {
          this.chunkDb.discardPublishedGeneration(doc)
          continue
        }
        await this.writeDocumentRow(doc, true)
        recovered += 1
      }
      for (const staged of this.chunkDb.stagedDocumentHeaders()) {
        const current = this.chunkDb.getDocumentHeaderRow(staged.id)
        if (this.getBase(staged.baseId) === undefined) continue
        if (current === undefined || current.baseId !== staged.baseId || current.createdAt !== staged.createdAt) this.chunkDb.discardDocumentGenerations(staged.id)
      }
      return recovered
    })
  }

  hasCandidates(baseId: string, filter?: RetrievalDocumentFilter): boolean {
    return this.chunkDb.hasCandidates(baseId, filter)
  }

  listChunks(baseId: string): KnowledgeChunk[] {
    return this.chunkDb.listChunks(baseId)
  }

  getChunk(id: string, includeEmbeddings?: boolean): KnowledgeChunk | undefined {
    return this.chunkDb.getChunk(id, includeEmbeddings)
  }

  precedingChunkTexts(docId: string, index: number): Iterable<string> {
    return this.chunkDb.precedingChunkTexts(docId, index)
  }

  listChunksByDoc(docId: string, limit?: number, offset?: number, includeEmbeddings?: boolean): KnowledgeChunk[] {
    return this.chunkDb.listChunksByDoc(docId, limit, offset, includeEmbeddings)
  }

  chunkIndexBounds(docId: string): { first: number; last: number } | undefined {
    return this.chunkDb.chunkIndexBounds(docId)
  }

  listChunksByIndexRange(docId: string, fromIdx: number, toIdx: number, includeEmbeddings?: boolean): KnowledgeChunk[] {
    return this.chunkDb.listChunksByIndexRange(docId, fromIdx, toIdx, includeEmbeddings)
  }

  listChunksByIndexRanges(ranges: readonly { docId: string; fromIdx: number; toIdx: number }[]): KnowledgeChunk[] {
    return this.chunkDb.listChunksByIndexRanges(ranges)
  }

  async putChunks(chunks: KnowledgeChunk[]): Promise<void> {
    this.chunkDb.putChunks(chunks)
  }

  async putChunkBatch(chunks: KnowledgeChunk[]): Promise<void> {
    this.chunkDb.putChunkBatch(chunks)
  }

  async deleteChunks(docId: string, baseId?: string): Promise<void> {
    // `await`, not a bare call: the lane batches its sweep and yields to the
    // event loop, so returning early would let the caller delete the document
    // row while chunk rows are still present (they keep matching search), and
    // would turn any later failure into an unhandled rejection.
    await this.chunkDb.deleteChunks(docId, baseId)
  }

  async deleteChunksByBase(baseId: string): Promise<void> {
    await this.chunkDb.deleteChunksByBase(baseId)
  }

  migrateEncoderTag(previous: string, next: string): Promise<void> {
    return this.writeDocuments(() => this.chunkDb.migrateEncoderTag(previous, next))
  }

  embeddingWidthFor(model: string): number | undefined { return this.chunkDb.embeddingWidthFor(model) }

  listEmbeddingVectorsByHashes(hashes: readonly string[], embeddingModel: string): Map<string, number[]> {
    return this.chunkDb.listEmbeddingVectorsByHashes(hashes, embeddingModel)
  }

  get researchJournal(): ResearchJournal { return this.chunkDb }

  recordResearch(runId: string, userId: string | null, at: number): void {
    this.chunkDb.recordResearch(runId, userId, at)
  }

  researchUsage() { return this.chunkDb.researchUsage() }

  recordUsage(userId: string, kind: string, tokens: number, ms: number): void {
    this.chunkDb.recordUsage(userId, kind, tokens, ms)
  }

  usageSummary(): Array<{ userId: string; kind: string; count: number; tokens: number; totalMs: number; lastAt: number }> {
    return this.chunkDb.usageSummary()
  }

  managedUser(userId: string): { userId: string; disabled: boolean; storageLimitBytes?: number } | undefined {
    return this.chunkDb.managedUser(userId)
  }

  listManagedUsers(): Array<{ userId: string; disabled: boolean; storageLimitBytes?: number }> {
    return this.chunkDb.listManagedUsers()
  }

  setManagedUser(userId: string, controls: { disabled?: boolean; storageLimitBytes?: number | null }): void {
    this.chunkDb.setManagedUser(userId, controls)
  }

  addNotification(notification: { id: string; userId: string; kind: string; title: string; body: string; at: number }): void {
    this.chunkDb.addNotification(notification)
  }

  listNotifications(userId: string, limit = 50): Array<{ id: string; userId: string; kind: string; title: string; body: string; at: number; read: boolean }> {
    return this.chunkDb.listNotifications(userId, limit)
  }

  recordAuthEvent(event: { userId: string; kind: string; ok: boolean; detail: string; at: number }): void {
    this.chunkDb.recordAuthEvent(event)
  }

  listAuthEvents(limit = 100): Array<{ userId: string; kind: string; ok: boolean; detail: string; at: number }> {
    return this.chunkDb.listAuthEvents(limit)
  }

  markNotificationRead(id: string, userId: string): void {
    this.chunkDb.markNotificationRead(id, userId)
  }

  usageTimeseries(days: number): UsageTimeseriesPoint[] {
    return this.chunkDb.usageTimeseries(days)
  }

  chunkCountsByDoc(baseIds: readonly string[]): Map<string, number> {
    return this.chunkDb.chunkCountsByDoc(baseIds)
  }

  async recoverInterruptedImports(
    startedAt: number,
    counts = this.chunkCountsByDoc(this.listBases().map(base => base.id)),
  ): Promise<InterruptedImportRecovery> {
    let removed = 0
    const resume: string[] = []
    const documents = this.chunkDb.listDocumentHeaders()
    // Missing base metadata cannot authorize deleting an indexed source.
    if (this.startupGuard || documents.some(doc => this.getBase(doc.baseId) === undefined)) return { removed: 0, resume: [] }
    const removalCap = Math.max(50, Math.floor(documents.length * 0.1))
    const published = new Map(this.chunkDb.pendingDocumentGenerations().map(item => [item.document.id, item]))
    for (const doc of documents) {
      const id = doc.id
      // Only a live base can retain a published generation awaiting metadata.
      const pending = published.get(id)
      if (pending !== undefined && pending.previousCreatedAt === doc.createdAt && pending.document.baseId === doc.baseId) continue
      const action = interruptedAction(this, doc, counts.get(id) ?? 0, startedAt)
      if (action === 'resume') resume.push(id)
      if (action !== 'remove' || removed >= removalCap) continue
      await this.chunkDb.deleteChunks(id)
      await this.writeDocumentRowDeletion(id)
      await this.finishDocumentRemovals(id)
      removed += 1
    }
    return { removed, resume }
  }

  /**
   * Write back the actual chunk count onto document records whose `chunkCount`
   * drifted from the chunk store (historical stale metadata).
   */
  async reconcileChunkCounts(actual: ReadonlyMap<string, number>): Promise<void> {
    if (this.startupGuard || this.inventoryProblem()) return
    for (const header of this.chunkDb.listDocumentHeaders()) {
      const chunkCount = actual.get(header.id) ?? 0
      if ((header.chunkCount ?? 0) === chunkCount) continue
      const doc = this.chunkDb.getDocumentRow(header.id)
      if (doc !== undefined && doc.baseId === header.baseId && doc.createdAt === header.createdAt) {
        const lost = chunkCount < doc.chunkCount && doc.sourceType !== 'directory' && !doc.errorCode && !doc.embeddingError
          && !(doc.incomplete === false && doc.charCount === 0 && doc.rawText === '')
        await this.writeDocumentRow({ ...doc, chunkCount, ...(lost ? { incomplete: true } : {}) })
      }
    }
  }

  docChunkStatus(baseId: string): { withChunks: Set<string>; missingEmbedding: Set<string> } {
    return this.chunkDb.docChunkStatus(baseId)
  }

  async reconcileOrphanRaws(): Promise<number> {
    const documents = this.listDocumentHeaders()
    const stored = await this.rawStore.listAll()
    // If the document table did not load while raw files still exist, every raw
    // file looks orphaned. Deleting them would destroy the only copy of the
    // source bytes; require metadata to be present before any removal.
    if (documents.length === 0 && stored.length > 0) {
      console.warn(`dsh-knowledge: refusing to remove ${stored.length} raw source file(s): document metadata is empty`)
      return 0
    }
    if (this.startupGuard || this.inventoryProblem()) {
      console.warn('dsh-knowledge: refusing orphan cleanup: base inventory is incomplete')
      return 0
    }
    const referenced = new Set<string>()
    for (const doc of documents) {
      if (doc.rawFilePath !== undefined && this.getBase(doc.baseId) !== undefined) referenced.add(doc.rawFilePath)
    }
    // Only pending revisions can hold another raw snapshot. Reading their
    // headers avoids loading staged chunks and vectors for a path comparison.
    for (const staged of this.chunkDb.stagedDocumentHeaders()) {
      const live = this.chunkDb.getDocumentHeaderRow(staged.id)
      if (staged.rawFilePath !== undefined && live?.baseId === staged.baseId
          && live.createdAt === staged.createdAt && this.getBase(staged.baseId) !== undefined) {
        referenced.add(staged.rawFilePath)
      }
    }
    const ownedBases = new Set(documents.map(doc => doc.baseId).filter(id => this.getBase(id) !== undefined))
    const orphaned = stored.filter(rel => ownedBases.has(rel.split(/[\\/]/)[0]!) && !referenced.has(rel))
    // Match the chunk sweep's ceiling: a startup pass must never be the
    // largest deleter in the library.
    const cap = Math.max(50, Math.floor(documents.length * 0.1))
    if (orphaned.length > cap) {
      console.warn(`dsh-knowledge: refusing to remove ${orphaned.length} orphaned raw source file(s) in one pass (limit ${cap}). See docs/it-runbook.md#when-orphan-cleanup-stops`)
      return 0
    }
    let removed = 0
    for (const rel of orphaned) {
      try {
        await this.rawStore.delete(rel)
        removed += 1
      } catch {
        console.warn('dsh-knowledge: orphaned raw file is unavailable for cleanup. Retrying on next startup.')
      }
    }
    return removed
  }

  firstEmbeddingDimension(baseId: string, documentIds?: readonly string[]): number | undefined {
    return this.chunkDb.firstEmbeddingDimension(baseId, documentIds)
  }

  chunkStats(baseIds: readonly string[], documentIds?: readonly string[]): ChunkStats {
    return this.chunkDb.chunkStats(baseIds, documentIds)
  }

  documentsWithoutChunks(baseIds: readonly string[]): number {
    return this.chunkDb.documentsWithoutChunks(baseIds)
  }

  async reconcileOrphanChunks(): Promise<number> {
    if (this.startupGuard || this.inventoryProblem()) {
      console.warn('dsh-knowledge: refusing orphan cleanup: base inventory is incomplete')
      return 0
    }
    const documents = this.chunkDb.listDocumentHeaders()
    const known = new Set<string>()
    for (const doc of documents) {
      if (this.getBase(doc.baseId) !== undefined) known.add(doc.id)
    }
    const orphaned: string[] = []
    for (const docId of this.chunkDb.docIdsWithChunks()) {
      if (!known.has(docId)) orphaned.push(docId)
    }
    // Startup cleanup must never be the largest deleter in the database. If the
    // document or base metadata did not load (for example a transient read
    // failure), every chunk looks orphaned; deleting them would turn a metadata
    // hiccup into a full index loss. Require documents to exist, and cap one
    // cleanup pass at max(50, 10% of documents); anything larger is reported for
    // an explicit operator decision instead.
    if (documents.length === 0 && orphaned.length > 0) {
      console.warn(`dsh-knowledge: refusing to remove ${orphaned.length} chunk set(s): document metadata is empty`)
      return 0
    }
    const cap = Math.max(50, Math.floor(documents.length * 0.1))
    if (orphaned.length > cap) {
      console.warn(`dsh-knowledge: refusing to remove ${orphaned.length} orphaned chunk set(s) in one pass (limit ${cap}). See docs/it-runbook.md#when-orphan-cleanup-stops`)
      return 0
    }
    let removed = 0
    for (const docId of orphaned) {
      // deleteChunks batches the sweep, fires the FTS tombstones, and drops the
      // doc from the vector cache — the same path a normal delete takes.
      await this.chunkDb.deleteChunks(docId)
      removed += 1
    }
    return removed
  }

  get retrievalLane(): RetrievalLane {
    return this.chunkDb
  }

  get raw(): RawFileStore {
    return this.rawStore
  }

  reclaimSpace(): { vacuumed: boolean; reclaimedBytes: number } {
    return this.chunkDb.reclaimSpace()
  }

  getConfigOverrides(): ConfigOverrides {
    return this.readGlobal().overrides
  }

  async setConfigOverrides(overrides: ConfigOverrides): Promise<void> {
    await this.writeGlobal({ overrides })
  }

  getGroups(): string[] {
    return this.readGlobal().groups
  }

  async setGroups(groups: string[]): Promise<void> {
    await this.writeGlobal({ groups })
  }

  async reconcileGroupChange(change?: GroupChange): Promise<void> {
    const { groups, groupChange } = this.readGlobal()
    const move = groupChange ?? change
    if (!move || move.from === move.to) return
    if (groupChange && change) throw new Error('Group change still pending')
    // Keep both labels visible until every member has moved. The intent and
    // catalog share a single write, so any prefix can be replayed on open.
    const labels = new Set(groups)
    if (move.to) labels.add(move.to)
    if (!groupChange) await this.writeGlobal({ groups: [...labels], groupChange: move })
    for (const base of this.listBases()) {
      if (base.group === move.from) await this.patchBase(base.id, row =>
        row.group === move.from ? { ...row, group: move.to, updatedAt: Date.now() } : undefined)
    }
    labels.delete(move.from)
    await this.writeGlobal({ groups: [...labels], groupChange: undefined })
  }

  getEnabled(): boolean {
    return this.readGlobal().enabled
  }

  getEnabledBaseIds(): string[] | null {
    return this.readGlobal().enabledBaseIds
  }

  setInvocationSettings(patch: { enabled?: boolean; enabledBaseIds?: string[] | null }): Promise<void> {
    return this.writeGlobal(patch)
  }

  getDefaultBaseId(): string | undefined {
    return this.readGlobal().defaultBaseId
  }

  defaultBaseCleared(): boolean {
    return this.readGlobal().defaultBaseCleared === true
  }

  setDefaultBaseId(baseId: string | undefined): Promise<void> {
    return this.writeGlobal({ defaultBaseId: baseId, defaultBaseCleared: baseId === undefined })
  }

  getAdminPasswordHash(): string | undefined {
    return this.readGlobal().adminPasswordHash
  }

  setAdminPasswordHash(hash: string | undefined): Promise<void> {
    return this.writeGlobal({ adminPasswordHash: hash })
  }

  private readGlobal(): {
    overrides: ConfigOverrides
    groups: string[]
    groupChange?: GroupChange
    enabled: boolean
    enabledBaseIds: string[] | null
    defaultBaseId: string | undefined
    defaultBaseCleared?: boolean
    storageIdentity: string | undefined
    adminPasswordHash: string | undefined
  } {
    const global = this.domain.global.get() as {
      overrides?: ConfigOverrides
      groups?: string[]
      groupChange?: GroupChange
      enabled?: boolean
      enabledBaseIds?: string[] | null
      defaultBaseId?: string
      defaultBaseCleared?: boolean
      storageIdentity?: string
      adminPasswordHash?: string
    }
    return {
      overrides: global.overrides ?? {},
      groups: global.groups ?? [],
      groupChange: global.groupChange,
      enabled: global.enabled ?? true,
      // Missing and [] inherit all libraries. A saved null explicitly selects none.
      enabledBaseIds: global.enabledBaseIds === undefined ? [] : global.enabledBaseIds,
      defaultBaseId: global.defaultBaseId,
      defaultBaseCleared: global.defaultBaseCleared,
      storageIdentity: global.storageIdentity,
      adminPasswordHash: global.adminPasswordHash,
    }
  }

  /** Serialize read-modify-write over the single global slot. `global.set`
   *  overwrites the record, so two concurrent settings writes both read
   *  revision n and the later one drops the earlier field (a freshly selected
   *  base list disappearing because another request wrote the previous list back
   *  with its own patch). */
  private globalWriteChain: Promise<void> = Promise.resolve()

  private writeGlobal(patch: {
    overrides?: ConfigOverrides
    groups?: string[]
    groupChange?: GroupChange
    enabled?: boolean
    enabledBaseIds?: string[] | null
    defaultBaseId?: string
    defaultBaseCleared?: boolean
    storageIdentity?: string
    adminPasswordHash?: string
  }): Promise<void> {
    const next = this.globalWriteChain.then(async () => {
      const current = this.readGlobal()
      const next = { ...current, ...patch, overrides: { ...current.overrides, ...patch.overrides } }
      await this.metadata.run(() => (this.domain.global as { set(value: unknown): Promise<void> }).set(next))
    })
    // Keep the chain usable after a failure: one rejected write must not poison
    // every later settings write.
    this.globalWriteChain = next.catch(() => {})
    return next
  }

  checkpoint(): void {
    this.chunkDb.checkpoint()
  }

  drainCheckpoint(): Promise<void> { return this.chunkDb.waitForCheckpoint() }

  async close(): Promise<void> {
    await this.documentWriteChain
    await this.globalWriteChain
    await this.metadata.drain()
    this.chunkDb.close()
    await this.domain.close()
  }
}

class MemoryStore implements Store {
  private readonly bases = new Map<string, KnowledgeBase>()
  private readonly documents = new Map<string, KnowledgeDocument>()
  private readonly chunks = new Map<string, KnowledgeChunk>()
  private readonly staged = new Map<string, StagedDocumentGeneration>()
  private overrides: ConfigOverrides = {}
  private groups: string[] = []
  private enabled = true
  private enabledBaseIds: string[] | null = []
  private defaultBaseId: string | undefined
  private adminPasswordHash: string | undefined

  listBases(): KnowledgeBase[] {
    return [...this.bases.values()]
  }

  private readonly draft = new AsyncLocalStorage<KnowledgeBase>()
  withDraftBase<T>(base: KnowledgeBase, work: () => Promise<T>): Promise<T> {
    return this.draft.run(base, work)
  }

  getBase(id: string): KnowledgeBase | undefined {
    const pending = this.draft.getStore()
    return this.bases.get(id) ?? (pending?.id === id ? pending : undefined)
  }

  async patchBase(id: string, patch: (base: KnowledgeBase) => KnowledgeBase | undefined): Promise<KnowledgeBase | undefined> {
    const current = this.bases.get(id)
    const next = current && patch(current)
    if (next) this.bases.set(id, next)
    return next
  }

  async putBase(base: KnowledgeBase): Promise<void> {
    this.bases.set(base.id, base)
  }

  async deleteBase(id: string): Promise<void> {
    this.bases.delete(id)
    await this.deleteDocumentsByBase(id)
    if (this.defaultBaseId === id) this.defaultBaseId = undefined
  }

  async deleteDocumentsByBase(baseId: string): Promise<void> {
    for (const [docId, doc] of [...this.documents.entries()]) {
      if (doc.baseId !== baseId) continue
      this.staged.delete(docId)
      this.documents.delete(docId)
    }
    for (const [docId, generation] of this.staged) if (generation.document.baseId === baseId) this.staged.delete(docId)
  }

  listDocuments(baseId?: string): KnowledgeDocument[] {
    const documents = [...this.documents.values()]
    return baseId === undefined ? documents : documents.filter(doc => doc.baseId === baseId)
  }

  listDocumentHeaders(baseId?: string): DocumentHeader[] {
    const result: DocumentHeader[] = []
    for (const doc of this.documents.values()) {
      if (baseId === undefined || doc.baseId === baseId) result.push(this.getDocumentHeader(doc.id)!)
    }
    return result
  }

  private readonly headers = new WeakMap<KnowledgeDocument, DocumentHeader>()
  getDocumentHeader(id: string): DocumentHeader | undefined {
    const doc = this.documents.get(id)
    if (!doc) return undefined
    let value = this.headers.get(doc)
    if (!value) { value = documentHeader(doc); this.headers.set(doc, value) }
    return value
  }

  getDocument(id: string): KnowledgeDocument | undefined {
    return this.documents.get(id)
  }

  findDocumentBySourcePath(baseId: string, path: string): KnowledgeDocument | undefined {
    let found: KnowledgeDocument | undefined
    for (const doc of this.documents.values()) if (doc.baseId === baseId && doc.sourceType === 'file' && doc.sourcePath === path) {
      if (found) throw new Error('Multiple documents already track this source path. Resolve the duplicates before importing.')
      found = doc
    }
    return found
  }

  findDocumentBySourceHash(baseId: string, sourceHash: string): KnowledgeDocument | undefined {
    for (const doc of this.documents.values()) if (doc.baseId === baseId && doc.sourceHash === sourceHash) return doc
    return undefined
  }

  findDocumentByContentHash(baseId: string, contentHash: string): KnowledgeDocument | undefined {
    for (const doc of this.documents.values()) if (doc.baseId === baseId && doc.contentHash === contentHash) return doc
    return undefined
  }

  findDocumentByFileName(baseId: string, fileName: string, parentDirectoryId?: string): KnowledgeDocument | undefined {
    for (const doc of this.documents.values()) if (doc.baseId === baseId && doc.sourceType === 'file' && doc.fileName === fileName && doc.parentDirectoryId === parentDirectoryId) return doc
    return undefined
  }

  listDocumentFileNames(baseId: string): string[] {
    return [...this.documents.values()]
      .filter(doc => doc.baseId === baseId && doc.sourceType === 'file' && doc.fileName !== undefined)
      .map(doc => doc.fileName as string)
  }

  async putDocument(doc: KnowledgeDocument, candidate?: KnowledgeDocument | null, validate?: () => void): Promise<void> {
    validate?.()
    if (candidate === null) this.staged.delete(doc.id)
    else if (candidate) {
      validateRebuildTarget(doc, candidate)
      this.stageRows(candidate, [])
    }
    this.documents.set(doc.id, doc)
  }

  async deleteDocument(id: string): Promise<void> {
    for (const [key, chunk] of this.chunks) if (chunk.docId === id) this.chunks.delete(key)
    this.documents.delete(id)
    this.staged.delete(id)
  }

  async stageDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[]): Promise<void> {
    this.stageRows(doc, chunks)
  }

  private stageRows(doc: KnowledgeDocument, chunks: KnowledgeChunk[]): void {
    this.assertGenerationTarget(doc)
    validateDocumentGeneration(doc, chunks)
    const previous = this.staged.get(doc.id)
    const same = previous?.document.processing?.revision === doc.processing?.revision
      && (doc.processing !== undefined || previous?.document.updatedAt === doc.updatedAt)
    const byId = new Map((same ? previous?.chunks ?? [] : []).map(chunk => [chunk.id, chunk]))
    for (const chunk of chunks) byId.set(chunk.id, chunk)
    this.staged.set(doc.id, { document: doc, chunks: [...byId.values()].sort((a, b) => a.index - b.index) })
  }

  getStagedDocument(docId: string): KnowledgeDocument | undefined {
    const live = this.documents.get(docId), staged = this.staged.get(docId)?.document
    return live && staged && live.createdAt === staged.createdAt && live.baseId === staged.baseId && this.getBase(live.baseId) ? staged : undefined
  }

  getStagedHeader(docId: string): StagedHeader | undefined {
    const doc = this.getStagedDocument(docId)
    return doc && { id: doc.id, baseId: doc.baseId, createdAt: doc.createdAt, rawFilePath: doc.rawFilePath, revision: doc.processing?.revision }
  }

  getStagedDocumentGeneration(docId: string): StagedDocumentGeneration | undefined {
    return this.getStagedDocument(docId) ? this.staged.get(docId) : undefined
  }

  async commitDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[], options?: { validate?: () => void; expectedUpdatedAt?: number; replace?: Pick<KnowledgeDocument, 'id' | 'createdAt'> }): Promise<void> {
    options?.validate?.()
    const replaced = options?.replace
    if (replaced && (this.documents.has(doc.id) || replaced.id === doc.id)) throw new Error('document_changed_during_replacement')
    this.assertGenerationTarget(replaced ? { ...doc, ...replaced } : doc)
    if (options?.expectedUpdatedAt !== undefined && this.documents.get(replaced?.id ?? doc.id)?.updatedAt !== options.expectedUpdatedAt) {
      throw new Error('document_changed_during_generation')
    }
    validateDocumentGeneration(doc, chunks)
    if (doc.chunkCount !== chunks.length) throw new Error('document generation chunk count mismatch')
    // No await between replacing rows and the document: one observable write.
    if (replaced) {
      this.documents.delete(replaced.id)
      this.staged.delete(replaced.id)
    }
    for (const [id, chunk] of this.chunks) if (chunk.docId === (replaced?.id ?? doc.id) && chunk.baseId === doc.baseId) this.chunks.delete(id)
    for (const chunk of chunks) this.chunks.set(chunk.id, chunk)
    this.documents.set(doc.id, doc)
    this.staged.delete(doc.id)
  }

  private assertGenerationTarget(doc: KnowledgeDocument): void {
    const current = this.documents.get(doc.id)
    if (current === undefined || current.baseId !== doc.baseId || current.createdAt !== doc.createdAt || !this.getBase(doc.baseId)) {
      throw new Error('document_generation_target_missing')
    }
  }

  async recoverDocumentGenerations(): Promise<number> { return 0 }
  async discardStagedDocumentGeneration(docId: string): Promise<void> { this.staged.delete(docId) }

  hasCandidates(baseId: string, filter?: RetrievalDocumentFilter): boolean {
    const allowed = filter?.docIds && new Set(filter.docIds)
    const excluded = new Set(filter?.excludeDocIds)
    const omitted = new Set(filter?.excludeChunkIds)
    for (const chunk of this.chunks.values()) {
      if (chunk.baseId === baseId && (!allowed || allowed.has(chunk.docId))
        && !excluded.has(chunk.docId) && !omitted.has(chunk.id)) return true
    }
    return false
  }

  listChunks(baseId: string): KnowledgeChunk[] {
    return [...this.chunks.values()].filter(chunk => chunk.baseId === baseId)
  }

  getChunk(id: string, includeEmbeddings?: boolean): KnowledgeChunk | undefined {
    const row = this.chunks.get(id)
    if (!row || includeEmbeddings !== false) return row
    const { embedding: _, ...rest } = row
    return rest
  }

  precedingChunkTexts(docId: string, index: number): Iterable<string> {
    return this.listChunksByDoc(docId).filter(chunk => chunk.index < index).map(chunk => chunk.text)
  }

  chunkIndexBounds(docId: string): { first: number; last: number } | undefined {
    let first = Infinity, last = -Infinity
    for (const chunk of this.chunks.values()) {
      if (chunk.docId !== docId) continue
      first = Math.min(first, chunk.index)
      last = Math.max(last, chunk.index)
    }
    return Number.isFinite(first) ? { first, last } : undefined
  }

  listChunksByDoc(docId: string, limit?: number, offset?: number, includeEmbeddings?: boolean): KnowledgeChunk[] {
    const chunks = [...this.chunks.values()].filter(chunk => chunk.docId === docId).sort((a, b) => a.index - b.index)
    const start = offset ?? 0
    const count = limit ?? chunks.length
    const page = chunks.slice(start, start + count)
    return includeEmbeddings === false ? page.map(({ embedding: _, ...rest }) => rest) : page
  }

  listChunksByIndexRange(docId: string, fromIdx: number, toIdx: number, includeEmbeddings?: boolean): KnowledgeChunk[] {
    return [...this.chunks.values()]
      .filter(chunk => chunk.docId === docId && chunk.index >= fromIdx && chunk.index <= toIdx)
      .sort((a, b) => a.index - b.index)
      .map(chunk => { if (includeEmbeddings !== false) return chunk; const { embedding: _, ...rest } = chunk; return rest })
  }

  listChunksByIndexRanges(ranges: readonly { docId: string; fromIdx: number; toIdx: number }[]): KnowledgeChunk[] {
    const seen = new Set<string>()
    const chunks: KnowledgeChunk[] = []
    for (const range of ranges) {
      for (const chunk of this.listChunksByIndexRange(range.docId, range.fromIdx, range.toIdx)) {
        if (seen.has(chunk.id)) continue
        seen.add(chunk.id)
        chunks.push(chunk)
      }
    }
    return chunks.sort((a, b) => a.docId.localeCompare(b.docId) || a.index - b.index)
  }

  async putChunks(chunks: KnowledgeChunk[]): Promise<void> {
    // Mirror the SQLite store's replace semantics: drop the document's old
    // rows, then insert the new bundle (a reindex must not leave stale chunks).
    const docId = chunks.length > 0 ? chunks[0].docId : undefined
    if (docId !== undefined) await this.deleteChunks(docId)
    for (const chunk of chunks) this.chunks.set(chunk.id, chunk)
  }

  async putChunkBatch(chunks: KnowledgeChunk[]): Promise<void> {
    for (const chunk of chunks) this.chunks.set(chunk.id, chunk)
  }

  async deleteChunks(docId: string, baseId?: string): Promise<void> {
    for (const [id, chunk] of this.chunks) {
      if (chunk.docId === docId && (baseId === undefined || chunk.baseId === baseId)) this.chunks.delete(id)
    }
  }

  async deleteChunksByBase(baseId: string): Promise<void> {
    for (const [id, chunk] of this.chunks) {
      if (chunk.baseId === baseId) this.chunks.delete(id)
    }
  }

  async migrateEncoderTag(previous: string, next: string): Promise<void> {
    const update = (chunk: KnowledgeChunk) => chunk.embedding && chunk.embeddingModel === previous ? { ...chunk, embeddingModel: next } : chunk
    for (const [id, chunk] of this.chunks) this.chunks.set(id, update(chunk))
    for (const [id, stage] of this.staged) this.staged.set(id, { ...stage, chunks: stage.chunks.map(update) })
  }

  embeddingWidthFor(model: string): number | undefined {
    for (const chunk of this.chunks.values()) if (chunk.embeddingModel === model && chunk.embedding) return chunk.embedding.length
    for (const row of this.staged.values()) {
      for (const chunk of row.chunks) if (chunk.embeddingModel === model && chunk.embedding) return chunk.embedding.length
    }
    return undefined
  }

  listEmbeddingVectorsByHashes(hashes: readonly string[], embeddingModel: string): Map<string, number[]> {
    const wanted = new Set(hashes)
    const vectors = new Map<string, number[]>()
    for (const chunk of [...this.chunks.values(), ...[...this.staged.values()].flatMap(item => item.chunks)]) {
      if (chunk.embedding === undefined || chunk.embeddingModel !== embeddingModel) continue
      const hash = hashEmbeddingText(searchTextOf(chunk))
      if (wanted.has(hash)) vectors.set(hash, chunk.embedding)
    }
    return vectors
  }

  private readonly researchRuns = new Map<string, { userId: string | null; at: number }>()

  recordResearch(runId: string, userId: string | null, at: number): void {
    if (!this.researchRuns.has(runId)) this.researchRuns.set(runId, { userId, at })
  }

  researchUsage() {
    const counts = new Map<string | null, { userId: string | null; runs: number; lastAt: number }>()
    for (const { userId, at } of this.researchRuns.values()) {
      const row = counts.get(userId) ?? { userId, runs: 0, lastAt: 0 }
      row.runs++
      row.lastAt = Math.max(row.lastAt, at)
      counts.set(userId, row)
    }
    return [...counts.values()].sort((a, b) => b.lastAt - a.lastAt)
  }

  recordUsage(_userId: string, _kind: string, _tokens: number, _ms: number): void {
    // Memory stores do not persist usage.
  }

  usageSummary(): Array<{ userId: string; kind: string; count: number; tokens: number; totalMs: number; lastAt: number }> {
    return []
  }

  private readonly managedUsers = new Map<string, { userId: string; disabled: boolean; storageLimitBytes?: number }>()

  managedUser(userId: string): { userId: string; disabled: boolean; storageLimitBytes?: number } | undefined {
    return this.managedUsers.get(userId)
  }

  listManagedUsers(): Array<{ userId: string; disabled: boolean; storageLimitBytes?: number }> {
    return [...this.managedUsers.values()]
  }

  setManagedUser(userId: string, controls: { disabled?: boolean; storageLimitBytes?: number | null }): void {
    const existing = this.managedUsers.get(userId)
    const disabled = controls.disabled ?? existing?.disabled ?? false
    const limit = controls.storageLimitBytes === undefined ? existing?.storageLimitBytes : storageLimitBytes(controls.storageLimitBytes) ?? undefined
    this.managedUsers.set(userId, { userId, disabled, ...(limit === undefined ? {} : { storageLimitBytes: limit }) })
  }

  addNotification(_notification: { id: string; userId: string; kind: string; title: string; body: string; at: number }): void {}
  listNotifications(_userId: string, _limit = 50): Array<{ id: string; userId: string; kind: string; title: string; body: string; at: number; read: boolean }> { return [] }

  private readonly authEvents: Array<{ userId: string; kind: string; ok: boolean; detail: string; at: number }> = []

  recordAuthEvent(event: { userId: string; kind: string; ok: boolean; detail: string; at: number }): void {
    this.authEvents.unshift(event)
    if (this.authEvents.length > 1_000) this.authEvents.length = 1_000
  }

  listAuthEvents(limit = 100): Array<{ userId: string; kind: string; ok: boolean; detail: string; at: number }> {
    return this.authEvents.slice(0, Math.max(1, Math.min(1_000, limit)))
  }
  markNotificationRead(_id: string, _userId: string): void {}

  usageTimeseries(_days: number): UsageTimeseriesPoint[] {
    // Memory stores do not persist usage.
    return []
  }

  chunkCountsByDoc(baseIds: readonly string[]): Map<string, number> {
    const scope = new Set(baseIds)
    const counts = new Map<string, number>()
    for (const chunk of this.chunks.values()) {
      if (!scope.has(chunk.baseId)) continue
      counts.set(chunk.docId, (counts.get(chunk.docId) ?? 0) + 1)
    }
    return counts
  }

  async recoverInterruptedImports(startedAt: number): Promise<{ removed: number; resume: string[] }> {
    const counts = new Map<string, number>()
    for (const chunk of this.chunks.values()) counts.set(chunk.docId, (counts.get(chunk.docId) ?? 0) + 1)
    let removed = 0
    const resume: string[] = []
    const removalCap = Math.max(50, Math.floor(this.documents.size * 0.1))
    for (const [id, doc] of [...this.documents.entries()]) {
      if (!this.getBase(doc.baseId)) {
        await this.deleteChunks(id)
        this.documents.delete(id)
        removed += 1
        continue
      }
      const count = counts.get(id) ?? 0
      const action = interruptedAction(this, doc, count, startedAt)
      if (action === 'resume') resume.push(id)
      if (count > 0 && count < doc.chunkCount && !resumableGeneration(doc) && action === 'resume') {
        this.documents.set(id, { ...doc, chunkCount: count, incomplete: true })
      }
      if (action !== 'remove' || removed >= removalCap) continue
      this.documents.delete(id)
      removed += 1
    }
    return { removed, resume }
  }

  async reconcileOrphanRaws(): Promise<number> {
    // In-memory store keeps no raw files on disk.
    return 0
  }

  async reconcileOrphanChunks(): Promise<number> {
    // The in-memory store deletes chunks with their document in one op.
    return 0
  }

  docChunkStatus(baseId: string): { withChunks: Set<string>; missingEmbedding: Set<string> } {
    const withChunks = new Set<string>()
    const missingEmbedding = new Set<string>()
    for (const chunk of this.chunks.values()) {
      if (chunk.baseId !== baseId) continue
      withChunks.add(chunk.docId)
      if (chunk.embedding === undefined) missingEmbedding.add(chunk.docId)
    }
    return { withChunks, missingEmbedding }
  }

  documentsWithoutChunks(_baseIds: readonly string[]): number {
    return 0
  }

  vectorProgress(baseId: string, documentIds?: readonly string[]) {
    const ids = documentIds && new Set(documentIds)
    const chunks = this.listChunks(baseId).filter(chunk => !ids || ids.has(chunk.docId))
    return { chunks: chunks.length, vectors: chunks.filter(chunk => chunk.embedding?.length).length }
  }

  firstEmbeddingDimension(baseId: string, documentIds?: readonly string[]): number | undefined {
    const visible = documentIds === undefined ? undefined : new Set(documentIds)
    for (const chunk of this.chunks.values()) {
      if (chunk.baseId === baseId && chunk.embedding && (!visible || visible.has(chunk.docId))) return chunk.embedding.length
    }
    return undefined
  }

  chunkStats(baseIds: readonly string[], documentIds?: readonly string[]): ChunkStats {
    const scope = new Set(baseIds)
    const allowed = documentIds ? new Set(documentIds) : undefined
    const modelCounts = new Map<string, number>()
    let count = 0
    let embedded = false
    let dimensions: number | undefined
    for (const chunk of this.chunks.values()) {
      if (!scope.has(chunk.baseId) || (allowed && !allowed.has(chunk.docId))) continue
      count += 1
      if (chunk.embedding === undefined) continue
      embedded = true
      if (dimensions === undefined) dimensions = chunk.embedding.length
      // Legacy untagged vectors are present but never compatible with an encoder.
      const key = `${chunk.baseId}\u0000${chunk.embeddingModel ?? ''}`
      modelCounts.set(key, (modelCounts.get(key) ?? 0) + 1)
    }
    return {
      count,
      embedded,
      ...(dimensions !== undefined ? { dimensions } : {}),
      embeddingModelCounts: [...modelCounts.entries()].map(([key, countValue]) => {
        const [baseId, model] = key.split('\u0000')
        return { baseId, model, count: countValue }
      }),
    }
  }

  getConfigOverrides(): ConfigOverrides {
    return { ...this.overrides }
  }

  async setConfigOverrides(overrides: ConfigOverrides): Promise<void> {
    this.overrides = { ...this.overrides, ...overrides }
  }

  getGroups(): string[] {
    return [...this.groups]
  }

  async setGroups(groups: string[]): Promise<void> {
    this.groups = [...groups]
  }

  async reconcileGroupChange(move?: GroupChange): Promise<void> {
    if (!move || move.from === move.to) return
    for (const [id, base] of this.bases) {
      if (base.group === move.from) this.bases.set(id, { ...base, group: move.to, updatedAt: Date.now() })
    }
    this.groups = this.groups.filter(group => group !== move.from)
    if (move.to) this.groups.push(move.to)
  }

  getEnabled(): boolean {
    return this.enabled
  }

  getEnabledBaseIds(): string[] | null {
    return this.enabledBaseIds === null ? null : [...this.enabledBaseIds]
  }

  async setInvocationSettings(patch: { enabled?: boolean; enabledBaseIds?: string[] | null }): Promise<void> {
    if (patch.enabled !== undefined) this.enabled = patch.enabled
    if (patch.enabledBaseIds !== undefined) this.enabledBaseIds = patch.enabledBaseIds === null ? null : [...patch.enabledBaseIds]
  }

  getDefaultBaseId(): string | undefined {
    return this.defaultBaseId
  }

  async setDefaultBaseId(baseId: string | undefined): Promise<void> {
    this.defaultBaseId = baseId
  }

  getAdminPasswordHash(): string | undefined {
    return this.adminPasswordHash
  }

  async setAdminPasswordHash(hash: string | undefined): Promise<void> {
    this.adminPasswordHash = hash
  }

  checkpoint(): void {}

  async close(): Promise<void> {}
}
