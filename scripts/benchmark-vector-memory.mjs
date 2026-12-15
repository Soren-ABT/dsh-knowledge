#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const dimensions = 32
const topK = 8
const mib = 1024 * 1024
const sizes = [10_000, 100_000]
const file = fileURLToPath(import.meta.url)

async function measure(modulePath, database, size) {
  const { ChunkDatabase } = await import(pathToFileURL(modulePath))
  const db = new ChunkDatabase(database)
  const queries = [1, 3, 5, 7].map(seed => Array.from({ length: dimensions }, (_, i) => (i * seed + 1) % 13))
  const prepare = DatabaseSync.prototype.prepare
  let hydrated = 0
  try {
    global.gc()
    const initial = process.memoryUsage()
    const peakBefore = process.resourceUsage().maxRSS
    // Count BLOBs crossing the SQLite boundary on full candidate fetches,
    // independent of which JS array conversion the decoder uses.
    DatabaseSync.prototype.prepare = function(sql) {
      const stmt = prepare.call(this, sql)
      if (/\btext\b/i.test(sql)) {
        const iterate = stmt.iterate
        stmt.iterate = function* (...args) {
          for (const row of iterate.apply(this, args)) {
            if (row.embedding instanceof Uint8Array) hydrated++
            yield row
          }
        }
      }
      return stmt
    }
    const started = performance.now()
    const results = await db.vectorMany(queries, ['base'], topK)
    const elapsedMs = Math.round(performance.now() - started)
    DatabaseSync.prototype.prepare = prepare
    for (const result of results) {
      assert.equal(result.total, size)
      assert.equal(result.hits.length, topK)
    }
    const winners = new Set(results.flatMap(result => result.hits.map(hit => hit.id)))
    assert.equal(hydrated, winners.size, 'only union of top-K rows may be hydrated')
    global.gc()
    const retainedMiB = (process.memoryUsage().heapUsed - initial.heapUsed) / mib
    const peakGrowthMiB = (process.resourceUsage().maxRSS - peakBefore) / 1024
    console.log(JSON.stringify({ size, dimensions, queries: queries.length, topK, hydrated, elapsedMs,
      peakGrowthMiB: +peakGrowthMiB.toFixed(2), retainedMiB: +retainedMiB.toFixed(2) }))
    assert.ok(peakGrowthMiB < 128, 'vector query exceeded its 128 MiB incremental RSS budget')
    assert.ok(retainedMiB < 24, 'vector query retained more than 24 MiB of JS heap')
  } finally { DatabaseSync.prototype.prepare = prepare; db.close() }
}

async function main() {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-vector-budget-'))
  try {
    const modulePath = join(dir, 'chunkdb.mjs')
    const { build } = await import('esbuild')
    await build({ entryPoints: [fileURLToPath(new URL('../src/knowledge/chunkdb.ts', import.meta.url))],
      bundle: true, platform: 'node', format: 'esm', outfile: modulePath })
    const { ChunkDatabase } = await import(pathToFileURL(modulePath))
    for (const size of sizes) {
      const database = join(dir, size + '.sqlite')
      const db = new ChunkDatabase(database)
      try {
        for (let start = 0; start < size; start += 250) {
          db.putChunkBatch(Array.from({ length: 250 }, (_, i) => {
            const index = start + i
            return { id: 'c' + index, docId: 'document', baseId: 'base', index, text: 'Expense policy section ' + index,
              embedding: Array.from({ length: dimensions }, (_, j) => ((index + 17) * (j + 3)) % 71) }
          }))
        }
      } finally { db.close() }
      const child = spawnSync(process.execPath, ['--expose-gc', file, '--measure', modulePath, database, String(size)], { stdio: 'inherit' })
      if (child.error) throw child.error
      assert.equal(child.status, 0, 'isolated vector benchmark failed')
    }
  } finally { await rm(dir, { recursive: true, force: true }) }
}

if (process.argv[2] === '--measure') await measure(process.argv[3], process.argv[4], Number(process.argv[5]))
else await main()
