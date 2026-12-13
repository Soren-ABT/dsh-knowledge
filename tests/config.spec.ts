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
  ocrInstallDir: '',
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
  it('opens a legacy 0.9.21 store payload after the dead aclMode key was removed', () => {
    // Unknown keys are stripped, not required: the durable boundary must keep
    // accepting a store written while aclMode was still serialized.
    const legacyBase = baseConfigSchema.parse({
      embeddingModel: 'legacy-model',
      importConcurrency: 16,
      aclMode: 'postfilter',
    })
    expect(legacyBase).toEqual({ embeddingModel: 'legacy-model', importConcurrency: 16 })
    const legacyOverrides = configOverridesSchema.parse({
      embeddingModel: 'legacy-model',
      importConcurrency: 16,
      aclMode: 'postfilter',
    })
    expect(legacyOverrides).toEqual({ embeddingModel: 'legacy-model', importConcurrency: 16 })
  })

  it('uses deployment defaults with empty overrides', () => {
    const { chunkStorePath: _chunkStorePath, ...expected } = base
    expect(resolveConfig(base, {})).toEqual({
      ...expected,
      researchPlacement: 'indexer',
      researchDisconnectSeconds: 15,
      mineruLocalUrl: 'http://127.0.0.1:8000',
      mineruLocalApiKey: '',
      mineruTier: 'basic',
      documentProcessingTimeoutMs: 1_800_000,
      structuredChunking: true,
      injectUsagePrompt: true,
      autoRetrieveCitation: true,
      acknowledgeFirst: false,
      autoRepairMaxDocuments: 2000,
      autoRetrieveMode: undefined,
      rerankCandidates: undefined,
      localEmbeddingDevice: 'auto',
      localEmbeddingLanes: 'auto',
      localEmbeddingCpuInstances: undefined,
      localEmbeddingCpuThreads: 4,
      localEmbeddingCpuReserve: 4,
      localEmbeddingMainGpu: true,
      localEmbeddingMainGpuMinFreeMiB: 2048,
      ovModelDir: '',
      ovPython: '',
      collapseWorking: false,
      importConcurrency: 2,
      sharepointTenantId: '',
      sharepointClientId: '',
      sharepointClientSecret: '',
      sharepointBaseUrl: '',
      sharepointTokenUrl: '',
      notificationWebhookUrl: '',
    })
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
  it('persists the acknowledge-first prompt switch and defaults it on', () => {
    expect(configOverridesSchema.parse({ acknowledgeFirst: false })).toEqual({ acknowledgeFirst: false })
    expect(baseConfigSchema.parse({ acknowledgeFirst: false })).toEqual({ acknowledgeFirst: false })
    expect(resolveConfig(base, {}).acknowledgeFirst).toBe(false)
    expect(resolveConfig(base, { acknowledgeFirst: false }).acknowledgeFirst).toBe(false)
    expect(resolveConfigFor(base, { acknowledgeFirst: false }, { acknowledgeFirst: true }).acknowledgeFirst).toBe(true)
    expect(() => configOverridesSchema.parse({ acknowledgeFirst: 'false' })).toThrow()
  })
  it('persists the working-details collapse switch and defaults it off', () => {
    // Browser-only display preference, but the override must survive the
    // durable boundary: a missing key here is stripped on save and the
    // checkbox silently snaps back to the default.
    expect(configOverridesSchema.parse({ collapseWorking: false })).toEqual({ collapseWorking: false })
    expect(resolveConfig(base, {}).collapseWorking).toBe(false)
    expect(resolveConfig(base, { collapseWorking: false }).collapseWorking).toBe(false)
    // A base cannot override it; it is a global conversation setting.
    expect(baseConfigSchema.parse({ collapseWorking: false })).toEqual({})
    expect(() => configOverridesSchema.parse({ collapseWorking: 'false' })).toThrow()
  })
  it('keeps base-only and global-only settings out of the other scope', () => {
    const shared = { rerankCandidates: 0, chunkSize: 1024, localEmbeddingMainGpu: false }
    const library = { shared: true, ownerId: 'reader', smb: { server: 'files', share: 'docs' } }
    const host = { sharepointClientSecret: 'fixture', collapseWorking: true, localModelCacheDir: 'models' }
    const mixed = { ...shared, ...library, ...host }
    expect(baseConfigSchema.parse(mixed)).toEqual({ ...shared, ...library })
    expect(configOverridesSchema.parse(mixed)).toEqual({ ...shared, ...host })
  })
  it('persists and resolves the citation switch independently of auto-retrieval', () => {
    expect(configOverridesSchema.parse({ autoRetrieveCitation: false })).toEqual({ autoRetrieveCitation: false })
    // Global overrides must persist every field resolveConfig reads: a field
    // missing from this schema is silently stripped at the durable boundary.
    expect(configOverridesSchema.parse({ rerankCandidates: 7 })).toEqual({ rerankCandidates: 7 })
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

  it('clamps the embedding CPU sizing and persists the lane topology', () => {
    expect(resolveConfig(base, {}).localEmbeddingLanes).toBe('auto')
    expect(resolveConfig(base, { localEmbeddingLanes: 'cpu:3' }).localEmbeddingLanes).toBe('cpu:3')
    // Unset means "derive instances from cores minus the reserve".
    expect(resolveConfig(base, {}).localEmbeddingCpuInstances).toBeUndefined()
    expect(resolveConfig(base, { localEmbeddingCpuInstances: 0 }).localEmbeddingCpuInstances).toBe(1)
    expect(resolveConfig(base, { localEmbeddingCpuInstances: 99 }).localEmbeddingCpuInstances).toBe(8)
    expect(resolveConfig(base, { localEmbeddingCpuThreads: 1 }).localEmbeddingCpuThreads).toBe(2)
    expect(resolveConfig(base, { localEmbeddingCpuThreads: 99 }).localEmbeddingCpuThreads).toBe(64)
    expect(resolveConfig(base, { localEmbeddingCpuReserve: -1 }).localEmbeddingCpuReserve).toBe(0)
    expect(resolveConfig(base, { localEmbeddingCpuReserve: 99 }).localEmbeddingCpuReserve).toBe(64)
    expect(resolveConfig(base, { localEmbeddingMainGpu: false }).localEmbeddingMainGpu).toBe(false)
    expect(resolveConfig(base, {}).localEmbeddingMainGpuMinFreeMiB).toBe(2048)
    expect(resolveConfig(base, { localEmbeddingMainGpuMinFreeMiB: -1 }).localEmbeddingMainGpuMinFreeMiB).toBe(0)
    expect(resolveConfig(base, { localEmbeddingMainGpuMinFreeMiB: 999_999 }).localEmbeddingMainGpuMinFreeMiB).toBe(65_536)
    expect(resolveConfig(base, { localEmbeddingMainGpuMinFreeMiB: 0 }).localEmbeddingMainGpuMinFreeMiB).toBe(0)
    expect(resolveConfigFor(base, {}, {
      localEmbeddingLanes: 'npu',
      localEmbeddingCpuInstances: 3,
      localEmbeddingCpuThreads: 6,
      localEmbeddingCpuReserve: 2,
      localEmbeddingMainGpu: false,
      localEmbeddingMainGpuMinFreeMiB: 4096,
    })).toMatchObject({
      localEmbeddingLanes: 'npu',
      localEmbeddingCpuInstances: 3,
      localEmbeddingCpuThreads: 6,
      localEmbeddingCpuReserve: 2,
      localEmbeddingMainGpu: false,
      localEmbeddingMainGpuMinFreeMiB: 4096,
    })
    // The runtime override must survive the durable boundary, or the panel
    // silently snaps back to the default lane topology.
    expect(configOverridesSchema.parse({ localEmbeddingLanes: 'main,cpu:2' })).toEqual({ localEmbeddingLanes: 'main,cpu:2' })
    expect(baseConfigSchema.parse({ localEmbeddingCpuInstances: 4 })).toEqual({ localEmbeddingCpuInstances: 4 })
    expect(configOverridesSchema.parse({ localEmbeddingCpuThreads: 4, localEmbeddingCpuReserve: 0, localEmbeddingMainGpu: false }))
      .toEqual({ localEmbeddingCpuThreads: 4, localEmbeddingCpuReserve: 0, localEmbeddingMainGpu: false })
    expect(configOverridesSchema.parse({ localEmbeddingMainGpuMinFreeMiB: 4096 })).toEqual({ localEmbeddingMainGpuMinFreeMiB: 4096 })
    expect(() => configOverridesSchema.parse({ localEmbeddingMainGpuMinFreeMiB: 65_537 })).toThrow()
    expect(() => configOverridesSchema.parse({ localEmbeddingCpuInstances: 9 })).toThrow()
    expect(() => configOverridesSchema.parse({ localEmbeddingCpuThreads: 1 })).toThrow()
    expect(() => configOverridesSchema.parse({ localEmbeddingCpuReserve: 65 })).toThrow()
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

  it('clamps the directory-import concurrency to 1–8 and defaults it to 2', () => {
    expect(resolveConfig(base, {}).importConcurrency).toBe(2)
    expect(resolveConfig(base, { importConcurrency: 0 }).importConcurrency).toBe(1)
    expect(resolveConfig(base, { importConcurrency: 99 }).importConcurrency).toBe(8)
    expect(resolveConfig(base, { importConcurrency: 4 }).importConcurrency).toBe(4)
    expect(resolveConfigFor(base, {}, { importConcurrency: 3 }).importConcurrency).toBe(3)
    // The runtime override must survive the durable boundary: a missing key
    // here is stripped on save and the panel silently snaps back to 2.
    expect(configOverridesSchema.parse({ importConcurrency: 6 })).toEqual({ importConcurrency: 6 })
    expect(baseConfigSchema.parse({ importConcurrency: 6 })).toEqual({ importConcurrency: 6 })
    expect(configOverridesSchema.parse({ importConcurrency: 9 })).toEqual({ importConcurrency: 9 })
    expect(() => configOverridesSchema.parse({ importConcurrency: 65 })).toThrow()
    expect(() => baseConfigSchema.parse({ importConcurrency: 0 })).toThrow()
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
  it('accepts a legacy import concurrency above the runtime ceiling', () => {
    expect(configOverridesSchema.safeParse({ importConcurrency: 16 }).success).toBe(true)
    const resolved = resolveConfig({ ...base, importConcurrency: 16 }, {})
    expect(resolved.importConcurrency).toBe(8)
  })

})

it('normalizes the configured reranker before routing and execution', () => {
  const model = 'local:Xenova/bge-reranker-base'
  const spaced = { rerankModel: ' ' + model + '\t' }
  expect(resolveConfig({ ...base, ...spaced }, {}).rerankModel).toBe(model)
  expect(resolveConfig(base, spaced).rerankModel).toBe(model)
  expect(resolveConfigFor(base, {}, spaced).rerankModel).toBe(model)
})
