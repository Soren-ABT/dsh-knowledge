#!/usr/bin/env node
// End-to-end Chinese evidence benchmark against a freshly built plugin.
// Usage: node scripts/benchmark-zh-evidence.mjs pilot|evaluation [--auto] [--per-query] [--local-models DIR] [--check]
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { copyFile, mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseArgs } from 'node:util'
import { documents } from '../benchmarks/zh-evidence/corpus.mjs'
import { CONFIG, fakeWebServer, metadataDomain } from './benchmark-fixture.mjs'

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: { auto: { type: 'boolean' }, 'per-query': { type: 'boolean' }, 'local-models': { type: 'string' }, check: { type: 'boolean' } },
})
const [split] = positionals
assert(positionals.length === 1 && ['pilot', 'evaluation'].includes(split), 'Pass pilot or evaluation')
assert(!values.check || split === 'pilot', '--check uses the pilot split only')
const local = values['local-models']
assert.notEqual(local, '', 'Pass the cache directory after --local-models')
const questions = JSON.parse(await readFile(new URL(`../benchmarks/zh-evidence/${split}.json`, import.meta.url), 'utf8'))
assert.equal(questions.length, split === 'pilot' ? 26 : 36)
const entries = Object.entries(documents)
const seen = new Set()
for (const [id, category, query, labels] of questions) {
  assert.ok(!seen.has(id) && query.trim().length > 0, id)
  seen.add(id)
  assert.equal(Object.keys(labels).length === 0, category === '无答案', id)
  assert.equal(Object.keys(labels).length > 1, category === '跨文档', id)
  // A unique, verbatim snippet plus the document ID prevents visible query
  // text, repeated titles or different rows from satisfying the label.
  for (const [key, quote] of Object.entries(labels)) {
    assert(quote.length >= 6 && !query.includes(quote) && documents[key]?.[1].includes(quote), id)
    assert.equal(entries.filter(([, [, body]]) => body.includes(quote)).length, 1, id)
  }
}

// Additional office records are distractors ONLY. Headings keep records as
// separate chunks when imported through the same service as the hand-written
// documents. Their vocabulary includes common confounders with high frequency.
function background() {
  const sites = ['白帆', '石泉', '北港', '石桥', '江城', '海阳', '青浦', '临河']
  const records = [
    '早班采集设备已连接，替换旧传感器后重新校正。实验记录由项目负责人签收。',
    '周末只开放校内预约，累计登记仪器使用时间六十小时。下周调整值守人员。',
    '离线数据已合并，队列积压恢复正常，日志副本按月归档。待核对时间戳。',
    '复核测试集图像，补录采集时间和样本编号。下一批由合作单位核对。',
    '冬季观测中断记录已移交。现场检查后暂缓清洗。申请增派人员处理故障。',
    '平台导出文件耗时过长，暂时通过调整缓存解决。配置在次日生效。',
    '工作日安排志愿者进行对照实验，按上周顺序分组。汇总表保留中位数。',
    '值班员签退后关闭入口照明。检查现场所有仪器电源，提交本月维护费用清单。',
  ]
  return Array.from({ length: 32 }, (_, i) => {
    const title = `${sites[i % sites.length]}中心第${Math.floor(i / sites.length) + 1}期值班簿`
    const content = Array.from({ length: 66 }, (_, j) =>
      `## 记录 ${i + 1}-${j + 1}\n${records[(j + i) % records.length]} 本班核对${(j * 13 + i) % 51 + 1}项。`).join('\n')
    return [`bg-${i}`, [title, content]]
  })
}

function summarize(rows) {
  const mean = fn => rows.reduce((sum, row) => sum + Number(fn(row)), 0) / rows.length
  const summary = {
    questions: rows.length,
    expectedDocuments: rows.reduce((sum, row) => sum + row.documentRanks.length, 0),
    documentHitAt1: mean(row => row.documentRanks.includes(1)),
    documentMrrAt5: mean(row => Math.max(...row.documentRanks.map(rank => rank ? 1 / rank : 0))),
    evidenceMrrAt5: mean(row => Math.max(...row.evidenceRanks.map(rank => rank ? 1 / rank : 0))),
  }
  for (const k of [1, 3, 5]) {
    const found = ranks => ranks.filter(rank => rank && rank <= k).length
    summary[`documentRecallAt${k}`] = mean(row => found(row.documentRanks) / row.documentRanks.length)
    summary[`visibleRecallAt${k}`] = mean(row => found(row.evidenceRanks) / row.evidenceRanks.length)
    summary[`completeAt${k}`] = rows.filter(row => found(row.evidenceRanks) === row.evidenceRanks.length).length
  }
  return summary
}

