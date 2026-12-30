#!/usr/bin/env node
// Compare the exact text delivered by two built checkouts using the same fixtures.
// node scripts/benchmark-evidence-budget.mjs [--root DIR] [--challenge|--workplace|--transfer] [--native] [--tokenizer DIR] [--per-query] [--check]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { CONFIG, fakeWebServer, metadataDomain } from './benchmark-fixture.mjs'
import { sourceBlocks } from './benchmark-source-references.mjs'

const { values } = parseArgs({
  options: {
    root: { type: 'string', default: fileURLToPath(new URL('../', import.meta.url)) },
    tokenizer: { type: 'string' }, challenge: { type: 'boolean' }, workplace: { type: 'boolean' },
    transfer: { type: 'boolean' },
    native: { type: 'boolean' }, 'per-query': { type: 'boolean' }, check: { type: 'boolean' },
  },
})
assert.notEqual(values.tokenizer, '', 'Pass the directory containing tokenizer.json and tokenizer_config.json')
const budgets = [256, 640, 1280]
const rounds = 3
const topK = 5
const selected = ['challenge', 'workplace', 'transfer'].filter(name => values[name])
assert(selected.length <= 1, 'Select only one fixture set')
const suite = selected[0] ?? 'development'
const { documents, questions, titleRequired } = await import('../benchmarks/evidence-budget/' +
  (suite === 'development' ? 'fixtures' : suite) + '.mjs')
const entries = Object.entries(documents)
const sha256 = createHash('sha256').update(JSON.stringify({ documents, questions, titleRequired })).digest('hex')
const expectedSha256 = {
  transfer: '080437974bec122fabc6d4ddbb6cbbb8f7a83b08f0565341c9f8530c09d082a6',
  workplace: 'afd69768ec94c8eb98ff023d214d98227b1bbdab079dc0e5f78942fc139d95d2',
  challenge: '57ac8f8589499c9758aabd5be5df03a25e4b8e6db0aa21fa28db06178c373683',
  development: '51de1178292135ca87f5e77650b787f04a67aa0a286b6e807bef71299a7354b6',
}[suite]
assert.equal(sha256, expectedSha256, 'Review changed fixtures and labels before comparing builds')
assert.equal(new Set(questions.map(([id]) => id)).size, questions.length)
for (const [id, query, labels] of questions) {
  assert.equal(labels.length === 0, id.startsWith('absent-'), id)
  for (const [source, quote] of labels) {
    assert(quote.length >= 5 && !query.includes(quote), id)
    assert.deepEqual(entries.filter(([, [, body]]) => body.includes(quote)).map(([key]) => key), [source], id)
    assert(!entries.some(([, [title]]) => title.includes(quote)), id)
  }
}

// Ignore repeated boilerplate in source labels and tool instructions. Only
// count exact overlapping 32-code-unit strings present in the original corpus.
function *shingles(text) {
  for (let i = 32; i <= text.length; i++) yield text.slice(i - 32, i)
}
const corpus = new Set()
for (const [, [, body]] of entries) for (const gram of shingles(body)) corpus.add(gram)
function redundancy(text) {
  const seen = new Set()
  let total = 0
  for (const gram of shingles(text)) {
    if (!corpus.has(gram)) continue
    total++
    seen.add(gram)
  }
  return { total, repeated: total - seen.size }
}

// All labels refer to real ingested documents. Attribute each quoted answer
// to the preceding source label. Do not credit a document found only in JSON.
function inspect(text, idToKey, labels, bindings, options) {
  const blocks = sourceBlocks(text, bindings, options).map(({ docId, text }) => {
    assert(idToKey.has(docId), 'Unexpected document reference')
    return { key: idToKey.get(docId), text }
  })
  const sources = [...new Set(blocks.map(b => b.key))]
  const visible = labels.map(([key, quote]) => blocks.some(b => b.key === key && b.text.includes(quote)))
  if (!titleRequired) return { sources, visible }
  const withTitle = labels.map(([key, quote]) => blocks.some(b =>
    b.key === key && b.text.includes(quote) && b.text.includes(documents[key][0])))
  return { sources, visible, withTitle }
}

// Diagnostic prefix only. Native budgets are tested via separate tool calls.
function prefix(text, limit, estimate) {
  if (estimate(text) <= limit) return text
  let lo = 0, hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (estimate(text.slice(0, mid)) <= limit) lo = mid
    else hi = mid - 1
  }
  if (/[\ud800-\udbff]/.test(text[lo - 1])) lo--
  return text.slice(0, lo)
}

