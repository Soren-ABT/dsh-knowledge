import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { build } from 'esbuild'

// Include the real companion in source benchmarks. A reference checkout
// predating the worker must still run its original inline implementation.
export async function buildLane(outfile, checkout = '.') {
  const source = resolve(checkout, 'src/knowledge')
  async function compile(name, output) {
    await build({ entryPoints: [join(source, name)], platform: 'node', format: 'esm', bundle: true, outfile: output })
  }
  await compile('chunkdb.ts', outfile)
  if (existsSync(join(source, 'lexical-worker.ts'))) {
    await compile('lexical-worker.ts', join(dirname(outfile), 'lexical-worker.mjs'))
  }
}

// Binary relevance. A single matched document contributes at most once.
function measure(ranking, truth) {
  let found = 0, dcg = 0, ideal = 0
  for (let i = 0; i < 10; i++) {
    const discount = 1 / Math.log2(i + 2)
    if (i < truth.size) ideal += discount
    if (truth.has(ranking[i])) { found++; dcg += discount }
  }
  return { ndcg10: dcg / ideal, hit1: Number(truth.has(ranking[0])), recall10: found / truth.size }
}

export async function runRanking(queries, relevant, search, detailed = false) {
  const perQuery = []
  const times = [], metrics = { ndcg10: 0, hit1: 0, recall10: 0 }
  for (const [id, truth] of relevant) {
    const start = performance.now()
    const ranking = await search(queries.get(id))
    times.push(performance.now() - start)
    const score = measure([...new Set(ranking)], truth)
    if (detailed) perQuery.push({ id, ...score })
    for (const key of Object.keys(metrics)) metrics[key] += score[key]
  }
  times.sort((a, b) => a - b)
  for (const key of Object.keys(metrics)) metrics[key] = +(metrics[key] / times.length).toFixed(5)
  return { ...metrics, ...(detailed ? { perQuery } : {}), p50Ms: +times[Math.floor(times.length * 0.5)].toFixed(3), p95Ms: +times[Math.floor(times.length * 0.95)].toFixed(3) }
}
