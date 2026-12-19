#!/usr/bin/env node
/** Run against an empty scratch profile, one arm at a time. No server lifecycle or configuration changes. */
import { createHash, randomUUID } from 'node:crypto'
import { open, readdir, readFile, realpath, stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { isAbsolute, join, sep } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { setTimeout as sleep } from 'node:timers/promises'
import assert from 'node:assert/strict'

const [arm, directory, snapshot] = process.argv.slice(2)
assert(['A', 'B', 'manifest'].includes(arm) && directory && isAbsolute(directory), 'Usage: node scripts/benchmark-hardware.mjs A|B|manifest /absolute/corpus-directory')
const corpus = await realpath(directory)
const sha = value => createHash('sha256').update(value).digest('hex')
async function inventory() {
  const files = []
  let bytes = 0
  const entries = await readdir(corpus, { withFileTypes: true })
  for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
    assert(entry.isFile() && /\.md$/i.test(entry.name), 'Provide a flat directory containing only regular Markdown files')
    const path = join(corpus, entry.name)
    const expected = (await stat(path)).size
    bytes += expected
    assert(bytes <= 50 * 1024 ** 2, 'Corpus exceeds 50 MiB')
    const data = await readFile(path)
    assert.equal(data.length, expected, 'File changed during inventory')
    files.push([entry.name, data.length, sha(data)])
  }
  assert(bytes >= 20 * 1024 ** 2, 'Corpus is below 20 MiB')
  return { files: files.length, bytes, manifest: sha(JSON.stringify(files) + '\n') }
}
const manifest = await inventory()
if (arm === 'manifest') {
  console.log(JSON.stringify(manifest))
  process.exit(0)
}

