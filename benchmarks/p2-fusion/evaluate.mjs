import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { api, average, hash, metrics, names, paired, prepare, reference } from './metrics.mjs'

const [folder, split, destination, checkBaseline] = process.argv.slice(2)
assert(folder && ['dev', 'test', 'lock'].includes(split) && destination)
const source = resolve(import.meta.dirname, '../..')
const path = (name, split) => join(folder, name, split + '.json')
const load = file => JSON.parse(readFileSync(file))
const inputFiles = ['src/knowledge/retrieval.ts', 'src/knowledge/identifier.ts', 'src/knowledge/semantic-query.ts',
  'src/knowledge/search.ts', 'tests/calibrated-fusion.spec.ts', 'benchmarks/p2-fusion/protocol.md',
  'benchmarks/p2-fusion/collect.mjs', 'benchmarks/p2-fusion/data.mjs',
  'benchmarks/p2-fusion/metrics.mjs', 'benchmarks/p2-fusion/evaluate.mjs']
const lock = {
  referenceRetrieval: 'f982aabb32382184201bb37939674971d29840efe8a5fd5849d7021bb54ab0fc',
  sources: Object.fromEntries(inputFiles.map(file => [file, hash(join(source, file))])),
  pools: Object.fromEntries(names.map(name => [name, ['dev', 'test'].map(key => hash(path(name, key)))])),
}
const save = json => writeFileSync(destination, JSON.stringify(json,
  (_, v) => typeof v === 'number' ? +v.toFixed(8) : v, 2) + '\n', { flag: 'wx' })
if (split === 'lock') {
  save(lock)
  process.exit(0)
}
if (split === 'test') assert.deepEqual(lock, load(join(import.meta.dirname, 'lock.json')))
const engine = await api()
const original = checkBaseline && await api(resolve(checkBaseline))
if (original) assert.equal(hash(join(checkBaseline, 'src/knowledge/retrieval.ts')), lock.referenceRetrieval)
const active = split === 'dev' ? names.slice(0, 2) : names
const counts = split === 'dev' ? [500, 537] : [500, 300, 323]
const report = { split }
for (const mode of ['plain', 'semantic']) {
  const all = active.map((name, i) => {
    const rows = load(path(name, split))
    assert.equal(rows.length, counts[i])
    const model = name === 'ecom' ? 'Xenova/bge-small-zh-v1.5' : 'Xenova/bge-small-en-v1.5'
    const weights = {}
    return { name, weights, pairs: rows.map(row => {
      const { query, l } = row
      const v = mode === 'plain' ? row.v : row.s
      const weight = mode === 'plain' ? 1 : engine.semanticWeight(query, 1, model)
      if (mode === 'semantic') assert.equal(row.weight, weight)
      weights[weight] = (weights[weight] ?? 0) + 1
      const fixed = engine.fuseHybrid(v, l, weight)
      const previous = reference(engine, v, l, weight, query)
      if (original) {
        assert.deepEqual(previous, original.fuseHybrid(v, l, weight, query))
        assert.deepEqual(fixed, original.fuseHybrid(v, l, weight))
      }
      const candidate = engine.fuseHybrid(v, l, weight, query, true)
      assert.equal(candidate.length, new Set([...v, ...l].map(r => r.id)).size)
      assert(candidate.every(h => Number.isFinite(h.score) && h.score >= 0 && h.score <= 1 + 1e-12))
      assert.deepEqual(engine.fuseHybrid(v, l, weight, query, false), fixed)
      if (weight < 1) assert.deepEqual(candidate, fixed)
      const score = prepare(row, engine)
      return { lexical: score([...l]), vector: score([...v]), fixed: score(fixed),
        previous: score(previous), candidate: score(candidate) }
    }) }
  })
  function summarize(groups) {
    const means = Object.fromEntries(['lexical', 'vector', 'fixed', 'previous', 'candidate']
      .map(key => [key, average(groups.map(({pairs}) => average(pairs.map(r => r[key]))))]))
    const pairs = Object.fromEntries(['previous', 'fixed'].map(key => [key, Object.fromEntries(metrics.map(metric =>
      [metric, paired(groups.map(g => g.pairs.map(r => r.candidate[metric] - r[key][metric])))]))]))
    return { means, pairs }
  }
  report[mode] = Object.fromEntries(all.map(group => [group.name, { queries: group.pairs.length,
    weights: group.weights, ...summarize([group]) }]))
  report[mode].macro = summarize(all)
}
save(report)

