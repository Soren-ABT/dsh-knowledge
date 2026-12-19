/**
 * Plugin configuration (schemastery) and resolved-config merging. The
 * cordis.yml `config:` block supplies deployment defaults; the browser panel
 * can override them at runtime (persisted in the domain global slot), and
 * every base can layer its own per-base config on top.
 * @module dsh-knowledge/knowledge/config
 */

import Schema from '@deepseek-ai/schemastery'
import { limitSetting } from '../setting-limits.js'
import { clampInt } from './bounds.js'
import type { ConfigOverrides } from './domain.js'
import type { AuthMode, BaseConfig, EmbeddingProvider, KnowledgeConfig, SearchMode } from './types.js'
import type { DocumentProcessor, MineruTier } from './processing-types.js'

export interface Config {
  embeddingProvider: EmbeddingProvider
  embeddingBaseUrl: string
  embeddingModel: string
  embeddingApiKey: string
  rerankModel: string
  /** Cap on candidates sent to the cross-encoder; 0 = all. */
  rerankCandidates?: number
  rerankBaseUrl: string
  rerankApiKey: string
  /** Select a single embedding device or use `auto` for the configured lane layout. */
  localEmbeddingDevice?: 'auto' | 'npu' | 'igpu' | 'cpu'
  /** Lane topology for local OpenVINO embeddings: `auto`, comma-separated `igpu,npu,main,cpu`, optional `cpu:3`; empty disables the pool. */
  localEmbeddingLanes?: string
  /** Explicit CPU worker count; unset derives it from cores minus the reserve. */
  localEmbeddingCpuInstances?: number
  /** OpenVINO threads per CPU worker (2–64, default 4). */
  localEmbeddingCpuThreads?: number
  /** Cores reserved for system/interactive work (0–64, default 4). */
  localEmbeddingCpuReserve?: number
  /** Include the discrete NVIDIA GPU (GPU.1) embedding lane (default true). */
  localEmbeddingMainGpu?: boolean
  /** Minimum free GPU.1 memory in MiB before the main lane pulls work (0 disables). */
  localEmbeddingMainGpuMinFreeMiB?: number
  ovModelDir?: string
  ovPython?: string
  /** Local rerank budget including queue wait (10–300 seconds), before any cold-start allowance. */
  localRerankTimeoutMs: number
  smartChunk: boolean
  chunkSeparator: string
  chunkSize: number
  chunkOverlap: number
  topK: number
  searchMode: SearchMode
  similarityThreshold: number
  mmrDiversity: number
  /** Relative weight of the vector lane in RRF hybrid fusion (0.1–5, 1 = balanced). */
  rrfVectorWeight: number
  embeddingBatchSize: number
  /** Neighbouring chunks (±) attached to each search hit as context (0–3). */
  siblingChunks: number
  /** Local-model cache root; empty = `<DSH_HOME>/cache/dsh-knowledge/local-models`. */
  localModelCacheDir: string
  /**
   * Managed OvisOCR3 install root (the `ocr3` directory itself);
   * empty = `<DSH_HOME>/storages/knowledge-ocr3/ocr3`. The legacy
   * `knowledge-markdown-v1/ocr/ocr3` install is discovered read-only and is
   * never written or removed.
   */
  ocrInstallDir?: string
  /** Deployment-only. Install managed OCR when a new empty storage domain first opens. */
  autoInstallOcr?: boolean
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
  /**
   * How many independent documents one directory import may parse, chunk and
   * embed at the same time (1–8, default 2). Overlapping documents keeps the
   * embedding worker busy while another document is being parsed; each
   * document still takes its own generation/chunk path and commits atomically.
   */
  importConcurrency?: number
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
  autoRepairMaxDocuments?: number
  /**
   * Proactive auto-retrieval: on every user message, cheaply search the
   * enabled bases and inject clearly relevant chunks as model-visible
   * background, so imported facts reach the model even without an explicit
   * "use the knowledge base" instruction or a knowledge_search call.
   */
  autoRetrieve: boolean
  autoRetrieveMode?: 'first' | 'every' | 'manual'
  acknowledgeFirst?: boolean
  notificationWebhookUrl?: string
  /**
   * Ask the model to cite the injected source labels (default true). Off keeps
   * the evidence and the untrusted-content boundary, but drops the "cite the
   * source labels" instruction from the injected header.
   */
  autoRetrieveCitation?: boolean
  /** Keep newly indexed paths and drive originals at source after publication. */
  externalOriginals?: boolean
  /** MiB per library for recoverable Graph originals. Zero disables caching. */
  originalCacheMiB?: number
  /** Indexer operator setting. Zero disables the background file integrity pass. */
  integrityScanMinutes?: number
  researchPlacement?: 'indexer' | 'harness'
  researchDisconnectSeconds?: number
  /** Include the short available-base list in the system prompt. */
  injectUsagePrompt?: boolean
  /**
   * Collapse per-turn working rows (context injections, thinking, tool calls
   * and progress lines) into one small non-expandable `Working` row. Browser
   * rendering preference; default false.
   */
  collapseWorking?: boolean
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
  /**
   * Authentication for the panel and `/knowledge/*` HTTP surface:
   * `none` (trusted local, default), `local` (scrypt admin password), or
   * `ad` (Kerberos sign-in + Samba LDAP groups + SMB document ACLs).
   * Deployment-level: not editable from the browser panel.
   */
  authMode?: AuthMode
  /** JSON file with realm/domain controller/policy path for `authMode: ad`. */
  adConfigPath?: string
  /** `samba` (production) or `mock` (JSON-backed development/test backend). */
  adBackend?: 'samba' | 'mock'
  /** JSON principal map for `adBackend: mock`. */
  adMockFile?: string
  /** Group policy file override; defaults to the AD config's groupPolicyFile. */
  adGroupPolicyFile?: string
  /**
   * Microsoft Graph app registration for SharePoint/OneDrive bases (app-only
   * client-credentials flow). The secret is never returned to readers; only an
   * administrator (`settings` permission) sees it from the panel.
   */
  sharepointTenantId?: string
  sharepointClientId?: string
  sharepointClientSecret?: string
  /** Graph root, e.g. https://graph.microsoft.us/v1.0 (empty = public cloud). */
  sharepointBaseUrl?: string
  /** Token endpoint override for sovereign clouds or a test proxy. */
  sharepointTokenUrl?: string
}

