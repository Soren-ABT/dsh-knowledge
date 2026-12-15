#!/usr/bin/env node
// node scripts/benchmark-vector-scale.mjs [--rows 1000000] [--dimensions 128] [--queries 36] [--keep] [--exact-only | --check] [--compare ../beta]
// To exceed the shortlist with very similar vectors, use --rows 100000 --duplicate-groups 1.
// Each phase runs in its own process. Results include SQLite reads and top-K
// hydration. OS page caches are not evicted. Use --keep to retain the temporary
// fixture and exact labels for independent experiments, e.g. native ANN indexes.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFile, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const script = fileURLToPath(import.meta.url)
const topK = 10
const model = 'benchmark:scale'
const types = ['cluster', 'diffuse', 'nearDuplicate']
const round = x => Number(x.toFixed(3))
const mib = bytes => round(bytes / 1024 ** 2)
const mean = values => values.reduce((a, b) => a + b, 0) / values.length
function percentile(values, p) {
  return round([...values].sort((a, b) => a - b)[Math.ceil(values.length * p) - 1])
}

function fixture({ dimensions, duplicateGroups }) {
  // Distinct PRNG streams for corpus and queries. Every 20 inserted rows
  // contain 15 clustered vectors, 4 isotropic draws and one near-duplicate.
  function stream(seed) {
    return () => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return (seed >>> 8) / 16777216
    }
  }
  const corpus = stream(7061), heldOut = stream(43907)
  function vector(random, center, noise = 1) {
    const values = new Float32Array(dimensions)
    let norm = 0
    for (let j = 0; j < dimensions; j++) {
      const v = (center?.[j] ?? 0) + noise * (random() * 2 - 1)
      values[j] = v
      norm += v * v
    }
    norm = Math.sqrt(norm)
    for (let j = 0; j < dimensions; j++) values[j] /= norm
    return values
  }
  function centers(n) {
    return Array.from({ length: n }, () => Float32Array.from({ length: dimensions }, () => corpus() * 2 - 1))
  }
  const topics = centers(1024), copies = centers(duplicateGroups)
  function draw(type, random) {
    if (type === 'cluster') return vector(random, topics[Math.floor(random() * topics.length)], 0.55)
    if (type === 'nearDuplicate') return vector(random, copies[Math.floor(random() * copies.length)], 0.004)
    return vector(random)
  }
  return {
    row(index) {
      const type = index % 20 < 15 ? 'cluster' : index % 20 < 19 ? 'diffuse' : 'nearDuplicate'
      return {
        id: 'chunk-' + index, docId: 'doc-' + Math.floor(index / 100), baseId: 'base',
        index: index % 100, text: 'Example passage ' + index, embedding: draw(type, corpus), embeddingModel: model,
      }
    },
    query(index) {
      const type = types[index % types.length]
      return { type, vector: Array.from(draw(type, heldOut)) }
    },
  }
}

function populate(db, config) {
  const { row } = fixture(config)
  for (let start = 0; start < config.rows; start += 500) {
    db.putChunkBatch(Array.from({ length: Math.min(500, config.rows - start) }, (_, i) => row(start + i)))
  }
  assert.equal(db.size, config.rows)
}

function validate(result, query, expected) {
  assert.equal(result.total, expected)
  assert.equal(result.hits.length, topK)
  assert.equal(new Set(result.hits.map(hit => hit.id)).size, topK)
  let previous = Infinity
  for (const hit of result.hits) {
    assert.equal(hit.baseId, 'base')
    assert.equal(hit.embeddingModel, model)
    assert.equal(hit.embedding.length, query.length)
    let dot = 0, a = 0, b = 0
    for (let j = 0; j < query.length; j++) {
      dot += query[j] * hit.embedding[j]
      a += query[j] * query[j]
      b += hit.embedding[j] * hit.embedding[j]
    }
    const cosine = Math.max(0, Math.min(1, dot / (Math.sqrt(a) * Math.sqrt(b))))
    assert.ok(Math.abs(hit.score - cosine) < 1e-12, 'winner not rescored with exact cosine')
    assert.ok(hit.score <= previous)
    previous = hit.score
  }
}

