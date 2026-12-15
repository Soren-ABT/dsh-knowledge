#!/usr/bin/env node
// Public Chinese retrieval benchmarks. Run against a disposable file-backed
// database. Verify files before parsing and keep hyparquet out of the plugin.
import { runRanking } from './benchmark-ranking.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'

const sets = {
  EcomRetrieval: {
    size: 100902, queries: 1000,
    files: [
      ['corpus', 'ad50bc86e74f45ac57ad5b2f475e564a6baef4b286d0af803ac673e26ba0e059'],
      ['queries', 'ddf99eba426a21182755979e5c8f3b0afe93808096437779a7ab2d6a316df686'],
      ['qrels', '189c199c2a3c615f8ec476549039e00f8e49f18905ede786d4003237d71d2933'],
    ],
  },
  MedicalRetrieval: {
    size: 100999, queries: 1000,
    files: [
      ['MedicalRetrieval-corpus-00000-of-00001-ee9a640f70deeff5', '12396859662981d743670222d6805c5cadfd0e54d13dcb60afe3fe99e6fa836d'],
      ['MedicalRetrieval-queries-00000-of-00001-eeb3bbcd890c48b3', '902c339479228740210e96db9c119ebc82cb19b18942e5352e8c9a58431ee8a0'],
      ['MedicalRetrieval-qrels-dev-00000-of-00001-e80499fb7880bec9', 'e240f2ce1be409b5e0ab5efae8af9a8387d0fdca7abe37a3bb499b081be8c544'],
    ],
  },
  T2Retrieval: {
    size: 118605, queries: 22812,
    files: [
      ['T2Retrieval-corpus-00000-of-00001-8afe7b7a7eca49e3', 'd4a207a9277eb1cf31f68ab6a7236cbf3e8fbf9493e0e2b577a34660929fcd17'],
      ['T2Retrieval-queries-00000-of-00001-930bf3b805a80dd9', '47a5866f1e668700420f44b200f9808c9e799208a46da147dfe380b40fb406ec'],
      ['T2Retrieval-qrels-dev-00000-of-00001-92ed0416056ff7e1', 'a283ce5c8bd739e7f5524107586eb21e68d7736172524b79eb5bd844c4b78c00'],
    ],
  },
}

const sha256 = value => createHash('sha256').update(value).digest('hex')
const [input, split = 'pilot', datasetArg = 'EcomRetrieval'] = process.argv.slice(2)
const name = datasetArg.startsWith('--') ? 'EcomRetrieval' : datasetArg
assert.ok(input && ['pilot','evaluation','all'].includes(split), 'Pass a directory and pilot, evaluation or all')
assert.ok(Object.hasOwn(sets, name), 'Choose ' + Object.keys(sets).join(', '))
const dataset = sets[name]
const root = resolve(input)
const resolver = createRequire(join(root, 'package.json'))
const { asyncBufferFromFile, parquetReadObjects } = await import(pathToFileURL(resolver.resolve('hyparquet')).href)
const load = async ([fileName, checksum]) => {
  const file = join(root, fileName + '.parquet')
  assert.equal(sha256(await readFile(file)), checksum, 'unexpected ' + fileName + ' checksum')
  return parquetReadObjects({ file: await asyncBufferFromFile(file) })
}
const documents = await load(dataset.files[0])
const queries = new Map((await load(dataset.files[1])).map(q => [q.id, q.text]))
const labels = await load(dataset.files[2])
const all = new Map()
const ids = new Set(documents.map(row => row.id))
assert.equal(documents.length, dataset.size)
assert.equal(ids.size, dataset.size)
for (const { qid, pid, score } of labels) {
  assert.ok(Number(score) === 1 && queries.has(qid) && ids.has(pid))
  if (!all.has(qid)) all.set(qid, new Set())
  all.get(qid).add(pid)
}
assert.equal(all.size, dataset.queries)
// Sample by query, never by label row. Retain the original Ecom order.
// A fixed hash order makes the 1k T2 sample independent of topic clusters.
const order = [...all.keys()]
if (name === 'T2Retrieval') {
  const keys = new Map(order.map(id => [id, sha256(name + '/' + id)]))
  order.sort((a, b) => keys.get(a) < keys.get(b) ? -1 : keys.get(a) > keys.get(b) ? 1 : 0)
}
const relevant = split === 'all' ? all : new Map(order.slice(0, 1000)
  .filter((_, i) => (i % 5 === 0) === (split === 'pilot')).map(id => [id, all.get(id)]))
assert.equal(relevant.size, split === 'all' ? dataset.queries : split === 'pilot' ? 200 : 800)

const dir = await mkdtemp(join(tmpdir(), 'knowledge-cmteb-'))

let chunks, reader
try {
  const outfile = join(dir, 'lane.mjs')
  await build({ entryPoints: [resolve('src/knowledge/chunkdb.ts')], outfile, platform: 'node', format: 'esm', bundle: true })
  const { ChunkDatabase } = await import(pathToFileURL(outfile).href)
  const path = join(dir, 'chunks.sqlite')
  chunks = new ChunkDatabase(path)
  const start = performance.now()
  for (let i = 0; i < documents.length; i += 250) {
    chunks.putChunkBatch(documents.slice(i, i + 250).map(({ id, text }) => ({ baseId: 'base', docId: id, id, index: 0, text })))
  }
  const insertMs = Math.round(performance.now() - start)
  reader = new DatabaseSync(path, { readOnly: true })
  const bytes = () => Number(reader.prepare('PRAGMA page_count').get().page_count) * Number(reader.prepare('PRAGMA page_size').get().page_size)
  const originalBytes = bytes()
  const started = performance.now()
  await chunks.prepareHanIndex?.()
  const warmupMs = Math.round(performance.now() - started)
  const addedBytes = bytes() - originalBytes
  const lexical = await runRanking(queries, relevant, async query => (await chunks.lexical(query, ['base'], 40, { includeEmbeddings: false })).hits.map(row => row.docId), process.argv.includes('--per-query'))
  console.log(JSON.stringify({ dataset: 'C-MTEB/' + name, split, queries: relevant.size, documents: documents.length,
    lexical, insertMs, warmupMs, originalBytes, addedBytes }))
} finally {
  chunks?.close()
  reader?.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
