/**
 * Plugin configuration (schemastery) and resolved-config merging. The
 * cordis.yml `config:` block supplies deployment defaults; the browser panel
 * can override them at runtime (persisted in the domain global slot), and
 * every base can layer its own per-base config on top.
 * @module dsh-knowledge/knowledge/config
 */

import Schema from '@deepseek-ai/schemastery'
import { clampInt } from './bounds.js'
import type { ConfigOverrides } from './domain.js'
import type { BaseConfig, EmbeddingProvider, KnowledgeConfig, SearchMode } from './types.js'
import type { DocumentProcessor, MineruTier } from './processing-types.js'

export interface Config {
  embeddingProvider: EmbeddingProvider
  embeddingBaseUrl: string
  embeddingModel: string
  embeddingApiKey: string
  rerankModel: string
  rerankBaseUrl: string
  rerankApiKey: string
  /** Total local rerank budget, including queue wait (10–300 seconds). */
  localRerankTimeoutMs: number
  smartChunk: boolean
  chunkSeparator: string
  chunkSize: number
  chunkOverlap: number
  topK: number
  searchMode: SearchMode
  vectorIndex?: KnowledgeConfig['vectorIndex']
  similarityThreshold: number
  mmrDiversity: number
  /** Relative weight of the vector lane in RRF hybrid fusion (0.1–5, 1 = balanced). */
  rrfVectorWeight: number
  embeddingBatchSize: number
  /** Neighbouring chunks (±) attached to each search hit as context (0–3). */
  siblingChunks: number
  /** Local-model cache root; empty = `<DSH_HOME>/cache/dsh-knowledge/local-models`. */
  localModelCacheDir: string
  /** Hugging Face endpoint override (mirror); empty = official hub / `HF_ENDPOINT` env. */
  hfEndpoint: string
  /** Optional package index for the isolated managed MinerU environment. */
  mineruPythonIndexUrl?: string
  /** Chunk SQLite file; empty = `<DSH_HOME>/storages/knowledge-chunks.sqlite`. */
  chunkStorePath: string
  /** Built-in parsing, legacy MinerU cloud, or an independently deployed V1 service. */
  documentProcessorProvider: DocumentProcessor
  /** MinerU API key (required when provider is `mineru`). */
  mineruApiKey: string
  /** MinerU API host; empty = https://mineru.net */
  mineruApiHost: string
  mineruLocalUrl?: string
  mineruLocalApiKey?: string
  mineruTier?: MineruTier
  documentProcessingTimeoutMs?: number
  structuredChunking?: boolean
  /** Semantic chunking: embed paragraph-level segments and merge similar adjacent ones. */
  semanticChunk: boolean
  /** Cosine threshold below which adjacent segments start a new chunk (0–1). */
  semanticChunkThreshold: number
  /** Token budget per chunk (0 = off); oversized chunks split at preferred boundaries. */
  chunkTokenLimit: number
  /** Same-name conflict strategy for file imports: keep / replace / rename (Cherry's default). */
  conflictStrategy: 'keep' | 'replace' | 'rename'
  /** Auto-refresh URL documents older than this many hours (0 = off). */
  urlRefreshHours: number
  /** Image/table captioning: `off` / `openai` (vision chat API) / `ollama` (local VLM). */
  imageCaptionProvider: 'off' | 'openai' | 'ollama'
  /** Captioning model id (OpenAI-compatible vision model, or an Ollama VLM like llava / qwen2.5vl). */
  imageCaptionModel: string
  /** Captioning API root; empty = the embedding base URL (openai) or http://127.0.0.1:11434 (ollama). */
  imageCaptionBaseUrl: string
  /** Captioning API key (openai provider). */
  imageCaptionApiKey: string
  /**
   * Re-run interrupted imports on startup (hash reuse re-embeds only the
   * batches that never landed). Off = mark them failed instead — Cherry's
   * posture: a deliberate app quit must not re-spend the embedding API.
   */
  resumeInterruptedOnStartup: boolean
  /**
   * Proactive auto-retrieval: on every user message, cheaply search the
   * enabled bases and inject clearly relevant chunks as model-visible
   * background, so imported facts reach the model even without an explicit
   * "use the knowledge base" instruction or a knowledge_search call.
   */
  autoRetrieve: boolean
  /** Trusted startup only. Never returned from resolveConfig or the HTTP API. */
  evidenceVerifierBaseIds?: string
  evidenceVerifierBaseUrl?: string
  evidenceVerifierModel?: string
  evidenceVerifierApiKey?: string
  evidenceVerifierReasoning?: boolean
  evidenceVerifierReviewMissing?: boolean
  /**
   * Ask the model to cite the injected source labels (default true). Off keeps
   * the evidence and the untrusted-content boundary, but drops the "cite the
   * source labels" instruction from the injected header.
   */
  autoRetrieveCitation?: boolean
  /** Include the short available-base list in the system prompt. */
  injectUsagePrompt?: boolean
  /**
   * Auto-retrieve seat cap per base (0–5, default 3; 0 excludes a base):
   * how many of THIS base's chunks may enter one injection.
   */
  autoRetrieveWeight: number
  /**
   * Local-model worker idle timeout in ms (default 60000). After this much
   * idle time the worker UNLOADS its loaded models (pipeline.dispose frees
   * the ~600MB ONNX sessions) but STAYS ALIVE — the binding is loaded exactly
   * once per process, so the Linux respawn failure ("Module did not
   * self-register") cannot happen; the next request reloads from disk (~1s).
   * 0 keeps the models hot forever (fastest, at the cost of resident memory).
   */
  localWorkerIdleTimeoutMs: number
  /** Managed OvisOCR3 install root; empty = `<DSH_HOME>/storages/knowledge-ocr3/ocr3`. */
  ocrInstallDir?: string
  /** Opt-in CPU OCR fallback (`pdftoppm` + `tesseract`, off by default). */
  ocrCpuFallback?: boolean
  /** Configurable Tesseract `-l` language spec for CPU OCR fallback (default `'eng'`). */
  ocrCpuLanguage?: string
  /** Minimum free GPU memory (MiB) before cold-starting OvisOCR3 (default 4096). */
  ocrMinFreeGpuMiB?: number
  /** Optional multi-lane local embedding settings (opt-in). */
  localEmbeddingDevice?: 'auto' | 'npu' | 'igpu' | 'cpu'
  localEmbeddingLanes?: string
  localEmbeddingCpuInstances?: number
  localEmbeddingCpuThreads?: number
  localEmbeddingCpuReserve?: number
  localEmbeddingMainGpu?: boolean
  localEmbeddingMainGpuMinFreeMiB?: number
  ovModelDir?: string
  ovPython?: string
}

