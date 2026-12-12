import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLocalEmbeddingReadiness, setLocalModelCacheDir } from '../src/knowledge/embed.js'
import { assertLocalRerankerReady, selfTestLocalModel, downloadLocalModel } from '../src/knowledge/localModels.js'
import { LOCAL_MODEL_RUNTIME } from '../src/knowledge/local-model-runtime.js'

describe('local model runtime upgrade readiness', () => {
  let root: string
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'dsh-runtime-ready-'))
    setLocalModelCacheDir(root)
  })
  afterEach(async () => {
    setLocalModelCacheDir(undefined)
    await rm(root, { recursive: true, force: true })
  })

  async function fixture(kind: 'embedding' | 'reranking', runtime: Record<string, string>) {
    const modelId = kind === 'embedding' ? 'Xenova/bge-small-en-v1.5' : 'Xenova/bge-reranker-base'
    const directory = join(root, modelId)
    await mkdir(join(directory, 'onnx'), { recursive: true })
    const paths = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx']
    const files = await Promise.all(paths.map(async path => {
      const file = join(directory, path)
      // Reranker readiness requires at least 1 MB of weights; the test only needs
      // the minimum size, not real model bytes. Keep the prefix readable so the
      // "weights retained" assertion can check it.
      const weights = kind === 'reranking'
        ? 'cached weights' + 'x'.repeat(1_000_000 - 'cached weights'.length)
        : 'cached weights'
      await writeFile(file, path.endsWith('.onnx') ? weights : '{}')
      const metadata = await stat(file)
      return { path, size: metadata.size, mtimeMs: Math.trunc(metadata.mtimeMs) }
    }))
    files.sort((a, b) => a.path.localeCompare(b.path))
    const fingerprint = createHash('sha256').update(JSON.stringify(files)).digest('hex')
    const marker = kind === 'embedding' ? '.dsh-embedding-ready.json' : '.dsh-rerank-ready.json'
    await writeFile(join(directory, marker), JSON.stringify({
      schemaVersion: 1, modelId, kind, support: 'official', fingerprint,
      dimensions: 384, validatedAt: Date.now(), latencyMs: 1,
      runtime: { node: process.versions.node, ...runtime },
    }))
    return { modelId, weights: join(directory, 'onnx/model_quantized.onnx') }
  }

  it.each(['self_test', 'load'])('restores persisted readiness when pause interrupts %s', async action => {
    const { modelId } = await fixture('reranking', LOCAL_MODEL_RUNTIME)
    const controller = new AbortController()
    const runtime = await import('../src/knowledge/local-rerank.js')
    const operation = vi.spyOn(runtime, action === 'load' ? 'loadLocalReranker' : 'selfTestLocalReranker')
      .mockImplementation(async () => {
        controller.abort(new Error('paused'))
        throw new Error('worker disposed')
      })
    try {
      if (action === 'load') await downloadLocalModel(modelId, controller.signal)
      else await expect(selfTestLocalModel(modelId, controller.signal)).rejects.toThrow('paused')
      expect(operation).toHaveBeenCalledOnce()
      await expect(assertLocalRerankerReady(modelId)).resolves.toBeUndefined()
    } finally { operation.mockRestore() }
  })

  it.each(['embedding', 'reranking'] as const)('accepts %s evidence from the new runtime', async kind => {
    const { modelId } = await fixture(kind, LOCAL_MODEL_RUNTIME)
    if (kind === 'embedding') expect(await getLocalEmbeddingReadiness(modelId)).toBeDefined()
    else await expect(assertLocalRerankerReady(modelId)).resolves.toBeUndefined()
  })

  it.each([
    ['embedding', { transformers: '3.7.x', onnxruntime: '1.21.0' }],
    ['reranking', { transformers: '3.7.x', onnxruntime: '1.21.0' }],
    ['embedding', { transformers: '4.3.1', onnxruntime: '1.21.0' }],
    ['reranking', { transformers: '4.3.1', onnxruntime: '1.21.0' }],
  ] as const)('requires %s revalidation when runtime is %j while retaining weights', async (kind, runtime) => {
    const { modelId, weights } = await fixture(kind, runtime)
    if (kind === 'embedding') expect(await getLocalEmbeddingReadiness(modelId)).toBeUndefined()
    else await expect(assertLocalRerankerReady(modelId)).rejects.toMatchObject({ code: 'model_unhealthy' })
    expect(await readFile(weights, 'utf8')).toMatch(/^cached weights/)
  })
})
