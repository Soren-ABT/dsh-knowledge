#!/usr/bin/env node
/** Audit answer citations independently of model-provided flags.
 * Quote provenance and answer correctness are distinct metrics. */
import assert from 'node:assert/strict'
import { readFile, writeFile } from 'node:fs/promises'

const [labelsFile, predictionFile, destination] = process.argv.slice(2)
assert(labelsFile && predictionFile && destination, 'answer-score.mjs labels.json verified.json new-report.json')
const read = async file => JSON.parse((await readFile(file, 'utf8')).replace(/^\uFEFF/u, ''))
const { queries, documents } = await read(labelsFile)
const { model, runs } = await read(predictionFile)
const rows = runs.verified
const byId = new Map(rows.map(row => [row.id, row]))
const docs = new Map(documents.map(d => [d.id, d.text]))
assert(rows.length > 0 && rows.length === queries.length && byId.size === rows.length)
assert.equal(new Set(queries.map(q => q.id)).size, queries.length)
assert.equal(docs.size, documents.length)

const details = queries.map(({ id, kind, gold }) => {
  const row = byId.get(id)
  assert(row && Array.isArray(row.excerpts), id)
  const { qa, calls, excerpts } = row
  const verified = row.validReview === true && (!row.rechecked || row.firstClaim === false)
    && calls.filter(c => c.stage === 'proof' && c.status === 200 && c.model === model).length === (row.rechecked ? 3 : 2)
  const delivered = excerpts.length > 0
  const complete = gold.length > 0 && gold.every(g => {
    assert(g.spans.length && g.spans.every(s => s && docs.get(g.docId)?.includes(s)), id)
    return g.spans.every(span => excerpts.some(e => e.docId === g.docId && e.body.includes(span)))
  })
  const done = !row.error && !!qa && calls.some(c => c.stage === 'answer' && c.status === 200 && c.model === model)
  const cited = done && Array.isArray(qa.citations)
  const answered = done && typeof qa.answer === 'string' && !!qa.answer.trim()
  const abstained = cited && qa.answer === null && qa.citations.length === 0
    && (!qa.rejection || qa.rejection === 'abstained')
  const grounded = answered && cited && qa.citations.length > 0 && qa.citations.every(c => {
    if (!Number.isInteger(c?.source) || typeof c.quote !== 'string' || !c.quote.trim()) return false
    const source = excerpts[c.source - 1]
    return source?.body.includes(c.quote) && docs.get(source.docId)?.includes(c.quote)
  })
  const covered = verified && complete && grounded && gold.every(g => g.spans.every(span =>
    qa.citations.some(c => excerpts[c.source - 1].docId === g.docId && c.quote.includes(span))))
  return { id, kind, docs: gold.length, verified, delivered, complete, done, answered, grounded, covered, abstained,
    verifiedAbstention: verified && row.claimed === false && !delivered && abstained && gold.length === 0,
    error: row.error, modelClaimed: row.claimed, latency: row.totalMs }
})

function summary(subset) {
  const keys = ['verified', 'delivered', 'complete', 'done', 'answered', 'grounded', 'covered', 'abstained', 'verifiedAbstention']
  const counts = Object.fromEntries(keys.map(k => [k, subset.filter(r => r[k]).length]))
  const times = subset.map(r => r.latency).sort((a, b) => a - b)
  assert(times.every(t => Number.isFinite(t) && t >= 0))
  const pct = q => times[Math.ceil(q * times.length) - 1] ?? null
  return { total: subset.length, ...counts, p50: pct(0.5), p95: pct(0.95) }
}
const report = { model, all: summary(details), answerable: summary(details.filter(x => x.docs)),
  multi: summary(details.filter(x => x.docs > 1)), missing: summary(details.filter(x => !x.docs)), details }
await writeFile(destination, JSON.stringify(report, null, 2), { flag: 'wx' })
console.log(JSON.stringify(report.all))