export const Config: Schema<Config> = Schema.object({
  embeddingProvider: Schema.union(['openai', 'ollama', 'local', 'none']).default('local'),
  embeddingBaseUrl: Schema.string().default(''),
  embeddingModel: Schema.string().default('onnx-community/Qwen3-Embedding-0.6B-ONNX'),
  embeddingApiKey: Schema.string().default(''),
  rerankModel: Schema.string().default('local:Xenova/bge-reranker-base'),
  rerankCandidates: Schema.number().default(0),
  rerankBaseUrl: Schema.string().default(''),
  rerankApiKey: Schema.string().default(''),
  localEmbeddingDevice: Schema.union(['auto', 'npu', 'igpu', 'cpu']).default('auto'),
  localEmbeddingLanes: Schema.string().default('auto'),
  localEmbeddingCpuInstances: Schema.number(),
  localEmbeddingCpuThreads: Schema.number().default(4),
  localEmbeddingCpuReserve: Schema.number().default(4),
  localEmbeddingMainGpu: Schema.boolean().default(true),
  localEmbeddingMainGpuMinFreeMiB: Schema.number().default(2048),
  ovModelDir: Schema.string().default(''),
  ovPython: Schema.string().default(''),
  localRerankTimeoutMs: Schema.number().default(60000),
  smartChunk: Schema.boolean().default(true),
  chunkSeparator: Schema.string().default('\n\n'),
  chunkSize: Schema.number().default(1024),
  chunkOverlap: Schema.number().default(200),
  topK: Schema.number().default(6),
  searchMode: Schema.union(['auto', 'hybrid', 'vector', 'lexical']).default('auto'),
  similarityThreshold: Schema.number().default(0),
  mmrDiversity: Schema.number().default(0),
  rrfVectorWeight: Schema.number().default(1),
  embeddingBatchSize: Schema.number().default(32),
  siblingChunks: Schema.number().default(1),
  localModelCacheDir: Schema.string().default(''),
  ocrInstallDir: Schema.string().default(''),
  autoInstallOcr: Schema.boolean().default(false),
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
  importConcurrency: Schema.number().default(2),
  urlRefreshHours: Schema.number().default(0),
  imageCaptionProvider: Schema.union(['off', 'openai', 'ollama']).default('off'),
  imageCaptionModel: Schema.string().default(''),
  imageCaptionBaseUrl: Schema.string().default(''),
  imageCaptionApiKey: Schema.string().default(''),
  resumeInterruptedOnStartup: Schema.boolean().default(true),
  autoRepairMaxDocuments: Schema.number().default(2000),
  autoRetrieve: Schema.boolean().default(true),
  autoRetrieveMode: Schema.union(['first', 'every', 'manual']).default('every'),
  acknowledgeFirst: Schema.boolean().default(false),
  notificationWebhookUrl: Schema.string().default(''),
  autoRetrieveCitation: Schema.boolean().default(true),
  externalOriginals: Schema.boolean().default(false),
  originalCacheMiB: Schema.number().min(0).max(1048576).default(0),
  integrityScanMinutes: Schema.number().min(0).max(10080).step(1).default(0),
  researchPlacement: Schema.union(['indexer', 'harness']).default('indexer'),
  researchDisconnectSeconds: Schema.number().min(0).max(300).step(1).default(15),
  injectUsagePrompt: Schema.boolean().default(true),
  collapseWorking: Schema.boolean().default(false),
  autoRetrieveWeight: Schema.number().default(3),
  localWorkerIdleTimeoutMs: Schema.number().default(60000),
  authMode: Schema.union(['none', 'local', 'ad']).default('none'),
  adConfigPath: Schema.string().default(''),
  adBackend: Schema.union(['samba', 'mock']).default('samba'),
  adMockFile: Schema.string().default(''),
  adGroupPolicyFile: Schema.string().default(''),
  sharepointTenantId: Schema.string().default(''),
  sharepointClientId: Schema.string().default(''),
  sharepointClientSecret: Schema.string().default(''),
  sharepointBaseUrl: Schema.string().default(''),
  sharepointTokenUrl: Schema.string().default(''),
})

