import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { localSessionOptions } from '../src/knowledge/local-session-options.js'

// Exercise the actual worker entry points without loading ONNX or using the network.
const fixture = `
  import { mkdir, writeFile } from 'node:fs/promises'
  import { join } from 'node:path'
  export const env = {}
  async function observe(model, options) {
    process.send({ model, options: options.session_options })
    if (!options.local_files_only) {
      const root = join(env.cacheDir, model)
      await mkdir(join(root, 'onnx'), { recursive: true })
      for (const path of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']) {
        await writeFile(join(root, path), '{}')
      }
    }
    return { async dispose() { process.send({ disposed: true }) } }
  }
  export const pipeline = (_task, model, options) => observe(model, options)
  export const AutoModel = { from_pretrained: observe }
  export const AutoTokenizer = { from_pretrained() {
    if (process.env.TOKENIZER_ERROR) throw new Error(process.env.TOKENIZER_ERROR)
    return {}
  } }
`

type Observation = { model: string; options: unknown }
async function request(entry: string, operation: 'load' | 'download', tokenizerError = '') {
  const cacheDir = join(dirname(entry), 'cache')
  const modelId = 'test/model'
  const child = fork(entry, [], {
    execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    env: { ...process.env, DSH_KNOWLEDGE_ONNX_THREADS: '', TOKENIZER_ERROR: tokenizerError },
  })
  let stderr = ''
  child.stderr?.on('data', data => { stderr += data.toString() })
  const exit = once(child, 'exit')
  const loads: Observation[] = []
  let disposed = false
  try {
    const complete = new Promise<boolean>((resolve, reject) => {
      child.on('message', (message: Observation & { disposed?: boolean; ok?: boolean }) => {
        if (message.model) loads.push(message)
        if (message.disposed) disposed = true
        if (message.ok !== undefined) resolve(message.ok)
      })
      child.once('error', reject)
      child.once('exit', () => reject(new Error('worker exited before replying: ' + stderr)))
    })
    child.send({ protocolVersion: 1, id: 1, operation, modelId, cacheDir, cpuThreads: 5 })
    return { ok: await complete, loads, disposed }
  } finally {
    child.kill()
    await exit
  }
}

describe('local ONNX session options (#95)', () => {
  afterEach(() => { vi.unstubAllEnvs() })

  it('keeps the arena disabled for automatic, explicit and default thread counts', () => {
    vi.stubEnv('DSH_KNOWLEDGE_ONNX_THREADS', undefined)
    expect(localSessionOptions(6)).toEqual({ enableCpuMemArena: false, intraOpNumThreads: 6 })
    vi.stubEnv('DSH_KNOWLEDGE_ONNX_THREADS', '2')
    expect(localSessionOptions(6)).toEqual({ enableCpuMemArena: false, intraOpNumThreads: 2 })
    vi.stubEnv('DSH_KNOWLEDGE_ONNX_THREADS', '0')
    expect(localSessionOptions(6)).toEqual({ enableCpuMemArena: false })
  })

  it.each(['embed-worker.ts', 'rerank-process.ts'])('passes both options on cold and cached loads in %s', async file => {
    const dir = await mkdtemp(join(tmpdir(), 'local-session-contract-'))
    try {
      const entry = join(dir, file + '.cjs')
      await build({
        entryPoints: [fileURLToPath(new URL('../src/knowledge/' + file, import.meta.url))],
        outfile: entry, bundle: true, platform: 'node', format: 'cjs',
        plugins: [{ name: 'observe-model-load', setup(builder) {
          builder.onResolve({ filter: /^@huggingface\/transformers$/ }, () => ({ path: 'transformers', namespace: 'fixture' }))
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: fixture }))
        } }],
      })
      const model = join(dir, 'cache', 'test/model')
      const options = { enableCpuMemArena: false, intraOpNumThreads: 5 }
      const cold = await request(entry, file === 'embed-worker.ts' ? 'download' : 'load')
      expect(cold.ok).toBe(true)
      expect(cold.loads[0]).toEqual({ model: 'test/model', options })
      if (file === 'embed-worker.ts') expect(cold.loads[1]).toEqual({ model, options })
      expect(await request(entry, 'load')).toMatchObject({ ok: true, loads: [{ model, options }] })
      if (file === 'rerank-process.ts') {
        const weights = join(model, 'onnx/model_quantized.onnx')
        expect(await request(entry, 'load', 'failed to allocate memory')).toMatchObject({ ok: false, disposed: true })
        expect(await readFile(weights, 'utf8')).toBe('{}')
        expect(await request(entry, 'load', 'corrupt tokenizer')).toMatchObject({ ok: false, disposed: true })
        await expect(readFile(weights)).rejects.toMatchObject({ code: 'ENOENT' })
      }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })
})
