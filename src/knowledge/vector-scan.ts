import { DatabaseSync, type SQLOutputValue } from 'node:sqlite'
import type { LaneResult } from './chunkdb.js'
import { indexLocked, nonBlockingIndexWrite } from './lazy-index.js'
import type { KnowledgeChunk } from './types.js'
import { releaseVectorBuffer, VectorScores } from './vector-score.js'
import { dropVectorPages, vectorPageState, VectorPages, VectorPageSearch, type VectorScope } from './vector-pages.js'
import { DenseShortlist, MAX_DIMENSIONS } from './vector-quantization.js'
import { NativeVectorCache } from './vector-native.js'

interface VectorScanRequest extends VectorScope {
  readonly scores: VectorScores
  /** A bound JSON array of included document ids, if the search selected any. */
  readonly selectedDocuments?: string
  readonly int8: boolean
  readonly compact?: boolean
  readonly cacheEpoch?: number
  readonly deadlineAt?: number
  readonly signal?: AbortSignal
  readonly columns: string
  readonly decode: (row: Record<string, SQLOutputValue>) => KnowledgeChunk
}

interface WaitingBatch {
  request: VectorScanRequest
  vectors: Float32Array[]
  result: Promise<LaneResult[]>
}

function sameScan(a: VectorScanRequest, b: VectorScanRequest): boolean {
  const equal = (x: readonly string[], y: readonly string[]) => x.length === y.length && x.every((v, i) => v === y[i])
  return a.columns === b.columns && a.scores.limit === b.scores.limit && a.model === b.model
    && a.scores.queries[0].values.length === b.scores.queries[0].values.length
    && a.selectedDocuments === b.selectedDocuments && a.excludedDocuments === b.excludedDocuments
    && a.compact === b.compact && a.cacheEpoch === b.cacheEpoch
    && a.restriction === b.restriction && equal(a.params, b.params) && equal(a.baseIds, b.baseIds)
}

const SLICE_MS = 6
const CHECK_ROWS = 128
const MAX_BATCH_BYTES = 256 * 1024
const CHECK_WINNERS = 16
// Large JSON sets are cheaper to bind once to a streaming statement.
const MAX_BATCH_FILTER_CHARS = 2048
const MAX_INDEX_FILTER_CHARS = 16 * 1024

function timeoutError(): DOMException {
  return new DOMException('knowledge search deadline exceeded', 'TimeoutError')
}

/** Stream bounded batches over the existing (base_id, rowid) index.
 * The inner LIMIT bounds work even for an entire library of NULLs or a
 * different model. Read ids and payloads from the same ordered input.
 * SQLite concatenates raw bytes with no separator. Cast back to BLOB in
 * SQL so invalid UTF-8, embedded NULs and float bit patterns never enter a
 * JS string. Use this only for UTF-8 stores to avoid encoding conversion. */
function* scanBatches(db: DatabaseSync, request: VectorScanRequest, widths: number[], cache?: NativeVectorCache): Generator<void> {
  const { scores, baseIds, restriction, params } = request
  let matrix = widths.length === 1 && !request.int8 && scores.queries.length <= 4
    ? cache?.begin(db, request, widths[0] / 4, request.compact) : undefined
  if (matrix?.ready) {
    try {
      const complete = yield* matrix.search(scores, db)
      if (complete !== false) return
      // A dense tie band may make exact reloads more expensive than streaming.
      // Preserve the snapshot for less ambiguous queries.
      cache?.fallback()
    } catch {
      cache?.drop()
    }
    // Do not mix a partial multi-query pass with the streaming fallback.
    matrix = undefined
    scores.total = 0
    for (const query of scores.queries) query.winners.length = 0
  }
  const limit = Math.min(CHECK_ROWS, Math.floor(MAX_BATCH_BYTES / Math.max(...widths)))
  // The common uniform-width case needs only row ids and a shared stride.
  // Mixed queries use sizes from exactly the same filtered rows as the BLOB.
  const match = widths.length === 1 ? `length(v) = ${widths[0]}` : `length(v) IN (${widths.join(',')})`
  const sizes = widths.length === 1 ? '' : `json_group_array(length(v) / 4) FILTER (WHERE ${match}) AS sizes,`
  const batch = db.prepare(`
    SELECT max(rid) AS last,
      count(*) FILTER (WHERE length(v) > 0 AND length(v) % 4 = 0) AS total,
      json_group_array(rid) FILTER (WHERE ${match}) AS ids,
      ${sizes}
      CAST(group_concat(v, '') FILTER (WHERE ${match}) AS BLOB) AS vectors
    FROM (SELECT c.rowid AS rid, CASE WHEN typeof(c.embedding) = 'blob'${restriction} THEN c.embedding END AS v
          FROM chunk c INDEXED BY chunk_base_idx
          WHERE c.base_id = ? AND c.rowid > ? ORDER BY c.rowid LIMIT ${limit})
  `)
  for (const [base, id] of baseIds.entries()) {
    let after = -Infinity
    for (;;) {
      const row = batch.get(...params, id, after)!
      if (row.last === null) break
      after = row.last as number
      scores.total += row.total as number
      const blob = row.vectors as Uint8Array | null
      if (blob) {
        const ids = JSON.parse(row.ids as string) as number[]
        scores.acceptBatch(ids, blob, base, sizes ? JSON.parse(row.sizes as string) : undefined)
        if (matrix) {
          try { matrix.append(ids, blob, base) } catch {
            cache?.drop()
            matrix = undefined
          }
        }
        releaseVectorBuffer(blob)
      }
      yield
    }
  }
}