async function measure(db, config, vectorMode) {
  const { query } = fixture(config)
  const samples = []
  // Measure the first call separately. Warm samples use new queries.
  for (let i = 0; i <= config.queries; i++) {
    const { type, vector } = query(i)
    let maxSlice = 0, last, timer
    const heartbeat = () => {
      const now = performance.now()
      maxSlice = Math.max(maxSlice, now - last)
      last = now
      timer = setImmediate(heartbeat)
    }
    timer = setImmediate(heartbeat)
    const start = last = performance.now()
    let result
    try {
      // The beta API had no model filter. Use one model and identical
      // unfiltered exact calls on both checkouts in a release comparison.
      const filter = config.compare
        ? vectorMode === 'exact' ? undefined : { vectorMode }
        : { embeddingModel: model, vectorMode }
      result = await db.vector(vector, ['base'], topK, filter)
    } finally { clearImmediate(timer) }
    const end = performance.now()
    validate(result, vector, config.rows)
    const mode = result.vectorMode ?? 'exact'
    assert.ok(mode === vectorMode || (vectorMode === 'int8' && mode === 'exact'))
    if (mode === 'int8') assert.ok(result.reranked >= topK)
    samples.push({
      type, mode, elapsedMs: end - start, maxSliceMs: Math.max(maxSlice, end - last),
      reranked: result.reranked, ids: result.hits.map(hit => hit.id),
    })
  }
  const [first, ...warm] = samples
  const times = warm.map(sample => sample.elapsedMs)
  const slices = warm.map(sample => sample.maxSliceMs)
  const accelerated = warm.filter(sample => sample.mode === 'int8')
  if (vectorMode === 'int8') assert.ok(accelerated.length, 'all int8 requests fell back')
  return {
    samples: warm, firstMs: round(first.elapsedMs), firstMode: first.mode, p50Ms: percentile(times, 0.5),
    p95Ms: percentile(times, 0.95), sequentialQps: round(1000 / mean(times)),
    p95MaxSliceMs: percentile(slices, 0.95), maxSliceMs: round(Math.max(...slices)),
    exactFallbacks: vectorMode === 'int8' ? warm.length - accelerated.length : undefined,
    rerankedMean: accelerated.length ? round(mean(accelerated.map(sample => sample.reranked))) : undefined,
  }
}

async function mutate(db, config) {
  const id = 'probe'
  const { vector } = fixture(config).query(1)
  const write = embedding => db.putChunkBatch([{
    id, docId: id, baseId: 'base', index: 0, text: id, embedding, embeddingModel: model,
  }])
  const changes = []
  for (const op of ['insert', 'replace', 'delete', 'reuse', 'cleanup']) {
    const present = op === 'insert' || op === 'reuse'
    const size = config.rows + Number(present || op === 'replace')
    const check = async () => {
      const result = await db.vector(vector, ['base'], topK, { embeddingModel: model, vectorMode: 'int8' })
      validate(result, vector, size)
      assert.equal(result.hits.findIndex(hit => hit.id === id), present ? 0 : -1)
      return result.vectorMode
    }
    const apply = async () => {
      if (present) write(vector)
      else if (op === 'replace') write(vector.map(x => -x))
      else await db.deleteChunks(id, 'base')
    }
    await apply()
    const started = performance.now()
    const immediateMode = await check()
    const immediateMs = round(performance.now() - started)
    await db.prepareVectorIndex()
    assert.equal(await check(), 'int8')
    changes.push({ op, immediateMode, immediateMs })
  }
  // Isolate incremental maintenance timing from any background work started
  // by reads. Change one row in place and restore the original on disk.
  const original = db.getChunk('chunk-0')
  db.putChunkBatch([{ ...original, embedding: vector }])
  const start = performance.now()
  await db.prepareVectorIndex()
  const updateMs = round(performance.now() - start)
  const { hits } = await db.vector(vector, ['base'], topK, { embeddingModel: model, vectorMode: 'int8' })
  assert.equal(hits[0].id, original.id)
  db.putChunkBatch([original])
  await db.prepareVectorIndex()
  const selected = { embeddingModel: model, docIds: [original.docId] }
  const reference = await db.vector(vector, ['base'], topK, selected)
  const filtered = await db.vector(vector, ['base'], topK, { ...selected, vectorMode: 'int8' })
  assert.equal(filtered.total, 100)
  assert.deepEqual(filtered.hits, reference.hits)
  return { changes, updateMs, filteredMode: filtered.vectorMode ?? 'exact' }
}

async function phase(name, dir, config) {
  const baseline = name === 'baseline' || name === 'baselineSetup'
  const { ChunkDatabase } = await import(pathToFileURL(join(dir, baseline ? 'baseline.mjs' : 'chunkdb.mjs')))
  const database = join(dir, baseline ? 'baseline.sqlite' : 'scale.sqlite')
  const db = new ChunkDatabase(database)
  global.gc()
  const peak = process.resourceUsage().maxRSS
  const memory = process.memoryUsage()
  const cpu = process.cpuUsage()
  const start = performance.now()
  let results = {}
  try {
    if (name === 'populate') populate(db, config)
    else if (name === 'build') await db.prepareVectorIndex()
    else if (name === 'mutate') results = await mutate(db, config)
    else if (name !== 'baselineSetup') results = await measure(db, config, baseline ? 'exact' : name)
  } finally { db.close() }
  const totalMs = round(performance.now() - start)
  const used = process.cpuUsage(cpu)
  global.gc()
  const after = process.memoryUsage()
  const maxRSS = process.resourceUsage().maxRSS
  console.log(JSON.stringify({
    ...results, totalMs, cpuMs: round((used.system + used.user) / 1000),
    databaseMiB: mib((await stat(database)).size),
    peakRssMiB: mib(maxRSS * 1024), peakGrowthMiB: mib((maxRSS - peak) * 1024),
    heapDeltaMiB: mib(after.heapUsed - memory.heapUsed),
  }))
}

