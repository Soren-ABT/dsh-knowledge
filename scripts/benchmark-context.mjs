#!/usr/bin/env node
// After building each checkout, run with --compare ../previous-checkout.
// Each measurement uses a fresh process. Timings exclude fixture setup, GC,
// correctness checks and hashing. Heap deltas are sampled before the next GC.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const { values } = parseArgs({ options: { compare: { type: 'string' }, phase: { type: 'string' } } })
const phases = ['document', 'windows', 'overlap']
const round = n => Math.round(n * 1000) / 1000
const mib = n => round(n / 1048576)

async function measure(phase) {
  const { composeContextWindow, estimateContextTokens, serializeContextWindow } =
    await import(pathToFileURL(resolve('lib/knowledge/index.js')).href)
  const chunk = (index, text) => ({ id: String(index), index, baseId: 'b', docId: 'doc', text })
  const sample = '第六章 检索与引用。统计每个章节中的原文片段。字典标识符 DB-171，温度 21.8°C。\n'
  const doc = sample.repeat(Math.ceil(1_000_000 / sample.length)).slice(0, 1_000_000)
  const rows = Array.from({ length: 1024 }, (_, i) => chunk(i, String(i) + sample.repeat(12)))
  const repeated = 'a'.repeat(12000)
  const overlap = [chunk(0, repeated + 'b'), chunk(1, repeated + 'c')]
  const run = {
    document: () => estimateContextTokens(doc),
    windows: () => Array.from({ length: 64 }, (_, i) =>
      composeContextWindow(rows, rows[i * 16], { maxTokens: 640, before: 2, after: 2 })),
    overlap: () => composeContextWindow(overlap, overlap[0], { maxTokens: 16000 }),
  }[phase]
  const reference = run()
  if (phase === 'document') {
    const count = (doc.match(/[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]/g) ?? []).length
    assert.equal(reference, Math.ceil(count / 1.5 + (doc.length - count) / 4))
  } else {
    for (const result of [reference].flat()) {
      assert.equal(estimateContextTokens(serializeContextWindow(result)), result.estimatedTokens)
      assert.ok(result.estimatedTokens <= (phase === 'windows' ? 640 : 16000))
    }
  }
  const elapsed = [], heap = []
  for (let i = 0; i < 15; i++) {
    globalThis.gc()
    const startHeap = process.memoryUsage().heapUsed
    const start = performance.now()
    const result = run()
    elapsed.push(performance.now() - start)
    heap.push(process.memoryUsage().heapUsed - startHeap)
    assert.deepEqual(result, reference)
  }
  elapsed.sort((a, b) => a - b)
  heap.sort((a, b) => a - b)
  return {
    phase, measurements: elapsed.length, p50Ms: round(elapsed[7]), medianHeapDeltaMiB: mib(heap[7]),
    digest: createHash('sha256').update(JSON.stringify(reference)).digest('hex'),
  }
}

if (values.phase) {
  assert.ok(phases.includes(values.phase))
  console.log(JSON.stringify(await measure(values.phase)))
} else {
  const profile = cwd => phases.map(phase => {
    const child = spawnSync(process.execPath, ['--expose-gc', fileURLToPath(import.meta.url), '--phase', phase],
      { cwd, encoding: 'utf8' })
    if (child.error) throw child.error
    assert.equal(child.status, 0, child.stderr)
    return JSON.parse(child.stdout)
  })
  const before = values.compare ? profile(resolve(values.compare)) : undefined
  const current = profile(process.cwd())
  if (before) assert.deepEqual(before.map(r => r.digest), current.map(r => r.digest))
  console.log(JSON.stringify({ node: process.version, platform: process.platform, before, current }, null, 2))
}