// Read only the labels and text actually delivered. In a tight token budget
// the renderer drops the base and title, leaving docId as the first field.
function automaticExcerpts(text, keyById) {
  const sections = text.split(/^\[source: /mu).slice(1)
  return sections.map(section => {
    const label = /^([^\]\r\n]+)\] /u.exec(section)
    const id = label?.[1].match(/(?:^|; )docId=([^;\s]+);/u)
    const key = keyById.get(id?.[1])
    const format = !id ? 'malformed' : !key ? 'unknown' : id.index === 0 ? 'compact' : 'full'
    return { key, format, body: label ? section.slice(label[0].length) : '' }
  })
}

if (values.auto) {
  const probe = automaticExcerpts('Header\n[source: Base; docId=a; chunkId=x; title=B] one\n\n'
    + '[source: docId=b; chunkId=y; chunkIndex=3] two\nthree\n'
    + '[source: Base] ; docId=a; body only', new Map([['a', 'first'], ['b', 'second']]))
  assert.deepEqual(probe.map(hit => [hit.key, hit.format, hit.body.trim()]), [
    ['first', 'full', 'one'], ['second', 'compact', 'two\nthree'], [undefined, 'malformed', '; docId=a; body only'],
  ])
}

// Compare only the lexical pilot to checked-in floors. Keep the evaluation
// split and platform-dependent local inference out of tuning and CI gates.
function checkPilot(report) {
  const failures = []
  const minimum = {
    small: { documentHitAt1: 0.95, evidenceMrrAt5: 0.95, completeAt3: 20, completeAt5: 20 },
    large: { documentHitAt1: 0.95, evidenceMrrAt5: 0.95, completeAt3: 20, completeAt5: 20 },
  }
  assert.equal(report.sha256, 'a059797ad025c8ef2df5ae64ca4a3446ca434b007354b23c30d120783a003d1f',
    'Chinese pilot fixtures changed. Review labels and floors before replacing the fingerprint.')
  for (const [stage, floors] of Object.entries(minimum)) {
    const { all, noAnswer, automatic } = report[stage]
    if (values.auto && automatic?.complete !== 20) {
      failures.push(`${stage}.automatic.complete expected 20, got ${automatic?.complete}`)
    }
    for (const [metric, floor] of Object.entries(floors)) {
      if (!(all[metric] >= floor)) failures.push(`${stage}.${metric} expected >= ${floor}, got ${all[metric]}`)
    }
    const { injected } = noAnswer
    if (injected.length) {
      failures.push(`${stage}.noAnswer automatic injections: ${injected.join(', ')}`)
    }
  }
  if (failures.length) throw new Error([...failures, 'Use --per-query to inspect missing evidence.'].join('\n'))
}

