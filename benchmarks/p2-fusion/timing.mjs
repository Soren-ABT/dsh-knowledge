import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { api, hash, reference } from './metrics.mjs'

// Development queries only. Measure fusion plus sorting and literal
// protection, with the input already in memory and all embedding work done.
const [folder, destination, checkout] = process.argv.slice(2)
assert(folder && destination)
const lock = JSON.parse(readFileSync(new URL('lock.json', import.meta.url)))
const data = ['ecom', 'scifact'].flatMap(name => {
  const file = join(folder, name, 'dev.json')
  assert.equal(hash(file), lock.pools[name][0])
  return JSON.parse(readFileSync(file)).map(r => ({ ...r, chunks: new Map(r.chunks) }))
})
const current = await api()
if (checkout) assert.equal(hash(join(checkout, 'src/knowledge/retrieval.ts')), lock.referenceRetrieval)
const old = checkout ? await api(resolve(checkout)) : { fuseHybrid: reference.bind(null, current) }
const versions = { previous: old.fuseHybrid, candidate: current.fuseHybrid }
const rounds = 30
const report = { node: process.version, platform: process.platform, previous: checkout ? 'snapshot' : 'reference',
  queries: data.length, rounds, statistic: 'microseconds per query averaged over each pass' }

for (const mode of ['plain', 'semantic']) {
  const rows = data.map(r => ({ v: mode === 'plain' ? r.v : r.s, l: r.l, q: r.query,
    w: mode === 'plain' ? 1 : r.weight, chunks: r.chunks }))
  function run(fuse) {
    let check = 0
    const start = performance.now()
    for (const { v, l, q, w, chunks } of rows) {
      const hits = fuse(v, l, w, q, true).sort((a,b) => b.score - a.score)
      check += current.preferHybridLiteral(q, hits, chunks)[0].score
    }
    assert(Number.isFinite(check) && check > 0)
    return (performance.now() - start) * 1000 / rows.length
  }
  const samples = { previous: [], candidate: [] }
  for (let i = -6; i < rounds; i++) {
    const order = i % 2 ? ['previous', 'candidate'] : ['candidate', 'previous']
    for (const key of order) {
      const elapsed = run(versions[key])
      if (i >= 0) samples[key].push(elapsed)
    }
  }
  report[mode] = {}
  for (const [key, values] of Object.entries(samples)) {
    const sorted = values.toSorted((a,b) => a - b)
    report[mode][key] = { median: (sorted[14] + sorted[15]) / 2, p95: sorted[28], values }
  }
}
writeFileSync(destination, JSON.stringify(report, (_, v) => typeof v === 'number' ? +v.toFixed(3) : v, 2) + '\n',
  { flag: 'wx' })
