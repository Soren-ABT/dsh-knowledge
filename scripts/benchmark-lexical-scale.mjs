#!/usr/bin/env node
// Compare ordered full lane responses and host responsiveness on one disposable
// database. Run from source. --compare points to a trusted second checkout.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { buildLane } from './benchmark-ranking.mjs'

const { values } = parseArgs({ options: {
  rows: { type: 'string', default: '100000' },
  rounds: { type: 'string', default: '15' },
  compare: { type: 'string' },
} })
const size = Number(values.rows), rounds = Number(values.rounds)
assert.ok(Number.isSafeInteger(size) && size >= 4096 && size <= 2_000_000)
assert.ok(Number.isSafeInteger(rounds) && rounds >= 1 && rounds <= 1000)
const root = await mkdtemp(join(tmpdir(), 'knowledge-lexical-'))
const file = join(root, 'fixture.sqlite')

async function bundle(checkout, label) {
  const entry = join(root, label, 'lane.mjs')
  await buildLane(entry, checkout)
  return (await import(pathToFileURL(entry).href)).ChunkDatabase
}

async function seed(Database) {
  const db = new Database(file)
  try {
    for (let i = 0; i < size; i += 256) {
      db.putChunkBatch(Array.from({ length: Math.min(256, size - i) }, (_, j) => {
        const n = i + j
        const topic = n % 211 === 0 ? '发票' : n % 117 === 0 ? '报销' : '日常'
        return { id: 'r' + n, docId: 'd' + (n >> 2), index: n % 4,
          baseId: n % 20 < 4 ? 'other' : 'public', context: '处理记录 ' + (n % 19),
          text: topic + '事项登记与移交，确认日期和审批流程。归档时保留原始记录。编号 ' + n }
      }))
    }
    await db.prepareHanIndex()
  } finally { await db.close() }
}

const cases = {
  pair: ['发票', {}],
  document: ['登记', { docIds: ['d17', 'd48', 'd100'] }],
  scopedPhrase: ['审批流程', { docIds: ['d17', 'd48', 'd100'] }],
  common: ['确认审批流程', {}],
  literal: ['移', {}],
}
const percentile = (rows, key, p) => +rows.map(r => r[key]).sort((a, b) => a - b)[Math.ceil(p * rows.length) - 1].toFixed(3)
async function sample(db, name) {
  const [query, filter] = cases[name]
  await setImmediate()
  const signal = new AbortController().signal
  let start = performance.now(), last = start, gap = 0
  const beat = () => {
    const now = performance.now()
    gap = Math.max(gap, now - last)
    last = now
  }
  const timer = setInterval(beat, 1)
  try {
    const result = await db.lexical(query, ['public'], 24, { ...filter, includeEmbeddings: false }, undefined, signal)
    beat()
    const ms = last - start
    assert.ok(result.hits.length && result.hits.every(row => row.baseId === 'public'))
    const digest = createHash('sha256').update(JSON.stringify(result)).digest('hex')
    return { ms, gap, digest }
  } finally { clearInterval(timer) }
}

const engines = []
try {
  const Candidate = await bundle('.', 'candidate')
  const Reference = values.compare && await bundle(values.compare, 'reference')
  await seed(Candidate)
  if (Reference) engines.push({ label: 'reference', db: new Reference(file) })
  engines.push({ label: 'candidate', db: new Candidate(file) })
  const report = { node: process.version, sqlite: process.versions.sqlite, size, rounds, firstPairMs: {}, warm: {} }
  const first = []
  for (const { label, db } of engines) {
    const sample0 = await sample(db, 'pair')
    first.push(sample0.digest)
    report.firstPairMs[label] = +sample0.ms.toFixed(3)
  }
  assert.equal(new Set(first).size, 1)
  for (const name of Object.keys(cases)) {
    const rows = Object.fromEntries(engines.map(engine => [engine.label, []]))
    const digests = new Set()
    for (let i = -1; i < rounds; i++) {
      for (const { label, db } of i % 2 ? [...engines].reverse() : engines) {
        const row = await sample(db, name)
        digests.add(row.digest)
        if (i >= 0) rows[label].push(row)
      }
    }
    assert.equal(digests.size, 1, 'responses differ for ' + name)
    report.warm[name] = { digest: [...digests][0] }
    for (const [label, values] of Object.entries(rows)) {
      report.warm[name][label] = {
        p50Ms: percentile(values, 'ms', 0.5), p95Ms: percentile(values, 'ms', 0.95),
        p95MaxHostGapMs: percentile(values, 'gap', 0.95),
      }
    }
  }
  console.log(JSON.stringify(report, null, 2))
} finally {
  for (const { db } of engines) await db.close()
  await rm(root, { force: true, recursive: true, maxRetries: 5 })
}
