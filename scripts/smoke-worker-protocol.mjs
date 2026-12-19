#!/usr/bin/env node
/**
 * Worker-bundle protocol smoke: prove that every emitted companion bundle
 * actually LOADS and answers on its own wire protocol.
 *
 * Exercise the emitted JS bundles, including the host's Ovis adapter.
 * The OvisOCR3 engine lives in a separate Python installation. An offline
 * protocol fixture checks the bundled client's request, reply and teardown
 * through a real PDF import without downloading weights or starting a server.
 *
 * Usage: node scripts/smoke-worker-protocol.mjs   (run after a build)
 */
import { execFileSync, fork } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Worker } from 'node:worker_threads'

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

async function waitForShutdown(exit) {
  let timer
  try {
    const timeout = new Promise(resolvePromise => {
      timer = setTimeout(() => resolvePromise('timeout'), STEP_TIMEOUT_MS)
    })
    return await Promise.race([exit, timeout])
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
async function smokeForkedBundle({ name, file, probe, env, expectReply }) {
  const child = fork(join(LIB, file), [], { stdio: ['ignore', 'ignore', 'inherit', 'ipc'], serialization: 'advanced', windowsHide: true, env })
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
    if (expectReply) {
      expectReply(reply)
    } else if (reply.ok !== true) {
      fail(name, `a local ${probe.operation} should succeed, got ok=false${reply.error?.code !== undefined ? ` (${reply.error.code})` : ''}`)
      return
    }

    // The child must SURVIVE the probe (the host keeps it alive on purpose), and
    // then exit cleanly when asked to shut down.
    const exit = new Promise(resolvePromise => child.once('exit', code => resolvePromise(code)))
    child.send({ protocolVersion: PROTOCOL_VERSION, id: probe.id + 1, operation: 'shutdown', modelId: probe.modelId, cacheDir: probe.cacheDir })
    const code = await waitForShutdown(exit)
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

/** Start one worker-thread bundle, optionally exchange one request, then require
 *  a clean exit. */
async function smokeWorkerBundle({ name, file, probe, expectReply }) {
  const worker = new Worker(join(LIB, file))
  try {
    if (probe !== undefined) {
      const replyPromise = nextMessage(worker, `${name} probe`)
      worker.postMessage(probe)
      const reply = await replyPromise
      if (!expectReply(reply)) {
        fail(name, `probe reply was unexpected: ${JSON.stringify(reply)}`)
        return
      }
    }
    const exit = new Promise(resolvePromise => worker.once('exit', code => resolvePromise(code)))
    worker.postMessage({ type: 'shutdown' })
    const code = await waitForShutdown(exit)
    if (code !== 0) {
      fail(name, `did not exit cleanly on shutdown (${String(code)})`)
      return
    }
    record(name, probe === undefined
      ? 'loaded and exited 0 on shutdown'
      : 'loaded, answered its probe, and exited 0 on shutdown')
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error))
  } finally {
    await worker.terminate()
  }
}

// Short-lived workers exit after their input. The long-lived query and
// citation workers use host termination instead of a shutdown message.
async function smokeDataWorker(name, workerData, probe, validate) {
  const worker = new Worker(join(LIB, name), { workerData })
  let error, reply
  const exit = new Promise(resolve => worker.once('exit', resolve))
  worker.on('error', failure => { error = failure })
  worker.on('message', message => { reply = message })
  try {
    if (probe) {
      const result = nextMessage(worker, name)
      worker.postMessage(probe)
      await result
    } else if (await waitForShutdown(exit) !== 0) {
      throw error ?? new Error('worker did not exit cleanly')
    }
    if (error || !validate(reply)) throw error ?? new Error('invalid worker result')
    record(name, probe ? 'answered its probe' : 'completed and exited 0')
  } catch (failure) {
    fail(name, failure.message)
  } finally { await worker.terminate() }
}

async function smokeStorage(tmp) {
  const path = join(tmp, 'worker.sqlite')
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA journal_mode=WAL; CREATE TABLE fixture (v BLOB)')
    db.prepare('INSERT INTO fixture VALUES (?)').run(new Uint8Array(new Float32Array([1, 0]).buffer))
    await smokeDataWorker('lexical-worker.mjs', { path }, {
      id: 1, flag: new Int32Array(new SharedArrayBuffer(4)),
      plan: {
        vector: new Float32Array([1, 0]),
        count: { sql: 'SELECT count(*) AS c FROM fixture', params: [] },
        main: { sql: 'SELECT knowledge_vector_score(v) AS score FROM fixture', params: [] },
      },
    }, reply => reply?.id === 1 && reply.total === 1 && reply.rows[0]?.score === 1)
    const info = statSync(path, { bigint: true })
    const uri = pathToFileURL(path)
    uri.searchParams.set('mode', 'rw')
    const state = new Int32Array(new SharedArrayBuffer(8))
    await smokeDataWorker('sqlite-checkpoint.mjs', {
      path, uri: uri.href, identity: `${info.dev}/${info.ino}`, shared: state.buffer,
    }, undefined, reply => !reply && Atomics.load(state, 0) === 2 && statSync(path + '-wal').size === 0)
  } finally { db.close() }
}