function compare(exact, approximate, check) {
  assert.equal(approximate.length, exact.length)
  const scores = exact.map(({ ids, type }, i) => {
    const other = approximate[i]
    assert.equal(other.type, type)
    if (check) assert.deepEqual(other.ids, ids, `top-${topK} order differs for ${type} query ${i}`)
    return {
      type, recall: ids.filter(id => other.ids.includes(id)).length / topK,
      mode: other.mode,
      first: Number(ids[0] === other.ids[0]),
    }
  })
  return Object.fromEntries(['all', ...types].map(type => {
    const rows = scores.filter(s => type === 'all' || s.type === type)
    return [type, {
      queries: rows.length, exactFallbacks: rows.filter(s => s.mode === 'exact').length,
      recallAt10: round(mean(rows.map(s => s.recall))),
      top1Agreement: round(mean(rows.map(s => s.first))),
    }]
  }))
}

async function main() {
  const { values } = parseArgs({ options: {
    rows: { type: 'string', default: '1000000' }, dimensions: { type: 'string', default: '128' },
    queries: { type: 'string', default: '36' }, keep: { type: 'boolean' }, 'exact-only': { type: 'boolean' },
    'duplicate-groups': { type: 'string', default: '128' },
    check: { type: 'boolean' }, compare: { type: 'string' },
  } })
  assert.ok(!values.check || !values['exact-only'], '--check requires both vector modes')
  const rows = Number(values.rows), dimensions = Number(values.dimensions), queries = Number(values.queries)
  const duplicateGroups = Number(values['duplicate-groups'])
  assert.ok(Number.isSafeInteger(duplicateGroups) && duplicateGroups >= 1 && duplicateGroups <= 1024)
  assert.ok(Number.isSafeInteger(rows) && rows >= 10000)
  assert.ok(Number.isSafeInteger(dimensions) && dimensions >= 16)
  assert.ok(Number.isSafeInteger(queries) && queries >= 3 && queries % types.length === 0)
  const config = { rows, dimensions, queries, duplicateGroups, topK, node: process.version, platform: process.platform }
  if (values.compare) config.compare = true
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-scale-'))
  try {
    const { build } = await import('esbuild')
    await build({
      entryPoints: [fileURLToPath(new URL('../src/knowledge/chunkdb.ts', import.meta.url))],
      bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'chunkdb.mjs'),
    })
    if (values.compare) {
      await build({
        entryPoints: [resolve(values.compare, 'src/knowledge/chunkdb.ts')],
        bundle: true, platform: 'node', format: 'esm', outfile: join(dir, 'baseline.mjs'),
      })
    }
    const report = { config }
    const { query } = fixture(config)
    if (values.keep) {
      report.fixture = dir
      console.error('Fixture:', dir)
      await writeFile(join(dir, 'queries.json'), JSON.stringify(Array.from({ length: queries + 1 }, (_, i) => query(i))))
    }
    const phases = values['exact-only'] ? ['populate', 'exact'] : ['populate', 'exact', 'build', 'int8', 'mutate']
    if (values.compare) phases.splice(1, 0, 'baselineSetup', 'baseline')
    for (const name of phases) {
      console.error('Running', name)
      if (name === 'baselineSetup') {
        await copyFile(join(dir, 'scale.sqlite'), join(dir, 'baseline.sqlite'))
      }
      const child = spawnSync(process.execPath, [
        ...(values.compare ? ['--max-old-space-size=256'] : []),
        '--expose-gc', script, '--phase', name, dir, JSON.stringify(config),
      ], { encoding: 'utf8' })
      if (child.error) throw child.error
      assert.equal(child.status, 0, child.stderr)
      report[name] = JSON.parse(child.stdout)
      if (values.keep) await writeFile(join(dir, name + '.json'), child.stdout)
    }
    if (report.int8) {
      report.recall = compare(report.exact.samples, report.int8.samples, values.check)
      report.indexMiB = round(report.build.databaseMiB - report.exact.databaseMiB)
      report.speedupP50 = round(report.exact.p50Ms / report.int8.p50Ms)
      delete report.int8.samples
    }
    if (report.baseline) {
      compare(report.baseline.samples, report.exact.samples, true)
      report.exactSpeedupOverBaseline = round(report.baseline.p50Ms / report.exact.p50Ms)
      if (report.int8) report.int8SpeedupOverBaseline = round(report.baseline.p50Ms / report.int8.p50Ms)
      delete report.baseline.samples
    }
    delete report.exact.samples
    console.log(JSON.stringify(report, null, 2))
  } finally {
    if (!values.keep) await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (process.argv[2] === '--phase') await phase(process.argv[3], process.argv[4], JSON.parse(process.argv[5]))
else await main()
