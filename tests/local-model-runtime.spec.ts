import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { getLocalEmbeddingReadiness, setLocalModelCacheDir } from '../src/knowledge/embed.js'
import { assertLocalRerankerReady } from '../src/knowledge/localModels.js'
import { LOCAL_MODEL_RUNTIME, LOCAL_TOKENIZER_RUNTIME } from '../src/knowledge/local-model-runtime.js'

describe('local runtime dependency pins', () => {
  it('locks a single release of each engine and matches its cache compatibility version', async () => {
    const { dependencies } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
    const lock = await readFile(new URL('../pnpm-lock.yaml', import.meta.url), 'utf8')
    // pnpm v9 package keys. The web backend has its own onnxruntime-common
    // version, which does not imply two copies of the native Node runtime.
    const keys = [...lock.matchAll(/^  ['"]?(@huggingface\/(?:tokenizers|transformers)|onnxruntime-node)@([^'":\s(]+)['"]?:/gm)]
    for (const [name, version] of [
      ['@huggingface/tokenizers', LOCAL_TOKENIZER_RUNTIME],
      ['@huggingface/transformers', LOCAL_MODEL_RUNTIME.transformers],
      ['onnxruntime-node', LOCAL_MODEL_RUNTIME.onnxruntime],
    ]) {
      expect(dependencies[name], name).toBe(version)
      expect(new Set(keys.filter(match => match[1] === name).map(match => match[2])), name).toEqual(new Set([version]))
    }
  })

  it('resolves shared engines from the plugin, Transformers and OCR without loading any native code', () => {
    const require = createRequire(import.meta.url)
    const transformers = createRequire(require.resolve('@huggingface/transformers'))
    const ocr = createRequire(require.resolve('ppu-paddle-ocr'))
    expect(transformers.resolve('@huggingface/tokenizers')).toBe(require.resolve('@huggingface/tokenizers'))
    expect(transformers.resolve('onnxruntime-node')).toBe(require.resolve('onnxruntime-node'))
    expect(ocr.resolve('onnxruntime-node')).toBe(require.resolve('onnxruntime-node'))
  })
})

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
    const paths = ['config.json', 'tokenizer.json', 'onnx/model_quantized.onnx']
    const files = await Promise.all(paths.map(async path => {
      const file = join(directory, path)
      await writeFile(file, path.endsWith('.onnx') ? 'cached weights' : '{}')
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
    expect(await readFile(weights, 'utf8')).toBe('cached weights')
  })
})