const home = await realpath(process.env.DSH_HOME || '')
const temp = await realpath(tmpdir())
assert(process.env.DSH_HOME && home.startsWith(temp + sep), 'DSH_HOME must be a dedicated disposable home under the temporary directory')
const database = await realpath(join(home, 'storages', 'knowledge-chunks.sqlite'))
assert(database.startsWith(home + sep), 'SQLite must be inside the disposable home')
const nonce = process.env.DSH_KNOWLEDGE_BENCHMARK_NONCE
if (!/^[0-9a-f]{64}$/.test(nonce ?? '')) throw new Error('Start the disposable server and this client with the same fresh 32-byte benchmark nonce')
const info = await stat(database, { bigint: true })
const proof = sha(JSON.stringify([nonce, database, String(info.dev), String(info.ino)]))
if (snapshot) {
  assert(isAbsolute(snapshot), 'Supply an absolute path to a new private SQLite snapshot')
  await (await open(snapshot, 'wx', 0o600)).close()
}
const db = new DatabaseSync(database, { readOnly: true })
const rpc = async (path, method = 'GET', body) => {
  const response = await fetch('http://127.0.0.1:3098/knowledge' + path, {
    method, redirect: 'error', signal: AbortSignal.timeout(480_000),
    headers: { 'content-type': 'application/json', 'x-dsh-benchmark-profile': proof, 'x-dsh-knowledge-management': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const result = await response.json()
  if (!response.ok || !result.ok) throw new Error(`${method} ${path}: HTTP ${response.status} ${result.error?.code ?? 'failed'}`)
  return result.value
}
const name = 'hardware-' + arm + '-' + randomUUID()
const bases = new Map()
const create = async suffix => {
  const label = name + '-' + suffix
  const { id } = await rpc('/bases', 'POST', { name: label })
  assert(id && typeof id === 'string')
  bases.set(id, label)
  return encodeURIComponent(id)
}
const status = async () => {
  const result = await rpc('/embeddings/status?benchmark=1')
  if (result.benchmark?.proof !== proof) throw new Error('Server does not own the selected scratch database')
  return result
}
// Bind this run to the installed plugin and to the actual effective configuration.
async function provenance() {
  const { benchmark } = await status()
  assert.match(benchmark.commonModelDigest, /^[a-f0-9]{64}$/, 'Missing common embedding artifacts')
  assert.equal(benchmark.node, process.versions.node, 'Run the server and driver with the same Node version')
  const plugin = await realpath(fileURLToPath(new URL('../', import.meta.url)))
  const profiles = join(home, 'profiles')
  const installed = await Promise.all((await readdir(profiles)).map(name =>
    realpath(join(profiles, name, 'node_modules', 'dsh-knowledge')).catch(() => null)))
  assert.deepEqual(installed.filter(Boolean), [plugin], 'Use the benchmark script of the only installed knowledge plugin')
  const files = ['knowledge/index.js', 'knowledge/embed-process.mjs', 'knowledge/lexical-worker.mjs', 'knowledge/sqlite-checkpoint.mjs', 'knowledge/vector-sql.mjs', 'runtime/embed/ov_embed.py', 'runtime/embed/ov_adapter.py',
    'runtime/embed/cuda_embed.py', 'runtime/embed/cuda_qwen.py']
  const hashes = await Promise.all(files.map(async file => sha(await readFile(join(plugin, 'lib', file)))))
  const config = await rpc('/config')
  assert.equal(config.localEmbeddingMainGpu, arm === 'A')
  assert.equal(config.embeddingProvider, 'local')
  // Hash only. Never echo credentials, user paths or other configuration values.
  const settings = Object.keys(config).sort().filter(key => key !== 'localEmbeddingMainGpu')
    .map(key => [key, config[key]])
  return { commonModelDigest: benchmark.commonModelDigest, nodeVersion: benchmark.node, buildDigest: sha(JSON.stringify(hashes)), settingsDigest: sha(JSON.stringify(settings)) }
}
const elapsed = start => (performance.now() - start) / 1000
function topology({ lanes, modelDir: defaultDir }) {
  assert(defaultDir && lanes, 'No primary OpenVINO model identity')
  assert.equal(lanes.length, arm === 'A' ? 8 : 7, 'Unexpected worker count')
  assert.equal(lanes.filter(l => l.device === 'CPU' && l.threads === 4 && l.backend === 'openvino').length, 5,
    'Require five OpenVINO workers with four CPU cores each')
  for (const device of ['NPU', 'GPU.0']) assert.equal(lanes.filter(l => l.device === device && l.backend === 'openvino').length, 1)
  assert.equal(lanes.filter(l => l.device === 'GPU.1' && l.backend === 'cuda').length, arm === 'A' ? 1 : 0, 'Expected native Blackwell CUDA in A only')
  assert(lanes.every(l => l.enabled && l.qualified && l.calibrated), 'Worker offline or uncalibrated')
  const cpus = lanes.filter(l => l.device === 'CPU').map(l => l.runtime?.affinity)
  assert(cpus.every(ids => ids?.length === 4 && ids.every(id => Number.isSafeInteger(id) && id >= 0))
    && new Set(cpus.flat()).size === 20, 'CPU workers must report 20 distinct cores from the running processes')
  for (const lane of lanes) {
    const versions = lane.runtime?.versions
    if (lane.backend === 'cuda') {
      assert(/Blackwell/i.test(versions?.device ?? '') && versions.capability === '12.0' && versions.triton,
        'Expected the Blackwell workstation GPU with compute capability 12.0 and Triton')
      const run = lane.runtime.execution
      assert(run?.attention === 'packed' && run.fused === true && run.graphs === true &&
        Number.isSafeInteger(run.replayedTexts) && run.replayedTexts >= 0, 'CUDA inference path degraded')
    }
    if (lane.backend === 'openvino') assert(/Intel/i.test(versions?.device ?? '') && versions?.architecture?.trim(),
      'OpenVINO must report the physical Intel device and architecture')
    assert(versions?.python && versions.transformers &&
      (lane.backend === 'cuda' ? versions.torch && versions.cuda && versions.device : versions.openvino && versions.numpy), 'Missing worker provenance')
  }
  return lanes.map(({ device, backend, threads, modelDir, runtime }) => [device, backend, threads, modelDir ?? defaultDir, runtime.versions, runtime.affinity])
}

// A labeled search exercises the actual hybrid engine on each hardware arm.
// Its vectors and queries are outside the timed interval and worker deltas.
async function labeledSearch() {
  const base = await create('labels')
  const read = async file => readFile(new URL('../benchmarks/' + file, import.meta.url), 'utf8')
  const { documents } = JSON.parse(await read('corpus/manifest.json'))
  const { questions } = JSON.parse(await read('questions.json'))
  assert.equal(documents.length, 24)
  assert.equal(questions.length, 40)
  const fixtures = await Promise.all(documents.map(async ({ title, file }) => ({ title, content: await read('corpus/' + file) })))
  const labelsDigest = sha(JSON.stringify([fixtures, questions]))
  for (const { title, content } of fixtures) {
    const doc = await rpc('/bases/' + base + '/documents', 'POST', { title, content })
    assert(doc.chunkCount > 0 && !doc.embeddingError, 'Label fixture ingest failed')
  }
  const rows = []
  for (const { id, query, expected } of questions) {
    const result = await rpc('/search', 'POST', { baseId: decodeURIComponent(base), query, mode: 'hybrid', topK: 3 })
    assert(result.retrieval?.vector.succeeded && result.retrieval?.lexical.succeeded, 'Hybrid retrieval degraded for ' + id)
    const vectorCandidates = result.retrieval.vector.returnedCount
    assert(vectorCandidates > 0, 'Hybrid query received no vector candidates for ' + id)
    const titles = result.hits.map(hit => hit.documentTitle)
    rows.push({ id, vectorCandidates, rank: titles.findIndex(title => expected.includes(title)) + 1,
      relevant: expected.filter(title => titles.includes(title)).length, expected: expected.length })
  }
  return { labelsDigest, questions: rows.length, hitAt3: rows.filter(row => row.rank).length,
    recallAt3: rows.reduce((sum, r) => sum + r.relevant, 0) / rows.reduce((sum, r) => sum + r.expected, 0),
    mrr: rows.reduce((sum, row) => sum + (row.rank ? 1 / row.rank : 0), 0) / rows.length, rows }
}

try {
  await status() // Read-only challenge before the first mutation, even against an older server.
  assert.equal((await rpc('/auth/status')).mode, 'none', 'This benchmark requires an isolated trusted-local profile')
  assert.equal((await rpc('/bases')).length, 0, 'Use a fresh empty scratch profile')
  assert.equal(db.prepare('SELECT count(*) AS n FROM document').get().n, 0)
  const identity = await provenance()
  const warm = await create('warm')
  const text = Array.from({ length: 96 }, (_, i) =>
    '\n\n## Topic ' + i + '\n\n' + 'A lighthouse helped sailors avoid shoals and reefs during this expedition to the coast. '.repeat(8) + i).join('')
  const warmup = performance.now()
  await rpc('/bases/' + warm + '/documents', 'POST', { title: 'warmup', content: text })
  while ((await rpc('/processing')).active.documents || !(await status()).texts) {
    assert(elapsed(warmup) < 480, 'Embedding warmup timed out')
    await sleep(250)
  }
  assert(db.prepare('SELECT 1 FROM chunk WHERE base_id = ? AND embedding IS NOT NULL LIMIT 1').get(decodeURIComponent(warm)), 'Profile is using a different database')
  const signature = topology(await status())
  const model = base => {
    const rows = db.prepare('SELECT DISTINCT embedding_model FROM chunk WHERE base_id = ?').all(decodeURIComponent(base))
    assert.equal(rows.length, 1, 'Mixed embedding models')
    assert.match(rows[0].embedding_model, /^local:.+@[0-9a-f]{64}$/, 'Expected a fingerprinted local worker model')
    return rows[0].embedding_model
  }
  const embeddingModel = model(warm)
  assert.equal(embeddingModel, (await status()).benchmark.encoder, 'Wrong encoder at warmup')
  const quality = await labeledSearch()
  console.error(JSON.stringify({ hitAt3: quality.hitAt3, questions: quality.questions, mrr: quality.mrr }))
  const initial = await status()
  assert.equal(initial.benchmark.encoder, embeddingModel)
  assert.deepEqual(topology(initial), signature)
  const base = await create('corpus')
  const start = performance.now()
  const job = await rpc('/bases/' + base + '/import-directory', 'POST', { path: corpus })
  let current
  let logAt = 0
  let sampleAt = 0
  let samples = 0
  let allProgressed = 0
  let sharedWindows = 0
  let windowStart = 0
  let anchor = initial.lanes.map(lane => lane.completed)
  let previous = initial.lanes.map(lane => lane.completed)
  do {
    current = await rpc('/import-directory/' + encodeURIComponent(job.jobId))
    if (current.done) break
    assert(elapsed(start) < 14400, 'Import timed out')
    if (elapsed(start) >= sampleAt) {
      const sample = await status()
      const { lanes } = sample
      assert.deepEqual(topology(sample), signature, 'Worker pool changed during the run')
      assert(lanes.every((lane, i) => lane.completed >= previous[i]), 'A worker counter reset')
      if (lanes.every((lane, i) => lane.completed > previous[i])) allProgressed++
      // A CPU forward pass can outlast a two-second sample in the
      // main-disabled arm. Also count non-overlapping 30-second windows.
      if (elapsed(start) - windowStart >= 30) {
        if (lanes.every((lane, i) => lane.completed > anchor[i])) sharedWindows++
        windowStart = elapsed(start)
        anchor = lanes.map(lane => lane.completed)
      }
      previous = lanes.map(lane => lane.completed)
      samples++
      sampleAt = elapsed(start) + 1.8
      if (elapsed(start) >= logAt) {
        console.error(JSON.stringify({ seconds: Math.round(elapsed(start)), documents: current.imported,
          workers: lanes.map(lane => [lane.device, lane.completed, lane.pending]) }))
        logAt = elapsed(start) + 15
      }
    }
    await sleep(500)
  } while (true)
  const seconds = elapsed(start)
  const final = await status()
  assert(!current.cancelled && !current.errors.length && current.imported === manifest.files)
  const counts = db.prepare(`SELECT count(DISTINCT doc_id) AS documents, count(*) AS chunks,
    count(embedding) AS embedded, min(length(embedding)) AS smallest, max(length(embedding)) AS largest
    FROM chunk WHERE base_id = ?`).get(decodeURIComponent(base))
  assert(counts.documents === manifest.files && counts.chunks === counts.embedded && counts.smallest === 4096 && counts.largest === 4096)
  assert.deepEqual(await inventory(), manifest, 'Corpus changed during the run')
  assert.deepEqual(await provenance(), identity, 'Build or configuration changed')
  assert.deepEqual(topology(final), signature)
  assert.equal(final.benchmark.encoder, embeddingModel)
  assert.equal(model(base), embeddingModel, 'Embedding identity changed after warm-up')
  assert(final.lanes.every((lane, i) => lane.completed >= previous[i]), 'A worker counter reset')
  const byDevice = {}
  const workers = final.lanes.map((lane, i) => {
    const old = initial.lanes[i]
    assert(lane.device === old.device && lane.backend === old.backend && lane.enabled && lane.calibrated)
    const texts = lane.completed - old.completed
    assert(texts > 0, 'Worker did not contribute: ' + lane.device)
    byDevice[lane.device] = (byDevice[lane.device] ?? 0) + texts
    const replayedTexts = lane.backend === 'cuda' ? lane.runtime.execution.replayedTexts - old.runtime.execution.replayedTexts : undefined
    if (replayedTexts !== undefined) assert(replayedTexts > 0 && replayedTexts <= texts, 'No valid graph replay measured during the import')
    return { device: lane.device, backend: lane.backend, runtime: lane.runtime, threads: lane.threads, texts, replayedTexts, cosine: lane.cosine }
  })
  const total = Object.values(byDevice).reduce((sum, n) => sum + n, 0)
  if (snapshot) await backup(db, snapshot)
  console.log(JSON.stringify({ arm, baseId: decodeURIComponent(base), quality, ...identity, ...manifest, ...counts, seconds, documentsPerMinute: counts.documents * 60 / seconds,
    chunksPerMinute: counts.chunks * 60 / seconds, gpu1Percent: (byDevice['GPU.1'] ?? 0) * 100 / total,
    embeddingModel, texts: total, samples, allProgressed, sharedWindows, byDevice, workers }, null, 2))
} finally {
  db.close()
  if (bases.size) {
    await status()
    for (const { id, name: label } of await rpc('/bases')) {
      if (bases.get(id) === label) await rpc('/bases/' + encodeURIComponent(id), 'DELETE')
    }
  }
}
