#!/usr/bin/env node
// Only unlabelled documents and questions enter retrieval. See score.mjs.
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, writeFile, copyFile, rm } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { CONFIG, fakeWebServer, metadataDomain } from '../../scripts/benchmark-fixture.mjs'

const [input, models, output, subject = '.', mode = 'strict'] = process.argv.slice(2)
assert(input && models && output, 'node benchmarks/semantic/run.mjs input.json model-dir out-dir [built-project] [pilot]')
const { documents, queries } = JSON.parse(await readFile(input, 'utf8'))
assert(queries.every(q => !('gold' in q)))
await mkdir(output, { recursive: true })
const home = await mkdtemp(join(tmpdir(), 'dsh-semantic-'))
process.env.DSH_HOME = home
const moduleUrl = name => pathToFileURL(resolve(subject, 'lib', name, 'index.js')).href
const embeddingModel = 'Xenova/bge-small-zh-v1.5'
const reranker = 'Xenova/bge-reranker-base'
const localModelCacheDir = join(home, 'models')
const runs = {}, hashes = {}
let fiber
try {
  for (const model of [embeddingModel, reranker]) {
    await mkdir(join(localModelCacheDir, model, 'onnx'), { recursive: true })
    for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
      const path = join(models, model, file)
      hashes[model + '/' + file] = createHash('sha256').update(await readFile(path)).digest('hex')
      await copyFile(path, join(localModelCacheDir, model, file))
    }
  }
  const { Context } = await import('@deepseek-ai/cordis')
  const { KnowledgeService, embedTexts } = await import(moduleUrl('knowledge'))
  const { buildAutoRetrieveMessage } = await import(moduleUrl('tool-knowledge'))
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => metadataDomain() })
  fiber = await ctx.plugin(KnowledgeService, { ...CONFIG, localModelCacheDir, embeddingModel, embeddingProvider: 'local',
    searchMode: 'hybrid', siblingChunks: 0, localWorkerIdleTimeoutMs: 0 })
  const service = ctx.get('knowledge')
  await service.whenReady()
  assert(service.store.retrievalLane)
  const embed = async text => (await embedTexts('local', '', embeddingModel, '', [text]))[0]
  assert.equal((await embed('中文检索')).length, 512)
  const { id: baseId } = await service.createBase({ name: '检索测评' })
  const keyById = new Map()
  const started = performance.now()
  for (const { id, title, text } of documents) {
    const doc = await service.addTextDocument({ baseId, title, content: text })
    assert(!doc.embeddingError && doc.chunkCount > 0, doc.embeddingError ?? id)
    if (mode !== 'pilot') assert.equal(doc.chunkCount, 1, id)
    keyById.set(doc.id, id)
  }
  const indexMs = performance.now() - started
  const chunks = service.store.listChunks(baseId)
  const inputs = {
    documents: chunks.map(c => ({
      id: keyById.get(c.docId), text: c.context ? c.context + '\n' + c.text : c.text, vector: c.embedding,
    })),
    queries: [],
  }
  assert(inputs.documents.every(d => d.id && d.vector?.length === 512))
  // SQLite chunk UUIDs change across fresh stores. Canonical input order
  // makes the entire vector file byte comparable across control runs.
  const ordinal = new Map(documents.map((d, i) => [d.id, i]))
  inputs.documents.sort((a, b) => ordinal.get(a.id) - ordinal.get(b.id))
  for (const { id, query } of queries) inputs.queries.push({ id, query, vector: await embed(query) })
  if (mode !== 'pilot') await writeFile(join(output, 'vectors.json'), JSON.stringify(inputs))

  if (mode === 'verified') {
    const { evaluate } = await import('./chat.mjs')
    await evaluate({ service, baseId, keyById, queries, output, hashes, buildAutoRetrieveMessage, indexMs })
  } else {
    // Track actual execution, including fallback and abstentions before dispatch.
    const search = service.search.bind(service)
    let traces
    service.search = async (...args) => {
      const result = await search(...args)
      traces?.push({ mode: result.mode, vector: !!result.retrieval?.vector?.succeeded, rerank: result.reranked })
      return result
    }
    const autoLanes = ['lexical', 'hybrid']
    if (process.argv.includes('--resident')) {
      assert.equal(typeof service.scoreAutoEvidence, 'function')
      const assess = service.scoreAutoEvidence.bind(service)
      service.scoreAutoEvidence = async (...args) => {
        const scores = await assess(...args)
        traces?.push({ rerank: Array.isArray(scores), pairs: scores?.length ?? 0 })
        return scores
      }
      autoLanes.push('hybrid+rerank')
    }
    for (const lane of autoLanes) {
      await service.setConfig({ searchMode: lane.split('+')[0] })
      if (lane.endsWith('+rerank')) {
        assert.equal((await service.selfTestLocalModel(reranker)).health, 'healthy')
        await service.setConfig({ rerankModel: 'local:' + reranker })
      }
      await embed('模型预热')
      const rows = runs['auto-' + lane] = []
      for (const { id, query } of queries) {
        traces = []
        const start = performance.now()
        const response = await buildAutoRetrieveMessage(service, { id: lane + '-' + id, inject() {} }, query)
        const ms = performance.now() - start
        const text = response?.message.content[0].text ?? ''
        const excerpts = text.split(/\n(?=\[source: )/u).slice(1).map(line => {
          const end = line.indexOf('] ')
          const key = keyById.get(line.slice(0, end).match(/; docId=([^;]+);/u)?.[1])
          assert(key && end > 0, id)
          return { docId: key, body: line.slice(end + 2) }
        })
        assert.equal(response !== undefined, excerpts.length > 0, id)
        rows.push({ id, ms, traces, excerpts })
      }
      traces = undefined
      if (lane.endsWith('+rerank')) await service.setConfig({ rerankModel: '' })
      console.log(lane, 'auto', rows.filter(r => r.excerpts.length).length, 'dense', rows.filter(r => r.traces.some(x => x.vector)).length,
        'reranked', rows.filter(r => r.traces.some(x => x.rerank)).length)
    }
    await writeFile(join(output, 'predictions.json'), JSON.stringify({ node: process.version, hashes, indexMs, runs }))
    for (const lane of process.argv.includes('--auto-only') ? [] : ['lexical', 'vector', 'hybrid', 'hybrid+rerank']) {
      const rows = runs[lane] = []
      if (lane.endsWith('+rerank')) {
        const status = await service.selfTestLocalModel(reranker)
        assert.equal(status.health, 'healthy')
        await service.setConfig({ rerankModel: 'local:' + reranker })
      }
      for (const { id, query } of queries) {
        const requested = lane.split('+')[0]
        const start = performance.now()
        const result = await search({ query, baseId, mode: requested, topK: 5, threshold: 0 })
        const ms = performance.now() - start
        assert.equal(result.mode, requested, JSON.stringify(result.retrieval))
        assert.equal(result.reranked, lane.endsWith('+rerank'), JSON.stringify(result.rerank))
        const ranking = result.hits.map(hit => keyById.get(hit.docId))
        assert(ranking.every(Boolean))
        rows.push({ id, ms, ranking, candidates: result.rerank?.candidateCount })
      }
      console.log(lane, rows.length, Math.round(rows.reduce((a, r) => a + r.ms, 0)))
      await writeFile(join(output, 'predictions.json'), JSON.stringify({ node: process.version, hashes, indexMs, runs }))
    }
  }
} finally {
  await fiber?.dispose()
  await rm(home, { recursive: true, force: true })
}
