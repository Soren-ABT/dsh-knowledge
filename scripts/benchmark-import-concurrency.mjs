#!/usr/bin/env node
/**
 * Directory-import throughput benchmark: `importConcurrency` 1 vs 4.
 *
 * The directory import used to be strictly sequential (`runDirectoryImport`
 * awaited one file at a time), so a slow out-of-process embedding worker sat
 * idle while the next document was being parsed. This harness measures the
 * bounded pool on a synthetic corpus of 20 small Markdown files, in two shapes:
 *
 *   - parse+chunk only: no embedding provider, so the number isolates parsing,
 *     chunking and durable writes.
 *   - parse+chunk+embed: the OpenAI-compatible embedding path against a local
 *     HTTP stub with a fixed per-request latency. The stub stands in for the
 *     out-of-process (iGPU) worker: real per-request latency lets the pool
 *     overlap document A's embedding with document B's parsing. It is a
 *     simulation, not a measurement of the real model.
 *
 * Every run owns a throwaway DSH_HOME and SQLite chunk store, so the developer's
 * library (and any live import in another process) is never read or written.
 *
 * Usage: node scripts/benchmark-import-concurrency.mjs [--reps N] [--json]
 * Requires a build (`node build.mjs`) because it loads the bundled plugin.
 */
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import { KnowledgeService } from '../lib/knowledge/index.js'
import { fakeDomain } from './benchmark-domain.mjs'

const FILE_COUNT = 20
const CONCURRENCIES = [1, 4]
const EMBED_LATENCY_MS = 25
const jsonOnly = process.argv.includes('--json')
const repsIndex = process.argv.indexOf('--reps')
const REPS = repsIndex >= 0 ? Number(process.argv[repsIndex + 1]) : 5
if (!Number.isSafeInteger(REPS) || REPS < 1) throw new Error('--reps requires a positive integer')

/** Deterministic 4-dim vector: same text → same embedding. */
function vectorFor(text) {
  const hex = createHash('sha256').update(text).digest('hex')
  const parts = [0, 1, 2, 3].map(index => (parseInt(hex.slice(index * 2, index * 2 + 2), 16) ?? 0) / 255 + 0.1)
  const norm = Math.sqrt(parts.reduce((sum, value) => sum + value * value, 0))
  return parts.map(value => value / norm)
}

function markdownFor(index) {
  const paragraphs = []
  for (let paragraph = 0; paragraph < 5; paragraph += 1) {
    paragraphs.push(`## Section ${paragraph + 1}\n\nDocument ${index} paragraph ${paragraph + 1}: ` + `token${index}x${paragraph} `.repeat(20).trim())
  }
  return `# Document ${index}\n\n` + paragraphs.join('\n\n') + '\n'
}

function configFor(importConcurrency, embeddingProvider, chunkStorePath) {
  return {
    embeddingProvider,
    embeddingBaseUrl: embeddingProvider === 'none' ? '' : 'http://127.0.0.1:1/v1',
    embeddingModel: embeddingProvider === 'none' ? '' : 'bench-embedding',
    embeddingApiKey: 'bench',
    rerankModel: '',
    rerankBaseUrl: '',
    rerankApiKey: '',
    localRerankTimeoutMs: 60000,
    smartChunk: true,
    chunkSeparator: '\n\n',
    chunkSize: 512,
    chunkOverlap: 64,
    topK: 6,
    searchMode: 'auto',
    similarityThreshold: 0,
    mmrDiversity: 0,
    rrfVectorWeight: 1,
    embeddingBatchSize: 32,
    siblingChunks: 1,
    localModelCacheDir: '',
    hfEndpoint: '',
    chunkStorePath,
    documentProcessorProvider: 'builtin',
    mineruApiKey: '',
    mineruApiHost: '',
    semanticChunk: false,
    semanticChunkThreshold: 0.75,
    chunkTokenLimit: 0,
    conflictStrategy: 'rename',
    urlRefreshHours: 0,
    imageCaptionProvider: 'off',
    imageCaptionModel: '',
    imageCaptionBaseUrl: '',
    imageCaptionApiKey: '',
    resumeInterruptedOnStartup: true,
    autoRetrieve: true,
    autoRetrieveWeight: 3,
    localWorkerIdleTimeoutMs: 60000,
    importConcurrency,
  }
}

async function mount(dir, importConcurrency, embeddingProvider) {
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {}, host: '127.0.0.1' })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, configFor(importConcurrency, embeddingProvider, join(dir, 'chunks.sqlite')))
  return { service: ctx.get('knowledge'), fiber }
}

async function waitDone(service, jobId, timeoutMs = 300_000) {
  const startedAt = performance.now()
  for (;;) {
    const job = service.directoryImportStatus(jobId)
    if (job?.done === true) return job
    if (performance.now() - startedAt > timeoutMs) throw new Error('benchmark import timed out')
    // Keep completion-detection error well under 1 ms: a parse+chunk run of
    // this corpus finishes in a few tens of milliseconds.
    await new Promise(resolve => setImmediate(resolve))
  }
}

