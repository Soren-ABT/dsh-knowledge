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

const sharePointSyncRunSchema = z.object({
  startedAt: z.number(),
  finishedAt: z.number(),
  status: z.enum(['synced', 'unchanged', 'partial', 'failed']),
  created: z.number().int().gte(0),
  updated: z.number().int().gte(0),
  unchanged: z.number().int().gte(0),
  deleted: z.number().int().gte(0),
  failed: z.number().int().gte(0),
  error: z.string().optional(),
})

const sharePointAclEntrySchema = z.object({
  kind: z.enum(['user', 'group']),
  principal: z.string().min(1),
  permission: z.enum(['read', 'write', 'full']),
})

/** Per-base config overrides, validated at the durable boundary. Unknown keys
 *  are stripped on read (never rejected), so a store written by an older release
 *  with a removed switch still opens. */
export const baseConfigSchema = z.object({
  embeddingProvider: z.enum(['openai', 'ollama', 'local', 'none']).optional(),
  embeddingBaseUrl: z.string().optional(),
  embeddingModel: z.string().optional(),
  embeddingApiKey: z.string().optional(),
  rerankModel: z.string().optional(),
  rerankCandidates: z.number().int().min(0).optional(),
  rerankBaseUrl: z.string().optional(),
  rerankApiKey: z.string().optional(),
  localEmbeddingDevice: z.enum(['auto', 'npu', 'igpu', 'cpu']).optional(),
  localEmbeddingLanes: z.string().optional(),
  localEmbeddingCpuInstances: z.number().int().gte(1).lte(8).optional(),
  localEmbeddingCpuThreads: z.number().int().gte(2).lte(64).optional(),
  localEmbeddingCpuReserve: z.number().int().gte(0).lte(64).optional(),
  localEmbeddingMainGpu: z.boolean().optional(),
  localEmbeddingMainGpuMinFreeMiB: z.number().int().gte(0).lte(65_536).optional(),
  ovModelDir: z.string().optional(),
  ovPython: z.string().optional(),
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
  /** Documents one directory import processes at once (1–8 at runtime; legacy overrides above 8 are clamped). */
  importConcurrency: z.number().int().gte(1).lte(64).optional(),
  urlRefreshHours: z.number().int().gte(0).optional(),
  imageCaptionProvider: z.enum(['off', 'openai', 'ollama']).optional(),
  imageCaptionModel: z.string().optional(),
  imageCaptionBaseUrl: z.string().optional(),
  imageCaptionApiKey: z.string().optional(),
  /** Auto-retrieve seat cap per base (0–5, 0 = excluded). */
  autoRetrieveWeight: z.number().int().gte(0).lte(5).optional(),
  /** Re-run interrupted imports (re-embedding the missing batches) on startup; off = mark them failed instead (Cherry's posture). */
  resumeInterruptedOnStartup: z.boolean().optional(),
  autoRepairMaxDocuments: z.number().int().min(0).optional(),
  /** Proactive auto-retrieval on every user message. */
  autoRetrieve: z.boolean().optional(),
  autoRetrieveMode: z.enum(['first', 'every', 'manual']).optional(),
  acknowledgeFirst: z.boolean().optional(),
  notificationWebhookUrl: z.string().optional(),
  injectUsagePrompt: z.boolean().optional(),
  /** Every authenticated reader may search this base (admin-managed). */
  shared: z.boolean().optional(),
  ownerId: z.string().min(1).max(320).optional(),
  /** SMB coordinates for per-user access checks on folder/directory bases. */
  smb: z.object({
    server: z.string().min(1),
    share: z.string().min(1),
    prefix: z.string().optional(),
    localRoot: z.string().optional(),
    /** Read and hash each file over SMB (slow, exact) instead of probing its folder. */
    verifyFiles: z.boolean().optional(),
  }).optional(),
  /** Microsoft Graph drive source for a SharePoint/OneDrive base. */
  sharepoint: z.object({
    target: z.string().min(1),
    siteId: z.string().optional(),
    driveId: z.string().min(1),
    oneDrive: z.boolean().optional(),
    deltaToken: z.string().optional(),
    deltaLink: z.string().optional(),
    reconciliation: z.string().optional(),
    continuation: z.object({
      path: z.string().min(1).max(65_536), offset: z.number().int().nonnegative(),
      prefixHash: z.string().optional(), retry: z.boolean(), directorySids: z.boolean(),
      unresolved: z.array(z.object({ id: z.string().min(1).max(512), file: z.boolean() })).max(2048).optional(),
    }).optional(),
    directorySids: z.boolean().optional(),
    lastSync: sharePointSyncRunSchema.optional(),
  }).optional(),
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
  fileSize: z.number().int().gte(0).optional(),
  fileMtime: z.number().int().gte(0).optional(),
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
  relocatingSource: z.boolean().optional(),
  relocationRoots: z.array(z.string()).optional(),
  directoryIdentity: z.string().optional(),
  /** Size and floor(mtime) of the live local source at the last import. */
  fileSize: z.number().int().gte(0).optional(),
  fileMtime: z.number().int().gte(0).optional(),
  sharePointDriveId: z.string().optional(),
  sharePointItemId: z.string().optional(),
  sharePointPath: z.string().optional(),
  sharePointWithheld: z.boolean().optional(),
  sharePointReconciliation: z.string().optional(),
  acl: z.array(sharePointAclEntrySchema).optional(),
  syncApproved: z.boolean().optional(),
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
  sourceHash: z.string().optional(),
  /** Importing user for directory/path imports; usageOverview uses it to
   *  attribute storage when the base itself has no owner. */
  importedBy: z.string().optional(),
  directorySyncUserId: z.string().optional(),
  /** Exact quota charge recorded for this committed generation. */
  quotaUserId: z.string().optional(),
  quotaChargedBytes: z.number().int().gte(0).optional(),
  rawFilePath: z.string().optional(),
  rawText: z.string().optional(),
  processing: documentProcessingInfoSchema.optional(),
  charCount: z.number().int().gte(0),
  tokenCount: z.number().int().gte(0).optional(),
  chunkCount: z.number().int().gte(0),
  incomplete: z.boolean().optional(),
  reindexPrior: z.enum(['empty', 'failed', 'indexed']).optional(),
  processingAccountId: z.string().optional(),
  processingAsAdmin: z.boolean().optional(),
  processingRechunk: z.boolean().optional(),
  processingQuotaEnforced: z.boolean().optional(),
  embeddingError: z.string().optional(),
  errorCode: z.enum(['interrupted', 'dimension_mismatch', 'parse_failed', 'embedding_provider']).optional(),
  createdAt: z.number(),
  updatedAt: z.number().optional(),
})

