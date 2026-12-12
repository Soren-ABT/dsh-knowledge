#!/usr/bin/env node
// Verify a fixed source tree against the published rows of one base. Do not
// print document bodies, vectors or credentials. Inspect a snapshot read-only.
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, realpath } from 'node:fs/promises'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const [directory, baseId, explicitDatabase, width = '1024', encoder = process.env.DSH_KNOWLEDGE_EXPECTED_ENCODER] = process.argv.slice(2)
const dimensions = Number(width)
if (!Number.isSafeInteger(dimensions) || dimensions <= 0) throw new Error('Invalid vector width')
const home = process.env.DSH_HOME?.trim()
if (!directory || !baseId || (!explicitDatabase && !home) || !encoder?.trim()) {
  console.error('usage: node scripts/verify-corpus.mjs <directory> <baseId> <database> <width> <expected-encoder>')
  console.error('With DSH_HOME and DSH_KNOWLEDGE_EXPECTED_ENCODER set, omit the last three arguments to use the default database and width 1024.')
  process.exit(2)
}
const database = resolve(explicitDatabase || join(home, 'storages', 'knowledge-chunks.sqlite'))

// Match import path identity while preserving original spellings in reports.
function sourceKey(path) {
  const normalized = resolve(path).split(sep).join('/')
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized
}

async function walk(path, out) {
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name)
    if (entry.isDirectory()) await walk(child, out)
    else if (entry.isFile()) {
      const hash = createHash('sha256')
      for await (const part of createReadStream(child)) hash.update(part)
      const key = sourceKey(child)
      if (out.has(key)) throw new Error(`Duplicate source identity: ${child}`)
      out.set(key, { path: child, hash: hash.digest('hex') })
    }
  }
  return out
}

const root = await realpath(directory)
const expected = await walk(root, new Map())
const stale = new Set()
const unexpected = new Set()
let malformed = 0
const db = new DatabaseSync(database, { readOnly: true })
const indexed = new Map()
let wrongEncoder = 0
const checked = new Set()
const duplicates = new Set()
try {
  // A single snapshot avoids one query per file and catches a stale positive
  // chunkCount even when the document has lost every actual chunk.
  db.exec('BEGIN')
  const rows = db.prepare(`
    WITH counts AS (
      SELECT doc_id, count(*) AS total,
        sum(CASE WHEN embedding IS NULL OR length(embedding) = 0 THEN 1 ELSE 0 END) AS absent
      FROM chunk WHERE base_id = ? GROUP BY doc_id
    )
    SELECT d.id, json_extract(d.payload, '$.sourcePath') AS path,
      json_extract(d.payload, '$.sourceHash') AS hash,
      json_extract(d.payload, '$.processing.completeness') AS coverage,
      json_extract(d.payload, '$.chunkCount') AS declared,
      json_extract(d.payload, '$.incomplete') OR json_extract(d.payload, '$.sharePointWithheld') AS incomplete,
      json_extract(d.payload, '$.embeddingError') IS NOT NULL OR
        json_extract(d.payload, '$.errorCode') IS NOT NULL AS failed,
      coalesce(c.total, 0) AS total, coalesce(c.absent, 0) AS absent
    FROM document AS d LEFT JOIN counts AS c ON c.doc_id = d.id
    WHERE d.base_id = ? AND json_extract(d.payload, '$.sourceType') = 'file'
  `).iterate(baseId, baseId)
  for (const row of rows) {
    if (typeof row.path !== 'string') continue
    const rel = relative(root, row.path)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep)) continue
    const key = sourceKey(row.path)
    if (!expected.has(key)) { unexpected.add(row.path); continue }
    if (expected.get(key).hash !== row.hash) stale.add(row.path)
    if (indexed.has(key)) duplicates.add(expected.get(key).path)
    indexed.set(key, row)
    checked.add(row.id)
  }
  // Scanning vectors by document ID avoids reparsing a large raw body for
  // every chunk. Walk the embeddings once and discard each row immediately.
  const vectors = db.prepare('SELECT doc_id, embedding, embedding_model FROM chunk WHERE base_id = ? AND embedding IS NOT NULL')
  for (const { doc_id, embedding, embedding_model } of vectors.iterate(baseId)) {
    if (!checked.has(doc_id)) continue
    if (embedding_model !== encoder) wrongEncoder++
    if (!(embedding instanceof Uint8Array) || embedding.byteLength !== dimensions * 4) { malformed++; continue }
    const data = new DataView(embedding.buffer, embedding.byteOffset, embedding.byteLength)
    let square = 0
    for (let offset = 0; offset < data.byteLength; offset += 4) square += data.getFloat32(offset, true) ** 2
    if (!Number.isFinite(square) || Math.abs(Math.sqrt(square) - 1) >= 0.002) malformed++
  }
  db.exec('COMMIT')
} finally {
  db.close()
}
const missing = [...expected].filter(([key]) => !indexed.has(key)).map(([, file]) => file.path)
const noChunks = []
const mismatched = []
const partial = []
let unknownCoverage = 0
const unfinished = []
const unembedded = []
for (const row of indexed.values()) {
  const path = row.path
  if (!row.total) noChunks.push(path)
  if (row.declared !== row.total) mismatched.push(path)
  if (row.coverage === 'partial') partial.push(path)
  else if (row.coverage !== 'complete') unknownCoverage++
  if (row.incomplete || row.failed) unfinished.push(path)
  if (row.absent > 0) unembedded.push({ path, absent: row.absent, total: row.total })
}
const report = {
  database,
  baseId,
  files: expected.size,
  staleSources: stale.size,
  unexpectedSources: unexpected.size,
  malformedVectors: malformed, wrongEncoder,
  dimensions,
  staleSample: [...stale].slice(0, 5),
  unexpectedSample: [...unexpected].slice(0, 5),
  indexedFileDocuments: indexed.size,
  missingDocuments: missing.length,
  duplicateSources: duplicates.size,
  documentsWithoutChunks: noChunks.length,
  mismatchedCounts: mismatched.length,
  partialDocuments: partial.length, unknownCoverage,
  partialSample: partial.slice(0, 5),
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
if (!expected.size || stale.size || unexpected.size || wrongEncoder || malformed || missing.length || duplicates.size || noChunks.length ||
    mismatched.length || partial.length || unfinished.length || unembedded.length) process.exitCode = 1