export const Config: Schema<Config> = Schema.object({
  embeddingProvider: Schema.union(['openai', 'ollama', 'local', 'none']).default('none'),
  embeddingBaseUrl: Schema.string().default(''),
  embeddingModel: Schema.string().default(''),
  embeddingApiKey: Schema.string().default(''),
  rerankModel: Schema.string().default(''),
  rerankBaseUrl: Schema.string().default(''),
  rerankApiKey: Schema.string().default(''),
  localRerankTimeoutMs: Schema.number().default(60000),
  smartChunk: Schema.boolean().default(true),
  chunkSeparator: Schema.string().default('\n\n'),
  chunkSize: Schema.number().default(1024),
  chunkOverlap: Schema.number().default(200),
  topK: Schema.number().default(6),
  searchMode: Schema.union(['auto', 'hybrid', 'vector', 'lexical']).default('auto'),
  vectorIndex: Schema.union(['exact', 'int8', 'compact']).default('exact'),
  similarityThreshold: Schema.number().default(0),
  mmrDiversity: Schema.number().default(0),
  rrfVectorWeight: Schema.number().default(1),
  embeddingBatchSize: Schema.number().default(32),
  siblingChunks: Schema.number().default(1),
  localModelCacheDir: Schema.string().default(''),
  hfEndpoint: Schema.string().default(''),
  mineruPythonIndexUrl: Schema.string().default('https://pypi.org/simple'),
  chunkStorePath: Schema.string().default(''),
  documentProcessorProvider: Schema.union(['builtin', 'mineru', 'mineru-local']).default('builtin'),
  mineruApiKey: Schema.string().default(''),
  mineruApiHost: Schema.string().default(''),
  mineruLocalUrl: Schema.string().default('http://127.0.0.1:8000'),
  mineruLocalApiKey: Schema.string().default(''),
  mineruTier: Schema.union(['flash', 'basic', 'standard', 'advanced']).default('basic'),
  documentProcessingTimeoutMs: Schema.number().default(1_800_000),
  structuredChunking: Schema.boolean().default(true),
  semanticChunk: Schema.boolean().default(false),
  semanticChunkThreshold: Schema.number().default(0.75),
  chunkTokenLimit: Schema.number().default(0),
  conflictStrategy: Schema.union(['keep', 'replace', 'rename']).default('rename'),
  urlRefreshHours: Schema.number().default(0),
  imageCaptionProvider: Schema.union(['off', 'openai', 'ollama']).default('off'),
  imageCaptionModel: Schema.string().default(''),
  imageCaptionBaseUrl: Schema.string().default(''),
  imageCaptionApiKey: Schema.string().default(''),
  resumeInterruptedOnStartup: Schema.boolean().default(true),
  autoRetrieve: Schema.boolean().default(true),
  evidenceVerifierBaseIds: Schema.string().default(''),
  evidenceVerifierBaseUrl: Schema.string().default(''),
  evidenceVerifierModel: Schema.string().default(''),
  evidenceVerifierApiKey: Schema.string().default(''),
  evidenceVerifierReasoning: Schema.boolean().default(false),
  evidenceVerifierReviewMissing: Schema.boolean().default(false),
  autoRetrieveCitation: Schema.boolean().default(true),
  injectUsagePrompt: Schema.boolean().default(true),
  autoRetrieveWeight: Schema.number().default(3),
  localWorkerIdleTimeoutMs: Schema.number().default(60000),
  ocrInstallDir: Schema.string().default(''),
  ocrCpuFallback: Schema.boolean().default(false),
  ocrCpuLanguage: Schema.string().default('eng'),
  ocrMinFreeGpuMiB: Schema.number().default(4096),
  localEmbeddingDevice: Schema.union(['auto', 'npu', 'igpu', 'cpu']).default('cpu'),
  localEmbeddingLanes: Schema.string().default(''),
  localEmbeddingCpuInstances: Schema.number().default(1),
  localEmbeddingCpuThreads: Schema.number().default(4),
  localEmbeddingCpuReserve: Schema.number().default(4),
  localEmbeddingMainGpu: Schema.boolean().default(false),
  localEmbeddingMainGpuMinFreeMiB: Schema.number().default(2048),
  ovModelDir: Schema.string().default(''),
  ovPython: Schema.string().default(''),
})

