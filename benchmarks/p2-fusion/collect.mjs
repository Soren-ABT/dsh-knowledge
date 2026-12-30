import assert from 'node:assert/strict'
import { deserialize } from 'node:v8'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { readFileSync, writeFileSync, mkdirSync, copyFileSync } from 'node:fs'
import { build } from 'esbuild'
import { buildLane } from '../../scripts/benchmark-ranking.mjs'
import { load, checkModel, sha } from './data.mjs'

const [name, file, modelDir, out, cache] = process.argv.slice(2)
assert(out && (!cache || name === 'ecom'))
const root = resolve(import.meta.dirname, '../..')
const local = resolve(modelDir)
const model = checkModel(local, name === 'ecom')
const { docs, dev, test } = await load(name, file)
const rows = [...dev, ...test]
const start = performance.now()
const log = status => console.log(name, status, Math.round(performance.now() - start), 'ms')
mkdirSync(out)
const path = name => resolve(out, name)
const dbFile = path('chunks.sqlite')
await buildLane(path('lane.mjs'), root)
await build({ stdin: { contents: [
  'export { searchTextOf } from "./src/knowledge/retrieval.ts"',
  'export { semanticQuery, semanticWeight } from "./src/knowledge/semantic-query.ts"',
].join('\n'), resolveDir: root }, platform: 'node', format: 'esm', bundle: true, outfile: path('api.mjs') })
const { ChunkDatabase } = await import(pathToFileURL(path('lane.mjs')))
const { searchTextOf, semanticQuery, semanticWeight } = await import(pathToFileURL(path('api.mjs')))

let queries
if (cache) {
  const old = join(cache, 'old/scale.sqlite')
  assert.equal(sha(readFileSync(old)), 'cec597d72b6caade47a93c5a7916d41f6a1cfba0df676fa21100e9550eec72b9')
  copyFileSync(old, dbFile)
  const packed = readFileSync(join(cache, 'vectors.bin'))
  assert.equal(sha(packed), '0a205ff2151c7275a597b3d9f4149b51805089d913c994f2e6b391c988fa8016')
  queries = deserialize(packed)
  assert.equal(rows.length, 1000)
  assert.equal(queries.length, rows.length)
}
const db = new ChunkDatabase(dbFile)
async function encode() {
  const { pipeline, env } = await import('@huggingface/transformers')
  env.allowRemoteModels = false
  env.useFSCache = false
  const runner = await pipeline('feature-extraction', local, { dtype: 'q8', device: 'cpu', local_files_only: true,
    session_options: { enableCpuMemArena: false, intraOpNumThreads: 3, interOpNumThreads: 1 } })
  const embed = async input => (await runner(input, { pooling: 'cls', normalize: true })).tolist()
  try {
    const batch = name === 'ecom' ? 24 : 8
    for (let i = 0; i < docs.length; i += batch) {
      const part = docs.slice(i, i + batch)
      const vectors = await embed(part.map(searchTextOf))
      db.putChunkBatch(part.map((doc, j) => ({ ...doc, embedding: vectors[j], embeddingModel: model })))
      if (i % 480 === 0) log('encoded ' + i)
    }
    queries = []
    for (const { query } of rows) {
      const [plain] = await embed([query])
      const [enhanced] = await embed([semanticQuery(query, model)])
      queries.push({ plain, enhanced })
    }
  } finally { await runner.dispose() }
}

try {
  if (!cache) await encode()
  assert.equal(db.size, docs.length)
  await db.prepareHanIndex()
  await db.prepareWordIndex()
  log('ready')
  const options = { embeddingModel: model, vectorMode: 'exact', includeEmbeddings: false }
  const compact = hits => hits.map(({ id, score }) => ({ id, score }))
  const results = []
  for (let i = 0; i < rows.length; i += 12) {
    const batch = queries.slice(i, i + 12).flatMap(r => [r.plain, r.enhanced])
    const vectors = await db.vectorMany(batch, ['base'], 40, options)
    assert.equal(vectors.length, batch.length)
    for (const lane of vectors) {
      assert.equal(lane.hits.length, 40)
      assert.equal(lane.total, docs.length)
      assert.equal(lane.vectorMode ?? 'exact', 'exact')
    }
    if (i % 120 === 0) {
      for (const k of [0, 1]) {
        const single = await db.vector(batch[k], ['base'], 40, options)
        assert.deepEqual(compact(vectors[k].hits), compact(single.hits))
      }
      log('retrieved ' + i)
    }
    for (const [j, row] of rows.slice(i, i + 12).entries()) {
      const lexical = await db.lexical(row.query, ['base'], 40, { includeEmbeddings: false })
      assert.equal(lexical.total, docs.length)
      const v = vectors[2 * j].hits, s = vectors[2 * j + 1].hits, l = lexical.hits
      const byId = new Map()
      if (/[0-9_.]/.test(row.query)) {
        for (const { id, text, context } of [...v, ...s, ...l]) byId.set(id, { text, context })
      }
      results.push({ ...row, weight: semanticWeight(row.query, 1, model),
        v: compact(v), s: compact(s), l: compact(l), chunks: [...byId] })
    }
  }
  assert.equal(results.length, rows.length)
  for (const [key, part] of [['dev', results.slice(0, dev.length)], ['test', results.slice(dev.length)]]) {
    const bytes = JSON.stringify(part)
    writeFileSync(path(key + '.json'), bytes)
    console.log(key, part.length, sha(bytes))
  }
  log('done')
} finally { await db.close() }
