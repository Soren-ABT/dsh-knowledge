#!/usr/bin/env node
// Build first. Invoke with --expose-gc to include retained JS heap estimates.
import { Context } from '@deepseek-ai/cordis'
import assert from 'node:assert/strict'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { CONFIG, fakeWebServer, metadataDomain } from './benchmark-fixture.mjs'

const home = await mkdtemp(join(tmpdir(), 'dsh-knowledge-service-'))
process.env.DSH_HOME = home
let fiber, scans = 0
// --populated measures repeated directory reads with real chunk rows and
// vectors. The default keeps the smaller, metadata-only CI fixture.
const populated = process.argv.includes('--populated')
const libraries = populated ? 1 : 25
const documents = 10_000
const chunksPerDocument = populated ? 10 : 0

async function measure(fn, runs = 15) {
  await fn()
  scans = 0
  const times = []
  for (let i = 0; i < runs; i++) {
    const start = performance.now()
    await fn()
    times.push(performance.now() - start)
  }
  times.sort((a, b) => a - b)
  return { runs, p50Ms: +times[Math.floor(runs / 2)].toFixed(3),
    p95Ms: +times[Math.floor(runs * 0.95)].toFixed(3), metadataScans: scans }
}

async function populateChunks(store, baseId) {
  const vector = Array.from({ length: 32 }, (_, i) => 1 / (i + 1))
  let rows = []
  for (let i = 0; i < documents; i++) {
    for (let j = 0; j < chunksPerDocument; j++) {
      const lexical = i % 5 === 0 && j === 0
      rows.push({
        id: `c${i}-${j}`, baseId, docId: 'd' + i, index: j, text: 'entry',
        embedding: lexical ? undefined : vector,
        embeddingModel: lexical ? undefined : 'fixture',
      })
    }
    if (rows.length >= 500) {
      await store.putChunkBatch(rows)
      rows = []
    }
  }
  if (rows.length) await store.putChunkBatch(rows)
}

function heap() {
  global.gc?.()
  return process.memoryUsage().heapUsed
}

try {
  const { KnowledgeService } = await import('../lib/knowledge/index.js')
  const domain = metadataDomain(name => { if (name === 'documents') scans++ })
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => domain })
  fiber = await ctx.plugin(KnowledgeService, CONFIG)
  const service = ctx.get('knowledge')
  await service.whenReady()
  await new Promise(resolve => setImmediate(resolve))
  const ids = []
  for (let i = 0; i < libraries; i++) ids.push((await service.createBase({ name: 'Base ' + i })).id)
  for (let i = 0; i < documents; i++) {
    const title = 'document-' + i + '.md'
    await service.store.putDocument({ id: 'd' + i, baseId: ids[i % libraries], title, fileName: title,
      sourceType: 'file', contentHash: 'h' + i, chunkCount: chunksPerDocument, charCount: 5, tokenCount: 3, createdAt: i + 1, updatedAt: i + 1 })
  }
  if (populated) await populateChunks(service.store, ids[0])
  const checkList = () => {
    const bases = service.listBases()
    assert.equal(bases.length, libraries)
    assert.equal(bases.reduce((sum, entry) => sum + entry.documentCount, 0), documents)
  }
  const initial = heap()
  const started = performance.now()
  checkList()
  const firstListMs = +(performance.now() - started).toFixed(3)
  const catalogHeapMiB = global.gc ? +((heap() - initial) / 1048576).toFixed(2) : null
  const list = await measure(checkList)
  const checkStats = () => {
    const summary = service.stats()
    assert.equal(summary.charCount, documents * 5)
    assert.equal(summary.chunkCount, documents * chunksPerDocument)
    assert.equal(summary.embedded, populated)
  }
  const firstStatsStart = performance.now()
  checkStats()
  const firstStatsMs = +(performance.now() - firstStatsStart).toFixed(3)
  const firstFolderStart = performance.now()
  const embedded = service.listDocuments(ids[0]).filter(doc => doc.embedded).length
  const firstFolderMs = +(performance.now() - firstFolderStart).toFixed(3)
  assert.equal(embedded, populated ? documents * 0.8 : 0)
  const stats = await measure(checkStats)
  const folder = await measure(() => assert.equal(service.listDocuments(ids[0]).length, documents / libraries), 35)
  const outline = await measure(() => assert.equal(service.listBaseOutline(ids[0]).nodes.length, documents / libraries))
  const warmHeapMiB = global.gc ? +((heap() - initial) / 1048576).toFixed(2) : null
  const request = { baseId: ids[0], title: 'duplicate', content: 'unique test content with sufficient length for import' }
  await service.addTextDocument(request)
  const duplicate = await measure(async () => {
    await assert.rejects(service.addTextDocument(request), /duplicate document/)
  }, 50)
  let serial = 0
  const insert = await measure(async () => {
    await service.addTextDocument({ ...request, title: String(++serial), content: request.content + serial })
  }, 50)
  assert.equal(service.stats().documentCount, documents + serial + 1)
  // Isolate the store writes from document parsing. Replace all ten rows of
  // one document, then delete a different ten-row document on each iteration.
  const writes = {}
  if (populated) {
    const rows = Array.from({ length: chunksPerDocument }, (_, index) => ({
      id: 'replacement-' + index, baseId: ids[0], docId: 'd0', index, text: 'replacement',
    }))
    writes.replaceChunks = await measure(() => service.store.putChunks(rows), 30)
    assert.equal(service.store.listChunksByDoc('d0')[0].id, 'replacement-0')
    let deleted = 0
    writes.deleteChunks = await measure(() => service.store.deleteChunks('d' + (++deleted), ids[0]), 30)
    assert.equal(service.stats().chunkCount, (documents - deleted) * chunksPerDocument + serial + 1)
  }
  if (process.argv.includes('--check')) {
    for (const [name, metric] of Object.entries({ list, stats, folder, outline, duplicate, insert, ...writes })) {
      assert.equal(metric.metadataScans, 0, name + ' must not enumerate global metadata after warmup')
    }
  }
  const js = await readFile(new URL('../lib/client.js', import.meta.url))
  console.log(JSON.stringify({ libraries, documents, chunksPerDocument, firstListMs, firstStatsMs, firstFolderMs,
    catalogHeapMiB, warmHeapMiB, list, stats, folder, outline, duplicate, insert, ...writes,
    clientBytes: js.length, gzipBytes: gzipSync(js).length }))
} finally {
  await fiber?.dispose()
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
}