/** Resolve a full config from deployment defaults plus runtime overrides. */
export function resolveConfig(config: Config, overrides: ConfigOverrides): KnowledgeConfig {
  const apiKey = overrides.embeddingApiKey
    ?? process.env.KNOWLEDGE_API_KEY
    ?? config.embeddingApiKey
  const rerankApiKey = overrides.rerankApiKey
    ?? process.env.KNOWLEDGE_RERANK_API_KEY
    ?? config.rerankApiKey
  const chunkSize = clampInt(overrides.chunkSize ?? config.chunkSize, 64, 100_000, 1024)
  const chunkOverlap = clampInt(overrides.chunkOverlap ?? config.chunkOverlap, 0, chunkSize - 1, 0)
  const topK = clampInt(overrides.topK ?? config.topK, 1, 50, 6)
  const embeddingBatchSize = clampInt(overrides.embeddingBatchSize ?? config.embeddingBatchSize, 1, 512, 32)
  const rrfVectorWeight = clampNumber(overrides.rrfVectorWeight ?? config.rrfVectorWeight, 0.1, 5, 1)
  const siblingChunks = clampInt(overrides.siblingChunks ?? config.siblingChunks, 0, 3, 1)
  return {
    embeddingProvider: overrides.embeddingProvider ?? config.embeddingProvider,
    embeddingBaseUrl: overrides.embeddingBaseUrl ?? config.embeddingBaseUrl,
    embeddingModel: overrides.embeddingModel ?? config.embeddingModel,
    embeddingApiKey: apiKey,
    rerankModel: overrides.rerankModel ?? config.rerankModel,
    rerankBaseUrl: overrides.rerankBaseUrl ?? config.rerankBaseUrl,
    rerankApiKey,
    localRerankTimeoutMs: clampInt(overrides.localRerankTimeoutMs ?? config.localRerankTimeoutMs, 10_000, 300_000, 60_000),
    smartChunk: overrides.smartChunk ?? config.smartChunk,
    chunkSeparator: overrides.chunkSeparator ?? config.chunkSeparator,
    chunkSize,
    chunkOverlap,
    topK,
    searchMode: overrides.searchMode ?? config.searchMode,
    vectorIndex: (overrides.vectorIndex ?? config.vectorIndex) === 'int8' ? 'int8'
      : (overrides.vectorIndex ?? config.vectorIndex) === 'compact' ? 'compact' : 'exact',
    similarityThreshold: clampNumber(overrides.similarityThreshold ?? config.similarityThreshold, 0, 1, 0),
    mmrDiversity: clampNumber(overrides.mmrDiversity ?? config.mmrDiversity, 0, 1, 0),
    rrfVectorWeight,
    embeddingBatchSize,
    siblingChunks,
    hfEndpoint: overrides.hfEndpoint ?? config.hfEndpoint,
    mineruPythonIndexUrl: overrides.mineruPythonIndexUrl ?? config.mineruPythonIndexUrl ?? 'https://pypi.org/simple',
    documentProcessorProvider: overrides.documentProcessorProvider ?? config.documentProcessorProvider,
    mineruApiKey: overrides.mineruApiKey ?? config.mineruApiKey,
    mineruApiHost: overrides.mineruApiHost ?? config.mineruApiHost,
    mineruLocalUrl: overrides.mineruLocalUrl ?? config.mineruLocalUrl ?? 'http://127.0.0.1:8000',
    mineruLocalApiKey: overrides.mineruLocalApiKey ?? config.mineruLocalApiKey ?? '',
    mineruTier: overrides.mineruTier ?? config.mineruTier ?? 'basic',
    documentProcessingTimeoutMs: clampInt(overrides.documentProcessingTimeoutMs ?? config.documentProcessingTimeoutMs ?? 1_800_000, 10_000, 7_200_000, 1_800_000),
    structuredChunking: overrides.structuredChunking ?? config.structuredChunking ?? true,
    semanticChunk: overrides.semanticChunk ?? config.semanticChunk,
    semanticChunkThreshold: clampNumber(overrides.semanticChunkThreshold ?? config.semanticChunkThreshold, 0, 1, 0.75),
    chunkTokenLimit: clampInt(overrides.chunkTokenLimit ?? config.chunkTokenLimit, 0, 1_000_000, 0),
    conflictStrategy: overrides.conflictStrategy ?? config.conflictStrategy,
    urlRefreshHours: clampInt(overrides.urlRefreshHours ?? config.urlRefreshHours, 0, 24 * 365, 0),
    imageCaptionProvider: overrides.imageCaptionProvider ?? config.imageCaptionProvider,
    imageCaptionModel: overrides.imageCaptionModel ?? config.imageCaptionModel,
    imageCaptionBaseUrl: overrides.imageCaptionBaseUrl ?? config.imageCaptionBaseUrl,
    imageCaptionApiKey: overrides.imageCaptionApiKey ?? config.imageCaptionApiKey,
    resumeInterruptedOnStartup: overrides.resumeInterruptedOnStartup ?? config.resumeInterruptedOnStartup,
    autoRetrieve: overrides.autoRetrieve ?? config.autoRetrieve,
    autoRetrieveCitation: overrides.autoRetrieveCitation ?? config.autoRetrieveCitation ?? true,
    injectUsagePrompt: overrides.injectUsagePrompt ?? config.injectUsagePrompt ?? true,
    autoRetrieveWeight: clampInt(overrides.autoRetrieveWeight ?? config.autoRetrieveWeight, 0, 5, 3),
    localWorkerIdleTimeoutMs: clampInt(overrides.localWorkerIdleTimeoutMs ?? config.localWorkerIdleTimeoutMs, 0, 24 * 3600 * 1000, 60000),
    localModelCacheDir: overrides.localModelCacheDir ?? config.localModelCacheDir,
    ocrInstallDir: overrides.ocrInstallDir ?? config.ocrInstallDir ?? '',
    ocrCpuFallback: overrides.ocrCpuFallback ?? config.ocrCpuFallback ?? false,
    ocrCpuLanguage: (overrides.ocrCpuLanguage ?? config.ocrCpuLanguage ?? '').trim() || 'eng',
    ocrMinFreeGpuMiB: clampInt(overrides.ocrMinFreeGpuMiB ?? config.ocrMinFreeGpuMiB ?? 4096, 0, 1048576, 4096),
    localEmbeddingDevice: overrides.localEmbeddingDevice ?? config.localEmbeddingDevice ?? 'cpu',
    localEmbeddingLanes: overrides.localEmbeddingLanes ?? config.localEmbeddingLanes ?? '',
    ...((overrides.localEmbeddingCpuInstances ?? config.localEmbeddingCpuInstances) !== undefined
      ? { localEmbeddingCpuInstances: overrides.localEmbeddingCpuInstances ?? config.localEmbeddingCpuInstances } : {}),
    ...((overrides.localEmbeddingCpuThreads ?? config.localEmbeddingCpuThreads) !== undefined
      ? { localEmbeddingCpuThreads: overrides.localEmbeddingCpuThreads ?? config.localEmbeddingCpuThreads } : {}),
    localEmbeddingCpuReserve: clampInt(overrides.localEmbeddingCpuReserve ?? config.localEmbeddingCpuReserve ?? 4, 0, 64, 4),
    ...((overrides.localEmbeddingMainGpu ?? config.localEmbeddingMainGpu) !== undefined
      ? { localEmbeddingMainGpu: overrides.localEmbeddingMainGpu ?? config.localEmbeddingMainGpu } : {}),
    localEmbeddingMainGpuMinFreeMiB: clampInt(overrides.localEmbeddingMainGpuMinFreeMiB ?? config.localEmbeddingMainGpuMinFreeMiB ?? 2048, 0, 65536, 2048),
    ovModelDir: overrides.ovModelDir ?? config.ovModelDir ?? '',
    ovPython: overrides.ovPython ?? config.ovPython ?? '',
  }
}

