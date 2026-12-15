import { hasCompletedEmptyIndex } from './index-state.js'
import type { BaseSourceInfo, DirectoryScanProgress, DocumentSourceType, DocumentSummary, KnowledgeDocument } from './types.js'

type KeyIndex = Map<string, KnowledgeDocument | KnowledgeDocument[]>
type WritableSummary = { -readonly [K in keyof DocumentSummary]: DocumentSummary[K] }
interface ListingState {
  readonly withChunks: ReadonlySet<string>
  readonly missingEmbedding: ReadonlySet<string>
  readonly indexing: ReadonlyMap<string, { progress: number; phase: 'parsing' | 'embedding' }>
}

function statusOf(doc: KnowledgeDocument, embedded: boolean, active: boolean): NonNullable<DocumentSummary['status']> {
  if (active) return 'processing'
  if (doc.embeddingError !== undefined) return 'failed'
  return embedded || hasCompletedEmptyIndex(doc) ? 'completed' : 'pending'
}

/** Preserve the old scalar keys and counters across read/edit/put without
 * copying raw text or immutable nested processing data. */
export function copyDocument(doc: KnowledgeDocument): KnowledgeDocument {
  return { ...doc }
}

function insert(index: KeyIndex, key: string | undefined, doc: KnowledgeDocument): void {
  if (key === undefined) return
  const old = index.get(key)
  if (!old) index.set(key, doc)
  else if (Array.isArray(old)) old.push(doc)
  else index.set(key, [old, doc])
}

function remove(index: KeyIndex, key: string | undefined, id: string): void {
  if (key === undefined) return
  const old = index.get(key)
  if (Array.isArray(old)) {
    const rest = old.filter(other => other.id !== id)
    if (rest.length) index.set(key, rest.length === 1 ? rest[0] : rest)
    else index.delete(key)
  } else if (old?.id === id) index.delete(key)
}

function fileKey(parent: string | undefined, name: string): string {
  return JSON.stringify([parent, name])
}

function keyFor(doc: KnowledgeDocument): string | undefined {
  return doc.sourceType === 'file' && doc.fileName !== undefined ? fileKey(doc.parentDirectoryId, doc.fileName) : undefined
}

class BaseIndex {
  readonly rows = new Map<string, KnowledgeDocument>()
  private hashes?: KeyIndex
  private files?: KeyIndex

  // Most bases are only browsed. Create secondary maps independently
  // on the first write that actually needs each kind of collision check.
  byHash(value: string) {
    if (!this.hashes) {
      this.hashes = new Map()
      for (const doc of this.rows.values()) insert(this.hashes, doc.contentHash, doc)
    }
    return this.hashes.get(value)
  }

  byFile(value: string) {
    if (!this.files) {
      this.files = new Map()
      for (const doc of this.rows.values()) insert(this.files, keyFor(doc), doc)
    }
    return this.files.get(value)
  }

  readonly childCounts = new Map<string, number>()
  private roots?: KnowledgeDocument[]
  readonly totals = { documentCount: 0, storedDocCount: 0, chunkCount: 0, charCount: 0, tokenCount: 0 }

  // A base header needs four roots. Keep only those references, rebuilding
  // lazily after a root edit, rather than a second map of every flat file.
  sources(): BaseSourceInfo[] {
    if (!this.roots) {
      this.roots = []
      for (const doc of this.rows.values()) {
        if (doc.parentDirectoryId === undefined) this.roots.push(doc)
        if (this.roots.length === 4) break
      }
    }
    return baseSourceLines(this.roots)
  }

  apply(doc: KnowledgeDocument, delta: 1 | -1): void {
    const totals = this.totals
    totals.documentCount += delta
    totals.storedDocCount += doc.rawFilePath !== undefined ? delta : 0
    totals.chunkCount += delta * doc.chunkCount
    totals.charCount += delta * doc.charCount
    totals.tokenCount += delta * (doc.tokenCount ?? 0)
    const parent = doc.parentDirectoryId
    if (parent === undefined) this.roots = undefined
    else {
      const count = (this.childCounts.get(parent) ?? 0) + delta
      if (count > 0) this.childCounts.set(parent, count)
      else this.childCounts.delete(parent)
    }
    if (delta === 1) {
      if (this.hashes) insert(this.hashes, doc.contentHash, doc)
      if (this.files) insert(this.files, keyFor(doc), doc)
    } else {
      if (this.hashes) remove(this.hashes, doc.contentHash, doc.id)
      if (this.files) remove(this.files, keyFor(doc), doc.id)
    }
  }
}

