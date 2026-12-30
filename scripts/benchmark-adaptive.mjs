#!/usr/bin/env node
// One arm matrix, with no per-case output. See benchmarks/adaptive-retrieval/protocol.md.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { CONFIG, fakeWebServer, metadataDomain } from './benchmark-fixture.mjs'
import { sourceBlocks } from './benchmark-source-references.mjs'

const { values } = parseArgs({ options: {
  root: { type: 'string', default: '.' }, reference: { type: 'boolean' },
  records: { type: 'string' }, sha256: { type: 'string' }, tokenizer: { type: 'string' },
  'local-models': { type: 'string' }, python: { type: 'string' },
  'reader-only': { type: 'string' },
} })
assert(values.tokenizer && values.records && values['local-models'], 'Pass --records, --tokenizer and --local-models')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const hash = sha(await readFile(values.records))
if (values.sha256) assert.equal(hash, values.sha256, 'Unexpected fixture')
const { documents, questions } = await import(pathToFileURL(resolve(values.records)).href)
const require = createRequire(resolve(values.root, 'package.json'))
const load = id => import(pathToFileURL(require.resolve(id)).href)
const dependency = createRequire(require.resolve('@huggingface/transformers'))
const { Tokenizer } = dependency('@huggingface/tokenizers')
const directory = resolve(values.tokenizer)
const json = await readFile(join(directory, 'tokenizer.json'))
const configJson = await readFile(join(directory, 'tokenizer_config.json'))
const tokenizer = new Tokenizer({ ...JSON.parse(json), padding: null, truncation: null }, JSON.parse(configJson))
const count = text => tokenizer.encode(text, { add_special_tokens: false }).ids.length
const pythonProgram = [
  'import json,sys,tokenizers',
  't=tokenizers.Tokenizer.from_file(sys.argv[1])',
  't.no_truncation()',
  't.no_padding()',
  'texts=json.loads(sys.stdin.buffer.read())',
  'print(json.dumps([tokenizers.__version__,[len(t.encode(s,add_special_tokens=False).ids) for s in texts]]))',
].join('\n')
const budgets = [128, 256, 640]
const arms = {
  hybrid: {mode:'hybrid'}, linked: {mode:'hybrid',multiHop:true},
  forced: {mode:'hybrid',semantic:true,multiHop:true},
}
process.env.DSH_KNOWLEDGE_TOKENIZER_DIR = directory
if (!values.reference) {
  arms.adaptive = {mode:'hybrid',adaptive:true}
  arms.chain = {...arms.adaptive,multiHop:true}
  arms.screened = {...arms.chain,requireEvidence:true}
}
delete process.env.DSH_KNOWLEDGE_QA_DIR
if (values['reader-only']) {
  assert(!values.reference)
  process.env.DSH_KNOWLEDGE_QA_DIR = resolve(values['reader-only'])
  for (const arm of Object.keys(arms)) if (arm !== 'screened') delete arms[arm]
}
function inspect(text, labels, keys, hits, service) {
  const blocks = sourceBlocks(text, hits, {
    service, acceptDocId: id => /^[a-f0-9-]{36}$/iu.test(id) && keys.has(id),
  }).map(b => [keys.get(b.docId), b.text])
  return { shown: blocks.length > 0, spans: labels.filter(([src, quote]) =>
    blocks.some(([key, body]) => key === src && body.includes(quote))).length }
}
function aggregate(rows) {
  const positives = rows.filter(r => r.n > 0)
  const sum = (list, fn) => list.reduce((n, item) => n + Number(fn(item)), 0)
  const ms = rows.flatMap(r => r.ms).sort((a, b) => a - b)
  const report = {
    n: rows.length, positives: positives.length, required: sum(positives, r => r.n),
    retrieved: sum(positives, r => r.found), first: sum(positives, r => r.first),
    allDocs: sum(positives, r => r.found === r.n), linked: sum(rows, r => r.linked),
    negatives: rows.length-positives.length,
    withheld: sum(rows, r => !r.n && r.status === 'insufficient'),
    falseRefusals: sum(positives,r => r.status === 'insufficient'),
    unavailable: sum(rows, r => r.status === 'unavailable'),
    changedOrder: sum(rows, r => r.changed), changedFirst: sum(rows, r => r.changedFirst),
    triggered: sum(rows, r => r.route === 'focus'), samples: ms.length,
    reader: sum(rows, r => r.reader === true),
    meanMs: +(sum(ms, x => x)/ms.length).toFixed(3),
    focused: sum(rows, r => r.focused), medianMs: +ms[Math.floor(ms.length / 2)].toFixed(2),
    p95Ms: +ms[Math.ceil(ms.length * 0.95) - 1].toFixed(2),
  }
  for (const b of budgets) {
    report[b] = {
      renderMeanMs: +(sum(rows, r => r[b].ms)/rows.length).toFixed(3),
      visible: sum(positives, r => r[b].spans),
      complete: sum(positives, r => r[b].spans === r.n),
      compliantComplete: sum(positives, r => r[b].spans === r.n && r[b].tokens <= b),
      over: sum(rows, r => r[b].tokens > b), max: Math.max(...rows.map(r => r[b].tokens)),
      tokens: sum(rows, r => r[b].tokens), negativeShown: sum(rows, r => !r.n && r[b].shown),
    }
  }
  return report
}
const home = await mkdtemp(join(tmpdir(), 'dsh-semantic-'))
process.env.DSH_HOME = home
process.env.DSH_TELEMETRY_DISABLED = '1'
let fiber
try {
  const config = { ...CONFIG, embeddingModel: 'Xenova/bge-small-zh-v1.5', embeddingProvider: 'local',
    localModelCacheDir: join(home, 'models'), chunkStorePath: join(home, 'chunks.sqlite') }
  const dest = join(config.localModelCacheDir, config.embeddingModel)
  await mkdir(join(dest, 'onnx'), { recursive: true })
  const files = {}
  for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
    const source = join(values['local-models'], config.embeddingModel, file)
    assert((await stat(source)).size > (file.endsWith('.onnx') ? 1024 * 1024 : 0))
    await copyFile(source, join(dest, file))
    files[file] = sha(await readFile(source))
  }
  const { Context } = await load('@deepseek-ai/cordis')
  const { KnowledgeService, embedTexts } = await load('./lib/knowledge/index.js')
  const { renderKnowledgeSearchResult } = await load('./lib/tool-knowledge/index.js')
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => metadataDomain() })
  fiber = await ctx.plugin(KnowledgeService, config)
  const service = ctx.get('knowledge')
  await service.whenReady()
  assert(service.store.retrievalLane)
  const [probe] = await embedTexts('local', '', config.embeddingModel, '', ['warmup'])
  assert.equal(probe.length, 512)
  const { id: baseId, name } = await service.createBase({ name: 'Field records' })
  const keys = new Map()
  let chunks = 0
  // UUID text changes the budget. In this offline, throwaway fixture only,
  // give both snapshots an identical sequence, independent of any question.
  const random = crypto.randomUUID
  let serial = 0
  try {
    crypto.randomUUID = () => {
      const h = sha('adaptive-fixture-v1/' + ++serial)
      return [h.slice(0,8),h.slice(8,12),'4'+h.slice(13,16),'a'+h.slice(17,20),h.slice(20,32)].join('-')
    }
    for (const [key, [title, content]] of Object.entries(documents)) {
      const doc = await service.addTextDocument({ baseId, title, content })
      assert(doc.chunkCount && !doc.embeddingError)
      keys.set(doc.id, key)
      chunks += doc.chunkCount
    }
  } finally {
    crypto.randomUUID = random
  }
  assert(serial >= keys.size && keys.size === Object.keys(documents).length)
  const data = []
  const entries = Object.entries(arms)
  const ask = (query, flags) => service.search({ baseId, query, topK: 5, groupByDocument: true, ...flags }, { invocation: true })
  const rows = Object.fromEntries(entries.map(([key]) => [key, []]))
  for (const [, flags] of entries) {
    const res = await ask('warmup 检索性能预热', flags)
    for (const maxTokens of budgets) renderKnowledgeSearchResult(res, () => name, {maxTokens})
  }
  for (let repeat = 0; repeat < 3; repeat++) {
    for (let i = 0; i < questions.length; i++) {
      const [id, query, labels] = questions[i]
      const seen = new Map()
      for (let j = 0; j < entries.length; j++) {
        const [arm, flags] = entries[(i + repeat + j) % entries.length]
        const t = performance.now()
        const result = await ask(query, flags)
        const ms = performance.now() - t
        assert(result.retrieval.lexical.succeeded && result.retrieval.vector.succeeded)
        const hits = result.hits.map(h => keys.get(h.docId))
        assert(hits.length <= 5 && new Set(hits).size === hits.length && !hits.includes(undefined))
        if (repeat) { rows[arm][i].ms.push(ms); continue }
        const row = { group: id.split('-')[0], lang: id.split('-')[1], n: labels.length, ms:[ms],
          status: result.evidenceStatus, route: result.semanticRoute, reader: result.evidenceReader,
          linked: result.hits.some(h => h.hop), focused: result.hits.some(h => h.semanticFocus !== undefined),
          found: labels.filter(([key]) => hits.includes(key)).length,
          first: labels.some(([key]) => hits[0] === key) }
        for (const maxTokens of budgets) {
          const t0 = performance.now()
          const text = renderKnowledgeSearchResult(result, () => name, { maxTokens })
          const time = performance.now()-t0
          const item = { ...inspect(text, labels, keys, result.hits, service), tokens: count(text), ms: time }
          row[maxTokens] = item
          data.push({ text, item })
        }
        rows[arm].push(row)
        seen.set(arm,hits)
      }
      for (const [arm,hits] of seen) {
        const reference = values['reader-only'] ? hits : seen.get(arm === 'screened' ? 'chain' : arms[arm].multiHop ? 'linked' : 'hybrid')
        rows[arm][i].changed = hits.join('|') !== reference.join('|')
        rows[arm][i].changedFirst = hits[0] !== reference[0]
      }
    }
  }
  const report = { hash, node: process.version, documents: keys.size, chunks, model: config.embeddingModel,
    files, tokenizer: sha(json), tokenizerConfig: sha(configJson), displays: data.length,
    idDigest: sha(JSON.stringify([...keys])), uuidCalls: serial, repeats: 3,
    readerOnly: !!values['reader-only'],
    reference: !!values.reference, arms: {} }
  if (values.python) {
    const saved = spawnSync(values.python, ['-c', pythonProgram, join(directory, 'tokenizer.json')],
      { input: JSON.stringify(data.map(d => d.text)), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
    assert.equal(saved.status, 0, 'Independent recount unavailable')
    const [version, counts] = JSON.parse(saved.stdout)
    assert.equal(data.length, counts.length)
    const diff = data.map((d, i) => counts[i] - d.item.tokens)
    report.recount = { version, mismatches: diff.filter(x => x !== 0).length,
      minDelta: Math.min(...diff), maxDelta: Math.max(...diff) }
    data.forEach(({ item }, i) => { item.tokens = counts[i] })
  }
  for (const [arm, list] of Object.entries(rows)) {
    const grouped = Object.groupBy(list, row => row.group)
    report.arms[arm] = { all: aggregate(list), language: Object.fromEntries(
      Object.entries(Object.groupBy(list,r=>r.lang)).map(([g,subset])=>[g,aggregate(subset)])), groups: Object.fromEntries(
      Object.entries(grouped).map(([g, subset]) => [g, aggregate(subset)])) }
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  try { await fiber?.dispose() } finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}
