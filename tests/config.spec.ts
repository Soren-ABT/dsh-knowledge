import { describe, expect, it } from 'vitest'
import { resolveConfig, resolveConfigFor } from '../src/knowledge/config.js'
import type { Config } from '../src/knowledge/config.js'
import { LOCAL_MODELS, validateHuggingFaceRepoId } from '../src/knowledge/localModels.js'
import { poolingFor } from '../src/knowledge/embed.js'
import { MODEL_SUGGESTIONS, localEmbeddingErrorText } from '../src/knowledge/index.js'
import { baseConfigSchema, configOverridesSchema } from '../src/knowledge/domain.js'

const base: Config = {
  embeddingProvider: 'none',
  embeddingBaseUrl: '',
  embeddingModel: '',
  embeddingApiKey: '',
  rerankModel: '',
  rerankBaseUrl: '',
  rerankApiKey: '',
  localRerankTimeoutMs: 60000,
  smartChunk: true,
  chunkSeparator: '\n\n',
  chunkSize: 800,
  chunkOverlap: 100,
  topK: 6,
  searchMode: 'auto',
  similarityThreshold: 0,
  mmrDiversity: 0,
  rrfVectorWeight: 1,
  embeddingBatchSize: 32,
  siblingChunks: 1,
  localModelCacheDir: '',
  hfEndpoint: '',
  mineruPythonIndexUrl: 'https://pypi.org/simple',
  chunkStorePath: '',
  documentProcessorProvider: 'builtin',
  mineruApiKey: '',
  mineruApiHost: '',
  semanticChunk: false,
  semanticChunkThreshold: 0.75,
  chunkTokenLimit: 0,
  conflictStrategy: 'rename',
  urlRefreshHours: 0,
  imageCaptionProvider: 'off',
  imageCaptionModel: '',
  imageCaptionBaseUrl: '',
  imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true,
  autoRetrieve: true,
  autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

describe('resolveConfig', () => {
  it('uses deployment defaults with empty overrides', () => {
    const { chunkStorePath: _chunkStorePath, ...expected } = base
    expect(resolveConfig(base, {})).toEqual({
      ...expected,
      vectorIndex: 'exact',
      mineruLocalUrl: 'http://127.0.0.1:8000',
      mineruLocalApiKey: '',
      mineruTier: 'basic',
      documentProcessingTimeoutMs: 1_800_000,
      structuredChunking: true,
      injectUsagePrompt: true,
      autoRetrieveCitation: true,
      ocrInstallDir: '',
      ocrCpuFallback: false,
      ocrCpuLanguage: 'eng',
      ocrMinFreeGpuMiB: 4096,
      localEmbeddingDevice: 'cpu',
      localEmbeddingLanes: '',
      localEmbeddingCpuReserve: 4,
      localEmbeddingMainGpuMinFreeMiB: 2048,
      ovModelDir: '',
      ovPython: '',
    })
  })
  it('opts into a global vector index only on an explicit, valid setting', () => {
    expect(resolveConfig({ ...base, vectorIndex: 'int8' }, {}).vectorIndex).toBe('int8')
    expect(resolveConfig(base, configOverridesSchema.parse({ vectorIndex: 'compact' })).vectorIndex).toBe('compact')
    expect(resolveConfig({ ...base, vectorIndex: 'compact' }, { vectorIndex: 'exact' }).vectorIndex).toBe('exact')
    expect(resolveConfig({ ...base, vectorIndex: 'int8' }, { vectorIndex: 'exact' }).vectorIndex).toBe('exact')
    expect(resolveConfig(base, configOverridesSchema.parse({ vectorIndex: 'int8' })).vectorIndex).toBe('int8')
    expect(() => configOverridesSchema.parse({ vectorIndex: 'unknown' })).toThrow()
  })
  it('applies runtime overrides', () => {
    const resolved = resolveConfig(base, { embeddingProvider: 'openai', chunkSize: 1000, searchMode: 'hybrid', rerankModel: 'jina-reranker-v2-base-multilingual' })
    expect(resolved.embeddingProvider).toBe('openai')
    expect(resolved.chunkSize).toBe(1000)
    expect(resolved.searchMode).toBe('hybrid')
    expect(resolved.rerankModel).toBe('jina-reranker-v2-base-multilingual')
  })
  it('persists and resolves the prompt switch independently of auto-retrieval', () => {
    expect(configOverridesSchema.parse({ injectUsagePrompt: false })).toEqual({ injectUsagePrompt: false })
    expect(baseConfigSchema.parse({ injectUsagePrompt: false })).toEqual({ injectUsagePrompt: false })
    const global = resolveConfig(base, { injectUsagePrompt: false })
    expect(global.injectUsagePrompt).toBe(false)
    expect(global.autoRetrieve).toBe(true)
    expect(resolveConfigFor(base, { injectUsagePrompt: false }, { injectUsagePrompt: true }).injectUsagePrompt).toBe(true)
    expect(() => configOverridesSchema.parse({ injectUsagePrompt: 'false' })).toThrow()
  })
  it('persists and resolves the citation switch independently of auto-retrieval', () => {
    expect(configOverridesSchema.parse({ autoRetrieveCitation: false })).toEqual({ autoRetrieveCitation: false })
    expect(resolveConfig(base, {}).autoRetrieveCitation).toBe(true)
    const global = resolveConfig(base, { autoRetrieveCitation: false })
    expect(global.autoRetrieveCitation).toBe(false)
    expect(global.autoRetrieve).toBe(true)
    expect(() => configOverridesSchema.parse({ autoRetrieveCitation: 'false' })).toThrow()
  })
  it('keeps the managed MinerU package index global and defaults to public PyPI', () => {
    expect(resolveConfig(base, {}).mineruPythonIndexUrl).toBe('https://pypi.org/simple')
    expect(resolveConfig(base, { mineruPythonIndexUrl: 'https://mirror.example/simple' }).mineruPythonIndexUrl).toBe('https://mirror.example/simple')
    expect(configOverridesSchema.parse({ mineruPythonIndexUrl: 'https://mirror.example/simple' })).toEqual({ mineruPythonIndexUrl: 'https://mirror.example/simple' })
    expect(baseConfigSchema.parse({ mineruPythonIndexUrl: 'https://mirror.example/simple' })).toEqual({})
  })

  it('clamps out-of-range values', () => {
    expect(resolveConfig(base, { chunkSize: 1 }).chunkSize).toBe(64)
    expect(resolveConfig(base, { topK: 10000 }).topK).toBe(50)
    expect(resolveConfig(base, { mmrDiversity: 5 }).mmrDiversity).toBe(1)
  })

  it('configures the local model worker idle timeout (default, zero, and clamp)', () => {
    // Default 60000 = idle release unloads the MODELS but keeps the worker
    // alive, so onnxruntime's binding is never reloaded (avoids the Linux
    // 'Module did not self-register' respawn bug).
    expect(resolveConfig(base, {}).localWorkerIdleTimeoutMs).toBe(60000)
    expect(resolveConfig(base, { localWorkerIdleTimeoutMs: 0 }).localWorkerIdleTimeoutMs).toBe(0)
    expect(resolveConfig(base, { localWorkerIdleTimeoutMs: 24 * 3600 * 1000 }).localWorkerIdleTimeoutMs).toBe(24 * 3600 * 1000)
    expect(resolveConfig(base, { localWorkerIdleTimeoutMs: 999999999 }).localWorkerIdleTimeoutMs).toBe(24 * 3600 * 1000)
  })

  it('classifies local embedding errors by whether the model files are on disk', () => {
    // Model missing → the download hint (the old message).
    const missing = localEmbeddingErrorText(false, 'cannot find onnx file')
    expect(missing).toContain('is unavailable')
    expect(missing).toContain('download it in Settings')
    // Files present but the binding/worker reload failed → runtime hint, NOT download.
    const runtime = localEmbeddingErrorText(true, 'Module did not self-register')
    expect(runtime).toContain('failed to load')
    expect(runtime).toContain('restart the service')
    expect(runtime).not.toContain('download it in Settings')
  })

  it('clamps the local rerank deadline globally and per base', () => {
    expect(resolveConfig(base, {}).localRerankTimeoutMs).toBe(60_000)
    expect(resolveConfig(base, { localRerankTimeoutMs: 1 }).localRerankTimeoutMs).toBe(10_000)
    expect(resolveConfig(base, { localRerankTimeoutMs: 999_999 }).localRerankTimeoutMs).toBe(300_000)
    expect(resolveConfigFor(base, {}, { localRerankTimeoutMs: 45_000 }).localRerankTimeoutMs).toBe(45_000)
    expect(configOverridesSchema.parse({ localRerankTimeoutMs: 45_000 })).toEqual({ localRerankTimeoutMs: 45_000 })
    expect(baseConfigSchema.parse({ localRerankTimeoutMs: 45_000 })).toEqual({ localRerankTimeoutMs: 45_000 })
  })

  it('stores the worker idle timeout only as a global runtime override', () => {
    expect(configOverridesSchema.parse({ localWorkerIdleTimeoutMs: 0 })).toEqual({ localWorkerIdleTimeoutMs: 0 })
    expect(baseConfigSchema.parse({ localWorkerIdleTimeoutMs: 0 })).toEqual({})
  })

  it('persists global auto-retrieve controls through the runtime schema', () => {
    expect(configOverridesSchema.parse({
      autoRetrieve: false,
      autoRetrieveWeight: 1,
      resumeInterruptedOnStartup: false,
    })).toEqual({
      autoRetrieve: false,
      autoRetrieveWeight: 1,
      resumeInterruptedOnStartup: false,
    })
  })

  it('applies per-base auto-retrieve controls over global defaults', () => {
    const resolved = resolveConfigFor(base, { autoRetrieve: true, autoRetrieveWeight: 3 }, {
      autoRetrieve: false,
      autoRetrieveWeight: 1,
      resumeInterruptedOnStartup: false,
    })
    expect(resolved.autoRetrieve).toBe(false)
    expect(resolved.autoRetrieveWeight).toBe(1)
    expect(resolved.resumeInterruptedOnStartup).toBe(false)
  })
})

describe('local model registry', () => {
  it('ships real, download-ready ONNX models with dimensions', () => {
    // Every registry entry is a transformers.js-compatible ONNX repo; the
    // settings suggestions mirror the registry exactly.
    expect(LOCAL_MODELS.length).toBeGreaterThanOrEqual(3)
    for (const model of LOCAL_MODELS) {
      expect(model.id.length).toBeGreaterThan(0)
      if (model.kind === 'embedding') {
        expect(model.dimensions).toBeGreaterThan(0)
        expect(model.maxTokens).toBeGreaterThan(0)
      }
    }
    expect(MODEL_SUGGESTIONS.local).toEqual(LOCAL_MODELS.filter(model => model.kind === 'embedding').map(model => model.id))
    // The default local model stays the flagship Chinese-capable one.
    expect(LOCAL_MODELS[0].id).toBe('onnx-community/Qwen3-Embedding-0.6B-ONNX')
    // The registry also ships a local cross-encoder for reranking.
    expect(LOCAL_MODELS.some(model => model.kind === 'reranking' && model.id === 'Xenova/bge-reranker-base')).toBe(true)
  })

  it('picks the pooling strategy per model family (Cherry pooling.ts)', () => {
    expect(poolingFor('onnx-community/Qwen3-Embedding-0.6B-ONNX')).toBe('last_token')
    expect(poolingFor('Xenova/bge-small-zh-v1.5')).toBe('cls')
    expect(poolingFor('Xenova/bge-small-en-v1.5')).toBe('cls')
    expect(poolingFor('Xenova/gte-small')).toBe('mean')
    expect(poolingFor('Xenova/multilingual-e5-small')).toBe('mean')
    // Unknown ids fall back to the safest general choice.
    expect(poolingFor('some/unknown-model')).toBe('mean')
  })

  it('accepts safe custom Hugging Face ids and rejects filesystem paths', () => {
    expect(validateHuggingFaceRepoId('owner/model-name')).toBe('owner/model-name')
    expect(validateHuggingFaceRepoId(' model_name ')).toBe('model_name')
    for (const value of ['../model', 'owner/../model', '/tmp/model', 'C:\\model', 'owner/model/extra']) {
      expect(() => validateHuggingFaceRepoId(value)).toThrow('invalid Hugging Face')
    }
  })
})
