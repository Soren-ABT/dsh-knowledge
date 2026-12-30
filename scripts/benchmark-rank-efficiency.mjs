#!/usr/bin/env node
// Source checkout, no model or network needed. Run from the project root:
// node --expose-gc scripts/benchmark-rank-efficiency.mjs [--compare ../previous]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { build } from 'esbuild'

const { values } = parseArgs({ options: { compare: { type: 'string' } } })
const round = value => Number(value.toFixed(3))
let seed = 9527
function vector(width) {
  const values = Array.from({ length: width }, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed / 0x100000000 * 2 - 1
  })
  const norm = Math.hypot(...values)
  return values.map(value => value / norm)
}

// Compile both source trees against the same dependencies. Keep temporary
// output beside this checkout's node_modules so peer imports resolve equally.
async function load(checkout, outfile) {
  await build({
    stdin: {
      contents: [
        "export { maximalMarginalRelevance } from './retrieval.ts'",
        "export { MemoryStore } from './memory-store.ts'",
        "export { Config, resolveConfig } from './config.ts'",
        "export { ChunkDatabase } from './chunkdb.ts'",
        "export { KnowledgeSearch } from './search.ts'",
      ].join('\n'),
      resolveDir: resolve(checkout, 'src/knowledge'), loader: 'ts',
    },
    outfile, bundle: true, platform: 'node', target: 'node22', format: 'esm', packages: 'external',
  })
  return import(pathToFileURL(outfile).href)
}

// Alternate order to reduce sensitivity to warm-up and clock drift. Verify
// each entire result outside the timed section, including the unselected tail.
async function measure(methods, rounds = 17) {
  const versions = Object.keys(methods)
  const samples = Object.fromEntries(versions.map(version => [version, []]))
  let digest
  for (let i = -3; i < rounds; i++) {
    for (const version of i % 2 ? versions : [...versions].reverse()) {
      global.gc?.()
      const start = performance.now()
      const result = await methods[version]()
      const elapsed = performance.now() - start
      const hash = createHash('sha256').update(JSON.stringify(result)).digest('hex')
      digest ??= hash
      assert.equal(hash, digest, version + ' result differs')
      if (i >= 0) samples[version].push(elapsed)
    }
  }
  const p50Ms = Object.fromEntries(versions.map(version => [
    version, round(samples[version].sort((a, b) => a - b)[Math.floor(rounds / 2)]),
  ]))
  return { rounds, p50Ms, digest }
}

// Use SQLite for ranking and an in-memory store for reading neighbours.
// All variants hit the same anchors so both implementations should produce
// identical evidence for the primary query. No remote provider is configured.
async function multiQuery({ KnowledgeSearch, MemoryStore, ChunkDatabase, Config, resolveConfig }, close) {
  const store = new MemoryStore()
  const db = new ChunkDatabase(':memory:')
  close.push(() => db.close())
  Object.assign(store, { retrievalLane: db })
  await store.putBase({ id: 'b', name: 'base', description: '', createdAt: 1, updatedAt: 1 })
  const rows = []
  for (let id = 0; id < 60; id++) {
    const docId = String(id)
    const paragraphs = ['相关内容。'.repeat(200), '资料说明。'.repeat(280) + ' alpha beta gamma delta ' + id, '相关内容。'.repeat(200)]
    await store.putDocument({
      id: docId, baseId: 'b', title: 'doc' + id, sourceType: 'text', chunkCount: 3,
      charCount: paragraphs.join('').length, createdAt: 1, updatedAt: 1,
    })
    paragraphs.forEach((text, index) => rows.push({ id: docId + '-' + index, docId, baseId: 'b', index, text }))
  }
  await store.putChunkBatch(rows)
  db.putChunkBatch(rows)
  const config = resolveConfig(Config({}), { embeddingProvider: 'none', siblingChunks: 1 })
  const engine = new KnowledgeSearch(() => store, () => config, message => { throw new Error(message) })
  return async groupByDocument => {
    const result = await engine.search({
      query: 'alpha', queries: ['beta', 'gamma', 'delta'], mode: 'lexical', topK: 6, groupByDocument,
    })
    assert.equal(result.hits.length, 6)
    return result.hits
  }
}

const dir = await mkdtemp(resolve('.rank-efficiency-'))
const close = []
try {
  const versions = {}
  if (values.compare) versions.before = await load(values.compare, join(dir, 'before.mjs'))
  versions.current = await load('.', join(dir, 'current.mjs'))
  const mmr = [], variants = []
  for (const [n, k, d] of [[24, 18, 768], [200, 60, 384], [200, 150, 768]]) {
    const hits = Array.from({ length: n }, (_, i) => ({ id: String(i), score: 1 - i / n }))
    const byId = new Map(hits.map(({ id }) => [id, { embedding: vector(d) }]))
    const query = vector(d)
    const methods = {}
    for (const [name, impl] of Object.entries(versions)) {
      methods[name] = () => impl.maximalMarginalRelevance(hits, byId, query, 0.5, k)
    }
    mmr.push({ n, k, d, ...await measure(methods, k === 150 ? 7 : 17) })
  }
  const engines = {}
  for (const [name, impl] of Object.entries(versions)) engines[name] = await multiQuery(impl, close)
  for (const groupByDocument of [false, true]) {
    const methods = {}
    for (const [name, search] of Object.entries(engines)) methods[name] = () => search(groupByDocument)
    variants.push({ groupByDocument, ...await measure(methods) })
  }
  console.log(JSON.stringify({ node: process.version, platform: process.platform, gc: !!global.gc, mmr, variants }, null, 2))
} finally {
  for (const dispose of close) dispose()
  await rm(dir, { recursive: true, force: true })
}
