#!/usr/bin/env node
// Run after build. Exercise the registered route over loopback, including
// gzip transfer, decompression and JSON parsing. No React or browser layout.
import { Context } from '@deepseek-ai/cordis'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, get } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gunzipSync } from 'node:zlib'
import { CONFIG, metadataDomain } from './benchmark-fixture.mjs'

const count = Number(process.argv[2] ?? 10_000)
assert(Number.isSafeInteger(count) && count >= 1000 && count <= 100_000)
const home = await mkdtemp(join(tmpdir(), 'dsh-knowledge-refresh-'))
process.env.DSH_HOME = home
const server = createServer()
let fiber

async function load(url, tag) {
  const start = performance.now()
  const headers = { 'Accept-Encoding': 'gzip' }
  if (tag) headers['If-None-Match'] = tag
  const [res] = await once(get(url, { headers }), 'response')
  const frames = []
  for await (const frame of res) frames.push(frame)
  const encoded = Buffer.concat(frames)
  const etag = res.headers.etag
  let rows
  if (res.statusCode === 304) {
    assert(tag && tag === etag)
    assert.equal(encoded.length, 0)
  } else {
    assert.equal(res.statusCode, 200)
    assert.equal(res.headers['content-encoding'], 'gzip')
    rows = JSON.parse(gunzipSync(encoded)).value
    assert.equal(rows.length, count)
  }
  return { rows, etag, ms: performance.now() - start, bytes: encoded.length }
}

try {
  const { KnowledgeService } = await import('../lib/knowledge/index.js')
  const ctx = new Context()
  ctx.provide('webServer', { register: route => {
    server.on('request', route.handler)
    return () => { server.off('request', route.handler) }
  } })
  ctx.provide('storageDomain', { open: async () => metadataDomain() })
  fiber = await ctx.plugin(KnowledgeService, CONFIG)
  const service = ctx.get('knowledge')
  await service.whenReady()
  const store = service.store
  const baseId = '778aa869-20d8-4b7d-90e5-3178c49a4d11'
  await store.putBase({ id: baseId, name: 'Library', description: '', createdAt: 1, updatedAt: 1 })
  for (let i = 0; i < count; i++) {
    const title = '用户手册-' + i + '.md'
    await store.putDocument({ id: 'd' + i, baseId, title, fileName: title,
      sourceType: 'file', contentHash: 'h' + i, chunkCount: 1, charCount: 5,
      tokenCount: 3, createdAt: i + 1, updatedAt: i + 1 })
  }
  for (let i = 0; i < count; i += 500) {
    await store.putChunkBatch(Array.from({ length: Math.min(500, count - i) }, (_, j) => ({
      id: 'c' + (i + j), baseId, docId: 'd' + (i + j), index: 0, text: 'entry',
      embedding: [1, 2], embeddingModel: 'fixture',
    })))
  }
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = 'http://127.0.0.1:' + server.address().port + '/knowledge/bases/' + baseId + '/documents'
  const first = await load(url)
  assert(first.rows.every(row => row.embedded))
  const runs = 25
  const times = []
  let bodyBytes = 0, unchanged = 0
  for (let i = 0; i < runs; i++) {
    const result = await load(url, first.etag)
    times.push(result.ms)
    bodyBytes += result.bytes
    if (!result.rows) unchanged++
  }
  if (!process.argv.includes('--observe')) assert.equal(unchanged, runs)
  await store.putDocument({ ...store.getDocument('d0'), title: 'Revised' })
  const changed = await load(url, first.etag)
  assert.equal(changed.rows[0].title, 'Revised')
  await store.deleteChunks('d0', baseId)
  const updated = await load(url, changed.etag)
  assert.equal(updated.rows[0].embedded, false)
  times.sort((a, b) => a - b)
  const quantile = p => +times[Math.ceil(p * runs) - 1].toFixed(3)
  console.log(JSON.stringify({ count, firstMs: +first.ms.toFixed(3), firstBytes: first.bytes,
    runs, unchanged, bodyBytes, p50Ms: quantile(0.5), p95Ms: quantile(0.95) }))
} finally {
  if (server.listening) {
    server.close()
    await once(server, 'close')
  }
  await fiber?.dispose()
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
}
