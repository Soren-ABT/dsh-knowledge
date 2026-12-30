import { validSourceSpan } from './source-spans.js'
import type { KnowledgeChunk } from './types.js'
import type { RetrievalDocumentFilter } from './chunkdb.js'

export function chunkColumns(includeEmbeddings: boolean): string {
  return `chunk_id, doc_id, base_id, idx, text, heading, context, ${includeEmbeddings ? 'embedding' : 'NULL AS embedding'}, embedding_model, source_spans, processing_revision`
}

export function decodeEmbedding(blob: Buffer | null | undefined): number[] | undefined {
  if (!blob?.byteLength || blob.byteLength % Float32Array.BYTES_PER_ELEMENT) return undefined
  const values = new Float32Array(blob.buffer, blob.byteOffset, blob.byteLength / Float32Array.BYTES_PER_ELEMENT)
  // Array.from(Float32Array) grows a boxed array through an iterator. A
  // fixed-length copy avoids that churn when hundreds of winners need MMR.
  const vector = new Array<number>(values.length)
  for (let i = 0; i < values.length; i++) vector[i] = values[i]
  return vector
}

export interface ChunkRow {
  chunk_id: string
  doc_id: string
  base_id: string
  idx: number
  text: string
  heading: string | null
  context: string | null
  embedding: Buffer | null
  embedding_model: string | null
  source_spans: string | null
  processing_revision: string | null
}

export function rowToChunk(row: ChunkRow): KnowledgeChunk {
  const sourceSpans = decodeSourceSpans(row.source_spans, row.text.length, row.processing_revision)
  const chunk: KnowledgeChunk = {
    id: row.chunk_id,
    docId: row.doc_id,
    baseId: row.base_id,
    index: row.idx,
    text: row.text,
    ...(row.heading !== null ? { heading: row.heading } : {}),
    ...(row.context !== null ? { context: row.context } : {}),
    ...(sourceSpans !== undefined ? { sourceSpans } : {}),
    ...(row.processing_revision != null ? { processingRevision: row.processing_revision } : {}),
  }
  const embedding = decodeEmbedding(row.embedding)
  return {
    ...chunk,
    ...(embedding !== undefined ? { embedding } : {}),
    ...(row.embedding_model !== null ? { embeddingModel: row.embedding_model } : {}),
  }
}

function decodeSourceSpans(json: string | null, length: number, revision: string | null): KnowledgeChunk['sourceSpans'] {
  if (json == null) return undefined
  const value: unknown = JSON.parse(json)
  if (!Array.isArray(value) || !value.every(span => validSourceSpan(span) && span.chunkEnd <= length
    && (revision == null || span.revision === revision))) throw new Error('invalid persisted source spans')
  return value
}

/**
 * SQL fragment + params narrowing a chunk query to a document subset, or
 * `null` when unrestricted. Each id set uses one JSON parameter, so large
 * metadata filters do not exceed SQLite's bound-parameter limit.
 */
export function docFilterSql(filter: RetrievalDocumentFilter | undefined, column: string): { sql: string; params: string[] } | null {
  if (filter === undefined) return null
  if (filter.docIds !== undefined && filter.docIds.length === 0) return { sql: ' AND 0 = 1', params: [] }
  const conditions: string[] = []
  const params: string[] = []
  if (filter.docIds !== undefined) {
    conditions.push(` AND ${column} IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(filter.docIds))
  }
  if (filter.excludeDocIds !== undefined && filter.excludeDocIds.length > 0) {
    conditions.push(` AND ${column} NOT IN (SELECT value FROM json_each(?))`)
    params.push(JSON.stringify(filter.excludeDocIds))
  }
  return conditions.length > 0 ? { sql: conditions.join(''), params } : null
}

export function throwIfDeadlineExpired(deadlineAt: number | undefined): void {
  if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
    throw new DOMException('knowledge search deadline exceeded', 'TimeoutError')
  }
}