// Resolve the pure JS tokenizer already used by the target's transformers.js.
// Read only local JSON data. Do not load a model, remote code or chat template.
async function localTokenizer(directory, require) {
  const [json, configJson] = await Promise.all(['tokenizer.json', 'tokenizer_config.json']
    .map(name => readFile(resolve(directory, name))))
  const definition = JSON.parse(json.toString('utf8'))
  const config = JSON.parse(configJson.toString('utf8'))
  const dependency = createRequire(require.resolve('@huggingface/transformers'))
  const { Tokenizer } = dependency('@huggingface/tokenizers')
  const tokenizer = new Tokenizer(definition, config)
  const encode = text => tokenizer.encode(text, { add_special_tokens: false }).ids.length
  assert.equal(encode(''), 0, 'Expected no automatic special tokens')
  return {
    encode,
    info: {
      implementation: '@huggingface/tokenizers', modelType: definition.model.type,
      tokenizerClass: config.tokenizer_class, addSpecialTokens: false,
      sha256: createHash('sha256').update(json).digest('hex'),
      configSha256: createHash('sha256').update(configJson).digest('hex'),
    },
  }
}

const round = n => Math.round(n * 10000) / 10000
const sum = (rows, fn) => rows.reduce((total, row) => total + fn(row), 0)
const mean = (rows, fn) => round(sum(rows, fn) / rows.length)
const count = bits => bits.filter(Boolean).length
function coverage(positive, get) {
  return {
    visibleSpans: sum(positive, r => count(get(r))),
    visibleRecall: mean(positive, r => count(get(r)) / r.visible.length),
    complete: positive.filter(r => get(r).every(Boolean)).length,
  }
}
function summary(rows, durations, automatic, limit) {
  const positive = rows.filter(r => r.visible.length)
  const negative = rows.filter(r => !r.visible.length)
  const tokens = sum(positive, r => r.tokens)
  const total = sum(positive, r => r.redundancy.total)
  const repeated = sum(positive, r => r.redundancy.repeated)
  const visible = coverage(positive, r => r.visible)
  const encoded = rows[0].tokenizerTokens !== undefined
  durations.sort((a, b) => a - b)
  const percentile = p => round(durations[Math.ceil(durations.length * p) - 1])
  return {
    questions: positive.length,
    expectedSpans: sum(positive, r => r.visible.length),
    ...(!automatic ? { documentRecallAt5: mean(positive, r => r.expected.filter(k => r.hits.includes(k)).length / r.expected.length) } : {}),
    visibleDocumentRecall: mean(positive, r => r.expected.filter(k => r.sources.includes(k)).length / r.expected.length),
    ...visible,
    ...(titleRequired ? { titleAndBody: coverage(positive, r => titleRequired.includes(r.id) ? r.withTitle : r.visible) } : {}),
    estimatedLimit: limit, tokens, meanTokens: mean(positive, r => r.tokens), maxTokens: Math.max(...rows.map(r => r.tokens)),
    ...(encoded ? {
      tokenizerTokens: sum(positive, r => r.tokenizerTokens),
      maxTokenizerTokens: Math.max(...rows.map(r => r.tokenizerTokens)),
      tokenizerOverLimit: rows.filter(r => r.tokenizerTokens > limit).map(r => r.id),
    } : {}),
    spansPerThousandTokens: tokens === 0 ? null : round(visible.visibleSpans * 1000 / tokens),
    sourceShingles: total, repeatedSourceShingles: repeated,
    repeatedSourceFraction: total === 0 ? null : round(repeated / total),
    prefix: Object.fromEntries(budgets.map(k => [k, coverage(positive, r => r.prefix[k])])),
    noAnswer: {
      questions: negative.length,
      withSources: negative.filter(r => r.sources.length).map(r => r.id),
      ...(automatic ? { injected: negative.filter(r => r.tokens > 0).map(r => r.id) } : {}),
      tokens: sum(negative, r => r.tokens),
      ...(encoded ? { tokenizerTokens: sum(negative, r => r.tokenizerTokens) } : {}),
    },
    latencyMs: { calls: durations.length, p50: percentile(0.5), p95: percentile(0.95) },
    ...(values['per-query'] ? { rows } : {}),
  }
}

function schemaSize(schemas, estimate, tokenizer) {
  // Use the host's registered, model-facing definitions. Output validators and
  // execution callbacks do not appear here. Provider-specific framing varies.
  const size = value => {
    const json = JSON.stringify(value)
    return {
      bytes: Buffer.byteLength(json), tokens: estimate(json),
      ...(tokenizer ? { tokenizerTokens: tokenizer.encode(json) } : {}),
    }
  }
  return {
    count: schemas.length, ...size(schemas),
    byTool: Object.fromEntries(schemas.map(schema => [schema.name, size(schema)])),
  }
}

