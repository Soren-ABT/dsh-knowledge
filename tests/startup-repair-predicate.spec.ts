/**
 * Regression: the startup chunkless repair pass must only reindex genuinely
 * damaged documents. A completed-empty index and a terminal parse/embedding
 * failure both have chunkCount === 0, but reindexing them on every boot is
 * wasted work (and, for parse_failed, an endless retry of a permanent failure).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Context } from '@deepseek-ai/cordis'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import type { Config } from '../src/knowledge/config.js'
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
  vi.restoreAllMocks()
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => undefined)
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }).catch(() => undefined)
})

async function seeded(documents: Array<Record<string, unknown>>): Promise<Domain<typeof knowledgeDomainSpec>> {
  const domain = fakeDomain()
  await domain.table('bases').put('base', { id: 'base', name: 'base', description: '', createdAt: 1, updatedAt: 1 })
  for (const document of documents) await domain.table('documents').put(document.id as string, document as never)
  return domain
}

async function mount(domain: Domain<typeof knowledgeDomainSpec>, overrides: Partial<Config> = {}): Promise<KnowledgeService> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-startup-repair-'))
  dirs.push(dir)
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => domain })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, ...overrides, chunkStorePath: join(dir, 'chunks.sqlite') })
  fibers.push(fiber as unknown as { dispose(): Promise<void> })
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  return service
}

function document(id: string, patch: Record<string, unknown>): Record<string, unknown> {
  return {
    id, baseId: 'base', title: id, sourceType: 'file', rawText: '',
    charCount: 0, chunkCount: 0, createdAt: 1, updatedAt: 1, ...patch,
  }
}

describe('startup chunkless repair predicate', () => {
  it('does not reindex completed-empty or terminal-failure documents', async () => {
    const domain = await seeded([
      document('empty', { incomplete: false }),
      document('parse-failed', { errorCode: 'parse_failed' }),
      document('embedding-failed', { embeddingError: 'provider down', errorCode: 'embedding_failed' }),
    ])
    const repair = vi.spyOn(KnowledgeService.prototype, 'startReindexBase')
      .mockResolvedValue({ jobId: 'job', total: 0 } as never)
    await mount(domain)
    // The repair pass is detached from init; give it room to run before
    // asserting that no whole-base reindex was queued.
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(repair).not.toHaveBeenCalled()
  })

  it('does not reindex an incomplete document that the recovery pass owns', async () => {
    const domain = await seeded([document('interrupted', { incomplete: true, rawText: 'recoverable text' })])
    const repair = vi.spyOn(KnowledgeService.prototype, 'startReindexBase')
      .mockResolvedValue({ jobId: 'job', total: 0 } as never)
    await mount(domain)
    await new Promise(resolve => setTimeout(resolve, 150))
    expect(repair).not.toHaveBeenCalled()
  })

  it('still reindexes a legacy chunkless document with surviving text', async () => {
    const domain = await seeded([document('legacy', { rawText: 'legacy source text survives' })])
    const repair = vi.spyOn(KnowledgeService.prototype, 'startReindexBase')
      .mockResolvedValue({ jobId: 'job', total: 0 } as never)
    const service = await mount(domain)
    await vi.waitFor(() => expect(service.listDocuments('base')[0]?.chunkCount).toBeGreaterThan(0))
    expect(repair).not.toHaveBeenCalled()
  })

  it('uses saved legacy text when the original path now holds a different revision', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'legacy-source-'))
    dirs.push(dir)
    const path = join(dir, 'manual.md')
    await writeFile(path, 'unrelated replacement content')
    const domain = await seeded([document('legacy', {
      rawText: 'original saved text', fileName: 'manual.md', sourcePath: path, rawFilePath: 'base/saved.md',
    })])
    const service = await mount(domain)
    await vi.waitFor(() => expect(service.listChunks('legacy')[0]?.text).toContain('original saved text'))
    expect(service.getDocument('legacy').rawText).toBe('original saved text')
  })

  it('respects each base on one boot and never reindexes a healthy sibling', async () => {
    const domain = await seeded([
      document('enabled', { incomplete: true, rawText: 'one recovered row' }),
      document('disabled', { baseId: 'off', incomplete: true, rawText: 'leave this row alone' }),
      document('deferred1', { baseId: 'limited', incomplete: true, rawText: 'deferred row one' }),
      document('deferred2', { baseId: 'limited', incomplete: true, rawText: 'deferred row two' }),
      document('empty', { incomplete: false }),
    ])
    for (const [id, enabled, limit] of [['base', true, 1], ['off', false, 0], ['limited', true, 1]] as const) {
      await domain.table('bases').put(id, {
        id, name: id, description: '', createdAt: 1, updatedAt: 1,
        config: { resumeInterruptedOnStartup: enabled, autoRepairMaxDocuments: limit },
      })
    }
    const reindexed = vi.spyOn(KnowledgeService.prototype, 'reindexDocument')
    const service = await mount(domain, { resumeInterruptedOnStartup: false, autoRepairMaxDocuments: 1 })
    await vi.waitFor(() => expect(service.listDocuments('base').find(doc => doc.id === 'enabled')?.chunkCount).toBeGreaterThan(0))
    expect(service.listDocuments('off')[0]?.errorCode).toBe('interrupted')
    expect(service.listDocuments('limited').every(doc => doc.chunkCount === 0 && !doc.errorCode)).toBe(true)
    expect(reindexed.mock.calls.map(call => call[0])).toEqual(['enabled'])
  })

  it('keeps the profile ceiling across individually eligible bases', async () => {
    const domain = await seeded([
      document('one', { incomplete: true, rawText: 'one recovered row' }),
      document('two', { baseId: 'other', incomplete: true, rawText: 'another row' }),
    ])
    await domain.table('bases').put('other', { id: 'other', name: 'Other', description: '', createdAt: 1, updatedAt: 1 })
    const reindexed = vi.spyOn(KnowledgeService.prototype, 'reindexDocument')
    const service = await mount(domain, { autoRepairMaxDocuments: 1 })
    await service.waitForIdle()
    expect(reindexed).not.toHaveBeenCalled()
    expect(service.listDocuments('base')[0]?.chunkCount).toBe(0)
    expect(service.listDocuments('other')[0]?.chunkCount).toBe(0)
  })
})
