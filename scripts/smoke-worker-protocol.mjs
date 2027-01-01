#!/usr/bin/env node
/**
 * Worker-bundle protocol smoke: prove that every emitted companion bundle
 * actually LOADS and answers on its own wire protocol.
 *
 * Exercise the files built for distribution, including the real SQLite
 * read path. The checks use temporary data and never download models.
 *
 * Usage: node scripts/smoke-worker-protocol.mjs [--graph-dir <local contextual pack>]
 */
import { fork } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { finished } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { DatabaseSync } from 'node:sqlite'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const LIB = join(ROOT, 'lib', 'knowledge')
const PROTOCOL_VERSION = 1
const STEP_TIMEOUT_MS = 30_000
const WATCHDOG_MS = 120_000

// A bundle that hangs must fail the gate rather than stall CI forever.
const watchdog = setTimeout(() => {
  console.error(`worker protocol smoke FAILED: no result within ${WATCHDOG_MS / 1000}s`)
  process.exit(1)
}, WATCHDOG_MS)
watchdog.unref()

const failures = []
const results = []

function record(name, detail) {
  results.push(`${name}: ${detail}`)
}

function fail(name, detail) {
  failures.push(`${name}: ${detail}`)
  results.push(`${name}: FAILED — ${detail}`)
}

async function waitForExit(exit) {
  let timer
  try {
    return await Promise.race([exit, new Promise(resolve => {
      timer = setTimeout(() => resolve('timeout'), STEP_TIMEOUT_MS)
    })])
  } finally {
    clearTimeout(timer)
  }
}

/** Wait for the next IPC message, or reject on timeout / early exit. */
function nextMessage(port, label) {
  return new Promise((resolvePromise, rejectPromise) => {
    const timer = setTimeout(() => { cleanup(); rejectPromise(new Error(`${label}: no reply within ${STEP_TIMEOUT_MS / 1000}s`)) }, STEP_TIMEOUT_MS)
    const onMessage = message => { cleanup(); resolvePromise(message) }
    const onError = error => { cleanup(); rejectPromise(error) }
    const onExit = code => { cleanup(); rejectPromise(new Error(`${label}: exited early with code ${code}`)) }
    function cleanup() {
      clearTimeout(timer)
      port.off('message', onMessage)
      port.off('error', onError)
      port.off('exit', onExit)
    }
    port.on('message', onMessage)
    port.on('error', onError)
    port.on('exit', onExit)
  })
}