function check(report) {
  // Baseline estimated costs are from 6be6916 on each fixed corpus.
  // Keep wall-clock times out of CI. Only apply these gates to candidates.
  const floors = {
    transfer: { all: 16, manualCost: 17950, autoCost: 7907, manualFraction: 0.75, auto: 11, negatives: 2, native: [10, 15, 16] },
    workplace: { all: 16, manualCost: 22145, autoCost: 5602 },
    challenge: { all: 18, manualCost: 23835, autoCost: 5436 },
    development: { all: 24, manualCost: 28606, autoCost: 6937 },
  }[suite]
  const complete = result => (titleRequired ? result.titleAndBody : result).complete
  assert.equal(complete(report.manual), floors.all, 'Incomplete default search evidence')
  assert.equal(report.manual.documentRecallAt5, 1, 'Missing default search document')
  assert(report.manual.tokens <= floors.manualCost * (floors.manualFraction ?? 0.5), 'Default search exceeded cost target')
  assert(complete(report.automatic) >= (floors.auto ?? floors.all), 'Automatic evidence regressed')
  assert(report.automatic.tokens <= floors.autoCost * 0.9, 'Automatic search must save at least 10% on this fixture')
  assert(report.automatic.noAnswer.injected.length <= (floors.negatives ?? 0), 'Excess automatic injections on missing answers')
  if (report.native) {
    if (report.fullContext) assert.equal(complete(report.fullContext), floors.all, 'Incomplete fullContext evidence')
    for (const [index, limit] of budgets.entries()) {
      const result = report.native[limit]
      assert.equal(result.documentRecallAt5, 1, 'Native rendering lost structured hits at ' + limit)
      assert(complete(result) >= (floors.native?.[index] ?? floors.all), 'Incomplete native evidence at ' + limit)
    }
  }
}

