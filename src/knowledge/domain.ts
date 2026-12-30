/**
 * The single durable domain for the knowledge store: `bases`, `documents`,
 * and `chunks` tables plus a global slot holding runtime config overrides.
 * Record schemas are zod (validated at the durable boundary by
 * `@deepseek-ai/dsh-storage-domain`); plugin Config stays schemastery.
 * @module dsh-knowledge/knowledge/domain
 */

import { z } from 'zod'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import type { MineruTier } from './processing-types.js'
import type {
  KnowledgeBase,
  KnowledgeConfig,
  KnowledgeDocument,
} from './types.js'

/** Per-base config overrides, validated at the durable boundary. */
export const baseConfigSchema = z.object({
  rerankEnabled: z.boolean().optional(),
  embeddingProvider: z.enum(['openai', 'ollama', 'local', 'none']).optional(),
  embeddingBaseUrl: z.string().optional(),
  embeddingModel: z.string().optional(),
  embeddingApiKey: z.string().optional(),
  rerankModel: z.string().optional(),
  rerankBaseUrl: z.string().optional(),
  rerankApiKey: z.string().optional(),
  localRerankTimeoutMs: z.number().int().gte(10_000).lte(300_000).optional(),
  smartChunk: z.boolean().optional(),
  chunkSeparator: z.string().optional(),
  chunkSize: z.number().int().gt(0).optional(),
  chunkOverlap: z.number().int().gte(0).optional(),
  topK: z.number().int().gt(0).optional(),
  searchMode: z.enum(['auto', 'hybrid', 'vector', 'lexical']).optional(),
  similarityThreshold: z.number().gte(0).lte(1).optional(),
  mmrDiversity: z.number().gte(0).lte(1).optional(),
  rrfVectorWeight: z.number().gte(0.1).lte(5).optional(),
  embeddingBatchSize: z.number().int().gt(0).optional(),
  siblingChunks: z.number().int().gte(0).lte(3).optional(),
  // Mirrors BaseConfig: every base-settable field must survive the durable
  // boundary — a missing key here makes zod strip the override on save.
  documentProcessorProvider: z.enum(['builtin', 'mineru', 'mineru-local']).optional(),
  mineruApiKey: z.string().optional(),
  mineruApiHost: z.string().optional(),
  mineruLocalUrl: z.string().optional(),
  mineruLocalApiKey: z.string().optional(),
  mineruTier: z.enum(['flash', 'basic', 'standard', 'advanced']).optional(),
  documentProcessingTimeoutMs: z.number().int().gte(10_000).lte(7_200_000).optional(),
  structuredChunking: z.boolean().optional(),
  semanticChunk: z.boolean().optional(),
  semanticChunkThreshold: z.number().gte(0).lte(1).optional(),
  chunkTokenLimit: z.number().int().gte(0).optional(),
  conflictStrategy: z.enum(['keep', 'replace', 'rename']).optional(),
  urlRefreshHours: z.number().int().gte(0).optional(),
  imageCaptionProvider: z.enum(['off', 'openai', 'ollama']).optional(),
  imageCaptionModel: z.string().optional(),
  imageCaptionBaseUrl: z.string().optional(),
  imageCaptionApiKey: z.string().optional(),
  /** Auto-retrieve seat cap per base (0–5, 0 = excluded). */
  autoRetrieveWeight: z.number().int().gte(0).lte(5).optional(),
  /** Re-run interrupted imports (re-embedding the missing batches) on startup; off = mark them failed instead (Cherry's posture). */
  resumeInterruptedOnStartup: z.boolean().optional(),
  /** Proactive auto-retrieval on every user message. */
  autoRetrieve: z.boolean().optional(),
  injectUsagePrompt: z.boolean().optional(),
  localEmbeddingDevice: z.enum(['auto', 'npu', 'igpu', 'cpu']).optional(),
  localEmbeddingLanes: z.string().optional(),
  localEmbeddingCpuInstances: z.number().int().min(1).max(16).optional(),
  localEmbeddingCpuThreads: z.number().int().min(1).max(256).optional(),
  localEmbeddingCpuReserve: z.number().int().min(0).max(64).optional(),
  localEmbeddingMainGpu: z.boolean().optional(),
  localEmbeddingMainGpuMinFreeMiB: z.number().int().min(0).max(65536).optional(),
  ovModelDir: z.string().optional(),
  ovPython: z.string().optional(),
})

const baseSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string(),
  group: z.string().optional(),
  config: baseConfigSchema.optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
})