/** Fork one child-process bundle: one local round trip, then a clean shutdown. */
async function smokeForkedBundle({ name, file, probe }) {
  const child = fork(join(LIB, file), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced', windowsHide: true })
  try {
    const replyPromise = nextMessage(child, `${name} ${probe.operation}`)
    child.send(probe)
    const reply = await replyPromise
    if (reply === null || typeof reply !== 'object') {
      fail(name, `reply was not an object: ${JSON.stringify(reply)}`)
      return
    }
    if (reply.protocolVersion !== PROTOCOL_VERSION) {
      fail(name, `protocolVersion was ${String(reply.protocolVersion)}, expected ${PROTOCOL_VERSION}`)
      return
    }
    if (reply.id !== probe.id || reply.operation !== probe.operation) {
      fail(name, `reply did not echo the request (id=${String(reply.id)}, operation=${String(reply.operation)})`)
      return
    }
    if (reply.ok !== true) {
      fail(name, `a local ${probe.operation} should succeed, got ok=false${reply.error?.code !== undefined ? ` (${reply.error.code})` : ''}`)
      return
    }

    // The child must SURVIVE the probe (the host keeps it alive on purpose), and
    // then exit cleanly when asked to shut down.
    const exit = new Promise(resolvePromise => child.once('exit', code => resolvePromise(code)))
    child.send({ protocolVersion: PROTOCOL_VERSION, id: probe.id + 1, operation: 'shutdown', modelId: probe.modelId, cacheDir: probe.cacheDir })
    const code = await waitForExit(exit)
    if (code !== 0) {
      fail(name, `did not exit cleanly on shutdown (${String(code)})`)
      return
    }
    record(name, `answered ${probe.operation}, survived, and exited 0 on shutdown`)
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error))
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

// The graph process has its own IPC contract. A missing model pack must
// terminate it silently. With a local pack, also test inference and disconnect.
async function smokeGraphBundle(dir, withModels) {
  const name = 'graph-process.mjs'
  const child = fork(join(LIB, name), [], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced', windowsHide: true,
  })
  const config = { dir, device: 'cpu', contextual: true }
  let stderr = false
  let replied = false
  child.stderr.on('data', () => { stderr = true })
  child.on('message', () => { replied = true })
  // On Windows the parent can miss "close" after disconnecting the IPC
  // channel. Independently require a process exit and drained diagnostics.
  const exited = new Promise(resolve => {
    child.once('error', () => resolve('error'))
    child.once('exit', resolve)
  })
  const closed = Promise.all([exited, finished(child.stderr)]).then(([code]) => code, () => 'stream error')
  try {
    const start = { id: 1, op: 'start', version: 1, config }
    if (!withModels) {
      child.send(start)
      const code = await waitForExit(closed)
      if (code !== 1 || replied || stderr) throw new Error('missing graph weights must fail silently with exit 1')
      record(name, 'rejected unavailable local weights without exposing paths or errors')
      return
    }
    const ready = nextMessage(child, name + ' start')
    child.send(start)
    const response = await ready
    if (response?.version !== 1 || response.id !== 1 || response.op !== 'start' || response.value !== true) {
      throw new Error('unexpected graph startup response')
    }
    const embedding = nextMessage(child, name + ' embed')
    child.send({ id: 2, op: 'embed', version: 1, config, limit: 136, rows: [[2054]] })
    const reply = await embedding
    if (reply?.version !== 1 || reply.id !== 2 || reply.op !== 'embed' || reply.value?.length !== 1 ||
        !(reply.value[0] instanceof Float32Array) || reply.value[0].length !== 384 || !reply.value[0].every(Number.isFinite)) {
      throw new Error('invalid graph embedding response')
    }
    const pairs = [{ prefix: [2054, 2003], body: [1996, 2800, 2003, 2630] }]
    for (const [id, op] of [[3, 'score'], [4, 'read']]) {
      const pending = nextMessage(child, name + ' ' + op)
      child.send({ id, op, version: 1, config, pairs })
      const result = await pending
      const row = result?.value?.[0]
      const values = op === 'score' ? [row] : [row?.bridge, row?.final, row?.relevance]
      if (result?.version !== 1 || result.id !== id || result.op !== op || result.value?.length !== 1 ||
          !values.every(Number.isFinite)) throw new Error('invalid graph ' + op + ' response')
    }
    child.disconnect()
    const code = await waitForExit(closed)
    if (code !== 0) throw new Error(`graph process did not exit cleanly after disconnect (${code})`)
    record(name, 'loaded contextual pack, embedded, scored, read and disconnected cleanly')
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error))
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
}

/** Start one worker-thread bundle, optionally exchange one request, then require
 *  a clean exit. */