/** Runtime overrides merged over the plugin Config defaults (user-editable).
 *  Like {@link baseConfigSchema}, unknown keys are stripped on read. */
export const configOverridesSchema = z.object({
  embeddingProvider: z.enum(['openai', 'ollama', 'local', 'none']).optional(),
  embeddingBaseUrl: z.string().optional(),
  embeddingModel: z.string().optional(),
  embeddingApiKey: z.string().optional(),
  rerankModel: z.string().optional(),
  /** Candidate-pool cap for the configured reranker (0 = every candidate). */
  rerankCandidates: z.number().int().gte(0).optional(),
  rerankBaseUrl: z.string().optional(),
  rerankApiKey: z.string().optional(),
  localEmbeddingDevice: z.enum(['auto', 'npu', 'igpu', 'cpu']).optional(),
  localEmbeddingLanes: z.string().optional(),
  localEmbeddingCpuInstances: z.number().int().gte(1).lte(8).optional(),
  localEmbeddingCpuThreads: z.number().int().gte(2).lte(64).optional(),
  localEmbeddingCpuReserve: z.number().int().gte(0).lte(64).optional(),
  localEmbeddingMainGpu: z.boolean().optional(),
  localEmbeddingMainGpuMinFreeMiB: z.number().int().gte(0).lte(65_536).optional(),
  ovModelDir: z.string().optional(),
  ovPython: z.string().optional(),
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
  /** Documents one directory import processes at once (1–8 at runtime; legacy overrides above 8 are clamped). */
  importConcurrency: z.number().int().gte(1).lte(64).optional(),
  urlRefreshHours: z.number().int().gte(0).optional(),
  imageCaptionProvider: z.enum(['off', 'openai', 'ollama']).optional(),
  imageCaptionModel: z.string().optional(),
  imageCaptionBaseUrl: z.string().optional(),
  imageCaptionApiKey: z.string().optional(),
  resumeInterruptedOnStartup: z.boolean().optional(),
  autoRepairMaxDocuments: z.number().int().min(0).optional(),
  autoRetrieve: z.boolean().optional(),
  autoRetrieveMode: z.enum(['first', 'every', 'manual']).optional(),
  acknowledgeFirst: z.boolean().optional(),
  notificationWebhookUrl: z.string().optional(),
  autoRetrieveCitation: z.boolean().optional(),
  injectUsagePrompt: z.boolean().optional(),
  /** Collapse per-turn working rows into one non-expandable `Working` row. */
  collapseWorking: z.boolean().optional(),
  autoRetrieveWeight: z.number().int().gte(0).lte(5).optional(),
  localModelCacheDir: z.string().optional(),
  ocrInstallDir: z.string().optional(),
  localWorkerIdleTimeoutMs: z.number().int().gte(0).optional(),
  sharepointTenantId: z.string().optional(),
  sharepointClientId: z.string().optional(),
  sharepointClientSecret: z.string().optional(),
  sharepointBaseUrl: z.string().optional(),
  sharepointTokenUrl: z.string().optional(),
})