export const documentProcessingInfoSchema = z.object({
  revision: z.string().min(1),
  artifactId: z.string().min(1),
  sourceHash: z.string(),
  provider: z.enum(['builtin', 'mineru', 'mineru-local']),
  processorVersion: z.string().optional(),
  optionsFingerprint: z.string(),
  parsedAt: z.number(),
  completeness: z.enum(['complete', 'partial', 'unknown']),
  pageCount: z.number().int().gte(0).optional(),
  processedPages: z.array(z.number().int().gte(0)).optional(),
  warnings: z.array(z.object({ code: z.string(), message: z.string() })),
  reused: z.boolean().optional(),
})

const documentSchema = z.object({
  id: z.string(),
  baseId: z.string(),
  title: z.string(),
  sourceType: z.enum(['text', 'file', 'url', 'directory']),
  fileName: z.string().optional(),
  mimeType: z.string().optional(),
  url: z.string().optional(),
  urlCheckedAt: z.number().optional(),
  urlTitleOverride: z.boolean().optional(),
  parentDirectoryId: z.string().optional(),
  /** Absolute path of the source directory this container was imported from
   *  (Cherry's pathStorage): reindexing the container rescans the path and
   *  picks up new/removed files. Absent on legacy/created containers. */
  sourcePath: z.string().optional(),
  sourceDetached: z.boolean().optional(),
  pendingSourceChildren: z.record(z.string(), z.string()).optional(),
  syncIntervalMinutes: z.union([z.literal(0), z.literal(5), z.literal(15), z.literal(60)]).optional(),
  lastDirectorySync: z.object({
      runId: z.string().optional(),
    startedAt: z.number(), finishedAt: z.number(),
    status: z.enum(['synced', 'unchanged', 'partial', 'failed']),
    created: z.number().int().gte(0), updated: z.number().int().gte(0),
    unchanged: z.number().int().gte(0), deleted: z.number().int().gte(0), failed: z.number().int().gte(0),
    error: z.string().optional(),
  }).optional(),
  contentHash: z.string().optional(),
  rawFilePath: z.string().optional(),
  rawText: z.string().optional(),
  processing: documentProcessingInfoSchema.optional(),
  charCount: z.number().int().gte(0),
  tokenCount: z.number().int().gte(0).optional(),
  chunkCount: z.number().int().gte(0),
  incomplete: z.boolean().optional(),
  embeddingProgress: z.object({ completed: z.number().int().nonnegative(), total: z.number().int().nonnegative() }).optional(),
  embeddingError: z.string().optional(),
  errorCode: z.enum(['interrupted', 'dimension_mismatch', 'parse_failed', 'embedding_provider']).optional(),
  createdAt: z.number(),
  updatedAt: z.number().optional(),
})

/** Runtime overrides merged over the plugin Config defaults (user-editable). */
export const configOverridesSchema = z.object({
  vectorIndex: z.enum(['exact', 'int8', 'compact']).optional(),
  embeddingProvider: z.enum(['openai', 'ollama', 'local', 'none']).optional(),
  embeddingBaseUrl: z.string().optional(),
  embeddingModel: z.string().optional(),
  embeddingApiKey: z.string().optional(),
  rerankModel: z.string().optional(),
  rerankBaseUrl: z.string().optional(),
  rerankApiKey: z.string().optional(),
  localRerankTimeoutMs: z.number().int().gte(10_000).lte(300_000).optional(),
  smartChunk: z.boolean().optional(),
  chunkSeparator: z.string().optional(),
  chunkSize: z.number().int().gt(0).optional(),
  chunkOverlap: z.number().int().gte(0).optional(),
  topK: z.number().int().gt(0).optional(),
  searchMode: z.enum(['auto', 'hybrid', 'vector', 'lexical']).optional(),
  similarityThreshold: z.number().gte(0).lte(1).optional(),
  mmrDiversity: z.number().gte(0).lte(1).optional(),
  rrfVectorWeight: z.number().gte(0.1).lte(5).optional(),
  embeddingBatchSize: z.number().int().gt(0).optional(),
  siblingChunks: z.number().int().gte(0).lte(3).optional(),
  hfEndpoint: z.string().optional(),
  mineruPythonIndexUrl: z.string().optional(),
  documentProcessorProvider: z.enum(['builtin', 'mineru', 'mineru-local']).optional(),
  mineruApiKey: z.string().optional(),
  mineruApiHost: z.string().optional(),
  mineruLocalUrl: z.string().optional(),
  mineruLocalApiKey: z.string().optional(),
  mineruTier: z.enum(['flash', 'basic', 'standard', 'advanced']).optional(),
  documentProcessingTimeoutMs: z.number().int().gte(10_000).lte(7_200_000).optional(),
  structuredChunking: z.boolean().optional(),
  semanticChunk: z.boolean().optional(),
  semanticChunkThreshold: z.number().gte(0).lte(1).optional(),
  chunkTokenLimit: z.number().int().gte(0).optional(),
  conflictStrategy: z.enum(['keep', 'replace', 'rename']).optional(),
  urlRefreshHours: z.number().int().gte(0).optional(),
  imageCaptionProvider: z.enum(['off', 'openai', 'ollama']).optional(),
  imageCaptionModel: z.string().optional(),
  imageCaptionBaseUrl: z.string().optional(),
  imageCaptionApiKey: z.string().optional(),
  resumeInterruptedOnStartup: z.boolean().optional(),
  autoRetrieve: z.boolean().optional(),
  autoRetrieveCitation: z.boolean().optional(),
  injectUsagePrompt: z.boolean().optional(),
  autoRetrieveWeight: z.number().int().gte(0).lte(5).optional(),
  localModelCacheDir: z.string().optional(),
  localWorkerIdleTimeoutMs: z.number().int().gte(0).optional(),
  ocrInstallDir: z.string().optional(),
  ocrCpuFallback: z.boolean().optional(),
  ocrCpuLanguage: z.string().refine(
    value => value.trim() === '' || /^[A-Za-z][A-Za-z0-9_]*(?:\+[A-Za-z][A-Za-z0-9_]*)*$/.test(value.trim()),
    { message: 'Invalid CPU OCR language specification' },
  ).optional(),
  ocrMinFreeGpuMiB: z.number().int().min(0).max(1048576).optional(),
  localEmbeddingDevice: z.enum(['auto', 'npu', 'igpu', 'cpu']).optional(),
  localEmbeddingLanes: z.string().optional(),
  localEmbeddingCpuInstances: z.number().int().min(1).max(16).optional(),
  localEmbeddingCpuThreads: z.number().int().min(1).max(256).optional(),
  localEmbeddingCpuReserve: z.number().int().min(0).max(64).optional(),
  localEmbeddingMainGpu: z.boolean().optional(),
  localEmbeddingMainGpuMinFreeMiB: z.number().int().min(0).max(65536).optional(),
  ovModelDir: z.string().optional(),
  ovPython: z.string().optional(),
})

