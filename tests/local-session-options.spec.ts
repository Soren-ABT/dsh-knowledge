/**
 * Issue #95: ONNX Runtime's BFC arena can ask for a 2 GiB aligned block, which
 * Electron's PartitionAlloc cannot satisfy and traps the process (SIGTRAP)
 * before any JS fallback can run. Every local model load must disable the CPU
 * arena; the real crash is native and environment-specific, so this guards the
 * wiring that prevents it.
 */
import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { describe, expect, it } from 'vitest'
import { LOCAL_SESSION_OPTIONS } from '../src/knowledge/local-session-options.js'

describe('local ONNX session options (issue #95)', () => {
  it('disables the CPU memory arena', () => {
    expect(LOCAL_SESSION_OPTIONS).toEqual({ enableCpuMemArena: false })
  })

  it.each(['embed-worker.ts', 'rerank-process.ts'])('passes ONNX options to the loader on both cold and cached loads in %s', async file => {
    const dir = await mkdtemp(join(tmpdir(), 'local-session-contract-'))
    const modelId = 'test/model'
    try {
      const entry = join(dir, 'worker.cjs')
      await build({ entryPoints: [fileURLToPath(new URL('../src/knowledge/' + file, import.meta.url))], outfile: entry,
        bundle: true, platform: 'node', format: 'cjs', plugins: [{ name: 'observe-model-load', setup(builder) {
          builder.onResolve({ filter: /^@huggingface\/transformers$/ }, () => ({ path: 'transformers', namespace: 'fixture' }))
          builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
            export const env = {}
            function observe(model, options) {
              process.send({ observed: true, model, options: options.session_options, remote: env.allowRemoteModels,
                localOnly: options.local_files_only, trustRemoteCode: options.trust_remote_code })
              throw new Error('end of loader fixture')
            }
            export const pipeline = (_task, model, options) => observe(model, options)
            export const AutoModel = { from_pretrained: observe }
            export const AutoTokenizer = {}
          ` }))
        } }] })
      for (const cached of [false, true]) {
        if (cached) {
          await mkdir(join(dir, modelId, 'onnx'), { recursive: true })
          for (const path of ['config.json', 'tokenizer.json', 'onnx/model.onnx']) await writeFile(join(dir, modelId, path), '{}')
        }
        const child = fork(entry, [], { execArgv: [], stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
        let stderr = ''
        child.stderr?.on('data', data => { stderr += data.toString() })
        const exit = once(child, 'exit')
        try {
          if (!cached) {
            // Both children must stop before invoking a loader on an offline miss.
            for (const operation of ['load', file.startsWith('embed') ? 'embed' : 'self_test']) {
              const response = once(child, 'message')
              child.send({ protocolVersion: 1, id: 0, operation, modelId, cacheDir: dir, texts: ['probe'] })
              expect((await response)[0]).toMatchObject({ operation, ok: false })
            }
          }
          type Observation = { observed?: boolean; model: string; options: unknown; remote: boolean; localOnly?: boolean; trustRemoteCode: boolean }
          const observed = new Promise<Observation>((resolve, reject) => {
            child.on('message', (message: Observation) => { if (message.observed) resolve(message) })
            child.once('error', reject)
            child.once('exit', () => reject(new Error('worker exited before requesting a model: ' + stderr)))
          })
          child.send({ protocolVersion: 1, id: 1, operation: cached ? 'load' : 'download', modelId, cacheDir: dir })
          const call = await observed
          expect(call.options).toEqual({ enableCpuMemArena: false })
          expect(call.remote).toBe(!cached)
          expect(call.localOnly === true).toBe(cached)
          expect(call.trustRemoteCode).toBe(false)
          expect(call.model).toBe(cached ? join(dir, modelId) : modelId)
        } finally { child.kill(); await exit }
      }
    } finally { await rm(dir, { recursive: true, force: true }) }
  })

  for (const file of ['embed-worker.ts', 'rerank-process.ts']) {
    it(`wires session options into every model load in ${file}`, async () => {
      const source = await readFile(new URL(`../src/knowledge/${file}`, import.meta.url), 'utf8')
      const loads = source.match(/(?:tf\.pipeline|AutoModel\.from_pretrained)\(/g) ?? []
      const wired = source.match(/session_options: (?:LOCAL_SESSION_OPTIONS|\{ \.\.\.LOCAL_SESSION_OPTIONS, \.\.\.threads \})/g) ?? []
      expect(loads.length, file).toBeGreaterThan(0)
      expect(wired.length, `${file}: every local model load must pass session_options`).toBe(loads.length)
    })
  }
})
