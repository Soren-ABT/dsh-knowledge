#!/usr/bin/env node
// node scripts/benchmark-vector-profile.mjs [--compare ../previous-checkout]
// Build from each checkout, index identical rows and time each in a fresh
// process. A comparison fails on any changed row count, rank, or cosine.
// Absolute timings and CPU measurements are informational across machines.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const script = fileURLToPath(import.meta.url)
const project = fileURLToPath(new URL('../', import.meta.url))
const count = 18_000
const topK = 32
const repetitions = 7
const model = 'profile:fixture'
const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)]
const rounded = value => Number(value.toFixed(2))

function generator(dimensions, seed) {
  return () => Array.from({ length: dimensions }, () => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return (seed >>> 8) / 8388608 - 1
  })
}

function populate(db, dimensions) {
  const next = generator(dimensions, 5652)
  for (let start = 0; start < count; start += 200) {
    db.putChunkBatch(Array.from({ length: 200 }, (_, i) => {
      const index = start + i
      return {
        id: 'chunk-7e478694-77b1-1108-9ebb-09aa7ec28145-' + index,
        baseId: 'base', docId: 'manual', index, text: 'Expense policy section ' + index,
        embedding: next(), embeddingModel: model,
      }
    }))
  }
}

async function timedSearch(db, queries, docIds, expected) {
  global.gc()
  const cpu = process.cpuUsage()
  const started = performance.now()
  let last = started, maxSlice = 0, yields = 0, timer
  const heartbeat = () => {
    const now = performance.now()
    maxSlice = Math.max(maxSlice, now - last)
    last = now
    yields++
    timer = setImmediate(heartbeat)
  }
  timer = setImmediate(heartbeat)
  let results
  try {
    results = await db.vectorMany(queries, ['base'], topK, { embeddingModel: model, docIds })
  } finally {
    clearImmediate(timer)
  }
  const ended = performance.now()
  const used = process.cpuUsage(cpu)
  const ranks = results.map(result => {
    assert.equal(result.total, expected)
    assert.equal(result.hits.length, topK)
    return [result.total, result.hits.map(hit => [hit.id, hit.score])]
  })
  return {
    digest: createHash('sha256').update(JSON.stringify(ranks)).digest('hex'),
    elapsedMs: ended - started, maxSliceMs: Math.max(maxSlice, ended - last),
    cpuMs: (used.system + used.user) / 1000, yields,
  }
}

async function measureSearch(db, dimensions, variants, docIds, expected = count) {
  const queries = Array.from({ length: variants }, generator(dimensions, 5653))
  const samples = []
  for (let rep = 0; rep < repetitions; rep++) samples.push(await timedSearch(db, queries, docIds, expected))
  const digest = samples[0].digest
  assert.ok(samples.every(sample => sample.digest === digest), 'non-deterministic vector results')
  const p50 = key => rounded(median(samples.map(sample => sample[key])))
  return {
    variants, digest, elapsedMs: p50('elapsedMs'), maxSliceMs: p50('maxSliceMs'),
    cpuMs: p50('cpuMs'), yields: p50('yields'),
  }
}

function timeReads(operation) {
  const samples = []
  let hydrated = 0
  const TypedArray = Float32Array
  for (let i = 0; i < repetitions; i++) {
    global.gc()
    hydrated = 0
    globalThis.Float32Array = new Proxy(TypedArray, {
      construct(type, args) { hydrated++; return Reflect.construct(type, args) },
    })
    try {
      const start = performance.now()
      operation()
      samples.push(performance.now() - start)
    } finally { globalThis.Float32Array = TypedArray }
  }
  return { elapsedMs: rounded(median(samples)), hydrated }
}