/**
 * Resolve one base's effective config: plugin defaults, then global runtime
 * overrides, then that base's own per-base config (highest precedence for
 * the fields it sets).
 */
export function resolveConfigFor(config: Config, overrides: ConfigOverrides, baseConfig?: BaseConfig): KnowledgeConfig {
  const resolved = resolveConfig(config, overrides)
  if (baseConfig === undefined) return resolved
  const chunkSize = clampInt(baseConfig.chunkSize ?? resolved.chunkSize, 64, 100_000, 800)
  const chunkOverlap = clampInt(baseConfig.chunkOverlap ?? resolved.chunkOverlap, 0, chunkSize - 1, 0)
  const topK = clampInt(baseConfig.topK ?? resolved.topK, 1, 50, 6)
  return {
    ...resolved,
    embeddingProvider: baseConfig.embeddingProvider ?? resolved.embeddingProvider,
    embeddingBaseUrl: baseConfig.embeddingBaseUrl ?? resolved.embeddingBaseUrl,
    embeddingModel: baseConfig.embeddingModel ?? resolved.embeddingModel,
    embeddingApiKey: baseConfig.embeddingApiKey ?? resolved.embeddingApiKey,
    rerankModel: baseConfig.rerankEnabled === false ? '' : baseConfig.rerankModel ?? resolved.rerankModel,
    rerankBaseUrl: baseConfig.rerankBaseUrl ?? resolved.rerankBaseUrl,
    rerankApiKey: baseConfig.rerankApiKey ?? resolved.rerankApiKey,
    localRerankTimeoutMs: clampInt(baseConfig.localRerankTimeoutMs ?? resolved.localRerankTimeoutMs, 10_000, 300_000, 60_000),
    smartChunk: baseConfig.smartChunk ?? resolved.smartChunk,
    chunkSeparator: baseConfig.chunkSeparator ?? resolved.chunkSeparator,
    chunkSize,
    chunkOverlap,
    topK,
    searchMode: baseConfig.searchMode ?? resolved.searchMode,
    similarityThreshold: clampNumber(baseConfig.similarityThreshold ?? resolved.similarityThreshold, 0, 1, 0),
    mmrDiversity: clampNumber(baseConfig.mmrDiversity ?? resolved.mmrDiversity, 0, 1, 0),
    rrfVectorWeight: clampNumber(baseConfig.rrfVectorWeight ?? resolved.rrfVectorWeight, 0.1, 5, 1),
    embeddingBatchSize: clampInt(baseConfig.embeddingBatchSize ?? resolved.embeddingBatchSize, 1, 512, 32),
    siblingChunks: clampInt(baseConfig.siblingChunks ?? resolved.siblingChunks, 0, 3, 1),
    documentProcessorProvider: baseConfig.documentProcessorProvider ?? resolved.documentProcessorProvider,
    mineruApiKey: baseConfig.mineruApiKey ?? resolved.mineruApiKey,
    mineruApiHost: baseConfig.mineruApiHost ?? resolved.mineruApiHost,
    mineruLocalUrl: baseConfig.mineruLocalUrl ?? resolved.mineruLocalUrl,
    mineruLocalApiKey: baseConfig.mineruLocalApiKey ?? resolved.mineruLocalApiKey,
    mineruTier: baseConfig.mineruTier ?? resolved.mineruTier,
    documentProcessingTimeoutMs: clampInt(baseConfig.documentProcessingTimeoutMs ?? resolved.documentProcessingTimeoutMs ?? 1_800_000, 10_000, 7_200_000, 1_800_000),
    structuredChunking: baseConfig.structuredChunking ?? resolved.structuredChunking,
    semanticChunk: baseConfig.semanticChunk ?? resolved.semanticChunk,
    semanticChunkThreshold: clampNumber(baseConfig.semanticChunkThreshold ?? resolved.semanticChunkThreshold, 0, 1, 0.75),
    chunkTokenLimit: clampInt(baseConfig.chunkTokenLimit ?? resolved.chunkTokenLimit, 0, 1_000_000, 0),
    conflictStrategy: baseConfig.conflictStrategy ?? resolved.conflictStrategy,
    urlRefreshHours: clampInt(baseConfig.urlRefreshHours ?? resolved.urlRefreshHours, 0, 24 * 365, 0),
    imageCaptionProvider: baseConfig.imageCaptionProvider ?? resolved.imageCaptionProvider,
    imageCaptionModel: baseConfig.imageCaptionModel ?? resolved.imageCaptionModel,
    imageCaptionBaseUrl: baseConfig.imageCaptionBaseUrl ?? resolved.imageCaptionBaseUrl,
    imageCaptionApiKey: baseConfig.imageCaptionApiKey ?? resolved.imageCaptionApiKey,
    resumeInterruptedOnStartup: baseConfig.resumeInterruptedOnStartup ?? resolved.resumeInterruptedOnStartup,
    autoRetrieve: baseConfig.autoRetrieve ?? resolved.autoRetrieve,
    autoRetrieveCitation: resolved.autoRetrieveCitation,
    injectUsagePrompt: baseConfig.injectUsagePrompt ?? resolved.injectUsagePrompt,
    autoRetrieveWeight: clampInt(baseConfig.autoRetrieveWeight ?? resolved.autoRetrieveWeight, 0, 5, 3),
    localEmbeddingDevice: baseConfig.localEmbeddingDevice ?? resolved.localEmbeddingDevice,
    localEmbeddingLanes: baseConfig.localEmbeddingLanes ?? resolved.localEmbeddingLanes,
    localEmbeddingCpuInstances: baseConfig.localEmbeddingCpuInstances ?? resolved.localEmbeddingCpuInstances,
    localEmbeddingCpuThreads: baseConfig.localEmbeddingCpuThreads ?? resolved.localEmbeddingCpuThreads,
    localEmbeddingCpuReserve: baseConfig.localEmbeddingCpuReserve ?? resolved.localEmbeddingCpuReserve,
    localEmbeddingMainGpu: baseConfig.localEmbeddingMainGpu ?? resolved.localEmbeddingMainGpu,
    localEmbeddingMainGpuMinFreeMiB: baseConfig.localEmbeddingMainGpuMinFreeMiB ?? resolved.localEmbeddingMainGpuMinFreeMiB,
    ovModelDir: baseConfig.ovModelDir ?? resolved.ovModelDir,
    ovPython: baseConfig.ovPython ?? resolved.ovPython,
  }
}

function clampNumber(value: number, min: number, max: number, fallback: number): number {
  if (!Number.isFinite(value)) return fallback
  return Math.min(max, Math.max(min, value))
}
