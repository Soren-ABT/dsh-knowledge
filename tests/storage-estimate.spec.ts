/**
 * Quota estimates must use the same per-chunk storage term as `usageOverview`.
 * The old `files-batch`/path estimate charged only twice the raw bytes, so a
 * text-heavy import passed the pre-check and then consumed 3-4x its estimate.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Context } from '@deepseek-ai/cordis'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import type { Config } from '../src/knowledge/config.js'
import {
  CHUNK_STORAGE_BYTES,
  DOCUMENT_ROW_BYTES,
  estimateFileChunkCount,
  estimateFileStorageBytes,
  estimatePathImportBytes,
  storedDocumentBytes,
} from '../src/knowledge/storage-estimate.js'
import { FakeTable } from './helpers/memory-kv-table.js'

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => globalValue, set: async (value: unknown) => { globalValue = value } },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

const TEST_CONFIG: Config = {
  embeddingProvider: 'none', embeddingBaseUrl: '', embeddingModel: '', embeddingApiKey: '',
  rerankModel: '', rerankBaseUrl: '', rerankApiKey: '', localRerankTimeoutMs: 60000,
  smartChunk: true, chunkSeparator: '\n\n', chunkSize: 800, chunkOverlap: 100,
  topK: 6, searchMode: 'auto', similarityThreshold: 0, mmrDiversity: 0,
  rrfVectorWeight: 1, embeddingBatchSize: 32, siblingChunks: 1,
  localModelCacheDir: '', hfEndpoint: '', chunkStorePath: '',
  documentProcessorProvider: 'builtin', mineruApiKey: '', mineruApiHost: '',
  semanticChunk: false, semanticChunkThreshold: 0.75, chunkTokenLimit: 0,
  conflictStrategy: 'rename', urlRefreshHours: 0,
  imageCaptionProvider: 'off', imageCaptionModel: '', imageCaptionBaseUrl: '', imageCaptionApiKey: '',
  resumeInterruptedOnStartup: true, autoRetrieve: true, autoRetrieveWeight: 3,
  localWorkerIdleTimeoutMs: 60000,
}

const dirs: string[] = []
const fibers: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => undefined)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined)
})

async function mount(): Promise<KnowledgeService> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-storage-estimate-'))
  dirs.push(dir)
  const ctx = new Context()
  ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  fibers.push(fiber as unknown as { dispose(): Promise<void> })
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  return service
}

describe('storage estimate', () => {
  it('uses exactly the usageOverview per-document formula', () => {
    expect(storedDocumentBytes(4000, 3900, 5))
      .toBe(4000 + 3900 + 5 * CHUNK_STORAGE_BYTES + DOCUMENT_ROW_BYTES)
    // Without a raw file the source text stands in for the raw byte count.
    expect(storedDocumentBytes(undefined, 3900, 0)).toBe(3900 + 3900 + DOCUMENT_ROW_BYTES)
  })

  it('adds the chunk/vector term to upload and path estimates', () => {
    expect(estimateFileChunkCount(4000, 800)).toBe(5)
    expect(estimateFileStorageBytes(4000, 800))
      .toBe(8000 + 5 * CHUNK_STORAGE_BYTES + 8192)
    // Ten 1,000-byte files: each may add a chunk plus the aggregate text term.
    expect(estimatePathImportBytes(10, 10_000, 1000))
      .toBe(20_000 + 10 * 8192 + 20 * CHUNK_STORAGE_BYTES)
    // Empty content stores no chunks but keeps the per-file row overhead.
    expect(estimateFileStorageBytes(0, 800)).toBe(8192)
  })

  it('never estimates less than usageOverview reports for a real upload', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'estimate' })
    const content = 'quota estimate text '.repeat(400) // 8,000 chars, ASCII bytes == chars
    await service.addTextDocument({ baseId: base.id, title: 'estimate.md', content })
    await service.waitForIdle()

    const document = service.listDocuments(base.id)[0]!
    const usage = await service.usageOverview()
    const reported = usage.users.find(user => user.userId === 'public')?.storageBytes
    expect(reported).toBe(storedDocumentBytes(undefined, document.charCount, document.chunkCount))

    const estimate = estimateFileStorageBytes(Buffer.byteLength(content, 'utf8'), service.getConfigFor(base.id).chunkSize)
    expect(estimate).toBeGreaterThanOrEqual(reported!)
  })
})