/** Lazily derived from the visible metadata snapshot. Entries are references
 * to records already resident in DomainKV. No text, vector or disk cache is
 * duplicated. SQLite publication is the visibility boundary, including a
 * generation that has not yet been acknowledged by the metadata store. */
export class DocumentCatalog {
  private bases?: Map<string, BaseIndex>
  constructor(
    private readonly snapshot: () => Iterable<KnowledgeDocument>,
    // Store implementations already isolate caller-owned objects at every
    // read/write boundary. Sharing those internal snapshots avoids a second
    // long-lived copy of every document in a large library.
    private readonly ownership: 'copy' | 'store' = 'copy',
  ) {}

  invalidate(): void { this.bases = undefined }

  private get(baseId: string): BaseIndex | undefined {
    if (!this.bases) {
      const docs = this.snapshot()
      this.bases = new Map()
      try { for (const doc of docs) this.put(doc) }
      catch (error) { this.invalidate(); throw error }
    }
    return this.bases.get(baseId)
  }

  put(input: KnowledgeDocument): void {
    if (!this.bases) return
    const doc = this.ownership === 'store' ? input : copyDocument(input)
    let base = this.bases.get(doc.baseId)
    if (!base) this.bases.set(doc.baseId, base = new BaseIndex())
    const old = base.rows.get(doc.id)
    if (old === doc) return
    if (old) base.apply(old, -1)
    base.rows.set(doc.id, doc)
    base.apply(doc, 1)
  }

  drop(baseId: string): void { this.bases?.delete(baseId) }

  delete(baseId: string, id: string): void {
    const base = this.bases?.get(baseId)
    const doc = base?.rows.get(id)
    if (!base || !doc) return
    base.apply(doc, -1)
    base.rows.delete(id)
    if (!base.rows.size) this.drop(baseId)
  }

  list(baseId: string): KnowledgeDocument[] {
    const rows = this.get(baseId)?.rows
    return rows ? Array.from(rows.values(), copyDocument) : []
  }

  /** Project public fields directly from the snapshot. Never clone internal
   * document rows (including source text and private paths) for a listing. */
  summaries(
    baseId: string,
    state: ListingState,
    activeScan?: (id: string, title: string) => DirectoryScanProgress | undefined,
  ): DocumentSummary[] {
    const base = this.get(baseId)
    if (!base) return []
    const summaries: DocumentSummary[] = []
    for (const doc of base.rows.values()) {
      const active = state.indexing.get(doc.id)
      const embedded = state.withChunks.has(doc.id) && !state.missingEmbedding.has(doc.id)
      const summary: WritableSummary = {
        id: doc.id, baseId: doc.baseId, title: doc.title, sourceType: doc.sourceType,
        fileName: doc.fileName, url: doc.url, charCount: doc.charCount, tokenCount: doc.tokenCount,
        chunkCount: doc.chunkCount, embedded, createdAt: doc.createdAt,
      }
      if (doc.sourceType === 'directory') summary.childCount = base.childCounts.get(doc.id) ?? 0
      else summary.status = statusOf(doc, embedded, active !== undefined)
      if (doc.parentDirectoryId !== undefined) summary.parentDirectoryId = doc.parentDirectoryId
      if (doc.sourcePath !== undefined) summary.sourcePath = doc.sourcePath
      if (doc.syncIntervalMinutes !== undefined) summary.syncIntervalMinutes = doc.syncIntervalMinutes
      if (doc.lastDirectorySync !== undefined) summary.lastDirectorySync = doc.lastDirectorySync
      const scan = activeScan?.(doc.id, doc.title)
      if (scan !== undefined) summary.directoryScan = scan
      if (doc.processing !== undefined) summary.processing = doc.processing
      if (doc.embeddingProgress !== undefined) summary.embeddingProgress = doc.embeddingProgress
      if (doc.embeddingError !== undefined) summary.embeddingError = doc.embeddingError
      if (doc.errorCode !== undefined) summary.errorCode = doc.errorCode
      if (active !== undefined) {
        summary.indexingProgress = active.progress
        summary.indexingPhase = active.phase
      }
      if (doc.updatedAt !== undefined) summary.updatedAt = doc.updatedAt
      summaries.push(summary)
    }
    return summaries
  }

