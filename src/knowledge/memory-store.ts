import { hashEmbeddingText, searchTextOf, validateDocumentGeneration, type AuthEventRecord, type ManagedUserRecord, type StagedDocumentGeneration } from './chunkdb.js'
import type { ConfigOverrides } from './domain.js'
import { copyDocument, DocumentCatalog } from './document-catalog.js'
import { hasCompletedEmptyIndex } from './index-state.js'
import type { ChunkStats, Store } from './store.js'
import type { KnowledgeBase, KnowledgeChunk, KnowledgeDocument } from './types.js'

function project(chunk: KnowledgeChunk, embeddings: boolean): KnowledgeChunk {
  if (embeddings || chunk.embedding === undefined) return chunk
  const { embedding: _omit, ...rest } = chunk
  return rest
}

export class MemoryStore implements Store {
  readonly catalog = new DocumentCatalog(() => this.documents.values(), 'store')
  private readonly byDoc = new Map<string, Set<string>>()
  private readonly bases = new Map<string, KnowledgeBase>()
  private readonly documents = new Map<string, KnowledgeDocument>()
  private readonly chunks = new Map<string, KnowledgeChunk>()
  private readonly staged = new Map<string, StagedDocumentGeneration>()
  private overrides: ConfigOverrides = {}
  private groups: string[] = []
  private enabled = true
  private enabledBaseIds: string[] | null = []
  private adminPasswordHash: string | undefined
  private readonly managedUsers = new Map<string, ManagedUserRecord>()
  private readonly authEvents: AuthEventRecord[] = []

  listBases(): KnowledgeBase[] {
    return [...this.bases.values()]
  }

  getBase(id: string): KnowledgeBase | undefined {
    return this.bases.get(id)
  }

  async putBase(base: KnowledgeBase): Promise<void> {
    this.bases.set(base.id, base)
  }

  async deleteBase(id: string): Promise<void> {
    this.bases.delete(id)
    this.catalog.drop(id)
    for (const [docId, generation] of this.staged) if (generation.document.baseId === id) this.staged.delete(docId)
    for (const [docId, doc] of [...this.documents.entries()]) {
      if (doc.baseId !== id) continue
      this.staged.delete(docId)
      this.documents.delete(docId)
    }
  }

  listDocuments(baseId?: string): KnowledgeDocument[] {
    return baseId === undefined ? Array.from(this.documents.values(), copyDocument) : this.catalog.list(baseId)
  }

  getDocument(id: string): KnowledgeDocument | undefined {
    const doc = this.documents.get(id)
    return doc && copyDocument(doc)
  }

  async putDocument(input: KnowledgeDocument): Promise<void> {
    this.putRecord(copyDocument(input))
  }

  private putRecord(doc: KnowledgeDocument): void {
    const old = this.documents.get(doc.id)
    if (old && old.baseId !== doc.baseId) this.catalog.delete(old.baseId, doc.id)
    this.documents.set(doc.id, doc)
    this.catalog.put(doc)
  }

  private removeRecord(id: string): void {
    const doc = this.documents.get(id)
    if (doc) this.catalog.delete(doc.baseId, id)
    this.documents.delete(id)
  }

  async deleteDocument(id: string): Promise<void> {
    this.removeRecord(id)
    this.staged.delete(id)
  }

  async deleteDocuments(ids: readonly string[]): Promise<void> {
    for (const id of ids) {
      this.removeRecord(id)
      this.staged.delete(id)
    }
  }