function* scanExact(db: DatabaseSync, request: VectorScanRequest, cache?: NativeVectorCache): Generator<void> {
  const { scores, baseIds, selectedDocuments, restriction, params } = request
  const widths = [...new Set(scores.queries.map(q => q.values.byteLength))]
  if (!selectedDocuments && (request.excludedDocuments?.length ?? 0) <= MAX_BATCH_FILTER_CHARS
    && widths.length <= 4 && widths.every(width => width > 0 && width <= MAX_DIMENSIONS * Float32Array.BYTES_PER_ELEMENT)
    && db.prepare('PRAGMA encoding').get()?.encoding === 'UTF-8') {
    yield* scanBatches(db, request, widths, cache)
    return
  }
  // A CASE keeps excluded BLOBs out of JS while allowing checkpoints even
  // if every row in a very large base fails a document or model filter.
  // Explicit document selections seek those documents directly. The SQL
  // base guard still applies before any BLOB crosses the SQLite boundary.
  const byDocument = selectedDocuments !== undefined
  const baseOrder = byDocument ? new Map(baseIds.map((id, index) => [id, index])) : undefined
  const scopes = byDocument ? [selectedDocuments] : baseIds
  const bindings = byDocument ? [JSON.stringify(baseIds), ...params] : params
  const guard = byDocument ? 'c.base_id IN (SELECT value FROM json_each(?)) AND ' : ''
  const projection = restriction || byDocument
    ? `CASE WHEN ${guard}c.embedding IS NOT NULL${restriction} THEN c.embedding END` : 'c.embedding'
  const rows = db.prepare(byDocument
    ? `SELECT c.rowid AS rid, ${projection} AS embedding, c.base_id FROM chunk c
        WHERE c.doc_id IN (SELECT value FROM json_each(?))`
    : `SELECT c.rowid AS rid, ${projection} AS embedding FROM chunk c WHERE c.base_id = ? ORDER BY c.rowid`)
  const arrays = typeof rows.setReturnArrays === 'function'
  if (arrays) rows.setReturnArrays(true)
  let processed = 0
  for (const [index, scope] of scopes.entries()) {
    for (const row of rows.iterate(...bindings, scope)) {
      const blob = arrays ? row[1] : row.embedding
      if (blob) {
        const base = baseOrder ? baseOrder.get((arrays ? row[2] : row.base_id) as string)! : index
        scores.accept((arrays ? row[0] : row.rid) as number, blob as Uint8Array, base)
      }
      if (++processed % CHECK_ROWS !== 0) continue
      yield
    }
  }
}

/** A single reusable read connection keeps the write connection free between
 * slices. Each scan and its winner lookup share one snapshot. Only the
 * opt-in native cache keeps version-bound vectors across snapshots. */
export class VectorScan {
  private readonly file: string
  private readonly native = new NativeVectorCache()
  private reader?: DatabaseSync
  private readonly pending = new Set<() => void>()
  private tail?: WaitingBatch
  private busy = false
  private closed = false
  private pages?: VectorPages
  private dropRetry?: NodeJS.Timeout
  private warned = false
  private cacheEpoch = 0

  constructor(private readonly writer: DatabaseSync) {
    this.file = String(writer.prepare('PRAGMA database_list').get()?.file ?? '')
  }

  private builder(): VectorPages {
    this.cancelDrop()
    if (this.pages?.current()) return this.pages
    this.pages?.close()
    return this.pages = new VectorPages(this.writer)
  }

