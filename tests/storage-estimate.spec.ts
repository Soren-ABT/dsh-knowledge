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

/** Build a minimal, structurally valid single-page PDF with one text line. */
function makePdf(text: string): Buffer {
  const objects: string[] = []
  const add = (body: string): number => {
    objects.push(body)
    return objects.length
  }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
  add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>')
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.concat(chunks).length)
    chunks.push(Buffer.from(`${index + 1} 0 obj\n${body}\nendobj\n`))
  })
  const xrefPos = Buffer.concat(chunks).length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`))
  return Buffer.concat(chunks)
}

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

  it('converts the token budget to characters before estimating chunks', () => {
    // `chunkSize` is a token budget: 800 tokens × 3.5 chars/token = 2,800
    // characters per chunk, so 4,000 bytes need two chunks, not five.
    expect(estimateFileChunkCount(4000, 800)).toBe(2)
    expect(estimateFileStorageBytes(4000, 800))
      .toBe(8000 + 2 * CHUNK_STORAGE_BYTES + 512)
    // Ten 1,000-byte files: the per-file chunk floor is not added on top of
    // the aggregate count (that double-counted every document).
    expect(estimatePathImportBytes(10, 10_000, 1000))
      .toBe(20_000 + 10 * 512 + 10 * CHUNK_STORAGE_BYTES)
    // Empty content stores no chunks but keeps the per-file row overhead.
    expect(estimateFileStorageBytes(0, 800)).toBe(512)
  })

  it('keeps the owner/public fallback for documents without importedBy', async () => {
    const service = await mount()
    const base = await service.createBase({ name: 'owned', config: { ownerId: 'alice' } })
    await service.addTextDocument({ baseId: base.id, title: 'legacy.md', content: 'owner attribution text' })
    await service.waitForIdle()
    const usage = await service.usageOverview()
    // No importedBy: the per-document estimate still lands on the base owner.
    const owner = usage.users.find(user => user.userId === 'alice')
    expect(owner?.storageBytes ?? 0).toBeGreaterThan(0)
    expect(owner?.documents).toBe(1)
    expect(usage.users.find(user => user.userId === 'public')?.storageBytes ?? 0).toBe(0)
  }, 30_000)

  it('stays within 0.5x-1.7x of usageOverview for 8 KiB of text and a 1 MiB binary', async () => {
    const service = await mount()
    const chunkSize = service.getConfigFor('unused').chunkSize

    // 8 KiB text: usageOverview charges source + extracted text + chunks + row.
    const textBase = await service.createBase({ name: 'estimate-text' })
    const textContent = 'quota estimate text '.repeat(400) // 8,000 chars, ASCII bytes == chars
    await service.addTextDocument({ baseId: textBase.id, title: 'estimate.md', content: textContent })
    await service.waitForIdle()
    const textReported = (await service.usageOverview()).users.find(user => user.userId === 'public')?.storageBytes ?? 0
    const textEstimate = estimateFileStorageBytes(Buffer.byteLength(textContent, 'utf8'), chunkSize)
    expect(textEstimate).toBeGreaterThanOrEqual(textReported * 0.5)
    expect(textEstimate).toBeLessThanOrEqual(textReported * 1.7)

    // A real binary (single-page PDF ≈1 MiB) goes through the normal parse and
    // chunk path; its extracted text is of the same order as its byte size. The
    // estimate must stay in the same band, not merely be conservative.
    const binaryBase = await service.createBase({ name: 'estimate-binary' })
    const binaryText = 'binary quota text '.repeat(58_255) // ≈1.05 M chars
    const binary = makePdf(binaryText)
    await service.addFileDocument({ baseId: binaryBase.id, fileName: 'large.pdf', contentBase64: binary.toString('base64') })
    await service.waitForIdle()
    const binaryReported = ((await service.usageOverview()).users.find(user => user.userId === 'public')?.storageBytes ?? 0) - textReported
    expect(binaryReported).toBeGreaterThan(1024 * 1024)
    const binaryEstimate = estimateFileStorageBytes(binary.length, chunkSize)
    expect(binaryEstimate).toBeGreaterThanOrEqual(binaryReported * 0.5)
    expect(binaryEstimate).toBeLessThanOrEqual(binaryReported * 1.7)
  }, 120_000)
})
