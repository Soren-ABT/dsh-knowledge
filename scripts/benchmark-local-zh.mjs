#!/usr/bin/env node
// Opt-in local evaluation. Supply a directory containing the two Xenova
// snapshots. Only the four required files per model enter the disposable home.
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { CONFIG, fakeWebServer, metadataDomain, recallFromText } from './benchmark-fixture.mjs'

assert.ok(process.argv[2], 'Usage: node scripts/benchmark-local-zh.mjs <local-models directory>')
const root = resolve(process.argv[2])
const embeddingModel = 'Xenova/bge-small-zh-v1.5'
const reranker = 'Xenova/bge-reranker-base'
const home = await mkdtemp(join(tmpdir(), 'knowledge-zh-'))
const localModelCacheDir = join(home, 'models')
process.env.DSH_HOME = home
process.env.DSH_TELEMETRY_DISABLED = '1'
let fiber
try {
  for (const name of [embeddingModel, reranker]) {
    await mkdir(join(localModelCacheDir, name, 'onnx'), { recursive: true })
    for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
      const source = join(root, name, file)
      assert.ok((await stat(source)).size > (file.endsWith('.onnx') ? 1024 * 1024 : 0), 'Missing asset ' + file)
      await copyFile(source, join(localModelCacheDir, name, file))
    }
  }
  const { KnowledgeService, embedTexts } = await import('../lib/knowledge/index.js')
  const { buildAutoRetrieveMessage } = await import('../lib/tool-knowledge/index.js')
  const read = file => readFile(new URL('../benchmarks/' + file, import.meta.url), 'utf8')
  const { documents } = JSON.parse(await read('corpus/manifest.json'))
  const { questions } = JSON.parse(await read('questions.json'))
  const { rephrased, unrelated, nearMisses } = JSON.parse(await read('robustness.json'))
  const positive = questions.filter(q => q.id.startsWith('zh-')).map(q => ({ ...q, query: rephrased[q.id] }))
  const negative = [...unrelated, ...nearMisses].map((query, i) => ({ query, id: 'negative-' + i, expected: [] }))
  assert.equal(positive.length, 21)
  assert.equal(negative.length, 16)
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => metadataDomain() })
  fiber = await ctx.plugin(KnowledgeService, { ...CONFIG, localModelCacheDir, embeddingModel, embeddingProvider: 'local' })
  const service = ctx.get('knowledge')
  await service.whenReady()
  const [probe] = await embedTexts('local', '', embeddingModel, '', ['知识库回归验证'])
  assert.equal(probe.length, 512)
  const bases = new Map()
  for (const doc of documents) {
    if (!bases.has(doc.base)) bases.set(doc.base, await service.createBase({ name: doc.base }))
    const content = await read('corpus/' + doc.file)
    const saved = await service.addTextDocument({ baseId: bases.get(doc.base).id, title: doc.title, content })
    assert.ok(!saved.embeddingError, saved.embeddingError)
  }
  const metrics = [], cases = []
  for (const label of ['lexical', 'vector', 'hybrid', 'hybrid+rerank']) {
    const mode = label.split('+')[0]
    if (label.includes('+')) {
      const status = await service.selfTestLocalModel(reranker)
      assert.equal(status.health, 'healthy')
      await service.setConfig({ rerankModel: 'local:' + reranker })
    }
    for (const [group, items] of Object.entries({ positive, negative })) {
      const times = []
      let first = 0, top3 = 0, nonempty = 0
      for (const { id, query, expected } of items) {
        const start = performance.now()
        const result = await service.search({ query, mode, topK: 3, threshold: 0, groupByDocument: true })
        times.push(performance.now() - start)
        assert.equal(result.mode, mode, JSON.stringify(result.retrieval))
        if (label.includes('+')) assert.ok(result.reranked, JSON.stringify(result.rerank))
        const titles = result.hits.map(hit => hit.documentTitle)
        if (titles.length) nonempty++
        if (expected.includes(titles[0])) first++
        if (titles.some(title => expected.includes(title))) top3++
        cases.push({ label, group, id, titles, scores: result.hits.map(hit => hit.score) })
      }
      times.sort((a, b) => a - b)
      const row = { label, group, count: items.length, first, top3, nonempty,
        p50Ms: +times[Math.floor(times.length * 0.5)].toFixed(2), p95Ms: +times[Math.floor(times.length * 0.95)].toFixed(2) }
      console.error(JSON.stringify(row))
      metrics.push(row)
    }
  }
  // Automatic background selection intentionally stays lexical, even with a
  // local model and local reranker enabled. Test the actual injection gate.
  const auto = { visible: [], falseInjections: [] }
  for (const q of [...positive, ...negative]) {
    const background = await buildAutoRetrieveMessage(service, { id: q.id, inject: () => {} }, q.query)
    if (!background) continue
    if (!q.expected.length) auto.falseInjections.push(q.id)
    else {
      const text = background.message.content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      if (recallFromText(q.groundTruth, text) > 0) auto.visible.push(q.id)
    }
  }
  console.log(JSON.stringify({ embeddingModel, reranker, metrics, auto, cases }, null, 2))
} finally {
  await fiber?.dispose()
  await rm(home, { recursive: true, force: true, maxRetries: 5 })
}