  private builderFor(request: VectorScanRequest): VectorPages | undefined {
    const { scores } = request
    if (!request.int8 || request.selectedDocuments || (request.excludedDocuments?.length ?? 0) > MAX_INDEX_FILTER_CHARS
      || !(scores.limit > 0 && scores.limit <= 256) || scores.queries.length > 4
      || scores.queries.some(q => q.values.length > MAX_DIMENSIONS)) return
    try { return this.builder() } catch { this.warnIndex() }
  }

  async prepareIndex(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    if (this.closed) throw new DOMException('vector build cancelled', 'AbortError')
    const builder = this.builder()
    for (;;) {
      signal?.throwIfAborted()
      if (this.closed || this.pages !== builder) throw new DOMException('vector build cancelled', 'AbortError')
      if (builder.step()) {
        if (!builder.current()) throw new DOMException('vector build cancelled', 'AbortError')
        return
      }
      await new Promise<void>(resolve => setImmediate(resolve))
    }
  }

  dropIndex(): void {
    this.cacheEpoch++
    this.native.drop()
    this.cancelDrop()
    this.pages?.close()
    this.pages = undefined
    this.warned = false
    this.removeIndex(0)
  }

  private cancelDrop(): void {
    if (this.dropRetry) clearTimeout(this.dropRetry)
    this.dropRetry = undefined
  }

  private removeIndex(attempt: number): void {
    try {
      nonBlockingIndexWrite(this.writer, () => dropVectorPages(this.writer))
    } catch (error) {
      // Back off for up to four seconds without stalling the event loop.
      // A new opt-in read or shutdown invalidates the pending cleanup.
      if (!indexLocked(error) || attempt >= 8) {
        if (attempt === 0) throw error
        console.warn('knowledge: optional vector pages could not be removed')
        return
      }
      this.dropRetry = setTimeout(() => {
        this.dropRetry = undefined
        if (!this.closed) this.removeIndex(attempt + 1)
      }, Math.min(32 * 2 ** attempt, 1024))
      this.dropRetry.unref()
    }
  }

  get active(): boolean {
    return this.busy
  }

  nativeStatus() { return this.native.status() }

  /** Serialize scans on this reader only. Other plugin operations (including
   * writes) may proceed while SQLite retains its WAL read snapshot. */
  async run(request: VectorScanRequest): Promise<LaneResult[]> {
    this.check(request)
    // Capture the builder before queueing. A drop cancels all earlier
    // requests' ability to schedule a fresh build.
    const builder = this.builderFor(request)
    request = { ...request, cacheEpoch: this.cacheEpoch }
    // An in-memory database has no independent read connection. Finish the
    // scan synchronously so unrelated writes never share its transaction.
    if (!this.file) return this.scan(request, builder)
    // Only coalesce adjacent requests already waiting for the same reader.
    // Do not delay idle reads, join an active snapshot, cross filters or
    // make an independently cancellable caller depend on another request.
    const tail = this.tail
    this.tail = undefined
    if (this.busy && !request.signal && request.deadlineAt === undefined && !request.int8
      && request.scores.queries.length === 1) {
      const vector = request.scores.queries[0].values
      if (tail && sameScan(tail.request, request)) {
        const index = tail.vectors.push(vector) - 1
        if (tail.vectors.length < 4) this.tail = tail
        // Winners can overlap. Keep nested embeddings and source spans
        // private to each consumer even though hydration was shared.
        return [structuredClone((await tail.result)[index])]
      }
      const vectors = [vector]
      const result = this.read(request, builder, vectors)
      this.tail = { request, vectors, result }
      return [(await result)[0]]
    }
    return this.read(request, builder)
  }

  private async read(request: VectorScanRequest, builder?: VectorPages, vectors?: Float32Array[]): Promise<LaneResult[]> {
    if (this.busy) await this.wait(request)
    if (this.tail?.vectors === vectors) this.tail = undefined
    this.busy = true
    try {
      if (vectors && vectors.length > 1) {
        request = { ...request, scores: new VectorScores(vectors, request.scores.limit) }
      }
      return await this.scan(request, builder)
    } finally {
      const next = this.pending.values().next().value
      if (next) next()
      else this.busy = false
    }
  }

