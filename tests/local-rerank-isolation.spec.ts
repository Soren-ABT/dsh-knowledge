import { fork } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { expect, it } from 'vitest'
import { isResponseEnvelope, LOCAL_RERANK_PROTOCOL_VERSION } from '../src/knowledge/rerank-protocol.js'

it('binds score reuse to one loaded official runner and never bypasses the child self-test', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'rerank-isolation-'))
  const official = 'Xenova/bge-reranker-base'
  const custom = 'fixture/custom'
  const first = join(dir, 'first'), second = join(dir, 'second')
  try {
    for (const [cache, model] of [[first, official], [second, official], [second, custom]]) {
      const path = join(cache, model, 'onnx')
      await mkdir(path, { recursive: true })
      await writeFile(join(path, 'model.onnx'), 'fixture')
    }
    const entry = join(dir, 'rerank.cjs')
    await build({
      entryPoints: [fileURLToPath(new URL('../src/knowledge/rerank-process.ts', import.meta.url))],
      outfile: entry, bundle: true, platform: 'node', format: 'cjs',
      plugins: [{ name: 'count-inferences', setup(builder) {
        builder.onResolve({ filter: /^@huggingface\/transformers$/ }, () => ({ path: 'transformers', namespace: 'fixture' }))
        builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: `
          export const env = {}
          export const AutoTokenizer = { from_pretrained: async () => async () => ({}) }
          let calls = 0
          export const AutoModel = { from_pretrained: async () => async () =>
            ({ logits: { dims: [2, 1], data: [++calls / 10, -1] } })
          }
        ` }))
      } }],
    })
    const child = fork(entry, [], { execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'] })
    const exit = once(child, 'exit')
    let sequence = 0
    const request = (cacheDir: string, modelId = official, operation = 'rerank', warmOnly = false) => new Promise<number>((resolve, reject) => {
      const id = ++sequence
      const done = () => {
        child.off('message', reply)
        child.off('exit', early)
        child.off('error', reject)
      }
      const early = () => { done(); reject(new Error('rerank process exited early')) }
      const reply = (message: unknown) => {
        if (!isResponseEnvelope(message) || message.id !== id) return
        done()
        if (!message.ok) reject(new Error(message.error.code + ': ' + message.error.message))
        else if (message.operation === 'rerank') resolve(message.scores[0])
        else if (message.operation === 'self_test') resolve(message.health.scores[0])
        else resolve(0)
      }
      child.on('message', reply)
      child.once('exit', early)
      child.once('error', reject)
      child.send({ protocolVersion: LOCAL_RERANK_PROTOCOL_VERSION, id, operation, modelId, cacheDir,
        ...(warmOnly ? { warmOnly: true } : {}),
        query: '如何申请费用报销？', texts: ['费用报销需要提交发票并经过负责人审批。', '今天的天气晴朗，适合户外散步。'] })
    })
    try {
      const warm = (cache: string, model = official) => request(cache, model, 'rerank', true)
      await expect(warm(first)).rejects.toThrow(/not_loaded/)
      await expect(request(first, official, 'load', true)).rejects.toThrow(/invalid_response/)
      await request(first, official, 'load')
      await expect(warm(first)).rejects.toThrow(/not_loaded/)
      const score = await request(first)
      await expect(warm(second)).rejects.toThrow(/not_loaded/)
      await expect(warm(second, custom)).rejects.toThrow(/not_loaded/)
      expect(await warm(first)).toBe(score)
      expect(await request(first)).toBe(score)
      const check = await request(first, official, 'self_test')
      expect(check).toBeGreaterThan(score)
      const fresh = await warm(first)
      expect(fresh).toBeGreaterThan(check)
      const switched = await request(second)
      expect(switched).toBeGreaterThan(fresh)
      const release = request(second, official, 'dispose')
      const afterRelease = warm(second)
      await release
      await expect(afterRelease).rejects.toThrow(/not_loaded/)
      expect(await request(second)).toBeGreaterThan(switched)
      const other = await request(second, custom)
      await expect(warm(second, custom)).rejects.toThrow(/not_loaded/)
      expect(await request(second, custom)).toBeGreaterThan(other)
    } finally {
      child.kill()
      await exit
    }
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5 })
  }
}, 15000)