async function oneRun(scanDir, importConcurrency, embeddingProvider) {
  const dir = await mkdtemp(join(tmpdir(), 'kb-bench-'))
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = dir
  const { service, fiber } = await mount(dir, importConcurrency, embeddingProvider)
  try {
    const base = await service.createBase({ name: `bench-${importConcurrency}` })
    const startedAt = performance.now()
    const { jobId } = await service.importDirectory({ baseId: base.id, path: scanDir })
    const job = await waitDone(service, jobId)
    const elapsedMs = performance.now() - startedAt
    if (job.imported !== FILE_COUNT || job.skipped !== 0 || job.errors.length > 0) {
      throw new Error(`invalid benchmark run: imported=${job.imported} skipped=${job.skipped} errors=${JSON.stringify(job.errors)}`)
    }
    const documents = service.listDocuments(base.id).filter(document => document.sourceType === 'file')
    if (documents.length !== FILE_COUNT) throw new Error(`expected ${FILE_COUNT} documents, got ${documents.length}`)
    if (!documents.every(document => document.chunkCount > 0)) throw new Error('a benchmark document produced no chunks')
    if (embeddingProvider !== 'none' && !documents.every(document => document.status === 'completed')) {
      throw new Error('a benchmark document was not fully embedded')
    }
    const chunks = documents.reduce((sum, document) => sum + document.chunkCount, 0)
    return { elapsedMs, chunks }
  } finally {
    await fiber.dispose().catch(() => {})
    await rm(dir, { recursive: true, force: true }).catch(() => {})
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
  }
}

function median(values) {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2
}

async function main() {
  const root = await mkdtemp(join(tmpdir(), 'kb-bench-corpus-'))
  const scanDir = join(root, 'corpus')
  await mkdir(scanDir, { recursive: true })
  for (let index = 0; index < FILE_COUNT; index += 1) {
    await writeFile(join(scanDir, `doc-${String(index).padStart(2, '0')}.md`), markdownFor(index), 'utf8')
  }

  const realFetch = globalThis.fetch
  // A literal IP avoids a real DNS lookup before the fetch stub. No listener
  // or network access is needed, and unexpected requests fail the run.
  globalThis.fetch = async (url, init) => {
    if (String(url) !== 'http://127.0.0.1:1/v1/embeddings') throw new Error('Unexpected benchmark request')
    const body = JSON.parse(String(init?.body ?? '{}'))
    await new Promise(resolve => setTimeout(resolve, EMBED_LATENCY_MS))
    return new Response(JSON.stringify({ data: (body.input ?? []).map(text => ({ embedding: vectorFor(text) })) }))
  }

  const scenarios = {}
  try {
    for (const embeddingProvider of ['none', 'openai']) {
      const label = embeddingProvider === 'none'
        ? 'parse+chunk only'
        : `parse+chunk+embed (stub +${EMBED_LATENCY_MS}ms/request)`
      // Warm-up: service/SQLite/page-cache effects must not favour the first config.
      await oneRun(scanDir, 1, embeddingProvider)
      scenarios[label] = {}
      for (const concurrency of CONCURRENCIES) {
        const samples = []
        for (let rep = 0; rep < REPS; rep += 1) samples.push(await oneRun(scanDir, concurrency, embeddingProvider))
        const times = samples.map(sample => sample.elapsedMs)
        scenarios[label][concurrency] = {
          runsSeconds: times.map(ms => Number((ms / 1000).toFixed(3))),
          medianSeconds: Number((median(times) / 1000).toFixed(3)),
          docsPerSecond: Number((FILE_COUNT / (median(times) / 1000)).toFixed(2)),
          chunksPerDocument: samples[0].chunks / FILE_COUNT,
        }
      }
    }
  } finally {
    globalThis.fetch = realFetch
    await rm(root, { recursive: true, force: true }).catch(() => {})
  }

  const report = { fileCount: FILE_COUNT, reps: REPS, embedStubLatencyMs: EMBED_LATENCY_MS, scenarios }
  if (jsonOnly) {
    console.log(JSON.stringify(report, null, 2))
    return
  }
  console.log(`directory import benchmark — ${FILE_COUNT} small markdown files, ${REPS} reps (median)\n`)
  for (const [label, byConcurrency] of Object.entries(scenarios)) {
    const baseline = byConcurrency[1].docsPerSecond
    console.log(label)
    for (const concurrency of CONCURRENCIES) {
      const result = byConcurrency[concurrency]
      const speedup = (result.docsPerSecond / baseline).toFixed(2)
      console.log(`  concurrency ${concurrency}: ${result.docsPerSecond} docs/sec  (${result.medianSeconds}s, ${result.chunksPerDocument} chunks/doc, ${speedup}×)`)
    }
  }
}

await main()