  async stageDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[], replace = false): Promise<void> {
    this.assertGenerationTarget(doc)
    validateDocumentGeneration(doc, chunks)
    const previous = this.staged.get(doc.id)
    const same = !replace && previous?.document.processing?.revision === doc.processing?.revision
      && (doc.processing !== undefined || previous?.document.updatedAt === doc.updatedAt)
    const byId = new Map((same ? previous?.chunks ?? [] : []).map(chunk => [chunk.id, chunk]))
    for (const chunk of chunks) byId.set(chunk.id, chunk)
    this.staged.set(doc.id, { document: doc, chunks: [...byId.values()].sort((a, b) => a.index - b.index) })
  }

  getStagedDocumentGeneration(docId: string): StagedDocumentGeneration | undefined {
    const doc = this.documents.get(docId)
    return doc !== undefined && this.bases.has(doc.baseId) ? this.staged.get(docId) : undefined
  }

  async commitDocumentGeneration(doc: KnowledgeDocument, chunks: KnowledgeChunk[]): Promise<void> {
    this.assertGenerationTarget(doc)
    validateDocumentGeneration(doc, chunks)
    if (doc.chunkCount !== chunks.length) throw new Error('document generation chunk count mismatch')
    // No await between replacing rows and the document: one observable write.
    this.removeRows(doc.id, doc.baseId)
    for (const chunk of chunks) this.writeRow(chunk)
    this.putRecord(copyDocument(doc))
    if (!doc.embeddingProgress) this.staged.delete(doc.id)
  }

  private assertGenerationTarget(doc: KnowledgeDocument): void {
    const current = this.documents.get(doc.id)
    if (current === undefined || current.baseId !== doc.baseId || current.createdAt !== doc.createdAt || !this.bases.has(doc.baseId)) {
      throw new Error('document_generation_target_missing')
    }
  }

  async recoverDocumentGenerations(): Promise<number> { return 0 }
  async discardStagedDocumentGeneration(docId: string): Promise<void> { this.staged.delete(docId) }

  listChunks(baseId: string): KnowledgeChunk[] {
    return [...this.chunks.values()].filter(chunk => chunk.baseId === baseId)
  }

  getChunk(id: string, includeEmbeddings = true): KnowledgeChunk | undefined {
    const row = this.chunks.get(id)
    return row && project(row, includeEmbeddings)
  }

  private writeRow(chunk: KnowledgeChunk): void {
    const prior = this.chunks.get(chunk.id)
    if (prior && prior.docId !== chunk.docId) this.forgetRow(prior)
    let ids = this.byDoc.get(chunk.docId)
    if (!ids) this.byDoc.set(chunk.docId, ids = new Set())
    ids.add(chunk.id)
    this.chunks.set(chunk.id, chunk)
  }

  private forgetRow(chunk: KnowledgeChunk): void {
    this.chunks.delete(chunk.id)
    const ids = this.byDoc.get(chunk.docId)
    ids?.delete(chunk.id)
    if (!ids?.size) this.byDoc.delete(chunk.docId)
  }

  private removeRows(docId: string, baseId?: string): void {
    for (const id of this.byDoc.get(docId) ?? []) {
      const chunk = this.chunks.get(id)!
      if (baseId === undefined || chunk.baseId === baseId) this.forgetRow(chunk)
    }
  }

  listChunksByDoc(docId: string, limit?: number, offset?: number, includeEmbeddings = true): KnowledgeChunk[] {
    const chunks = [...(this.byDoc.get(docId) ?? [])].map(id => this.chunks.get(id)!).sort((a, b) => a.index - b.index)
    const start = offset ?? 0
    const count = limit ?? chunks.length
    return chunks.slice(start, start + count).map(chunk => project(chunk, includeEmbeddings))
  }

  listChunksByIndexRange(docId: string, fromIdx: number, toIdx: number, includeEmbeddings = true): KnowledgeChunk[] {
    return [...(this.byDoc.get(docId) ?? [])].map(id => this.chunks.get(id)!)
      .filter(chunk => chunk.index >= fromIdx && chunk.index <= toIdx)
      .sort((a, b) => a.index - b.index)
      .map(chunk => project(chunk, includeEmbeddings))
  }

  listChunksByIndexRanges(ranges: readonly { docId: string; fromIdx: number; toIdx: number }[], includeEmbeddings = true): KnowledgeChunk[] {
    const seen = new Set<string>()
    const chunks: KnowledgeChunk[] = []
    for (const range of ranges) {
      for (const chunk of this.listChunksByIndexRange(range.docId, range.fromIdx, range.toIdx)) {
        if (seen.has(chunk.id)) continue
        seen.add(chunk.id)
        chunks.push(project(chunk, includeEmbeddings))
      }
    }
    return chunks.sort((a, b) => a.docId.localeCompare(b.docId) || a.index - b.index)
  }

  async putChunks(chunks: KnowledgeChunk[]): Promise<void> {
    // Mirror the SQLite store's replace semantics: drop the document's old
    // rows, then insert the new bundle (a reindex must not leave stale chunks).
    const docId = chunks.length > 0 ? chunks[0].docId : undefined
    if (docId !== undefined) await this.deleteChunks(docId)
    for (const chunk of chunks) this.writeRow(chunk)
  }

  async putChunkBatch(chunks: KnowledgeChunk[]): Promise<void> {
    for (const chunk of chunks) this.writeRow(chunk)
  }

  async deleteChunks(docId: string, baseId?: string): Promise<void> {
    this.removeRows(docId, baseId)
  }

  async deleteChunksByBase(baseId: string): Promise<void> {
    for (const chunk of this.chunks.values()) {
      if (chunk.baseId === baseId) this.forgetRow(chunk)
    }
  }

  listEmbeddingVectorsByHashes(hashes: readonly string[], embeddingModel: string): Map<string, number[]> {
    const wanted = new Set(hashes)
    const vectors = new Map<string, number[]>()
    const collect = (chunks: Iterable<KnowledgeChunk>) => {
      for (const chunk of chunks) {
        if (chunk.embedding === undefined || chunk.embeddingModel !== embeddingModel) continue
        const hash = hashEmbeddingText(searchTextOf(chunk))
        if (wanted.has(hash)) vectors.set(hash, chunk.embedding)
      }
    }
    collect(this.chunks.values())
    for (const staged of this.staged.values()) collect(staged.chunks)
    return vectors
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
    const withChunks = new Set<string>()
    for (const chunk of this.chunks.values()) withChunks.add(chunk.docId)
    let removed = 0
    const resume: string[] = []
    for (const [id, doc] of [...this.documents.entries()]) {
      if (!this.bases.has(doc.baseId)) {
        await this.deleteChunks(id)
        this.removeRecord(id)
        removed += 1
        continue
      }
      if (doc.sourceType === 'directory') continue
      if (doc.errorCode === 'parse_failed' || (doc.embeddingError !== undefined && !doc.incomplete)) continue
      if (doc.incomplete === true) {
        if (doc.rawText !== undefined || doc.rawFilePath !== undefined || doc.externalOriginal === true) resume.push(id)
        continue
      }
      if (withChunks.has(id) || hasCompletedEmptyIndex(doc)) continue
      if (doc.rawText !== undefined || doc.rawFilePath !== undefined || doc.externalOriginal === true) {
        if ((doc.updatedAt ?? doc.createdAt) < startedAt) resume.push(id)
        continue
      }
      if ((doc.updatedAt ?? doc.createdAt) >= startedAt) continue
      this.removeRecord(id)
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

  docChunkStatus(baseId: string, documentIds?: readonly string[]): { withChunks: Set<string>; missingEmbedding: Set<string> } {
    const scope = documentIds && new Set(documentIds)
    const withChunks = new Set<string>()
    const missingEmbedding = new Set<string>()
    for (const chunk of this.chunks.values()) {
      if (chunk.baseId !== baseId || (scope && !scope.has(chunk.docId))) continue
      withChunks.add(chunk.docId)
      if (chunk.embedding === undefined) missingEmbedding.add(chunk.docId)
    }
    return { withChunks, missingEmbedding }
  }

  chunkStats(baseIds: readonly string[]): ChunkStats {
    const scope = new Set(baseIds)
    const modelCounts = new Map<string, number>()
    let count = 0
    let embedded = false
    let dimensions: number | undefined
    for (const chunk of this.chunks.values()) {
      if (!scope.has(chunk.baseId)) continue
      count += 1
      if (chunk.embedding === undefined) continue
      embedded = true
      if (dimensions === undefined) dimensions = chunk.embedding.length
      if (chunk.embeddingModel !== undefined) {
        const key = `${chunk.baseId}\u0000${chunk.embeddingModel}`
        modelCounts.set(key, (modelCounts.get(key) ?? 0) + 1)
      }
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

  getEnabled(): boolean {
    return this.enabled
  }

  getEnabledBaseIds(): string[] | null {
    return this.enabledBaseIds === null ? null : [...this.enabledBaseIds]
  }

  async setInvocationSettings(patch: { enabled?: boolean; enabledBaseIds?: string[] | null }): Promise<void> {
    if (patch.enabled !== undefined) this.enabled = patch.enabled
    if (patch.enabledBaseIds !== undefined) {
      this.enabledBaseIds = patch.enabledBaseIds === null ? null : [...patch.enabledBaseIds]
    }
  }

  getAdminPasswordHash(): string | undefined {
    return this.adminPasswordHash
  }

  async setAdminPasswordHash(hash: string): Promise<void> {
    this.adminPasswordHash = hash
  }

  managedUser(userId: string): ManagedUserRecord | undefined {
    return this.managedUsers.get(userId)
  }

  listManagedUsers(): ManagedUserRecord[] {
    return [...this.managedUsers.values()].sort((a, b) => b.updatedAt - a.updatedAt)
  }

  setManagedUser(userId: string, patch: { disabled?: boolean; storageLimitBytes?: number | null }): ManagedUserRecord {
    const existing = this.managedUsers.get(userId)
    const disabled = patch.disabled ?? existing?.disabled ?? false
    const storageLimitBytes = patch.storageLimitBytes === undefined
      ? existing?.storageLimitBytes
      : patch.storageLimitBytes ?? undefined
    const record: ManagedUserRecord = {
      userId,
      disabled,
      ...(storageLimitBytes !== undefined ? { storageLimitBytes } : {}),
      updatedAt: Date.now(),
    }
    this.managedUsers.set(userId, record)
    return record
  }

  recordAuthEvent(event: AuthEventRecord): void {
    this.authEvents.unshift(event)
    if (this.authEvents.length > 2000) this.authEvents.length = 2000
  }

  listAuthEvents(limit = 100): AuthEventRecord[] {
    return this.authEvents.slice(0, Math.max(1, Math.min(1000, Math.trunc(limit))))
  }

  async close(): Promise<void> {
    this.catalog.invalidate()
    this.byDoc.clear()
    this.chunks.clear()
    this.staged.clear()
    this.documents.clear()
    this.bases.clear()
    this.managedUsers.clear()
    this.authEvents.length = 0
  }
}
