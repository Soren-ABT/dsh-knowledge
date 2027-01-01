#!/usr/bin/env node
/** Run after building. No Internet, Ollama, personal DSH profile or model
 * service required. Only the two supplied Xenova q8 snapshots are served.
 * Separate hosts and a stopped file server exercise real cold-cache reuse. */
import assert from 'node:assert/strict'
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { appendFileSync, createReadStream } from 'node:fs'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { basename, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'

const embedding = 'smoke-local/bge-small-zh-v1.5'
const reranker = 'smoke-local/bge-reranker-base'
const aliases = { [embedding]: 'Xenova/bge-small-zh-v1.5', [reranker]: 'Xenova/bge-reranker-base' }
const tasks = [[embedding, 'tokenizer'], [embedding, 'embedding'], [reranker, 'reranking']]
const files = ['tokenizer_config.json', 'tokenizer.json', 'config.json', 'onnx/model_quantized.onnx']
const sample = '知识库检索'
// Synthetic revision header used only by the interrupted-transfer fixture.
const fixtureRevision = 'ab'.repeat(20)
const cutAfter = 1024 * 1024
// Use different inputs from the reranker's built-in compatibility test.
const query = '出差后申请报销需要交哪些材料？'
const passages = ['员工报销差旅费时，须上交住宿发票、交通票据和经主管签字的申请单。', '图书馆每周一闭馆，续借可在自助设备上办理。']

// Preload this same file in the isolated ONNX processes. Count attempted
// fetches even if the caller catches an exception or tries to download again.
// This checks the Node fetch path, not machine-wide network activity.
function guardFetch(phase, endpoint, log) {
  const nativeFetch = globalThis.fetch
  const bundle = basename(process.argv[1])
  const record = entry => appendFileSync(log, JSON.stringify({ bundle, ...entry }) + '\n')
  record({ event: 'guard' })
  globalThis.fetch = async (input, options) => {
    const url = new URL(input instanceof Request ? input.url : String(input))
    const allowed = phase === 'install' && url.href.startsWith(endpoint + '/')
    record({ event: allowed ? 'fetch' : 'denied' })
    if (!allowed) throw new Error('Smoke check blocked a fetch outside the installation mirror')
    return nativeFetch(input, options)
  }
}

async function localMirror(root, interrupt) {
  const routes = new Map()
  const prefix = interrupt ? '/versioned' : '/hub'
  for (const [alias, repo] of Object.entries(aliases)) {
    for (const file of files) {
      const path = join(root, repo, file)
      const info = await stat(path)
      assert.ok(info.isFile() && info.size > (file.endsWith('.onnx') ? 1024 * 1024 : 0), 'Invalid asset ' + path)
      for (const ref of interrupt ? ['main', fixtureRevision] : ['main']) {
        routes.set(prefix + '/' + alias + '/resolve/' + ref + '/' + file, { path, size: info.size, alias, file, ref })
      }
    }
  }
  const requests = []
  let cut = false
  const server = createServer((req, res) => {
    const entry = routes.get(req.url)
    if (!entry || req.method !== 'GET' || req.headers.authorization) {
      requests.push({ rejected: true })
      res.writeHead(404).end()
      return
    }
    const { alias, file, size, ref } = entry
    // Transformers.js probes sizes with a one-byte range before fetching.
    const metadata = req.headers.range === 'bytes=0-0'
    const tag = '"fixture-' + size + '"'
    const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
    const start = range ? Number(range[1]) : 0
    const resumed = interrupt && cut && start > 0 && start <= cutAfter && Number(range[2]) === size - 1
      && req.headers['if-range'] === tag && alias === embedding && file.endsWith('.onnx')
    if (req.headers.range && !metadata && !resumed) {
      requests.push({ rejected: true })
      res.writeHead(416).end()
      return
    }
    const breakHere = interrupt && !cut && !metadata && alias === embedding && file.endsWith('.onnx')
    const end = metadata ? 0 : size - 1
    requests.push({ alias, file, ref, metadata, resumed, start, size: breakHere ? cutAfter : end - start + 1 })
    res.writeHead(range ? 206 : 200, {
      'content-type': file.endsWith('.json') ? 'application/json' : 'application/octet-stream',
      'content-length': end - start + 1,
      ...(interrupt ? { 'x-repo-commit': fixtureRevision, 'accept-ranges': 'bytes', etag: tag } : {}),
      ...(range ? { 'content-range': 'bytes ' + start + '-' + end + '/' + size } : {}),
    })
    if (breakHere) {
      cut = true
      void pipeline(createReadStream(entry.path, { end: cutAfter - 1 }), res, { end: false })
        .then(() => delay(100)).catch(() => {}).finally(() => res.destroy())
      return
    }
    void pipeline(createReadStream(entry.path, { start, end }), res).catch(() => res.destroy())
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, requests, endpoint: 'http://127.0.0.1:' + server.address().port + prefix }
}

async function healthyModel(service, id, kind, installing = false) {
  const until = performance.now() + (installing ? 120_000 : 0)
  for (;;) {
    const item = (await service.listLocalModels()).find(model => model.id === id && model.kind === kind)
    assert.ok(item, 'Missing ' + kind + ' registration')
    assert.equal(item.support, 'experimental')
    if (item.status === 'ready' && item.health === 'healthy') return item
    if (item.status === 'error' || item.health === 'unhealthy' || performance.now() >= until) {
      throw new Error('Model did not become healthy: ' + JSON.stringify(item))
    }
    await delay(100)
  }
}

async function runHost(phase, endpoint, home) {
  const { Context } = await import('@deepseek-ai/cordis')
  const { CONFIG, fakeWebServer, metadataDomain } = await import('./benchmark-fixture.mjs')
  const { KnowledgeService, embedTexts } = await import('../lib/knowledge/index.js')
  const cache = join(home, 'models')
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => metadataDomain() })
  const plugin = await ctx.plugin(KnowledgeService, {
    ...CONFIG, localModelCacheDir: cache, hfEndpoint: endpoint,
    embeddingProvider: 'local', embeddingModel: embedding, localRerankTimeoutMs: 60_000,
  })
  try {
    const service = ctx.get('knowledge')
    await service.whenReady()
    for (const [id, kind] of tasks) {
      if (phase === 'install') await service.registerCustomLocalModel(id, kind)
      const model = await healthyModel(service, id, kind, phase === 'install')
      if (endpoint.endsWith('/versioned')) assert.equal(model.revision, fixtureRevision)
      if (phase === 'offline') {
        // Cancelling after completion must never remove a usable cache.
        assert.equal((await service.cancelLocalModel(id, kind)).status, 'ready')
        const tested = await service.selfTestLocalModel(id, kind)
        assert.equal(tested.health, 'healthy', JSON.stringify(tested))
      }
      if (kind === 'embedding') {
        assert.equal(model.dimensions, 512)
        assert.equal(model.pooling, 'cls')
      }
      if (kind === 'tokenizer' && phase === 'install') {
        // The standalone path must work before the first ONNX download.
        await assert.rejects(stat(join(cache, embedding)), { code: 'ENOENT' })
        assert.deepEqual((await service.tokenizeLocalText(id, sample)).tokens, [...sample])
      }
    }
    if (phase === 'offline') {
      // A second cold open also exercises directory migration with both
      // a resident native session and a validated standalone vocabulary.
      const target = join(home, 'migrated')
      await service.migrateLocalModels(target)
      assert.equal(service.getConfig().localModelCacheDir, target)
      for (const [id, kind] of tasks) {
        const item = await healthyModel(service, id, kind)
        if (endpoint.endsWith('/versioned')) assert.equal(item.revision, fixtureRevision)
        if (kind === 'tokenizer') {
          assert.ok(item.tokenizerDir.startsWith(target + sep))
          process.env.DSH_KNOWLEDGE_TOKENIZER_DIR = item.tokenizerDir
        }
      }
    }
    const preview = await service.tokenizeLocalText(embedding, sample)
    assert.deepEqual(preview.tokens, [...sample])
    assert.equal(preview.count, preview.ids.length)
    assert.equal(preview.truncated, false)
    assert.equal(await service.probeEmbeddingDimensions(), 512)
    const vectors = await embedTexts('local', '', embedding, '', [query, ...passages])
    assert.equal(vectors.length, 3)
    for (const vector of vectors) {
      assert.equal(vector.length, 512)
      assert.ok(Math.abs(Math.hypot(...vector) - 1) < 1e-4)
    }
    const cosine = vectors.slice(1).map(vector => vector.reduce((sum, x, i) => sum + x * vectors[0][i], 0))
    assert.ok(cosine[0] > cosine[1], 'Embedding did not separate the two passages')
    if (phase === 'install') return { vectors, preview }

    await service.setConfig({ rerankModel: 'local:' + reranker })
    const base = await service.createBase({ name: 'Offline smoke' })
    for (const [i, content] of passages.entries()) {
      const saved = await service.addTextDocument({ baseId: base.id, title: ['报销流程', '图书借阅'][i], content })
      assert.ok(!saved.embeddingError, saved.embeddingError)
    }
    const result = await service.search({ query, baseId: base.id, mode: 'hybrid', topK: 2, threshold: 0 })
    assert.equal(result.mode, 'hybrid', JSON.stringify(result.retrieval))
    assert.equal(result.reranked, true, JSON.stringify(result.rerank))
    assert.equal(result.scoreKind, 'rerank')
    assert.equal(result.hits.length, 2)
    assert.equal(result.hits[0].documentTitle, '报销流程')
    const scores = result.hits.map(hit => hit.score)
    assert.ok(scores[0] > scores[1], 'Local reranking did not separate the two passages')
    const { renderKnowledgeSearchResult } = await import('../lib/tool-knowledge/index.js')
    const maxTokens = 192
    const rendered = renderKnowledgeSearchResult(result, () => base.name, { maxTokens })
    assert.ok(rendered.includes('住宿发票'), 'Expected the relevant evidence in the strict token budget')
    const { count } = await service.tokenizeLocalText(embedding, rendered)
    assert.ok(count > 0 && count <= maxTokens, 'Strict token budget exceeded')

    // Delete only in the disposable home. The tokenizer shares its ID with
    // the embedder, but neither its files nor its registration.
    await service.deleteLocalModel(embedding, 'tokenizer')
    await assert.rejects(service.tokenizeLocalText(embedding, sample))
    assert.equal((await service.selfTestLocalModel(embedding, 'embedding')).health, 'healthy')
    await service.deleteLocalModel(embedding, 'embedding')
    await assert.rejects(service.search({ query, baseId: base.id, mode: 'vector' }), /unavailable|download/i)
    assert.equal((await service.selfTestLocalModel(reranker, 'reranking')).health, 'healthy')
    await service.deleteLocalModel(reranker, 'reranking')
    assert.ok(!(await service.listLocalModels()).some(item => Object.hasOwn(aliases, item.id)))
    const lexical = await service.search({ query: '住宿发票', baseId: base.id, mode: 'lexical' })
    assert.equal(lexical.hits[0]?.documentTitle, '报销流程')
    // Built-in IDs remain registered but were never downloaded. An offline
    // check may fail or report an unhealthy cache, never trigger a transfer.
    for (const [id, kind] of [[embedding, 'embedding'], [reranker, 'reranking']]) {
      const absent = await service.selfTestLocalModel(aliases[id], kind).catch(error => {
        assert.match(error.message, /missing|download/i)
        return undefined
      })
      assert.notEqual(absent?.status, 'ready')
    }
    return { vectors, preview, cosine, scores, topHit: result.hits[0].documentTitle, budget: { count, maxTokens } }
  } finally {
    await plugin.dispose()
  }
}