/** Resolve a full config from deployment defaults plus runtime overrides. */
export function resolveConfig(config: Config, overrides: ConfigOverrides): KnowledgeConfig {
  const apiKey = overrides.embeddingApiKey
    ?? process.env.KNOWLEDGE_API_KEY
    ?? config.embeddingApiKey
  const rerankApiKey = overrides.rerankApiKey
    ?? process.env.KNOWLEDGE_RERANK_API_KEY
    ?? config.rerankApiKey
  const chunkSize = limitSetting('chunkSize', overrides.chunkSize ?? config.chunkSize, 1024)
  const chunkOverlap = limitSetting('chunkOverlap', overrides.chunkOverlap ?? config.chunkOverlap, 0, chunkSize)
  const topK = limitSetting('topK', overrides.topK ?? config.topK, 6)
  const embeddingBatchSize = limitSetting('embeddingBatchSize', overrides.embeddingBatchSize ?? config.embeddingBatchSize, 32)
  const importConcurrency = limitSetting('importConcurrency', overrides.importConcurrency ?? config.importConcurrency, 2)
  const rrfVectorWeight = limitSetting('rrfVectorWeight', overrides.rrfVectorWeight ?? config.rrfVectorWeight, 1)
  const siblingChunks = limitSetting('siblingChunks', overrides.siblingChunks ?? config.siblingChunks, 1)
  const localEmbeddingCpuInstances = overrides.localEmbeddingCpuInstances ?? config.localEmbeddingCpuInstances
  return {
    embeddingProvider: overrides.embeddingProvider ?? config.embeddingProvider,
    embeddingBaseUrl: overrides.embeddingBaseUrl ?? config.embeddingBaseUrl,
    embeddingModel: overrides.embeddingModel ?? config.embeddingModel,
    embeddingApiKey: apiKey,
    rerankModel: (overrides.rerankModel ?? config.rerankModel ?? '').trim(),
    rerankCandidates: overrides.rerankCandidates ?? config.rerankCandidates,
    rerankBaseUrl: overrides.rerankBaseUrl ?? config.rerankBaseUrl,
    rerankApiKey,
    localEmbeddingDevice: overrides.localEmbeddingDevice ?? config.localEmbeddingDevice ?? 'auto',
    localEmbeddingLanes: overrides.localEmbeddingLanes ?? config.localEmbeddingLanes ?? 'auto',
    localEmbeddingCpuInstances: localEmbeddingCpuInstances === undefined ? undefined : clampInt(localEmbeddingCpuInstances, 1, 8, 2),
    localEmbeddingCpuThreads: clampInt(overrides.localEmbeddingCpuThreads ?? config.localEmbeddingCpuThreads ?? 4, 2, 64, 4),
    localEmbeddingCpuReserve: clampInt(overrides.localEmbeddingCpuReserve ?? config.localEmbeddingCpuReserve ?? 4, 0, 64, 4),
    localEmbeddingMainGpu: overrides.localEmbeddingMainGpu ?? config.localEmbeddingMainGpu ?? true,
    localEmbeddingMainGpuMinFreeMiB: clampInt(overrides.localEmbeddingMainGpuMinFreeMiB ?? config.localEmbeddingMainGpuMinFreeMiB ?? 2048, 0, 65_536, 2048),
    ovModelDir: overrides.ovModelDir ?? config.ovModelDir ?? '',
    ovPython: overrides.ovPython ?? config.ovPython ?? '',
    localRerankTimeoutMs: limitSetting('localRerankTimeoutMs', overrides.localRerankTimeoutMs ?? config.localRerankTimeoutMs, 60_000),
    smartChunk: overrides.smartChunk ?? config.smartChunk,
    chunkSeparator: overrides.chunkSeparator ?? config.chunkSeparator,
    chunkSize,
    chunkOverlap,
    topK,
    searchMode: overrides.searchMode ?? config.searchMode,
    similarityThreshold: limitSetting('similarityThreshold', overrides.similarityThreshold ?? config.similarityThreshold, 0),
    mmrDiversity: limitSetting('mmrDiversity', overrides.mmrDiversity ?? config.mmrDiversity, 0),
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
    documentProcessingTimeoutMs: limitSetting('documentProcessingTimeoutMs', overrides.documentProcessingTimeoutMs ?? config.documentProcessingTimeoutMs ?? 1_800_000, 1_800_000),
    structuredChunking: overrides.structuredChunking ?? config.structuredChunking ?? true,
    semanticChunk: overrides.semanticChunk ?? config.semanticChunk,
    semanticChunkThreshold: limitSetting('semanticChunkThreshold', overrides.semanticChunkThreshold ?? config.semanticChunkThreshold, 0.75),
    chunkTokenLimit: limitSetting('chunkTokenLimit', overrides.chunkTokenLimit ?? config.chunkTokenLimit, 0),
    conflictStrategy: overrides.conflictStrategy ?? config.conflictStrategy,
    importConcurrency,
    urlRefreshHours: limitSetting('urlRefreshHours', overrides.urlRefreshHours ?? config.urlRefreshHours, 0),
    imageCaptionProvider: overrides.imageCaptionProvider ?? config.imageCaptionProvider,
    imageCaptionModel: overrides.imageCaptionModel ?? config.imageCaptionModel,
    imageCaptionBaseUrl: overrides.imageCaptionBaseUrl ?? config.imageCaptionBaseUrl,
    imageCaptionApiKey: overrides.imageCaptionApiKey ?? config.imageCaptionApiKey,
    resumeInterruptedOnStartup: overrides.resumeInterruptedOnStartup ?? config.resumeInterruptedOnStartup,
    autoRepairMaxDocuments: overrides.autoRepairMaxDocuments ?? config.autoRepairMaxDocuments ?? 2000,
    autoRetrieve: overrides.autoRetrieve ?? config.autoRetrieve,
    autoRetrieveMode: overrides.autoRetrieveMode ?? config.autoRetrieveMode,
    acknowledgeFirst: overrides.acknowledgeFirst ?? config.acknowledgeFirst ?? false,
    notificationWebhookUrl: overrides.notificationWebhookUrl ?? config.notificationWebhookUrl ?? '',
    researchPlacement: overrides.researchPlacement ?? config.researchPlacement ?? 'indexer',
    researchDisconnectSeconds: overrides.researchDisconnectSeconds ?? config.researchDisconnectSeconds ?? 15,
    autoRetrieveCitation: overrides.autoRetrieveCitation ?? config.autoRetrieveCitation ?? true,
    injectUsagePrompt: overrides.injectUsagePrompt ?? config.injectUsagePrompt ?? true,
    collapseWorking: overrides.collapseWorking ?? config.collapseWorking ?? false,
    autoRetrieveWeight: limitSetting('autoRetrieveWeight', overrides.autoRetrieveWeight ?? config.autoRetrieveWeight, 3),
    localWorkerIdleTimeoutMs: clampInt(overrides.localWorkerIdleTimeoutMs ?? config.localWorkerIdleTimeoutMs, 0, 24 * 3600 * 1000, 60000),
    localModelCacheDir: overrides.localModelCacheDir ?? config.localModelCacheDir,
    ocrInstallDir: overrides.ocrInstallDir ?? config.ocrInstallDir ?? '',
    sharepointTenantId: overrides.sharepointTenantId ?? config.sharepointTenantId ?? '',
    sharepointClientId: overrides.sharepointClientId ?? config.sharepointClientId ?? '',
    sharepointClientSecret: overrides.sharepointClientSecret ?? config.sharepointClientSecret ?? '',
    sharepointBaseUrl: overrides.sharepointBaseUrl ?? config.sharepointBaseUrl ?? '',
    sharepointTokenUrl: overrides.sharepointTokenUrl ?? config.sharepointTokenUrl ?? '',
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
  const chunkSize = limitSetting('chunkSize', baseConfig.chunkSize ?? resolved.chunkSize, 800)
  const chunkOverlap = limitSetting('chunkOverlap', baseConfig.chunkOverlap ?? resolved.chunkOverlap, 0, chunkSize)
  const topK = limitSetting('topK', baseConfig.topK ?? resolved.topK, 6)
  return {
    ...resolved,
    embeddingProvider: baseConfig.embeddingProvider ?? resolved.embeddingProvider,
    embeddingBaseUrl: baseConfig.embeddingBaseUrl ?? resolved.embeddingBaseUrl,
    embeddingModel: baseConfig.embeddingModel ?? resolved.embeddingModel,
    embeddingApiKey: baseConfig.embeddingApiKey ?? resolved.embeddingApiKey,
    rerankModel: (baseConfig.rerankModel ?? resolved.rerankModel).trim(),
    rerankCandidates: baseConfig.rerankCandidates ?? resolved.rerankCandidates,
    rerankBaseUrl: baseConfig.rerankBaseUrl ?? resolved.rerankBaseUrl,
    rerankApiKey: baseConfig.rerankApiKey ?? resolved.rerankApiKey,
    localEmbeddingDevice: baseConfig.localEmbeddingDevice ?? resolved.localEmbeddingDevice ?? 'auto',
    localEmbeddingLanes: baseConfig.localEmbeddingLanes ?? resolved.localEmbeddingLanes ?? 'auto',
    localEmbeddingCpuInstances: baseConfig.localEmbeddingCpuInstances === undefined && resolved.localEmbeddingCpuInstances === undefined
      ? undefined
      : clampInt(baseConfig.localEmbeddingCpuInstances ?? resolved.localEmbeddingCpuInstances ?? 2, 1, 8, 2),
    localEmbeddingCpuThreads: clampInt(baseConfig.localEmbeddingCpuThreads ?? resolved.localEmbeddingCpuThreads ?? 4, 2, 64, 4),
    localEmbeddingCpuReserve: clampInt(baseConfig.localEmbeddingCpuReserve ?? resolved.localEmbeddingCpuReserve ?? 4, 0, 64, 4),
    localEmbeddingMainGpu: baseConfig.localEmbeddingMainGpu ?? resolved.localEmbeddingMainGpu ?? true,
    localEmbeddingMainGpuMinFreeMiB: clampInt(baseConfig.localEmbeddingMainGpuMinFreeMiB ?? resolved.localEmbeddingMainGpuMinFreeMiB ?? 2048, 0, 65_536, 2048),
    ovModelDir: baseConfig.ovModelDir ?? resolved.ovModelDir ?? '',
    ovPython: baseConfig.ovPython ?? resolved.ovPython ?? '',
    localRerankTimeoutMs: limitSetting('localRerankTimeoutMs', baseConfig.localRerankTimeoutMs ?? resolved.localRerankTimeoutMs, 60_000),
    smartChunk: baseConfig.smartChunk ?? resolved.smartChunk,
    chunkSeparator: baseConfig.chunkSeparator ?? resolved.chunkSeparator,
    chunkSize,
    chunkOverlap,
    topK,
    searchMode: baseConfig.searchMode ?? resolved.searchMode,
    similarityThreshold: limitSetting('similarityThreshold', baseConfig.similarityThreshold ?? resolved.similarityThreshold, 0),
    mmrDiversity: limitSetting('mmrDiversity', baseConfig.mmrDiversity ?? resolved.mmrDiversity, 0),
    rrfVectorWeight: limitSetting('rrfVectorWeight', baseConfig.rrfVectorWeight ?? resolved.rrfVectorWeight, 1),
    embeddingBatchSize: limitSetting('embeddingBatchSize', baseConfig.embeddingBatchSize ?? resolved.embeddingBatchSize, 32),
    siblingChunks: limitSetting('siblingChunks', baseConfig.siblingChunks ?? resolved.siblingChunks, 1),
    documentProcessorProvider: baseConfig.documentProcessorProvider ?? resolved.documentProcessorProvider,
    mineruApiKey: baseConfig.mineruApiKey ?? resolved.mineruApiKey,
    mineruApiHost: baseConfig.mineruApiHost ?? resolved.mineruApiHost,
    mineruLocalUrl: baseConfig.mineruLocalUrl ?? resolved.mineruLocalUrl,
    mineruLocalApiKey: baseConfig.mineruLocalApiKey ?? resolved.mineruLocalApiKey,
    mineruTier: baseConfig.mineruTier ?? resolved.mineruTier,
    documentProcessingTimeoutMs: limitSetting('documentProcessingTimeoutMs', baseConfig.documentProcessingTimeoutMs ?? resolved.documentProcessingTimeoutMs ?? 1_800_000, 1_800_000),
    structuredChunking: baseConfig.structuredChunking ?? resolved.structuredChunking,
    semanticChunk: baseConfig.semanticChunk ?? resolved.semanticChunk,
    semanticChunkThreshold: limitSetting('semanticChunkThreshold', baseConfig.semanticChunkThreshold ?? resolved.semanticChunkThreshold, 0.75),
    chunkTokenLimit: limitSetting('chunkTokenLimit', baseConfig.chunkTokenLimit ?? resolved.chunkTokenLimit, 0),
    conflictStrategy: baseConfig.conflictStrategy ?? resolved.conflictStrategy,
    importConcurrency: limitSetting('importConcurrency', baseConfig.importConcurrency ?? resolved.importConcurrency, 2),
    urlRefreshHours: limitSetting('urlRefreshHours', baseConfig.urlRefreshHours ?? resolved.urlRefreshHours, 0),
    imageCaptionProvider: baseConfig.imageCaptionProvider ?? resolved.imageCaptionProvider,
    imageCaptionModel: baseConfig.imageCaptionModel ?? resolved.imageCaptionModel,
    imageCaptionBaseUrl: baseConfig.imageCaptionBaseUrl ?? resolved.imageCaptionBaseUrl,
    imageCaptionApiKey: baseConfig.imageCaptionApiKey ?? resolved.imageCaptionApiKey,
    resumeInterruptedOnStartup: baseConfig.resumeInterruptedOnStartup ?? resolved.resumeInterruptedOnStartup,
    autoRepairMaxDocuments: baseConfig.autoRepairMaxDocuments ?? resolved.autoRepairMaxDocuments,
    autoRetrieve: baseConfig.autoRetrieve ?? resolved.autoRetrieve,
    autoRetrieveMode: baseConfig.autoRetrieveMode ?? resolved.autoRetrieveMode,
    acknowledgeFirst: baseConfig.acknowledgeFirst ?? resolved.acknowledgeFirst ?? false,
    notificationWebhookUrl: baseConfig.notificationWebhookUrl ?? resolved.notificationWebhookUrl,
    autoRetrieveCitation: resolved.autoRetrieveCitation,
    injectUsagePrompt: baseConfig.injectUsagePrompt ?? resolved.injectUsagePrompt,
    collapseWorking: resolved.collapseWorking,
    autoRetrieveWeight: limitSetting('autoRetrieveWeight', baseConfig.autoRetrieveWeight ?? resolved.autoRetrieveWeight, 3),
  }
}
