#!/usr/bin/env node
// Local, fixed-corpus evaluation. No downloads and no host credentials.
// node scripts/benchmark-beir.mjs /path/to/scifact.zip [train|test]
import { runRanking } from './benchmark-ranking.mjs'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { build } from 'esbuild'
import JSZip from 'jszip'

const [path, split = 'train'] = process.argv.slice(2)
assert.ok(path && ['train', 'test'].includes(split), 'Pass the public BEIR scifact.zip path and train or test')
const bytes = await readFile(path)
const sha = createHash('sha256').update(bytes).digest('hex')
assert.equal(sha, '536e14446a0ba56ed1398ab1055f39fe852686ecad24a6306c80c490fa8e0165', 'unexpected corpus checksum')
const zip = await JSZip.loadAsync(bytes)
const lines = async name => (await zip.file('scifact/' + name).async('string')).trim().split(/\r?\n/)
const documents = (await lines('corpus.jsonl')).map(row => JSON.parse(row))
const queries = new Map((await lines('queries.jsonl')).map(line => {
  const row = JSON.parse(line)
  return [String(row._id), row.text]
}))
const relevant = new Map()
for (const row of (await lines('qrels/' + split + '.tsv')).slice(1)) {
  const [qid, doc, score] = row.split('\t')
  if (!(Number(score) > 0)) continue
  if (!relevant.has(qid)) relevant.set(qid, new Set())
  relevant.get(qid).add(doc)
}
assert.equal(documents.length, 5183)
assert.equal(relevant.size, split === 'test' ? 300 : 809)
const dir = await mkdtemp(join(tmpdir(), 'knowledge-beir-'))

let chunks, reference
try {
  const outfile = join(dir, 'lane.mjs')
  await build({ entryPoints: [resolve('src/knowledge/chunkdb.ts')], outfile, platform: 'node', format: 'esm', bundle: true })
  const { ChunkDatabase } = await import(pathToFileURL(outfile).href)
  chunks = new ChunkDatabase(join(dir, 'chunks.sqlite'))
  reference = new DatabaseSync(join(dir, 'control.sqlite'))
  reference.exec("CREATE VIRTUAL TABLE words USING fts5(id UNINDEXED, body, tokenize='porter unicode61')")
  const put = reference.prepare('INSERT INTO words VALUES (?, ?)')
  reference.exec('BEGIN')
  const rows = []
  for (const doc of documents) {
    const id = String(doc._id)
    put.run(id, doc.title + '\n' + doc.text)
    rows.push({ baseId: 'base', docId: id, id, index: 0, context: doc.title, text: doc.text })
  }
  reference.exec('COMMIT')
  for (let i = 0; i < rows.length; i += 250) chunks.putChunkBatch(rows.slice(i, i + 250))
  const db = new DatabaseSync(join(dir, 'chunks.sqlite'))
  const pages = () => Number(db.prepare('PRAGMA page_count').get().page_count) * Number(db.prepare('PRAGMA page_size').get().page_size)
  const originalBytes = pages()
  const started = performance.now()
  await chunks.prepareWordIndex?.()
  const warmupMs = Math.round(performance.now() - started)
  const addedBytes = pages() - originalBytes
  db.close()
  const sql = reference.prepare('SELECT id FROM words WHERE words MATCH ? ORDER BY rank LIMIT 10')
  const control = await runRanking(queries, relevant, query => {
    const terms = [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_]+/gu) ?? [])].slice(0,64)
    return terms.length ? sql.all(terms.map(v => '"' + v + '"').join(' OR ')).map(row => row.id) : []
  })
  const lexical = await runRanking(queries, relevant, async query => (await chunks.lexical(query, ['base'], 40)).hits.map(row => row.docId), process.argv.includes('--per-query'))
  console.log(JSON.stringify({ dataset: 'BEIR/SciFact', sha256: sha, split, queries: relevant.size, documents: documents.length, control, lexical, warmupMs, originalBytes, addedBytes }))
} finally {
  chunks?.close()
  reference?.close()
  await rm(dir, { recursive: true, force: true, maxRetries: 5 })
}
