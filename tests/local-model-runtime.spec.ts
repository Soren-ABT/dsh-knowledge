import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getLocalEmbeddingReadiness, setLocalModelCacheDir } from '../src/knowledge/embed.js'
import { registerCustomLocalReranker, resetRerankCacheStatus, assertLocalRerankerReady, selfTestLocalModel, downloadLocalModel, cancelLocalModelDownload, listLocalModels, hasActiveLocalRerankDownload } from '../src/knowledge/localModels.js'
import { rerankArtifactKey } from '../src/knowledge/model-fingerprint.js'
import { applyModelHost, LOCAL_MODEL_RUNTIME, onnxThreadOptions } from '../src/knowledge/local-model-runtime.js'
import { withNativeOwner } from '../src/knowledge/native-scope.js'
import { onnxPoolThreads, setOnnxCpuReserve } from '../src/knowledge/onnx-budget.js'

it('shares a per-service CPU budget across three ONNX pools without leaking changes between mounts', async () => {
  const one = new Map(), two = new Map()
  await withNativeOwner(one, async () => {
    expect(onnxPoolThreads(24)).toBe(6)
    setOnnxCpuReserve(0)
    await withNativeOwner(two, async () => {
      expect(onnxPoolThreads(24)).toBe(6)
      setOnnxCpuReserve(12)
      expect(onnxPoolThreads(24)).toBe(4)
      expect(onnxPoolThreads(2)).toBe(1)
    })
    expect(onnxPoolThreads(24)).toBe(8)
    expect(onnxPoolThreads(2048)).toBe(256)
  })
})

it('keeps ONNX defaults unless the operator sets a valid CPU thread limit', () => {
  for (const value of [undefined, '', '0']) expect(onnxThreadOptions(value)).toEqual({})
  expect(onnxThreadOptions(' 8 ')).toEqual({ session_options: { intraOpNumThreads: 8 } })
  expect(onnxThreadOptions(undefined, 6)).toEqual({ session_options: { intraOpNumThreads: 6 } })
  expect(onnxThreadOptions('  ', 3)).toEqual({ session_options: { intraOpNumThreads: 3 } })
  expect(onnxThreadOptions('2', 6)).toEqual({ session_options: { intraOpNumThreads: 2 } })
  expect(onnxThreadOptions('0', 6)).toEqual({})
  for (const value of ['1.5', '-1', '257', '2cores']) expect(() => onnxThreadOptions(value)).toThrow(/ONNX_THREADS/)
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

  it('resets the model host after clearing a mirror', () => {
    const env = { remoteHost: 'https://original.invalid/' }
    vi.stubEnv('HF_ENDPOINT', undefined)
    try {
      applyModelHost(env, 'https://mirror.invalid/')
      expect(env.remoteHost).toBe('https://mirror.invalid')
      applyModelHost(env, '')
      expect(env.remoteHost).toBe('https://original.invalid/')
      vi.stubEnv('HF_ENDPOINT', 'https://env.invalid/')
      applyModelHost(env)
      expect(env.remoteHost).toBe('https://env.invalid')
    } finally { vi.unstubAllEnvs() }
  })

  it('invalidates the warm reranker when files or the root change', async () => {
    const { modelId, weights } = await fixture('reranking', LOCAL_MODEL_RUNTIME)
    const key = await rerankArtifactKey(root, modelId)
    expect(key).toBeDefined()
    expect(await rerankArtifactKey(join(root, 'other'), modelId)).toBeUndefined()
    await writeFile(weights, 'replacement')
    expect(await rerankArtifactKey(root, modelId)).not.toBe(key)
  })

  it('cannot register a built-in embedding model as a custom reranker', async () => {
    await expect(registerCustomLocalReranker(' Xenova/gte-small ')).rejects.toThrow(/embedding model/)
    expect(hasActiveLocalRerankDownload()).toBe(false)
  })

  it('invalidates a previous successful check after a failed self-test and status reset', async () => {
    const { modelId } = await fixture('reranking', LOCAL_MODEL_RUNTIME)
    const runtime = await import('../src/knowledge/local-rerank.js')
    const test = vi.spyOn(runtime, 'selfTestLocalReranker').mockRejectedValue(new Error('validation failed'))
    try {
      await assertLocalRerankerReady(modelId)
      expect((await selfTestLocalModel(modelId)).status).toBe('unhealthy')
      resetRerankCacheStatus()
      await expect(assertLocalRerankerReady(modelId)).rejects.toMatchObject({ code: 'model_unhealthy' })
      expect((await listLocalModels(new Set([modelId])))[0].health).toBe('unchecked')
    } finally { test.mockRestore() }
  })

  it('cancels only the transfer in its original root even when the active cache changes', async () => {
    const { modelId, weights } = await fixture('reranking', LOCAL_MODEL_RUNTIME)
    const a = join(root, 'scratch')
    setLocalModelCacheDir(a)
    const runtime = await import('../src/knowledge/local-rerank.js')
    let reject!: (cause: Error) => void
    const load = vi.spyOn(runtime, 'loadLocalReranker').mockImplementation(() => new Promise((_, stop) => { reject = stop }))
    const cancel = vi.spyOn(runtime, 'cancelLocalReranker').mockImplementation(async () => { reject(new Error('cancelled')) })
    try {
      await downloadLocalModel(modelId)
      expect(hasActiveLocalRerankDownload()).toBe(true)
      await mkdir(join(a, modelId), { recursive: true })
      await writeFile(join(a, modelId, 'partial'), 'partial')
      setLocalModelCacheDir(root)
      await cancelLocalModelDownload(modelId)
      expect(hasActiveLocalRerankDownload()).toBe(false)
      expect((await stat(weights)).size).toBe(1_000_000)
      await expect(stat(join(a, modelId))).rejects.toMatchObject({ code: 'ENOENT' })
      await expect(assertLocalRerankerReady(modelId)).resolves.toBeUndefined()
    } finally { load.mockRestore(); cancel.mockRestore() }
  })

  it('offers a new download after changing a ready cache to an empty one', async () => {
    const { modelId } = await fixture('embedding', LOCAL_MODEL_RUNTIME)
    const ids = new Set([modelId])
    expect(await listLocalModels(ids)).toMatchObject([{ status: 'ready' }])
    setLocalModelCacheDir(join(root, 'empty'))
    expect(await listLocalModels(ids)).toMatchObject([{ status: 'not_downloaded' }])
  })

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