  /** Drop a cancelled request immediately, even if another long scan still
   * owns the reader. Only the active request may release its snapshot. */
  private wait({ signal, deadlineAt }: VectorScanRequest): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined
      const finish = (reason?: unknown) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', cancel)
        this.pending.delete(start)
        if (reason === undefined) resolve()
        else reject(reason)
      }
      const start = () => finish()
      const cancel = () => finish(signal?.reason)
      const ms = deadlineAt === undefined ? Infinity : deadlineAt - Date.now()
      if (ms <= 0x7fffffff) timer = setTimeout(() => finish(timeoutError()), Math.max(ms, 0))
      signal?.addEventListener('abort', cancel, { once: true })
      this.pending.add(start)
    })
  }

  private check({ signal, deadlineAt }: VectorScanRequest): void {
    signal?.throwIfAborted()
    if (this.closed) throw new DOMException('knowledge database closed', 'AbortError')
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw timeoutError()
  }

  private connection(): DatabaseSync {
    if (!this.file) return this.writer
    if (!this.reader) {
      this.reader = new DatabaseSync(this.file, { readOnly: true })
      // This connection streams rows and has little use for a large page cache.
      this.reader.exec('PRAGMA cache_size = -512')
    }
    return this.reader
  }

  private async scan(request: VectorScanRequest, builder: VectorPages | undefined): Promise<LaneResult[]> {
    const { baseIds, columns, decode } = request
    let scores = request.scores
    this.check(request)
    if (!scores.queries.length || !baseIds.length) return scores.queries.map(() => ({ total: 0, hits: [] }))
    const db = this.connection()
    let reranked: number | undefined
    let build = false
    let finished = false
    let sliceStart = performance.now()
    const checkpoint = (): Promise<void> | undefined => {
      this.check(request)
      if (!this.file || performance.now() - sliceStart < SLICE_MS) return
      return new Promise<void>(resolve => setImmediate(resolve)).then(() => {
        this.check(request)
        sliceStart = performance.now()
      })
    }
    db.exec('SAVEPOINT knowledge_vector_snapshot')
    try {
      if (builder && this.pages === builder) {
        try {
          const state = vectorPageState(db)
          // Filtered reads can reuse a prepared index, but should never
          // initiate a full-database backfill on their own.
          build = state === 'dirty' || (state === 'cold' && !request.excludedDocuments)
          if (state !== 'cold') {
            const search = new VectorPageSearch(scores)
            for (const _ of search.run(db, request, state === 'dirty')) {
              const pause = checkpoint()
              if (pause) await pause
            }
            reranked = search.reranked
            if (reranked !== undefined) scores = search.scores
          }
        } catch (error) {
          this.check(request)
          if (!(error instanceof DenseShortlist)) this.warnIndex()
        }
      }
      if (reranked === undefined) {
        const cache = this.file && request.cacheEpoch === this.cacheEpoch ? this.native : undefined
        for (const _ of scanExact(db, request, cache)) {
          const pause = checkpoint()
          if (pause) await pause
        }
      }
      this.check(request)
      const ids = new Set(scores.queries.flatMap(query => query.winners.map(hit => hit.rowid)))
      const hydrated = new Map<number, KnowledgeChunk>()
      if (ids.size) {
        const winners = db.prepare(`SELECT rowid AS rid, ${columns} FROM chunk
          WHERE rowid IN (SELECT value FROM json_each(?))`)
        for (const row of winners.iterate(JSON.stringify([...ids]))) {
          hydrated.set(row.rid as number, decode(row))
          if (hydrated.size % CHECK_WINNERS !== 0) continue
          const pause = checkpoint()
          if (pause) await pause
        }
      }
      this.check(request)
      finished = true
      return scores.queries.map(query => ({
        total: scores.total,
        ...(request.int8 ? reranked === undefined
          ? { vectorMode: 'exact' as const } : { vectorMode: 'int8' as const, reranked } : {}),
        hits: query.winners.map(hit => ({ ...hydrated.get(hit.rowid)!, score: hit.score })),
      }))
    } finally {
      this.native.finish(finished, scores.total)
      if (!this.closed) db.exec('RELEASE knowledge_vector_snapshot')
      // Don't grow the WAL with a background rebuild while the cold
      // search itself is still pinning a snapshot.
      if (finished && build && !this.closed && builder && this.pages === builder) {
        try { builder.available() } catch { this.warnIndex() }
      }
    }
  }

  private warnIndex(): void {
    if (!this.warned) console.warn('knowledge: vector index unavailable, continuing with exact search')
    this.warned = true
  }

  close(): void {
    this.closed = true
    this.native.drop()
    this.tail = undefined
    this.cancelDrop()
    this.pages?.close()
    this.reader?.close()
    this.reader = undefined
  }
}
