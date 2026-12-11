#!/usr/bin/env node
// Verify a fixed source tree against the published rows of one base. Do not
// print document bodies, vectors or credentials. Inspect a snapshot read-only.
import { readdir, realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [directory, baseId, explicitDatabase] = process.argv.slice(2)
const home = process.env.DSH_HOME?.trim()
if (!directory || !baseId || (!explicitDatabase && !home)) {
  console.error('usage: node scripts/verify-corpus.mjs <directory> <baseId> <database> (or set DSH_HOME)')
  process.exit(2)
}
const database = resolve(explicitDatabase || join(home, 'storages', 'knowledge-chunks.sqlite'))

async function walk(path, out) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) await walk(child, out)
    else if (entry.isFile()) out.add(child)
  }
  return out
}

const expected = await walk(await realpath(directory), new Set())
const db = new DatabaseSync(database, { readOnly: true })
const indexed = new Map()
const duplicates = new Set()
try {
  // A single snapshot avoids one query per file and catches a stale positive
  // chunkCount even when the document has lost every actual chunk.
  const rows = db.prepare(`
    WITH counts AS (
      SELECT doc_id, count(*) AS total,
        sum(CASE WHEN embedding IS NULL OR length(embedding) = 0 THEN 1 ELSE 0 END) AS absent
      FROM chunk WHERE base_id = ? GROUP BY doc_id
    )
    SELECT json_extract(d.payload, '$.sourcePath') AS path,
      json_extract(d.payload, '$.chunkCount') AS declared,
      json_extract(d.payload, '$.incomplete') AS incomplete,
      json_extract(d.payload, '$.embeddingError') IS NOT NULL OR
        json_extract(d.payload, '$.errorCode') IS NOT NULL AS failed,
      coalesce(c.total, 0) AS total, coalesce(c.absent, 0) AS absent
    FROM document AS d LEFT JOIN counts AS c ON c.doc_id = d.id
    WHERE d.base_id = ? AND json_extract(d.payload, '$.sourceType') = 'file'
  `).iterate(baseId, baseId)
  for (const row of rows) {
    if (typeof row.path !== 'string' || !expected.has(row.path)) continue
    if (indexed.has(row.path)) duplicates.add(row.path)
    indexed.set(row.path, row)
  }
} finally {
  db.close()
}
const missing = [...expected].filter(path => !indexed.has(path))
const noChunks = []
const mismatched = []
const unfinished = []
const unembedded = []
for (const [path, row] of indexed) {
  if (!row.total) noChunks.push(path)
  if (row.declared !== row.total) mismatched.push(path)
  if (row.incomplete || row.failed) unfinished.push(path)
  if (row.absent > 0) unembedded.push({ path, absent: row.absent, total: row.total })
}
const report = {
  database,
  baseId,
  files: expected.size,
  indexedFileDocuments: indexed.size,
  missingDocuments: missing.length,
  duplicateSources: duplicates.size,
  documentsWithoutChunks: noChunks.length,
  mismatchedCounts: mismatched.length,
  unfinishedDocuments: unfinished.length,
  chunksWithoutVectors: unembedded.reduce((sum, entry) => sum + entry.absent, 0),
  missingSample: missing.slice(0, 5),
  duplicateSample: [...duplicates].slice(0, 5),
  unchunkedSample: noChunks.slice(0, 5),
  mismatchedSample: mismatched.slice(0, 5),
  unfinishedSample: unfinished.slice(0, 5),
  unembeddedSample: unembedded.slice(0, 5),
}
console.log(JSON.stringify(report, null, 2))
if (!expected.size || missing.length || duplicates.size || noChunks.length ||
    mismatched.length || unfinished.length || unembedded.length) process.exitCode = 1