  /** Pre-order DFS without a full list of UI summaries or recursive calls. */
  outline(baseId: string, state: ListingState) {
    const rows = this.get(baseId)?.rows
    const children = new Map<string | undefined, KnowledgeDocument[]>()
    if (rows) for (const doc of rows.values()) {
      const siblings = children.get(doc.parentDirectoryId)
      if (siblings) siblings.push(doc)
      else children.set(doc.parentDirectoryId, [doc])
    }
    for (const siblings of children.values()) siblings.sort((a, b) => a.title.localeCompare(b.title))
    const nodes: Array<{ depth: number; docId: string; title: string; type: DocumentSourceType; status: string }> = []
    const stack = [{ siblings: children.get(undefined) ?? [], index: 0 }]
    while (stack.length) {
      const frame = stack[stack.length - 1]
      const doc = frame.siblings[frame.index++]
      if (!doc) { stack.pop(); continue }
      const embedded = state.withChunks.has(doc.id) && !state.missingEmbedding.has(doc.id)
      nodes.push({
        depth: stack.length - 1, docId: doc.id, title: doc.title, type: doc.sourceType,
        status: doc.sourceType === 'directory' ? 'completed' : statusOf(doc, embedded, state.indexing.has(doc.id)),
      })
      const next = children.get(doc.id)
      if (next) stack.push({ siblings: next, index: 0 })
    }
    return { baseId, totalItems: rows?.size ?? 0, nodes }
  }

  *select(baseId: string, ids: ReadonlySet<string>): Iterable<KnowledgeDocument> {
    const rows = this.get(baseId)?.rows
    if (!rows) return
    for (const id of ids) {
      const row = rows.get(id)
      if (row) yield copyDocument(row)
    }
  }

  summary(baseId: string) {
    const base = this.get(baseId)
    const totals = base?.totals ?? { documentCount: 0, storedDocCount: 0, chunkCount: 0, charCount: 0, tokenCount: 0 }
    const sourceInfo = base?.sources() ?? []
    return { ...totals, ...(sourceInfo.length ? { sourceInfo } : {}) }
  }

  duplicate(baseId: string, hash: string, exceptId?: string): KnowledgeDocument | undefined {
    const match = this.get(baseId)?.byHash(hash)
    const doc = Array.isArray(match) ? match.find(doc => doc.id !== exceptId) : match
    return doc && doc.id !== exceptId ? copyDocument(doc) : undefined
  }

  files(baseId: string, parent: string | undefined, name: string): KnowledgeDocument[] {
    const match = this.get(baseId)?.byFile(fileKey(parent, name))
    return match ? Array.isArray(match) ? match.map(copyDocument) : [copyDocument(match)] : []
  }
}

/** Bounded list of a base's top-level sources (directory roots / files / URLs /
 *  text nodes), for the detail header. Nested children are covered by their
 *  root, so only `parentDirectoryId === undefined` items are listed. */
function baseSourceLines(documents: readonly KnowledgeDocument[]): BaseSourceInfo[] {
  const lines: BaseSourceInfo[] = []
  for (const doc of documents) {
    let kind: DocumentSourceType
    let text: string
    if (doc.sourceType === 'directory') {
      kind = 'directory'
      text = doc.sourcePath ?? doc.title
    } else if (doc.sourceType === 'url') {
      kind = 'url'
      text = doc.url ?? doc.title
    } else if (doc.sourceType === 'file') {
      kind = 'file'
      text = doc.sourcePath ?? doc.fileName ?? doc.title
    } else {
      kind = 'text'
      text = 'node'
    }
    lines.push({
      sourceId: doc.id,
      kind,
      text,
      ...(doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath } : {}),
      ...(doc.syncIntervalMinutes !== undefined ? { syncIntervalMinutes: doc.syncIntervalMinutes } : {}),
      ...(doc.lastDirectorySync !== undefined ? { lastDirectorySync: doc.lastDirectorySync } : {}),
    })
  }
  return lines
}
