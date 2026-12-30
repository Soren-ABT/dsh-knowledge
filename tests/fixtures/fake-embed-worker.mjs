// Hermetic OpenVINO worker stand-in for tests/multilane-embed.spec.ts.
//
// Invoked exactly like lib/runtime/embed/ov_embed.py:
//   <python> fake-embed-worker.mjs <modelDir> <device>
// It speaks the same line-delimited JSON protocol and never loads a model.
// Vectors encode the first integer in the text, so tests can assert that
// results come back in caller order.
import { appendFileSync, writeFileSync } from 'node:fs'
import { basename } from 'node:path'

const device = process.argv[3] ?? 'cpu'
const logFile = process.env.FAKE_EMBED_LOG
const pidFile = process.env.FAKE_EMBED_PID_FILE
if (pidFile !== undefined) appendFileSync(pidFile, `${process.pid}\n`)
if (process.env.FAKE_EMBED_STDERR !== undefined) process.stderr.write(process.env.FAKE_EMBED_STDERR + '\n')
if (device === 'cpu' && process.env.FAKE_EMBED_FAIL_FIRST_CPU && pidFile) {
  try {
    writeFileSync(pidFile + '.failed-once', '1', { flag: 'wx' })
    process.exit(2)
  } catch (error) { if (error.code !== 'EEXIST') throw error }
}
if (process.env.FAKE_EMBED_DISABLE_DEVICE === device) process.exit(2)
if (device === 'main' && process.env.FAKE_EMBED_FAIL_MODEL_BASENAME !== undefined
  && basename(process.argv[2]) === process.env.FAKE_EMBED_FAIL_MODEL_BASENAME) process.exit(2)

function record(texts) {
  if (logFile === undefined) return
  appendFileSync(logFile, JSON.stringify({
    device,
    modelDir: process.argv[2] ?? null,
    texts,
    allowMainGpu: process.env.DSH_KNOWLEDGE_ALLOW_MAIN_GPU ?? null,
    threads: process.env.INFERENCE_NUM_THREADS ?? null,
    ompThreads: process.env.OMP_NUM_THREADS ?? null,
  }) + '\n')
}

function vectorFor(text) {
  const match = /(\d+)/.exec(text)
  const value = match === null ? 1 : Number(match[1]) + 1
  return [value, value + 1000]
}

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n')
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', chunk => {
  buffer += chunk
  for (;;) {
    const newline = buffer.indexOf('\n')
    if (newline < 0) return
    const line = buffer.slice(0, newline).trim()
    buffer = buffer.slice(newline + 1)
    if (line === '') continue
    let request
    try { request = JSON.parse(line) } catch { continue }
    const texts = Array.isArray(request.texts) ? request.texts.map(String) : []
    record(texts)
    if (device === 'igpu' && texts.some(text => text.includes('__fail_igpu__'))) {
      reply({ id: request.id, error: 'fake igpu failure' })
      continue
    }
    if (device === 'npu' && process.env.DSH_KNOWLEDGE_SHORT_NPU === '1'
      && texts.some(text => text.includes('__long__'))) {
      reply({ id: request.id, needsFullLength: true })
      continue
    }
    if (device === 'npu' && texts.some(text => text.includes('__hang_npu__'))) {
      // Exercise the per-lane request timeout without answering.
      continue
    }
    const vectors = texts.map(text => {
      const vector = vectorFor(text)
      // Deterministic divergence hook for calibration tests: rotate the two
      // components so the lane stays valid but points to another vector space.
      return process.env.FAKE_EMBED_DIVERGE_DEVICE === device ? [vector[1], vector[0]] : vector
    })
    const send = () => reply({
      id: request.id,
      vectors,
      dims: vectors[0]?.length ?? 0,
      device: device === 'igpu' ? 'GPU.0' : device === 'main' ? 'GPU.1' : device.toUpperCase(),
    })
    // Preemption tests need a worker that is mid-batch and can be killed.
    if (process.env.FAKE_EMBED_HOLD_DEVICE === device && texts.some(text => text.includes('__hold__'))) {
      setTimeout(send, 3_000)
      continue
    }
    send()
  }
})
process.stdin.on('end', () => process.exit(0))