// Load the actual plugin from a CLI host, not the worker bundles directly.
// File workers inheriting the stdin-only flag fail before they can reply.
function smokeModuleInput(home) {
  const name = 'CLI host'
  try {
    execFileSync(process.execPath, ['--input-type=module'], {
      cwd: ROOT, timeout: STEP_TIMEOUT_MS, windowsHide: true,
      env: { ...process.env, DSH_HOME: home, DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS: '1', DSH_KNOWLEDGE_IDLE_OCR: '0' },
      input: String.raw`
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { PDFDocument, Font } from 'mupdf'
import { KnowledgeService } from './lib/knowledge/index.js'
import { fakeDomain } from './scripts/benchmark-domain.mjs'

const ctx = new Context()
ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
ctx.provide('storageDomain', { open: async () => fakeDomain() })
const fiber = await ctx.plugin(KnowledgeService, {
  chunkStorePath: join(process.env.DSH_HOME, 'cli.sqlite'), searchMode: 'lexical',
  embeddingProvider: 'none', embeddingModel: '', rerankModel: '', documentProcessorProvider: 'builtin',
})
const pdf = new PDFDocument()
const face = new Font('Helvetica')
try {
  const font = pdf.addSimpleFont(face)
  for (const page of ['East dock', 'West harbor']) {
    const drawing = 'BT /F 12 Tf 10 50 Td (Service schedule for the ' + page + ' is confirmed.) Tj ET'
    pdf.insertPage(-1, pdf.addPage([0, 0, 400, 100], 0, { Font: { F: font } }, drawing))
  }
  const kb = ctx.get('knowledge')
  await kb.whenReady()
  const base = await kb.createBase({ name: 'Shipping' })
  const doc = await kb.addFileDocument({ baseId: base.id, fileName: 'schedule.pdf',
    contentBase64: Buffer.from(pdf.saveToBuffer().asUint8Array()).toString('base64') })
  await kb.waitForIdle()
  assert.equal((await kb.grepDocument(doc.id, 'schedule')).totalMatches, 2)
  const result = await kb.search({ query: 'harbor', baseIds: [base.id], mode: 'lexical', topK: 2 })
  assert.ok(result.retrieval?.lexical.succeeded && result.hits.some(hit => hit.docId === doc.id && hit.text.includes('West harbor')))
} finally {
  face.destroy()
  pdf.destroy()
  await fiber.dispose()
}
`,
    })
    record(name, 'imported two PDF pages, matched both and found the second through SQLite')
  } catch (error) {
    fail(name, error.message)
  }
}

// A single page with a vector rectangle and no extractable text.
function scan() {
  const drawing = '20 30 60 70 re f\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 120 160] /Contents 4 0 R >>',
    `<< /Length ${drawing.length} >>\nstream\n${drawing}endstream`,
  ]
  let pdf = '%PDF-1.4\n'
  let xref = 'xref\n0 5\n0000000000 65535 f \n'
  for (const [i, object] of objects.entries()) {
    xref += `${String(pdf.length).padStart(10, '0')} 00000 n \n`
    pdf += `${i + 1} 0 obj\n${object}\nendobj\n`
  }
  return Buffer.from(`${pdf}${xref}trailer\n<< /Size 5 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`)
}

