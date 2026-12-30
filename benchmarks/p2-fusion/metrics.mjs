import { build } from 'esbuild'
import { resolve } from 'node:path'
import { readFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import assert from 'node:assert/strict'

export const hash = file => createHash('sha256').update(readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).digest('hex')
export const metrics = ['ndcg10', 'hit1', 'recall10']
export const names = ['ecom', 'scifact', 'nfcorpus']
const discounts = Array.from({ length: 10 }, (_, i) => 1 / Math.log2(i + 2))
const iterations = 10000

// Load the worktree without altering lib or running unrelated plugin code.
export async function api(root = resolve(import.meta.dirname, '../..')) {
  const result = await build({ stdin: { contents: [
    'export { fuseHybrid, preferHybridLiteral } from "./src/knowledge/retrieval.ts"',
    'export { rankingIdentifiers } from "./src/knowledge/identifier.ts"',
    'export { semanticWeight } from "./src/knowledge/semantic-query.ts"',
  ].join('\n'), resolveDir: root }, platform: 'node', format: 'esm', bundle: true, write: false })
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'))
}

// Snapshot of the pre-change adaptive prior. fuseHybrid without a query
// remains the fixed, k=1 rank combiner, also used with the routed weight.
export function reference(api, vector, lexical, weight, query) {
  const combine = w => api.fuseHybrid(vector, lexical, w)
  if (weight !== 1 || !query || vector.length < 3 || lexical.length < 3) return combine(weight)
  for (const lane of [vector, lexical]) {
    for (let i = 0; i < Math.min(10, lane.length); i++) {
      if (!Number.isFinite(lane[i].score) || (i && lane[i].score > lane[i - 1].score)) return combine(weight)
    }
  }
  const preferText = /["“《`]|分别|各自|对比|比较|区别|差异|\b(?:compare|versus|vs)\b/iu.test(query)
    || api.rankingIdentifiers(query).length > 0
  function gap(lane) {
    const range = lane[0].score - lane[Math.min(9, lane.length - 1)].score
    return (lane[0].score - lane[1].score) / (range + 0.01)
  }
  return combine(Math.max(0.5, Math.min(preferText ? 0.85 : 2, 0.85 * Math.exp(1.25 * (gap(vector) - gap(lexical))))))
}

// trec_eval ndcg_cut uses the positive qrel grades as linear gains.
export function prepare(row, engine) {
  const labels = new Map(row.grades)
  const chunks = new Map(row.chunks)
  const ideal = [...labels.values()].sort((a,b) => b - a).slice(0, 10)
    .reduce((sum, gain, i) => sum + gain * discounts[i], 0)
  assert(ideal > 0)
  for (const lane of [row.v, row.l, row.s]) {
    assert.equal(new Set(lane.map(r => r.id)).size, lane.length)
    assert(lane.every(r => Number.isFinite(r.score)))
  }
  return function score(hits) {
    const sorted = hits.sort((a,b) => b.score - a.score)
    const top = engine.preferHybridLiteral(row.query, sorted, chunks)
    let dcg = 0, found = 0
    for (let i = 0; i < Math.min(top.length, 10); i++) {
      const gain = labels.get(top[i].id) ?? 0
      if (gain > 0) {
        dcg += gain * discounts[i]
        found++
      }
    }
    return { ndcg10: dcg / ideal, hit1: Number(labels.has(top[0]?.id)), recall10: found / labels.size }
  }
}

export function average(rows) {
  return Object.fromEntries(metrics.map(key => [key, rows.reduce((sum, row) => sum + row[key], 0) / rows.length]))
}

export function paired(groups) {
  // Within-set paired query resampling, equal-weighted across sets. Keep
  // each dataset's size fixed in every macro draw. No resampling by qrel.
  let seed = 20261226
  const rand = () => ((seed = Math.imul(seed, 1664525) + 1013904223 >>> 0) / 4294967296)
  const draws = new Float64Array(iterations)
  let delta = 0, wins = 0, losses = 0, ties = 0
  for (const group of groups) {
    assert(group.length)
    const scale = 1 / (groups.length * group.length)
    for (const x of group) {
      delta += x * scale
      if (x > 1e-12) wins++
      else if (x < -1e-12) losses++
      else ties++
    }
    for (let i = 0; i < iterations; i++) {
      let sum = 0
      for (let j = 0; j < group.length; j++) sum += group[Math.floor(rand() * group.length)]
      draws[i] += sum * scale
    }
  }
  draws.sort()
  return { delta, ci95: [draws[249], draws[9749]], wins, ties, losses }
}
