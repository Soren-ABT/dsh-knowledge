#!/usr/bin/env node
// Row integrity only. Graph publication lives in the base catalog, outside this database.
// Usage: node scripts/verify-index.mjs [database] [baseId]
import { DatabaseSync } from 'node:sqlite'
import { join, resolve } from 'node:path'

const home = process.env.DSH_HOME?.trim()
if (!process.argv[2] && !home) throw new Error('Specify a database or set DSH_HOME')
const database = resolve(process.argv[2] || join(home, 'storages', 'knowledge-chunks.sqlite'))
const baseId = process.argv[3]
const db = new DatabaseSync(database, { readOnly: true })
const scope = baseId === undefined ? '' : ' WHERE base_id = ?'
const params = baseId === undefined ? [] : [baseId]
try {
  db.exec('BEGIN')
  const documents = db.prepare(`
    WITH counts AS (
      SELECT base_id, doc_id, count(*) AS n FROM chunk ${scope} GROUP BY base_id, doc_id
    )
    SELECT count(*) AS documents,
      count(*) FILTER (WHERE leaf) AS contentDocuments,
      count(*) FILTER (WHERE managed) AS graphDocuments,
      count(*) FILTER (WHERE leaf AND total = 0) AS chunklessDocuments,
      count(*) FILTER (WHERE total IS NOT declared AND (leaf OR total > 0 OR declared IS NOT NULL)) AS wrongChunkCounts,
      count(*) FILTER (WHERE leaf AND coverage = 'partial') AS partialDocuments,
      count(*) FILTER (WHERE leaf AND coverage IS NOT 'complete' AND coverage IS NOT 'partial') AS unknownCoverage,
      count(*) FILTER (WHERE incomplete OR failed) AS unfinishedDocuments
    FROM (
      SELECT json_extract(payload, '$.sourceType') IS NOT 'directory' AS leaf,
        json_extract(payload, '$.sharePointDriveId') IS NOT NULL AS managed,
        json_extract(payload, '$.processing.completeness') AS coverage,
        json_extract(payload, '$.chunkCount') AS declared, coalesce(n, 0) AS total,
        json_extract(payload, '$.incomplete') OR json_extract(payload, '$.sharePointWithheld') AS incomplete,
        json_extract(payload, '$.errorCode') IS NOT NULL OR json_extract(payload, '$.embeddingError') IS NOT NULL AS failed
      FROM (SELECT * FROM document ${scope}) d LEFT JOIN counts c ON c.doc_id=d.id AND c.base_id=d.base_id
    )
  `).get(...params, ...params)
  const chunks = db.prepare(`
    SELECT count(*) AS chunks,
      count(*) FILTER (WHERE typeof(embedding) = 'blob' AND length(embedding) > 0 AND length(embedding) % 4 = 0) AS chunksWithVectors,
      count(*) FILTER (WHERE d.id IS NULL OR json_extract(d.payload, '$.sourceType') = 'directory') AS orphanChunks
    FROM (SELECT * FROM chunk ${scope}) c LEFT JOIN document d ON d.id=c.doc_id AND d.base_id=c.base_id
  `).get(...params)
  const chunksWithoutVectors = chunks.chunks - chunks.chunksWithVectors
  console.log(JSON.stringify({
    database, baseId: baseId ?? 'all', verificationScope: 'storedRows',
    ...documents, ...chunks, chunksWithoutVectors,
    ...(documents.graphDocuments ? { publicationCheck: 'Confirm deltaCommitted on the final administrator Graph sync before release' } : {}),
  }, null, 2))
  if (!documents.contentDocuments || documents.chunklessDocuments || documents.wrongChunkCounts ||
      documents.partialDocuments || documents.unfinishedDocuments || chunks.orphanChunks || chunksWithoutVectors) process.exitCode = 1
} finally {
  db.close()
}
