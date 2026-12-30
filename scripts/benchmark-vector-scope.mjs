#!/usr/bin/env node
// First run benchmark-vector-scale.mjs --rows 100000 --queries 15 --check --keep.
// node scripts/benchmark-vector-scope.mjs <fixture-dir> [--compare ../baseline]
// Each implementation gets a fresh process and a private copy of the same
// closed fixture. Never mutate the supplied corpus or share a write connection.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const script = fileURLToPath(import.meta.url)
const model = 'benchmark:scale'
const round = value => Number(value.toFixed(3))

async function measure(db, queries, expected, filter, mixed = false) {
  const hash = createHash('sha256')
  const times = []
  let indexed = 0
  for (const { vector } of queries) {
    const input = mixed ? [vector, vector.slice(0, -1)] : [vector]
    const start = performance.now()
    const results = await db.vectorMany(input, ['base'], 10, {
      ...filter, embeddingModel: model, includeEmbeddings: false,
    })
    times.push(performance.now() - start)
    assert.equal(results.length, input.length)
    if (results[0].vectorMode === 'int8') indexed++
    for (const result of results) {
      assert.equal(result.total, expected)
      assert.equal(result.hits.length, 10)
      assert.ok(result.hits.every(hit => !filter.excludeDocIds?.includes(hit.docId)))
      hash.update(JSON.stringify([result.total, result.hits.map(hit => [hit.id, hit.score])]))
    }
  }
  const firstMs = round(times.shift())
  times.sort((a, b) => a - b)
  const percentile = p => round(times[Math.ceil(times.length * p) - 1])
  return { firstMs, p50Ms: percentile(0.5), p95Ms: percentile(0.95), indexed, digest: hash.digest('hex') }
}

async function profile(fixture, bundle, path) {
  const { ChunkDatabase } = await import(pathToFileURL(bundle))
  const queries = JSON.parse(await readFile(join(fixture, 'queries.json'), 'utf8'))
  assert.ok(queries.length > 1)
  const db = new ChunkDatabase(path)
  try {
    const rows = db.size
    assert.ok(rows >= 10000 && rows % 100 === 0, 'Use complete 100-chunk documents')
    const one = { excludeDocIds: ['doc-1'] }
    const ten = { excludeDocIds: Array.from({ length: 10 }, (_, i) => 'doc-' + 9 * i) }
    const broad = { excludeDocIds: Array.from({ length: 85 }, (_, i) => 'doc-' + i) }
    const report = { rows, dimensions: queries[0].vector.length, warmQueries: queries.length - 1 }
    report.one = await measure(db, queries, rows - 100, one)
    report.oneIndexed = await measure(db, queries, rows - 100, { ...one, vectorMode: 'int8' })
    assert.equal(report.one.digest, report.oneIndexed.digest)
    report.tenIndexed = await measure(db, queries, rows - 1000, { ...ten, vectorMode: 'int8' })
    report.broad = await measure(db, queries, rows - 8500, { ...broad, vectorMode: 'int8' })
    // Store a second, distinct width, keeping the original model tag.
    const writer = new DatabaseSync(path)
    try {
      writer.exec('UPDATE chunk SET embedding = substr(embedding, 1, length(embedding) - 4) WHERE fts_rowid % 4 = 0 AND fts_rowid <= 4096')
    } finally { writer.close() }
    report.mixed = await measure(db, queries, rows, {}, true)
    report.peakRssMiB = round(process.resourceUsage().maxRSS / 1024)
    console.log(JSON.stringify(report))
  } finally { db.close() }
}

async function main() {
  const { values, positionals } = parseArgs({ allowPositionals: true, options: { compare: { type: 'string' } } })
  assert.equal(positionals.length, 1, 'Pass the directory printed by benchmark-vector-scale.mjs --check --keep')
  const fixture = resolve(positionals[0])
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-vector-scope-'))
  const { build } = await import('esbuild')
  try {
    const report = { node: process.version, platform: process.platform }
    const run = async (label, root) => {
      const outfile = join(dir, label + '.mjs')
      const path = join(dir, label + '.sqlite')
      await build({ entryPoints: [join(root, 'src/knowledge/chunkdb.ts')], bundle: true, platform: 'node', format: 'esm', outfile })
      await copyFile(join(fixture, 'scale.sqlite'), path)
      const child = spawnSync(process.execPath, [script, '--profile', fixture, outfile, path], { encoding: 'utf8' })
      if (child.error) throw child.error
      assert.equal(child.status, 0, child.stderr)
      return JSON.parse(child.stdout)
    }
    if (values.compare) report.before = await run('before', resolve(values.compare))
    report.current = await run('current', fileURLToPath(new URL('../', import.meta.url)))
    assert.ok(report.current.oneIndexed.indexed > 0, 'Use an indexed fixture with non-degenerate queries')
    assert.equal(report.current.broad.indexed, 0)
    if (report.before) {
      for (const name of ['one', 'oneIndexed', 'tenIndexed', 'broad', 'mixed']) {
        assert.equal(report.current[name].digest, report.before[name].digest, 'Changed ranks, scores or counts for ' + name)
      }
    }
    console.log(JSON.stringify(report, null, 2))
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (process.argv[2] === '--profile') await profile(...process.argv.slice(3))
else await main()