async function smokeWorkerBundle({ name, file, probe, expectReply, workerData, oneShot = false }) {
  const worker = new Worker(join(LIB, file), { workerData })
  const exit = new Promise(resolvePromise => worker.once('exit', code => resolvePromise(code)))
  try {
    if (oneShot || probe !== undefined) {
      const replyPromise = nextMessage(worker, `${name} probe`)
      if (!oneShot) worker.postMessage(probe)
      const reply = await replyPromise
      if (!expectReply(reply)) {
        fail(name, `probe reply was unexpected: ${JSON.stringify(reply)}`)
        return
      }
    }
    if (!oneShot) worker.postMessage({ type: 'shutdown' })
    const code = await waitForExit(exit)
    if (code !== 0) {
      fail(name, `did not exit cleanly (${String(code)})`)
      return
    }
    record(name, oneShot ? 'answered its one-shot probe and exited 0' : probe === undefined
      ? 'loaded and exited 0 on shutdown'
      : 'loaded, answered its probe, and exited 0 on shutdown')
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error))
  } finally {
    void worker.terminate()
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'dsh-worker-smoke-'))
try {
  const database = join(tmp, 'probe.sqlite')
  const writer = new DatabaseSync(database)
  writer.exec(`CREATE TABLE chunk(
      fts_rowid INTEGER PRIMARY KEY, chunk_id TEXT, base_id TEXT, doc_id TEXT,
      idx INTEGER, text TEXT, search_text TEXT, heading TEXT, context TEXT,
      embedding BLOB, embedding_model TEXT, source_spans TEXT, processing_revision TEXT
    );
    CREATE VIRTUAL TABLE chunk_fts USING fts5(search_text, tokenize='trigram');
    INSERT INTO chunk(fts_rowid,chunk_id,base_id,doc_id,idx,text,search_text) VALUES
      (1,'hidden','private','a',0,'receipt','receipt'),
      (2,'visible','public','b',0,'receipt details','receipt details');
    INSERT INTO chunk_fts(rowid,search_text) SELECT fts_rowid,search_text FROM chunk;`)
  writer.close()
  await smokeWorkerBundle({
    name: 'lexical-worker.mjs', file: 'lexical-worker.mjs', workerData: database,
    probe: { type: 'search', baseIds: ['public'], query: 'receipt', limit: 1 },
    expectReply: reply => reply?.type === 'result' && reply.result.total === 1 && reply.result.hits.length === 1
      && reply.result.hits[0].id === 'visible' && reply.result.hits[0].text === 'receipt details',
  })
  // Prove the packed entry can resolve the direct JS dependency and use
  // local tokenizer data. No network, native runtime or cached model needed.
  await smokeWorkerBundle({
    name: 'local-tokenizer-worker.mjs', file: 'local-tokenizer-worker.mjs', oneShot: true,
    workerData: {
      definition: Buffer.from(JSON.stringify({
        added_tokens: [], decoder: null, normalizer: null, post_processor: null,
        pre_tokenizer: { type: 'WhitespaceSplit' },
        model: { type: 'WordLevel', vocab: { '[UNK]': 0, A: 1, '知识': 2 }, unk_token: '[UNK]' },
      })),
      config: Buffer.from('{}'), text: '知识 A',
    },
    expectReply: reply => reply?.ok === true && reply.result?.count === 2 && reply.result.truncated === false
      && reply.result.ids?.join(',') === '2,1' && reply.result.tokens?.join(',') === '知识,A',
  })
  await smokeForkedBundle({
    name: 'embed-process.mjs',
    file: 'embed-process.mjs',
    // `release` disposes a model's runners and returns immediately: no load, no
    // download. It proves the bundle loaded, parsed the envelope, accepted the
    // protocol version, and stayed alive.
    probe: { protocolVersion: PROTOCOL_VERSION, id: 1, operation: 'release', modelId: 'dsh-smoke/absent', cacheDir: tmp },
  })
  await smokeForkedBundle({
    name: 'rerank-process.mjs',
    file: 'rerank-process.mjs',
    probe: { protocolVersion: PROTOCOL_VERSION, id: 1, operation: 'dispose', modelId: 'dsh-smoke/absent', cacheDir: tmp },
  })
  await smokeGraphBundle(join(tmp, 'missing-models'), false)
  const graphDir = process.argv.indexOf('--graph-dir')
  if (graphDir >= 0) {
    if (!process.argv[graphDir + 1]) throw new Error('Missing directory after --graph-dir')
    await smokeGraphBundle(resolve(process.argv[graphDir + 1]), true)
  }
  await smokeWorkerBundle({
    name: 'pdf-parse-worker.mjs',
    file: 'pdf-parse-worker.mjs',
    // A well-formed request whose payload is not a PDF: the worker must answer
    // with a structured failure and stay alive, which is the containment the host
    // relies on (its stray rejections must not reach the host process).
    probe: { id: 1, data: new Uint8Array(Buffer.from('this is not a pdf at all %%%')) },
    expectReply: reply => reply?.id === 1 && reply?.ok === false && typeof reply?.error === 'string',
  })
  await smokeForkedBundle({
    name: 'ocr-process.mjs',
    file: 'ocr-process.mjs',
    // Probe without importing native inference libraries or downloading models.
    probe: { protocolVersion: PROTOCOL_VERSION, id: 1, operation: 'status' },
  })
} finally {
  clearTimeout(watchdog)
  rmSync(tmp, { recursive: true, force: true })
}

for (const line of results) console.log(`  ${line}`)
if (failures.length > 0) {
  console.error(`\nworker protocol smoke FAILED (${failures.length}):`)
  for (const line of failures) console.error(`  - ${line}`)
  process.exitCode = 1
} else {
  console.log(`\nworker protocol smoke passed for ${new Set(results.map(line => line.split(':')[0])).size} bundle(s)`)
}