/** Partial runtime config stored in the domain global slot. */
export interface ConfigOverrides {
  embeddingProvider?: KnowledgeConfig['embeddingProvider']
  embeddingBaseUrl?: string
  embeddingModel?: string
  embeddingApiKey?: string
  rerankModel?: string
  rerankCandidates?: number
  rerankBaseUrl?: string
  rerankApiKey?: string
  localEmbeddingDevice?: 'auto' | 'npu' | 'igpu' | 'cpu'
  /** Lane topology for local OpenVINO embeddings; empty disables the pool. */
  localEmbeddingLanes?: string
  /** Explicit CPU worker count; unset derives it from cores minus the reserve. */
  localEmbeddingCpuInstances?: number
  /** OpenVINO threads per CPU worker (2–64). */
  localEmbeddingCpuThreads?: number
  /** Cores reserved for system/interactive work (0–64). */
  localEmbeddingCpuReserve?: number
  /** Include the discrete GPU (GPU.1) embedding lane. */
  localEmbeddingMainGpu?: boolean
  /** Minimum free GPU.1 memory in MiB before pulling work (0 disables). */
  localEmbeddingMainGpuMinFreeMiB?: number
  ovModelDir?: string
  ovPython?: string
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
  /** Documents one directory import processes at once (durable 1–64; runtime 1–8). */
  importConcurrency?: number
  urlRefreshHours?: number
  imageCaptionProvider?: 'off' | 'openai' | 'ollama'
  imageCaptionModel?: string
  imageCaptionBaseUrl?: string
  imageCaptionApiKey?: string
  resumeInterruptedOnStartup?: boolean
  autoRepairMaxDocuments?: number
  autoRetrieve?: boolean
  autoRetrieveMode?: 'first' | 'every' | 'manual'
  acknowledgeFirst?: boolean
  notificationWebhookUrl?: string
  autoRetrieveCitation?: boolean
  injectUsagePrompt?: boolean
  /** Collapse per-turn working rows into one non-expandable `Working` row. */
  collapseWorking?: boolean
  autoRetrieveWeight?: number
  localModelCacheDir?: string
  /** Managed OvisOCR3 install root; empty = the plugin default. */
  ocrInstallDir?: string
  localWorkerIdleTimeoutMs?: number
  sharepointTenantId?: string
  sharepointClientId?: string
  sharepointClientSecret?: string
  sharepointBaseUrl?: string
  sharepointTokenUrl?: string
}

export const knowledgeDomainSpec = defineDomain({
  name: 'knowledge',
  version: 0,
  global: {
    schema: z.object({
      overrides: configOverridesSchema,
      groups: z.array(z.string()).optional(),
      groupChange: z.object({ from: z.string().min(1), to: z.string().min(1).optional() }).optional(),
      enabled: z.boolean().optional(),
      enabledBaseIds: z.array(z.string()).optional(),
      /** Identity of the SQLite file paired with this domain in a verified profile. */
      storageIdentity: z.string().regex(/^[a-f0-9]{32}$/).optional(),
      /** Base that receives imports made without an explicit base selection. */
      defaultBaseId: z.string().optional(),
      defaultBaseCleared: z.boolean().optional(),
      /** scrypt hash of the local admin password (`authMode: local`). */
      adminPasswordHash: z.string().optional(),
    }),
    initial: { overrides: {} as ConfigOverrides, enabled: true, enabledBaseIds: [] as string[] },
  },
  tables: {
    bases: domainTable<string, KnowledgeBase>(baseSchema),
    /** Legacy document rows only: documents moved to the SQLite store. Kept
     *  in the spec so an old unit file still validates and `openStore` can
     *  migrate its rows once; the store stops writing here after the copy. */
    documents: domainTable<string, KnowledgeDocument>(documentSchema),
  },
})

/** Table names, for the store layer. */
export const TABLES = {
  bases: 'bases',
  documents: 'documents',
  chunks: 'chunks',
} as const