async function profile(modulePath, path, dimensions) {
  const { ChunkDatabase, hashEmbeddingText } = await import(pathToFileURL(modulePath))
  const db = new ChunkDatabase(path)
  try {
    global.gc()
    const peak = process.resourceUsage().maxRSS
    const heap = process.memoryUsage().heapUsed
    const searches = [await measureSearch(db, dimensions, 1), await measureSearch(db, dimensions, 4)]
    global.gc()
    const memory = {
      peakGrowthMiB: rounded((process.resourceUsage().maxRSS - peak) / 1024),
      retainedHeapMiB: rounded((process.memoryUsage().heapUsed - heap) / 1024 ** 2),
    }
    const page = timeReads(() => {
      const rows = db.listChunksByDoc('manual', 50, count - 50, false)
      assert.equal(rows.length, 50)
      assert.equal(rows[0].index, count - 50)
    })
    const ranges = Array.from({ length: 32 }, (_, i) => ({ docId: 'manual', fromIdx: i * 500, toIdx: i * 500 + 2 }))
    const context = timeReads(() => {
      const rows = db.listChunksByIndexRanges(ranges, false)
      assert.equal(rows.length, 96)
      assert.equal(rows[95].index, 15502)
    })
    const selectedRows = 64
    const next = generator(dimensions, 10468)
    db.putChunkBatch(Array.from({ length: selectedRows }, (_, index) => ({
      id: 'selected' + index, docId: 'part', baseId: 'base', text: 'part ' + index, index,
      embedding: next(), embeddingModel: model,
    })))
    const selected = await measureSearch(db, dimensions, 1, ['part'], selectedRows)
    const text = 'Repeated header'
    const embedding = generator(dimensions, 1209)()
    db.putChunkBatch(Array.from({ length: 2048 }, (_, index) => ({
      id: 'duplicate' + index, docId: 'duplicates', baseId: 'base', text, index, embedding, embeddingModel: model,
    })))
    const hash = hashEmbeddingText(text)
    const reuse = timeReads(() => {
      const vector = db.listEmbeddingVectorsByHashes([hash], model).get(hash)
      assert.equal(vector.length, dimensions)
      assert.equal(vector[0], Math.fround(embedding[0]))
    })
    console.log(JSON.stringify({ dimensions, searches, memory, selectedRows, selected, page, context, reuse }))
  } finally { db.close() }
}

async function main() {
  const { build } = await import('esbuild')
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-vector-profile-'))
  const compare = process.argv.indexOf('--compare')
  const targets = []
  if (compare >= 0) targets.push(['before', resolve(process.argv[compare + 1])])
  targets.push(['current', project])
  const report = { count, topK, repetitions, node: process.version, platform: process.platform }
  try {
    for (const [label, root] of targets) {
      const output = join(dir, label + '.mjs')
      await build({ entryPoints: [join(root, 'src/knowledge/chunkdb.ts')], bundle: true, platform: 'node', format: 'esm', outfile: output })
      const { ChunkDatabase } = await import(pathToFileURL(output))
      report[label] = []
      for (const dimensions of [512, 1024]) {
        const path = join(dir, label + dimensions + '.sqlite')
        const db = new ChunkDatabase(path)
        try { populate(db, dimensions) } finally { db.close() }
        const child = spawnSync(process.execPath, ['--expose-gc', script, '--profile', output, path, String(dimensions)], { encoding: 'utf8' })
        if (child.error) throw child.error
        assert.equal(child.status, 0, child.stderr)
        const data = JSON.parse(child.stdout)
        if (label === 'current') {
          assert.equal(data.page.hydrated, 0)
          assert.equal(data.context.hydrated, 0)
          assert.equal(data.reuse.hydrated, 1)
          if (report.before) {
            const before = report.before.find(row => row.dimensions === dimensions)
            assert.deepEqual(data.searches.map(q => q.digest), before.searches.map(q => q.digest))
            assert.equal(data.selected.digest, before.selected.digest)
          }
        }
        report[label].push(data)
      }
    }
    console.log(JSON.stringify(report, null, 2))
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 5 }) }
}

if (process.argv[2] === '--profile') await profile(process.argv[3], process.argv[4], Number(process.argv[5]))
else await main()