/** Partial runtime config stored in the domain global slot. */
export interface ConfigOverrides {
  vectorIndex?: KnowledgeConfig['vectorIndex']
  embeddingProvider?: KnowledgeConfig['embeddingProvider']
  embeddingBaseUrl?: string
  embeddingModel?: string
  embeddingApiKey?: string
  rerankModel?: string
  rerankBaseUrl?: string
  rerankApiKey?: string
  localRerankTimeoutMs?: number
  smartChunk?: boolean
  chunkSeparator?: string
  chunkSize?: number
  chunkOverlap?: number
  topK?: number
  searchMode?: KnowledgeConfig['searchMode']
  similarityThreshold?: number
  mmrDiversity?: number
  rrfVectorWeight?: number
  embeddingBatchSize?: number
  siblingChunks?: number
  hfEndpoint?: string
  mineruPythonIndexUrl?: string
  documentProcessorProvider?: KnowledgeConfig['documentProcessorProvider']
  mineruApiKey?: string
  mineruApiHost?: string
  mineruLocalUrl?: string
  mineruLocalApiKey?: string
  mineruTier?: MineruTier
  documentProcessingTimeoutMs?: number
  structuredChunking?: boolean
  semanticChunk?: boolean
  semanticChunkThreshold?: number
  chunkTokenLimit?: number
  conflictStrategy?: 'keep' | 'replace' | 'rename'
  urlRefreshHours?: number
  imageCaptionProvider?: 'off' | 'openai' | 'ollama'
  imageCaptionModel?: string
  imageCaptionBaseUrl?: string
  imageCaptionApiKey?: string
  resumeInterruptedOnStartup?: boolean
  autoRetrieve?: boolean
  autoRetrieveCitation?: boolean
  injectUsagePrompt?: boolean
  autoRetrieveWeight?: number
  localModelCacheDir?: string
  localWorkerIdleTimeoutMs?: number
  ocrInstallDir?: string
  ocrCpuFallback?: boolean
  ocrCpuLanguage?: string
  ocrMinFreeGpuMiB?: number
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

export const knowledgeDomainSpec = defineDomain({
  name: 'knowledge',
  version: 0,
  global: {
    schema: z.object({
      overrides: configOverridesSchema,
      groups: z.array(z.string()).optional(),
      enabled: z.boolean().optional(),
      enabledBaseIds: z.array(z.string()).optional().nullable(),
    }),
    initial: { overrides: {} as ConfigOverrides, enabled: true, enabledBaseIds: [] as string[] },
  },
  tables: {
    bases: domainTable<string, KnowledgeBase>(baseSchema),
    documents: domainTable<string, KnowledgeDocument>(documentSchema),
  },
})

/** Table names, for the store layer. */
export const TABLES = {
  bases: 'bases',
  documents: 'documents',
  chunks: 'chunks',
} as const