async function smokeOvis(home) {
  const name = 'OvisOCR3 adapter'
  const root = join(home, 'storages', 'knowledge-markdown-v1', 'ocr', 'ocr3')
  const release = join(root, 'releases', 'smoke')
  const bin = join(release, 'venv', 'bin')
  const model = join(root, 'models', 'smoke')
  let fiber
  try {
    // This script runs in a dedicated process. Keep all data under its own
    // temporary home, including any cache created while importing the bundle.
    process.env.DSH_HOME = home
    process.env.DSH_KNOWLEDGE_ALLOW_MEMORY = '1'
    process.env.DSH_KNOWLEDGE_OCR_MIN_FREE_MIB = '0'
    process.env.HF_HOME = join(home, 'hf')
    delete process.env.DSH_KNOWLEDGE_OCR3_MODEL_DIR
    delete process.env.OVIS_OCR3_MODEL_DIR
    const { Context } = await import('@deepseek-ai/cordis')
    const { KnowledgeService } = await import('../lib/knowledge/index.js')
    if (process.platform !== 'win32') {
      for (const dir of [join(release, 'package', 'ovisocr3_pipeline'), bin, model]) {
        mkdirSync(dir, { recursive: true })
      }
      writeFileSync(join(model, 'ovisocr3-installed.json'), '{}')
      writeFileSync(join(model, 'model.safetensors'), 'fixture')
      writeFileSync(join(release, 'package', 'ovisocr3_pipeline', 'cli.py'), '# fixture')
      writeFileSync(join(bin, 'python'), String.raw`#!/usr/bin/env node
const assert = require('node:assert/strict')
const fs = require('node:fs')
assert.deepEqual(process.argv.slice(2, 6), ['-m', 'ovisocr3_pipeline', 'worker', '--model-dir'])
const lines = require('node:readline').createInterface({ input: process.stdin })
lines.on('line', line => {
  const request = JSON.parse(line)
  assert.equal(request.version, 1)
  assert.ok(request.id)
  assert.ok(fs.readFileSync(request.input).toString().startsWith('%PDF-'))
  process.stdout.write(JSON.stringify({ id: request.id, status: 'ok', pages: 1, native_pages: 0,
    page_results: [{ page: 1, method: 'ovisocr3', finish_reason: 'stop', text: 'Smoked Ovis page 941.' }], review_pages: [] }) + '\n')
})
`, { mode: 0o755 })
    }
    const ctx = new Context()
    ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
    fiber = await ctx.plugin(KnowledgeService, {
      embeddingProvider: 'none', embeddingModel: '', rerankModel: '',
      localEmbeddingDevice: 'cpu', documentProcessorProvider: 'builtin',
    })
    const service = ctx.get('knowledge')
    await service.whenReady()
    if (process.platform === 'win32') {
      if (service.getOcrStatus().status === 'ready') throw new Error('unexpected engine in an empty home')
      record(name, 'verified unavailable status on unsupported platform')
      return
    }
    const base = await service.createBase({ name: 'smoke' })
    const doc = await service.addFileDocument({
      baseId: base.id, fileName: 'scan.pdf', mimeType: 'application/pdf', contentBase64: scan().toString('base64'),
    })
    await service.waitForIdle()
    if (!service.listChunks(doc.id).some(chunk => chunk.text.includes('Smoked Ovis page 941.'))) {
      throw new Error('no indexed OCR reply: ' + (service.getDocument(doc.id).embeddingError ?? 'missing text'))
    }
    await service.pauseAllProcessing()
    record(name, 'imported a scanned PDF through the fixture and paused processing')
  } catch (error) {
    fail(name, error instanceof Error ? error.message : String(error))
  } finally {
    await fiber?.dispose()
  }
}

const tmp = mkdtempSync(join(tmpdir(), 'dsh-worker-smoke-'))
try {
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
  // Even on a regression this fixture takes the local-only load path.
  const modelId = 'dsh-smoke/cached'
  const modelDir = join(tmp, modelId, 'onnx')
  mkdirSync(modelDir, { recursive: true })
  const marker = join(modelDir, 'model_quantized.onnx')
  writeFileSync(marker, 'fixture')
  await smokeForkedBundle({
    name: 'rerank invalid thread count',
    file: 'rerank-process.mjs',
    env: { ...process.env, DSH_KNOWLEDGE_ONNX_THREADS: 'invalid' },
    probe: { protocolVersion: PROTOCOL_VERSION, id: 1, operation: 'load', modelId, cacheDir: tmp },
    expectReply(reply) {
      if (reply.ok !== false || !reply.error?.message?.includes('DSH_KNOWLEDGE_ONNX_THREADS') || !statSync(marker).isFile())
        throw new Error('An invalid thread count must fail before opening or removing cached weights')
    },
  })
  await smokeWorkerBundle({
    name: 'pdf-parse-worker.mjs',
    file: 'pdf-parse-worker.mjs',
    // A well-formed request whose payload is not a PDF: the worker must answer
    // with a structured failure and stay alive, which is the containment the host
    // relies on (its stray rejections must not reach the host process).
    probe: { id: 1, data: new Uint8Array(Buffer.from('this is not a pdf at all %%%')) },
    expectReply: reply => reply?.id === 1 && reply?.ok === false && typeof reply?.error === 'string',
  })
  await smokeDataWorker('grep-worker.mjs', {
    text: 'one\nTwo two', pattern: 'two', ignoreCase: true, cap: 1,
  }, undefined, reply => reply?.totalMatches === 2 && reply.matches.length === 1 && reply.matches[0].charStart === 4)
  await smokeDataWorker('citation-pdf-worker.mjs', undefined, {
    action: 'render', bytes: scan(), pages: [0],
  }, reply => reply?.value?.pageCount === 1 && reply.value.png[0] === 137)
  await smokeStorage(tmp)
  smokeModuleInput(join(tmp, 'module-input'))
  await smokeOvis(tmp)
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
  console.log(`\nworker protocol smoke passed for ${results.length} worker/adapter probe(s)`)
}