const home = await mkdtemp(join(tmpdir(), 'dsh-zh-evidence-'))
process.env.DSH_HOME = home
process.env.DSH_TELEMETRY_DISABLED = '1'
let fiber
try {
  const config = { ...CONFIG }
  if (local) {
    config.embeddingModel = 'Xenova/bge-small-zh-v1.5'
    config.embeddingProvider = 'local'
    config.localModelCacheDir = join(home, 'models')
    const root = join(config.localModelCacheDir, config.embeddingModel)
    await mkdir(join(root, 'onnx'), { recursive: true })
    for (const file of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
      const source = join(local, config.embeddingModel, file)
      assert.ok((await stat(source)).size > (file.endsWith('.onnx') ? 1024 * 1024 : 0), 'Missing asset ' + file)
      await copyFile(source, join(root, file))
    }
  }
  // Set DSH_HOME before the host or plugin could resolve storage locations.
  const { Context } = await import('@deepseek-ai/cordis')
  const { KnowledgeService, serializeContextWindow, embedTexts } = await import('../lib/knowledge/index.js')
  const { buildAutoRetrieveMessage, renderKnowledgeSearchResult } = await import('../lib/tool-knowledge/index.js')
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => metadataDomain() })
  fiber = await ctx.plugin(KnowledgeService, config)
  const service = ctx.get('knowledge')
  await service.whenReady()
  if (local) {
    const [probe] = await embedTexts('local', '', config.embeddingModel, '', ['中文证据样本'])
    assert.equal(probe.length, 512)
  }
  const lane = service.store.retrievalLane
  assert.ok(lane, 'SQLite required')
  const { id: baseId, name } = await service.createBase({ name: '中文证据样本' })
  const keyById = new Map()

  async function add(list) {
    for (const [key, [title, content]] of list) {
      const doc = await service.addTextDocument({ baseId, title, content })
      assert(doc.chunkCount > 0 && !keyById.has(doc.id), key)
      assert(!doc.embeddingError, doc.embeddingError)
      keyById.set(doc.id, key)
    }
  }

  async function measure(stage, mode) {
    const rows = []
    const negatives = []
    const automatic = []
    for (const [id, category, query, labels] of questions) {
      if (category === '无答案') {
        if (mode !== 'lexical') continue
        // Related background may be helpful even when no document answers
        // the exact question. Count injections, never infer hallucinations.
        const response = await buildAutoRetrieveMessage(service, { id: `zh-${stage}-${id}`, inject() {} }, query)
        negatives.push({ id, injected: response !== undefined })
        continue
      }
      const result = await service.search({ baseId, query, mode, topK: 5 })
      assert.equal(result.mode, mode, JSON.stringify(result.retrieval))
      if (mode !== 'vector') assert.ok(result.retrieval.lexical.succeeded, id)
      if (mode !== 'lexical') assert.ok(result.retrieval.vector.succeeded && result.retrieval.vector.returnedCount, id)
      const observed = result.hits.map(hit => keyById.get(hit.docId))
      assert.ok(observed.every(Boolean), id)
      const rendered = renderKnowledgeSearchResult(result, () => name)
      const windows = result.hits.map(hit => serializeContextWindow(hit.contextWindow))
      const expected = Object.keys(labels)
      const documentRanks = expected.map(key => observed.indexOf(key) + 1)
      const evidenceRanks = expected.map(key => observed.findIndex((hit, i) =>
        hit === key && windows[i].includes(labels[key]) && rendered.includes(windows[i])) + 1)
      rows.push({ id, category, expected, observed, documentRanks, evidenceRanks })
      if (values.auto && mode === 'lexical') {
        // Each expected quote was verified unique to its document above.
        // Measure the final, budgeted prompt on a fresh agent, separately
        // from explicit search and without sharing follow-up history.
        const response = await buildAutoRetrieveMessage(service, { id: `zh-${stage}-auto-${id}`, inject() {} }, query)
        const text = response?.message.content[0].text ?? ''
        const excerpts = automaticExcerpts(text, keyById)
        const visible = expected.filter(key => excerpts.some(hit => hit.key === key && hit.body.includes(labels[key])))
        const missing = expected.filter(key => !visible.includes(key)).map(key => ({
          key,
          reason: !response ? 'no-injection' : excerpts.some(hit => hit.key === key)
            ? 'quote-not-visible' : 'document-not-labelled',
        }))
        const sources = excerpts.map(({ key, format }) => ({ key, format }))
        automatic.push({ id, expected, visible, injected: response !== undefined, sources, missing })
      }
    }
    const categories = [...new Set(rows.map(r => r.category))]
    return {
      all: summarize(rows),
      byCategory: Object.fromEntries(categories.map(c => [c, summarize(rows.filter(r => r.category === c))])),
      ...(negatives.length ? { noAnswer: { count: negatives.length, injected: negatives.filter(r => r.injected).map(r => r.id) } } : {}),
      ...(automatic.length ? { automatic: {
        questions: automatic.length,
        injected: automatic.filter(r => r.injected).length,
        complete: automatic.filter(r => r.visible.length === r.expected.length).length,
        labelCounts: Object.fromEntries(['full', 'compact', 'malformed', 'unknown'].map(format =>
          [format, automatic.reduce((n, row) => n + row.sources.filter(source => source.format === format).length, 0)])),
        visibleRecall: automatic.reduce((sum, r) => sum + r.visible.length / r.expected.length, 0) / automatic.length,
        ...(values['per-query'] ? { rows: automatic } : {}),
      } } : {}),
      ...(values['per-query'] ? { rows } : {}),
    }
  }

  async function run(stage) {
    const chunks = [...service.store.chunkCountsByDoc([baseId]).values()].reduce((sum, count) => sum + count, 0)
    assert.equal(chunks >= 2048, stage === 'large')
    if (stage === 'large') await lane.prepareHanIndex()
    const result = { documents: keyById.size, chunks, ...await measure(stage, 'lexical') }
    if (local) {
      result.embeddingModel = config.embeddingModel
      result.vector = await measure(stage, 'vector')
      result.hybrid = await measure(stage, 'hybrid')
    }
    return result
  }

  const extras = background()
  await add(entries)
  const small = await run('small')
  await add(extras)
  const large = await run('large')
  const sha256 = createHash('sha256').update(JSON.stringify({ entries, extras, questions })).digest('hex')
  const report = { split, sha256, node: process.version, small, large }
  console.log(JSON.stringify(report, null, 2))
  if (values.check) checkPilot(report)
} finally {
  try {
    await fiber?.dispose()
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
}