async function launch(phase, home, endpoint) {
  const log = join(home, phase + '.jsonl')
  const env = { ...process.env, DSH_HOME: home, DSH_TELEMETRY_DISABLED: '1', HF_SMOKE_PHASE: phase,
    HF_SMOKE_LOG: log, HF_SMOKE_ENDPOINT: endpoint, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' }
  for (const name of Object.keys(env)) {
    if (/^(?:HF_(?:ACCESS_TOKEN|TOKEN|ENDPOINT)|HUGGING_FACE_HUB_TOKEN|DSH_KNOWLEDGE_.*|NODE_(?:OPTIONS|USE_ENV_PROXY)|(?:ALL|HTTPS?)_PROXY)$/i.test(name)) delete env[name]
  }
  const child = fork(new URL(import.meta.url), [], { env, execArgv: [], windowsHide: true, timeout: 420_000 })
  let output
  child.once('message', value => { output = value })
  const [exit, signal] = await once(child, 'exit')
  assert.equal(exit, 0, phase + ' host failed (' + (signal ?? exit) + ')')
  assert.ok(output, 'Missing host result')
  const events = (await readFile(log, 'utf8')).trim().split('\n').map(line => JSON.parse(line))
  for (const bundle of ['smoke-hf-local.mjs', 'local-tokenizer-worker.mjs', 'embed-process.mjs', 'rerank-process.mjs']) {
    assert.ok(events.some(item => item.event === 'guard' && item.bundle === bundle), 'Missing fetch guard in ' + bundle)
  }
  assert.ok(!events.some(item => item.event === 'denied'), 'Unexpected fetch ' + JSON.stringify(events))
  return { ...output, fetches: events.filter(item => item.event === 'fetch').length }
}

async function main() {
  const { values } = parseArgs({ options: { models: { type: 'string' }, help: { type: 'boolean' }, interrupt: { type: 'boolean' } } })
  if (values.help || !values.models) {
    console.log([
      'Usage: node scripts/smoke-hf-local.mjs --models <directory> [--interrupt]',
      'Supply both q8 snapshots below this directory (' + Object.values(aliases).join(', ') + ').',
      'Each snapshot needs ' + files.join(', ') + '.',
      'Only the supplied files are read. Downloads use a temporary loopback mirror.',
      'Add --interrupt to simulate a versioned Hub and drop the first weights transfer after 1 MiB.',
    ].join('\n'))
    if (!values.help) process.exitCode = 1
    return
  }
  const home = await mkdtemp(join(tmpdir(), 'knowledge-hf-'))
  try {
    const { server, endpoint, requests } = await localMirror(resolve(values.models), values.interrupt)
    let initial
    try {
      initial = await launch('install', home, endpoint)
    } finally {
      server.close()
      server.closeAllConnections()
      await once(server, 'close')
    }
    assert.equal(requests.length, initial.fetches)
    assert.ok(!requests.some(item => item.rejected), 'Unexpected mirror request')
    if (values.interrupt) {
      assert.equal(requests.filter(item => item.resumed).length, 1, 'Expected one resumed ONNX transfer')
      assert.ok(requests.filter(item => item.file.endsWith('.onnx')).every(item => item.ref === fixtureRevision))
    }
    assert.deepEqual(requests.slice(0, 2).map(item => item.file).sort(), files.slice(0, 2).sort())
    for (const alias of Object.keys(aliases)) {
      const downloaded = requests.slice(2).filter(item => item.alias === alias && !item.metadata && !item.resumed).map(item => item.file)
      assert.deepEqual(downloaded.sort(), [...files].sort(), 'Expected exactly one download of each ' + alias + ' artifact')
    }
    const resumed = await launch('offline', home, endpoint)
    assert.equal(resumed.fetches, 0)
    assert.deepEqual(resumed.preview, initial.preview)
    const maxDrift = Math.max(...resumed.vectors.flatMap((v, row) => v.map((x, i) => Math.abs(x - initial.vectors[row][i]))))
    assert.ok(maxDrift < 1e-4, 'Cold-start embedding mismatch')
    console.log(JSON.stringify({
      node: process.version, platform: process.platform, aliases,
      installFetches: initial.fetches, metadataProbes: requests.filter(item => item.metadata).length,
      ...(values.interrupt ? { syntheticRevision: fixtureRevision, resumedAt: requests.find(item => item.resumed).start } : {}),
      offlineFetches: resumed.fetches, servedBytes: requests.reduce((n, item) => n + item.size, 0),
      dimensions: resumed.vectors[0].length, maxDrift, tokenizer: resumed.preview,
      query, cosine: resumed.cosine, rerankScores: resumed.scores, topHit: resumed.topHit, budget: resumed.budget,
      migration: true, deletionIsolation: true, missingModelChecks: true, lexicalAfterDelete: true,
    }, null, 2))
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  }
}

if (import.meta.main && !(process.send && process.env.HF_SMOKE_PHASE && process.env.HF_SMOKE_LOG)) {
  await main()
} else if (process.env.HF_SMOKE_PHASE && process.env.HF_SMOKE_LOG) {
  const { HF_SMOKE_PHASE: phase, HF_SMOKE_ENDPOINT: endpoint, HF_SMOKE_LOG: log, DSH_HOME: home } = process.env
  guardFetch(phase, endpoint, log)
  if (import.meta.main && process.send) {
    process.env.NODE_OPTIONS = '--import=' + import.meta.url
    process.send(await runHost(phase, endpoint, home))
  }
}
