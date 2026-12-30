#!/usr/bin/env node
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'

const [action, file, target, ...predictions] = process.argv.slice(2)
assert(['strip', 'score'].includes(action), 'strip labels.json input.json [sha256] | score labels.json report.json outputs...')
const bytes = await readFile(file)
const sha256 = createHash('sha256').update(bytes).digest('hex')
if (action === 'strip' && predictions[0]) assert.equal(sha256, predictions[0])
const { documents, queries } = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''))
const docs = new Map(documents.map(d => [d.id, d]))
const questions = new Map(queries.map(q => [q.id, q]))
assert(docs.size === documents.length && questions.size === queries.length && questions.size)
for (const { gold } of queries) {
  assert.equal(gold.length, new Set(gold.map(x => x.docId)).size)
  for (const { docId, spans } of gold) {
    assert(spans.length && spans.every(s => s && docs.get(docId)?.text.includes(s)), docId)
  }
}
const round = v => Number(v.toFixed(6))
const sum = values => values.reduce((s, n) => s + n, 0)
const mean = values => values.length ? round(sum(values) / values.length) : null
function measure(rows) {
  const byId = new Map(rows.map(r => [r.id, r]))
  assert(rows.length === questions.size && byId.size === questions.size)
  const times = rows.map(r => r.ms).sort((a, b) => a - b)
  assert(times.every(t => t >= 0 && Number.isFinite(t)))
  const pct = p => round(times[Math.ceil(p * times.length) - 1])
  const auto = 'excerpts' in rows[0]
  const detail = queries.map(({ id, kind, gold }) => {
    const row = byId.get(id)
    assert(row && auto === ('excerpts' in row), id)
    const expected = new Set(gold.map(x => x.docId))
    if (auto) {
      const sources = row.excerpts
      assert(sources.every(r => docs.has(r.docId) && typeof r.body === 'string'), id)
      const visible = gold.map(({ docId, spans }) => spans.filter(s =>
        sources.some(r => r.docId === docId && r.body.includes(s))).length)
      const total = sum(gold.map(x => x.spans.length))
      return { id, kind, count: gold.length, injected: Number(sources.length > 0), sources: sources.length,
        supported: sources.filter(r => gold.some(g => g.docId === r.docId && g.spans.some(s => r.body.includes(s)))).length,
        visible: sum(visible), total, complete: Number(!!total && sum(visible) === total),
        vector: Number(row.traces.some(t => t.vector)), reranked: Number(row.traces.some(t => t.rerank)) }
    }
    assert(row.ranking.length <= 5 && row.ranking.every(k => docs.has(k)), id)
    if (!gold.length) return { id, kind, count: 0 }
    const discounts = Array.from({ length: 5 }, (_, i) => 1 / Math.log2(i + 2))
    const matched = row.ranking.map((k, i) => Number(expected.has(k) && row.ranking.indexOf(k) === i))
    const dcg = sum(matched.map((v, i) => v * discounts[i]))
    return { id, kind, count: gold.length, hit1: matched[0] ?? 0, all5: Number(sum(matched) === gold.length),
      recall5: sum(matched) / gold.length, ndcg5: dcg / sum(discounts.slice(0, gold.length)) }
  })
  function aggregate(subset) {
    const pos = subset.filter(x => x.count)
    const neg = subset.filter(x => !x.count)
    const base = { positive: pos.length, negative: neg.length }
    return auto ? {
      ...base, complete: sum(pos.map(r => r.complete)), visible: sum(pos.map(r => r.visible)),
      spans: sum(pos.map(r => r.total)), injected: sum(pos.map(r => r.injected)), falseInjections: sum(neg.map(r => r.injected)),
      supported: sum(subset.map(r => r.supported)), sources: sum(subset.map(r => r.sources)),
      vector: sum(subset.map(r => r.vector)), reranked: sum(subset.map(r => r.reranked)),
    } : { ...base, ndcg5: mean(pos.map(r => r.ndcg5)), hit1: mean(pos.map(r => r.hit1)),
      recall5: mean(pos.map(r => r.recall5)), all5: sum(pos.map(r => r.all5)) }
  }
  const categories = [...new Set(detail.map(r => r.kind))]
  return { summary: { ...aggregate(detail), p50: pct(.5), p95: pct(.95) },
    byKind: Object.fromEntries(categories.map(k => [k, aggregate(detail.filter(r => r.kind === k))])), detail }
}

if (action === 'strip') {
  await writeFile(target, JSON.stringify({ documents: documents.map(({ id, title, text }) => ({ id, title, text })),
    queries: queries.map(({ id, query }) => ({ id, query })) }))
} else {
  assert(predictions.length)
  const report = { sha256, samples: questions.size, results: [] }
  for (const path of predictions) {
    const { runs, ...metadata } = JSON.parse(await readFile(path, 'utf8'))
    const scores = Object.fromEntries(Object.entries(runs).map(([k, rows]) => [k, measure(rows)]))
    report.results.push({ path, metadata, scores })
    for (const [k, s] of Object.entries(scores)) console.log(k, JSON.stringify(s.summary))
  }
  await writeFile(target, JSON.stringify(report, null, 2))
}
