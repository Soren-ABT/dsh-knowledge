import { randomUUID } from 'node:crypto'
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
  private documentEpochs?: WeakMap<KnowledgeDocument, object>
  private hashes?: KeyIndex
  private files?: KeyIndex
  private listing?: { coverage: string; revision: string }
  private metadataEpoch?: object

  epoch(): object { return this.metadataEpoch ??= {} }

  documentEpoch(id: string): object | undefined {
    const doc = this.rows.get(id)
    if (!doc) return
    const epochs = this.documentEpochs ??= new WeakMap()
    let token = epochs.get(doc)
    if (!token) epochs.set(doc, token = {})
    return token
  }

  // Keep one opaque token, never a second copy of the inventory. A new
  // catalog or base (including delete/recreate) cannot reuse an old token.
  listingRevision(coverage: string): string {
    if (this.listing?.coverage !== coverage) this.listing = { coverage, revision: randomUUID() }
    return this.listing.revision
  }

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
  private directories?: Map<string | undefined, KnowledgeDocument[]>
  private scheduled = 0

  // Only browsed bases need a directory index. Preserve the same order as
  // the public listing and keep references to the resident records.
  directory(parent?: string) {
    if (!this.directories) {
      this.directories = new Map()
      for (const doc of this.rows.values()) {
        const rows = this.directories.get(doc.parentDirectoryId)
        if (rows) rows.push(doc)
        else this.directories.set(doc.parentDirectoryId, [doc])
      }
    }
    return { rows: this.directories.get(parent) ?? [], scheduled: this.scheduled > 0 }
  }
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
    this.metadataEpoch = undefined
    this.listing = undefined
    this.directories = undefined
    if ((doc.syncIntervalMinutes ?? 0) > 0) this.scheduled += delta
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
  // One browsed folder, bounded independently of the number of libraries.
  private search?: {
    rows: KnowledgeDocument[]; term: string; matches: KnowledgeDocument[]
    titles: string[]; files: string[]; urls: string[]
  }
  constructor(
    private readonly snapshot: () => Iterable<KnowledgeDocument>,
    // Store implementations already isolate caller-owned objects at every
    // read/write boundary. Sharing those internal snapshots avoids a second
    // long-lived copy of every document in a large library.
    private readonly ownership: 'copy' | 'store' = 'copy',
  ) {}

  invalidate(): void { this.bases = undefined; this.search = undefined }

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
    if (this.search?.rows[0]?.baseId === doc.baseId) this.search = undefined
    if (old) base.apply(old, -1)
    base.rows.set(doc.id, doc)
    base.apply(doc, 1)
  }

  drop(baseId: string): void {
    this.bases?.delete(baseId)
    if (this.search?.rows[0]?.baseId === baseId) this.search = undefined
  }

  delete(baseId: string, id: string): void {
    const base = this.bases?.get(baseId)
    const doc = base?.rows.get(id)
    if (!base || !doc) return
    if (this.search?.rows[0]?.baseId === baseId) this.search = undefined
    base.apply(doc, -1)
    base.rows.delete(id)
    if (!base.rows.size) this.drop(baseId)
  }

  list(baseId: string): KnowledgeDocument[] {
    const rows = this.get(baseId)?.rows
    return rows ? Array.from(rows.values(), copyDocument) : []
  }

  listingRevision(baseId: string, coverage: string): string | undefined {
    return this.get(baseId)?.listingRevision(coverage)
  }

  /** Independent of the current UI page and its vector coverage revision. */
  metadataRevision(baseId: string): object | undefined {
    return this.get(baseId)?.epoch()
  }

  /** Stable only while this record belongs to this catalog. An unchanged
   * metadata token does not vouch for the separately stored chunk text. */
  documentRevision(baseId: string, documentId: string): object | undefined {
    return this.get(baseId)?.documentEpoch(documentId)
  }

  // Keep one filtered view. Appending to a query can only remove matches.
  // A metadata write discards it, including on replacement under the same ID.
  private filter(rows: KnowledgeDocument[], query: string): KnowledgeDocument[] {
    const term = query.trim().toLowerCase()
    if (!term || !rows.length) return rows
    let view = this.search
    if (view?.rows !== rows) {
      view = { rows, term: '', matches: rows, titles: [], files: [], urls: [] }
      this.search = view
    }
    if (view.term === term) return view.matches
    const { titles, files, urls } = view
    const direct = (doc: KnowledgeDocument) => doc.title.toLowerCase().includes(term) ||
      doc.fileName?.toLowerCase().includes(term) || doc.url?.toLowerCase().includes(term)
    if (view.matches.length < rows.length / 16 && term.includes(view.term)) {
      view.matches = view.matches.filter(direct)
    } else if (titles.length) {
      view.matches = rows.filter((doc, i) => i < titles.length
        ? titles[i].includes(term) || files[i].includes(term) || urls[i].includes(term) : direct(doc))
    } else {
      // Fold only on first search. The uncached tail is always searched too.
      let budget = 8 * 1024 * 1024
      view.matches = rows.filter(doc => {
        if (budget <= 0) return direct(doc)
        const title = doc.title.toLowerCase(), file = doc.fileName?.toLowerCase() ?? '', url = doc.url?.toLowerCase() ?? ''
        budget -= title.length + file.length + url.length + 12
        if (budget >= 0) { titles.push(title); files.push(file); urls.push(url) }
        return title.includes(term) || file.includes(term) || url.includes(term)
      })
    }
    view.term = term
    return view.matches
  }

  page(
    baseId: string,
    request: { parent?: string; query: string; page: number; size: number },
    coverage: (ids: string[]) => Omit<ListingState, 'indexing'>,
    indexing: ListingState['indexing'],
    scanIds: Iterable<string>,
    activeScan: (id: string, title: string) => DirectoryScanProgress | undefined,
    allowed?: ReadonlySet<string>,
  ) {
    const base = this.get(baseId)
    const dir = base?.directory(request.parent) ?? { rows: [], scheduled: false }
    const rows = allowed === undefined ? dir.rows : dir.rows.filter(doc => allowed.has(doc.id))
    const term = request.query.trim().toLowerCase()
    const matches = allowed === undefined
      ? this.filter(rows, request.query)
      : (!term ? rows : rows.filter(doc =>
          doc.title.toLowerCase().includes(term)
          || doc.fileName?.toLowerCase().includes(term)
          || doc.url?.toLowerCase().includes(term),
        ))
    const scheduled = allowed === undefined
      ? dir.scheduled
      : (base ? [...base.rows.values()].some(doc => allowed.has(doc.id) && (doc.syncIntervalMinutes ?? 0) > 0) : false)
    const page = Math.min(request.page, Math.max(0, Math.ceil(matches.length / request.size) - 1))
    const visible = matches.slice(page * request.size, (page + 1) * request.size)
    // Source actions and the up button must still work on a filtered page.
    const ids = new Set(visible.map(doc => doc.id))
    const context: KnowledgeDocument[] = []
    const add = (doc?: KnowledgeDocument): void => {
      if (doc && !ids.has(doc.id) && (allowed === undefined || allowed.has(doc.id))) { ids.add(doc.id); context.push(doc) }
    }
    if (request.parent !== undefined) add(base?.rows.get(request.parent))
    const rootRows = base?.directory().rows ?? []
    let addedRootDirs = 0
    for (const doc of rootRows) {
      if (allowed !== undefined && !allowed.has(doc.id)) continue
      if (doc.sourceType === 'directory') add(doc)
      if (++addedRootDirs === 4) break
    }
    const active: string[] = []
    const importing = new Set<string>()
    for (const id of indexing.keys()) {
      if (allowed !== undefined && !allowed.has(id)) continue
      const doc = base?.rows.get(id)
      if (!doc) continue
      active.push(id)
      let parent = doc.parentDirectoryId
      while (parent !== undefined && !importing.has(parent)) {
        if (allowed === undefined || allowed.has(parent)) importing.add(parent)
        parent = base?.rows.get(parent)?.parentDirectoryId
      }
    }
    const scans: DirectoryScanProgress[] = []
    for (const id of scanIds) {
      if (allowed !== undefined && !allowed.has(id)) continue
      const doc = base?.rows.get(id)
      const scan = doc && activeScan(id, doc.title)
      if (scan) scans.push(scan)
    }
    const state = { ...coverage([...ids]), indexing }
    const summaries = base ? this.project(base, [...visible, ...context], state, activeScan, allowed) : []
    return {
      page, count: matches.length, total: rows.length, scheduled, scans, active,
      importing: [...ids].filter(id => importing.has(id)),
      documents: summaries.slice(0, visible.length), context: summaries.slice(visible.length),
    }
  }

  /** Project public fields directly from the snapshot. Never clone internal
   * document rows (including source text and private paths) for a listing. */
  summaries(
    baseId: string,
    state: ListingState,
    activeScan?: (id: string, title: string) => DirectoryScanProgress | undefined,
    allowed?: ReadonlySet<string>,
  ): DocumentSummary[] {
    const base = this.get(baseId)
    if (!base) return []
    const rows = allowed === undefined
      ? base.rows.values()
      : [...base.rows.values()].filter(doc => allowed.has(doc.id))
    return this.project(base, rows, state, activeScan, allowed)
  }

  private project(
    base: BaseIndex, rows: Iterable<KnowledgeDocument>, state: ListingState,
    activeScan?: (id: string, title: string) => DirectoryScanProgress | undefined,
    allowed?: ReadonlySet<string>,
  ): DocumentSummary[] {
    const summaries: DocumentSummary[] = []
    for (const doc of rows) {
      const active = state.indexing.get(doc.id)
      const embedded = state.withChunks.has(doc.id) && !state.missingEmbedding.has(doc.id)
      const summary: WritableSummary = {
        id: doc.id, baseId: doc.baseId, title: doc.title, sourceType: doc.sourceType,
        fileName: doc.fileName, url: doc.url, charCount: doc.charCount, tokenCount: doc.tokenCount,
        chunkCount: doc.chunkCount, embedded, createdAt: doc.createdAt,
      }
      if (doc.sourceType === 'directory') {
        if (allowed === undefined) summary.childCount = base.childCounts.get(doc.id) ?? 0
        else {
          let visibleChildren = 0
          for (const child of base.directory(doc.id).rows) if (allowed.has(child.id)) visibleChildren += 1
          summary.childCount = visibleChildren
        }
      } else summary.status = statusOf(doc, embedded, active !== undefined)
      if (doc.parentDirectoryId !== undefined) summary.parentDirectoryId = doc.parentDirectoryId
      if (doc.sourcePath !== undefined) {
        summary.sourcePath = doc.sourcePath
        summary.bound = true
      }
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

  /** Expand one or more document IDs to their full directory subtrees in `baseId`. */
  tree(baseId: string, rootIds: readonly string[]): KnowledgeDocument[] {
    const base = this.get(baseId)
    if (!base) return []
    const out: KnowledgeDocument[] = []
    const seen = new Set<string>()
    for (const rootId of rootIds) {
      const root = base.rows.get(rootId)
      if (!root || seen.has(root.id)) continue
      seen.add(root.id)
      out.push(copyDocument(root))
    }
    for (let i = 0; i < out.length; i += 1) {
      const node = out[i]!
      if (node.sourceType !== 'directory') continue
      for (const child of base.directory(node.id).rows) {
        if (seen.has(child.id)) continue
        seen.add(child.id)
        out.push(copyDocument(child))
      }
    }
    return out
  }
}

/** Bounded list of a base's top-level sources (directory roots / files / URLs /
 *  text nodes), for the detail header. Nested children are covered by their
 *  root, so only `parentDirectoryId === undefined` items are listed. */
export function baseSourceLines(documents: readonly KnowledgeDocument[]): BaseSourceInfo[] {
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
      ...(doc.sourcePath !== undefined ? { sourcePath: doc.sourcePath, bound: true } : {}),
      ...(doc.syncIntervalMinutes !== undefined ? { syncIntervalMinutes: doc.syncIntervalMinutes } : {}),
      ...(doc.lastDirectorySync !== undefined ? { lastDirectorySync: doc.lastDirectorySync } : {}),
    })
  }
  return lines
}
