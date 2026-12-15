#!/usr/bin/env node
// Matched query bootstrap for benchmark-beir and benchmark-ecom --per-query.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'

const paths = process.argv.slice(2)
assert.equal(paths.length, 2, 'Supply before and after JSON reports generated with --per-query')
const [before, after] = await Promise.all(paths.map(async path => JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''))))
for (const key of ['dataset', 'split', 'documents', 'queries', 'sha256']) assert.equal(after[key], before[key], key)
const a = before.lexical.perQuery, b = after.lexical.perQuery
assert.ok(a && b && a.length === before.queries && a.length === b.length)
assert.deepEqual(a.map(row => row.id), b.map(row => row.id))
assert.equal(new Set(a.map(row => row.id)).size, a.length)
const seed = 20261215
let state = seed
function sampleIndex() {
  state = (Math.imul(state, 1664525) + 1013904223) >>> 0
  return Math.floor(state / 4294967296 * a.length)
}
const draws = 10000
const outcomes = {}
for (const metric of ['ndcg10', 'hit1', 'recall10']) {
  const changes = b.map((row, i) => row[metric] - a[i][metric])
  assert.ok(changes.every(Number.isFinite))
  const deltas = []
  for (let round = 0; round < draws; round++) {
    let sum = 0
    for (let i = 0; i < changes.length; i++) sum += changes[sampleIndex()]
    deltas.push(sum / changes.length)
  }
  deltas.sort((x, y) => x - y)
  outcomes[metric] = {
    delta: +(changes.reduce((x, y) => x + y, 0) / changes.length).toFixed(5),
    percentile95: [deltas[249], deltas[9749]].map(value => +value.toFixed(5)),
    improved: changes.filter(value => value > 0).length,
    regressed: changes.filter(value => value < 0).length,
  }
}
const { perQuery: left, ...original } = before.lexical
const { perQuery: right, ...current } = after.lexical
console.log(JSON.stringify({ dataset: before.dataset, split: before.split, queries: a.length, seed, draws, original, current, outcomes }))