const home = await mkdtemp(join(tmpdir(), 'dsh-budget-'))
process.env.DSH_HOME = home
process.env.DSH_TELEMETRY_DISABLED = '1'
let ctx
try {
  const require = createRequire(resolve(values.root, 'package.json'))
  const tokenizer = values.tokenizer ? await localTokenizer(values.tokenizer, require) : undefined
  // The optional audit tokenizer may differ from the host's actual budget.
  // Keep legacy estimate statistics, but enforce the selected unit on every round.
  const hostDir = process.env.DSH_KNOWLEDGE_TOKENIZER_DIR?.trim()
  const hostTokenizer = hostDir
    ? (tokenizer && resolve(values.tokenizer) === resolve(hostDir) ? tokenizer : await localTokenizer(hostDir, require))
    : undefined
  const load = id => import(pathToFileURL(require.resolve(id)).href)
  const { Context } = await load('@deepseek-ai/cordis')
  const { ToolCallId } = await load('@deepseek-ai/dsh-llm')
  const { default: PersistedSessionDataService } = await load('@deepseek-ai/dsh-session-data-persisted')
  const { default: SessionProjectionRegistry } = await load('@deepseek-ai/dsh-session-projection')
  const { default: SystemPrompt } = await load('@deepseek-ai/dsh-system-prompt')
  const { default: ToolRuntime, projectToolSchema } = await load('@deepseek-ai/dsh-tools')
  const NativeToolRegistry = await load('@deepseek-ai/dsh-tool-registry-native')
  const { KnowledgeService, estimateContextTokens: estimate } = await load('./lib/knowledge/index.js')
  const tools = await load('./lib/tool-knowledge/index.js')
  ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => metadataDomain() })
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(NativeToolRegistry)
  await ctx.plugin(KnowledgeService, { ...CONFIG, chunkStorePath: join(home, 'chunks.sqlite') })
  await ctx.plugin(tools)
  const service = ctx.get('knowledge')
  await service.whenReady()
  assert(service.store.retrievalLane, 'SQLite required')
  const { id: baseId } = await service.createBase({ name: 'Field records' })
  const idToKey = new Map()
  let chunks = 0
  for (const [key, [title, content]] of entries) {
    const doc = await service.addTextDocument({ baseId, title, content })
    assert(doc.chunkCount > 0 && !idToKey.has(doc.id), key)
    chunks += doc.chunkCount
    idToKey.set(doc.id, key)
  }
  await service.waitForIdle()

  let sequence = 0
  const rankings = new Map()
  async function manual(query, options) {
    const args = { query, mode: 'lexical', topK, ...options }
    const id = ToolCallId('budget-' + ++sequence)
    const start = performance.now()
    const batch = await ctx.tools.execute({
      signal: new AbortController().signal,
      calls: [{ type: 'tool-call', id, name: 'knowledge_search', arguments: JSON.stringify(args) }],
    })
    const elapsed = performance.now() - start
    const [{ callId, result }] = batch.results
    assert.equal(callId, id)
    const text = result.content.map(block => block.text).join('\n')
    assert(!result.isError, text)
    assert(result.value.retrieval.lexical.succeeded && result.value.mode === 'lexical', query)
    const ids = result.value.hits.map(hit => hit.chunkId)
    if (!rankings.has(query)) rankings.set(query, ids)
    else assert.deepEqual(ids, rankings.get(query), 'Unexpected change to structured ranking for ' + query)
    const hits = result.value.hits.map(hit => idToKey.get(hit.docId))
    assert(hits.every(Boolean), query)
    return { text, elapsed, hits, bindings: result.value.hits }
  }
  async function automatic(query) {
    const agent = { id: 'auto-' + ++sequence, inject() {} }
    const message = { id: agent.id, role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: query }] }
    const start = performance.now()
    const response = await ctx.waterfall(agent, 'agent/pre-step',
      { agent, messages: [message], signal: new AbortController().signal },
      async () => ({ kind: 'enter', messages: [message], startsRequestSeries: true }))
    const elapsed = performance.now() - start
    assert.equal(response.kind, 'enter')
    const background = response.messages.filter(m => m.source.kind === 'dsh-knowledge')
    assert(background.length <= 1)
    return { text: background.flatMap(m => m.content.map(b => b.text)).join('\n'), elapsed }
  }
  async function measure(auto, options = {}) {
    const rows = [], durations = [], rendered = []
    const limit = auto ? 640 : options.maxTokens ?? 8192
    for (let turn = 0; turn <= rounds; turn++) {
      for (const [id, query, labels] of questions) {
        const { text, elapsed, hits, bindings } = auto ? await automatic(query) : await manual(query, options)
        const tokens = estimate(text)
        assert(text.isWellFormed(), id)
        const charged = hostTokenizer ? hostTokenizer.encode(text) : tokens
        assert(charged <= limit, id + ' exceeds token limit ' + limit + ' at ' + charged)
        if (turn === 0) continue
        durations.push(elapsed)
        if (turn !== 1) continue
        const evidence = inspect(text, idToKey, labels, bindings, { service })
        if (!auto) assert(evidence.sources.every(key => hits.includes(key)), 'Unranked source for ' + id)
        if (tokenizer) rendered.push(text)
        rows.push({
          id, tokens, hits,
          expected: [...new Set(labels.map(([key]) => key))],
          ...evidence, redundancy: redundancy(text),
          prefix: Object.fromEntries(budgets.map(k => [k, inspect(prefix(text, k, estimate), idToKey, labels, bindings, { prefix: true }).visible])),
        })
      }
    }
    if (tokenizer) rows.forEach((row, i) => { row.tokenizerTokens = tokenizer.encode(rendered[i]) })
    return summary(rows, durations, auto, limit)
  }
  const schemas = ctx.tools.getAll().filter(tool => tool.name.startsWith('knowledge_'))
    .map(tool => projectToolSchema(tool, true))
  const search = schemas.find(schema => schema.name === 'knowledge_search')
  assert(search, 'knowledge_search must be visible')
  if (values.native) assert(search.parameters.properties.maxTokens, 'Omit --native for builds without maxTokens')
  const report = {
    suite,
    sha256, node: process.version, documents: entries.length, chunks, rounds, topK,
    ...(hostTokenizer ? { budgetTokenizer: hostTokenizer.info } : {}),
    ...(tokenizer ? { tokenizer: tokenizer.info } : {}),
    schemas: schemaSize(schemas, estimate, tokenizer),
    manual: await measure(false),
    automatic: await measure(true),
  }
  if (values.native) {
    if (search.parameters.properties.fullContext) report.fullContext = await measure(false, { fullContext: true })
    report.native = {}
    for (const maxTokens of budgets) report.native[maxTokens] = await measure(false, { maxTokens })
  }
  console.log(JSON.stringify(report, null, 2))
  if (values.check) check(report)
} finally {
  try { await ctx?.fiber.dispose() }
  finally { await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) }
}
