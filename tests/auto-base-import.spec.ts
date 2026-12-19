import { cpuCache } from './helpers/cpu-cache.js'
/**
 * "Drop one file and it just works" on this backend:
 * - the first base-less drop creates and persists a default base,
 * - later drops reuse that same base,
 * - identical bytes are idempotent,
 * - failures are retried a bounded number of times and surfaced,
 * - a local embedding failure never publishes a vector-less "ready" document.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashEmbeddingText } from '../src/knowledge/chunkdb.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeService as KnowledgeServiceType } from '../src/knowledge/index.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { AddFilesItem, EmbeddingProvider } from '../src/knowledge/types.js'
import { FakeTable } from './helpers/memory-kv-table.js'

// Deterministic embedding stub: same text → same normalized 4-dim vector. The
// tests below control success/failure by replacing this implementation.
vi.mock('../src/knowledge/embed.js', () => ({
  DEFAULT_LOCAL_MODEL: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
  embedTexts: vi.fn(async (_provider: EmbeddingProvider, _baseUrl: string, _model: string, _apiKey: string, texts: readonly string[]) =>
    texts.map(text => {
      const hex = hashEmbeddingText(text)
      const parts = [0, 1, 2, 3].map(i => (parseInt(hex.slice(i * 2, i * 2 + 2), 16) ?? 0) / 255 + 0.1)
      const norm = Math.sqrt(parts.reduce((sum, value) => sum + value * value, 0))
      return parts.map(value => value / norm)
    }),
  ),
  getLocalModelStatus: vi.fn(() => ({ model: '', status: 'idle', progress: 0, message: '' })),
  markLocalModelError: vi.fn(),
  isLocalModelDownloaded: vi.fn(async () => false),
  loadLocalModel: vi.fn(async () => {}),
  removeLocalModel: vi.fn(async () => {}),
  cancelLocalModel: vi.fn(async () => {}),
  setLocalModelCacheDir: vi.fn(),
  setHfEndpoint: vi.fn(),
  setLocalWorkerIdleTimeoutMs: vi.fn(),
  setLocalEmbedOverride: vi.fn(),
  applyGlobalProxy: vi.fn(),
  disposeLocalModelWorker: vi.fn(),
  expandHomePath: vi.fn((value: string) => value),
  hasActiveLocalModelDownload: vi.fn(() => false),
  localModelCacheDir: vi.fn(() => ''),
}))

import { embedTexts } from '../src/knowledge/embed.js'

const embedTextsMock = vi.mocked(embedTexts)
const normalEmbedding = embedTextsMock.getMockImplementation()!

const DEFAULT_CONFIG: Config = {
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

function fakeWebServer() {
  return {
    routes: [] as unknown[],
    register(route: unknown) {
      this.routes.push(route)
      return () => {}
    },
  }
}

async function mountService(): Promise<KnowledgeServiceType> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, localModelCacheDir: await cpuCache('test/model') })
  return ctx.get('knowledge') as unknown as KnowledgeServiceType
}

/** Durable-domain stand-in shared across two service mounts (restart test). */
function persistentDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = {
    bases: new FakeTable<string, unknown>(),
    documents: new FakeTable<string, unknown>(),
  }
  let globalValue: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: {
      get: () => globalValue,
      set: async (value: unknown) => { globalValue = value },
    },
    table: (name: string) => tables[name as keyof typeof tables] as unknown,
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

async function mountPersistent(domain: Domain<typeof knowledgeDomainSpec>, chunkStorePath: string): Promise<{
  service: KnowledgeServiceType
  dispose: () => Promise<void>
}> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  ctx.provide('storageDomain', { open: async () => domain })
  const fiber = await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, chunkStorePath })
  const service = ctx.get('knowledge') as unknown as KnowledgeServiceType
  await service.whenReady()
  return { service, dispose: () => fiber.dispose() }
}

function fileItem(fileName: string, content: string): AddFilesItem {
  return { fileName, contentBase64: Buffer.from(content).toString('base64') }
}

const servers: Server[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  if (embedTextsMock.getMockImplementation() !== normalEmbedding) embedTextsMock.mockImplementation(normalEmbedding)
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve, reject) => {
    server.close(error => { error ? reject(error) : resolve() })
    server.closeAllConnections()
  })))
})

describe('auto-base first drop', () => {
  it('rejects an empty file before creating a default base or importing siblings', async () => {
    const service = await mountService()
    await expect(service.addFilesToDefault({ files: [fileItem('valid.txt', 'first'), fileItem('empty.txt', '')] }))
      .rejects.toThrow('nonempty file')
    expect(service.listBases()).toHaveLength(0)
  })

  it('creates a base named from the file, persists it as default, and imports into it', async () => {
    const service = await mountService()
    const before = service.listBases()
    expect(before).toHaveLength(0)

    const result = await service.addFilesToDefault({
      files: [fileItem('first-note.md', '# First note\n\nDrop one file and it just works.')],
    })
    expect(result.status).toBe('added')
    expect(result.baseCreated).toBe(true)
    expect(result.baseName).toBe('first-note')

    const bases = service.listBases()
    expect(bases).toHaveLength(1)
    expect(bases[0]).toMatchObject({ id: result.baseId, name: 'first-note', isDefault: true })
    expect(service.getDefaultBaseId()).toBe(result.baseId)

    await service.waitForIdle()
    const documents = service.listDocuments(result.baseId)
    expect(documents).toHaveLength(1)
    expect(documents[0]).toMatchObject({
      fileName: 'first-note.md',
      sourceType: 'file',
      chunkCount: 1,
    })
    // Lexical-only defaults (no embedding provider) stay non-failed; the
    // vector-readiness contract is covered in the embeddings suite below.
    expect(documents[0]?.status).not.toBe('failed')
    expect(service.listChunks(documents[0]!.id).length).toBeGreaterThan(0)
  })

  it('reuses the same default base for every later base-less drop', async () => {
    const service = await mountService()
    const first = await service.addFilesToDefault({ files: [fileItem('one.md', 'alpha content')] })
    await service.waitForIdle()

    const second = await service.addFilesToDefault({ files: [fileItem('two.md', 'beta content')] })
    expect(second.status).toBe('added')
    expect(second.baseCreated).toBe(false)
    expect(second.baseId).toBe(first.baseId)
    await service.waitForIdle()

    expect(service.listBases()).toHaveLength(1)
    expect(service.listDocuments(first.baseId).map(doc => doc.fileName).sort()).toEqual(['one.md', 'two.md'])
  })

  it('serializes two simultaneous first drops into one auto-created base', async () => {
    const service = await mountService()
    const [left, right] = await Promise.all([
      service.addFilesToDefault({ files: [fileItem('left.md', 'left content')] }),
      service.addFilesToDefault({ files: [fileItem('right.md', 'right content')] }),
    ])
    expect(right.baseId).toBe(left.baseId)
    expect(service.listBases()).toHaveLength(1)
    await service.waitForIdle()
    expect(service.listDocuments(left.baseId)).toHaveLength(2)
  })
})

describe('idempotent re-drop', () => {
  it('does not duplicate a document or its chunks when the same bytes are dropped again', async () => {
    const service = await mountService()
    const content = '# Stable note\n\nIdentical bytes must be a no-op.'
    const first = await service.addFilesToDefault({ files: [fileItem('stable.md', content)] })
    await service.waitForIdle()
    expect(first.status).toBe('added')
    if (first.status !== 'added') throw new Error('expected added')
    const docId = first.accepted[0]!.id
    const chunksBefore = service.listChunks(docId).length
    expect(chunksBefore).toBeGreaterThan(0)

    const again = await service.addFilesToDefault({ files: [fileItem('stable.md', content)], conflict: 'rename' })
    expect(again.status).toBe('added')
    if (again.status !== 'added') throw new Error('expected added')
    expect(again.accepted).toHaveLength(1)
    expect(again.accepted[0]).toMatchObject({ id: docId, skipped: true })
    await service.waitForIdle()

    const documents = service.listDocuments(first.baseId)
    expect(documents).toHaveLength(1)
    expect(service.listChunks(docId)).toHaveLength(chunksBefore)
    // The index still answers the original content once.
    const { hits } = await service.search({ baseId: first.baseId, query: 'Stable note', mode: 'lexical' })
    expect(new Set(hits.map(hit => hit.docId))).toEqual(new Set([docId]))
  })

  it('detects an in-flight duplicate before the first parse finishes', async () => {
    const service = await mountService()
    const content = 'in-flight duplicate bytes'
    const first = await service.addFilesToDefault({ files: [fileItem('flight.md', content)] })
    // No waitForIdle: the placeholder (with sourceHash) already exists.
    const again = await service.addFilesToDefault({ files: [fileItem('flight.md', content)] })
    await service.waitForIdle()
    expect(first.status).toBe('added')
    expect(again.status).toBe('added')
    if (first.status !== 'added' || again.status !== 'added') throw new Error('expected added')
    expect(again.accepted[0]).toMatchObject({ id: first.accepted[0]!.id, skipped: true })
    expect(service.listDocuments(first.baseId)).toHaveLength(1)
  })
})

describe('import failure handling', () => {
  it('retries transient parse/OCR failures twice before succeeding', async () => {
    const service = await mountService()
    const queue = (service as unknown as {
      processingQueue: { run<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> }
    }).processingQueue
    const originalRun = queue.run.bind(queue)
    const transient = (): Error => Object.assign(new Error('OCR worker restarted'), { code: 'ocr_process_crash' })
    const spy = vi.spyOn(queue, 'run')
      .mockRejectedValueOnce(transient())
      .mockRejectedValueOnce(transient())
      .mockImplementation(originalRun)
    onTestFinished(() => spy.mockRestore())

    const result = await service.addFilesToDefault({ files: [fileItem('retry.md', 'retry this parse')] })
    await service.waitForIdle()
    // Initial attempt + two bounded retries.
    expect(spy).toHaveBeenCalledTimes(3)
    const document = service.listDocuments(result.baseId)[0]
    expect(document?.status).not.toBe('failed')
    expect(document?.embeddingError).toBeUndefined()
    expect(service.listChunks(document!.id).length).toBeGreaterThan(0)
  })

  it('marks a persistently failing parse as failed, visibly and without chunks', async () => {
    const service = await mountService()
    const queue = (service as unknown as {
      processingQueue: { run<T>(task: () => Promise<T>, signal: AbortSignal): Promise<T> }
    }).processingQueue
    const spy = vi.spyOn(queue, 'run')
      .mockRejectedValue(Object.assign(new Error('the processor cannot read this file'), { code: 'processing_failed' }))
    onTestFinished(() => spy.mockRestore())

    const result = await service.addFilesToDefault({ files: [fileItem('broken.md', 'not really parsable here')] })
    await service.waitForIdle()
    expect(spy).toHaveBeenCalledTimes(3)

    const document = service.listDocuments(result.baseId)[0]
    expect(document).toMatchObject({
      fileName: 'broken.md',
      status: 'failed',
      errorCode: 'parse_failed',
      chunkCount: 0,
      embedded: false,
    })
    expect(document?.embeddingError).toContain('document processor failed')
    expect(service.listChunks(document!.id)).toEqual([])
  })
})

describe('ready only after embeddings commit', () => {
  it('reports completed only when every chunk carries a vector', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'vectors',
      config: { embeddingProvider: 'local', embeddingModel: 'test/model' },
    })
    const content = Array.from({ length: 8 }, (_, index) => `Paragraph ${index} with semantic evidence.`).join('\n\n')
    const doc = await service.addFileDocument({ baseId: base.id, fileName: 'vectors.md', contentBase64: Buffer.from(content).toString('base64') })
    await service.waitForIdle()

    const summary = service.listDocuments(base.id).find(item => item.id === doc.id)!
    expect(summary).toMatchObject({ status: 'completed', embedded: true })
    const chunks = service.listChunks(doc.id)
    expect(chunks.length).toBeGreaterThan(0)
    expect(chunks.every(chunk => chunk.embedding !== undefined && /^local:test\/model@[a-f0-9]{64}$/.test(chunk.embeddingModel ?? ''))).toBe(true)
  })

  it('never reports a local model failure as ready; the document stays failed without vectors', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'local-failure',
      config: { embeddingProvider: 'local', embeddingModel: 'test/model' },
    })
    embedTextsMock.mockImplementation(async () => { throw new Error('out of memory') })
    onTestFinished(() => { embedTextsMock.mockImplementation(normalEmbedding) })

    const doc = await service.addFileDocument({ baseId: base.id, fileName: 'local.md', contentBase64: Buffer.from('local embedding failure body').toString('base64') })
    await service.waitForIdle()

    const failed = service.listDocuments(base.id).find(item => item.id === doc.id)!
    expect(failed).toMatchObject({ status: 'failed', embedded: false })
    expect(failed.embeddingError).toBeTruthy()
    // The published chunk set is complete but vector-less; the row must never
    // read as completed/ready (the failure is explicit in status + error).
    const failedChunks = service.listChunks(doc.id)
    expect(failedChunks.length).toBeGreaterThan(0)
    expect(failedChunks.every(chunk => chunk.embedding === undefined)).toBe(true)

    // The persisted raw text remains the rebuild source; a working model then
    // completes the same document instead of leaving a partial generation.
    embedTextsMock.mockImplementation(normalEmbedding)
    const retried = await service.reindexDocument(doc.id)
    expect(retried.chunkCount).toBeGreaterThan(0)
    expect(service.listDocuments(base.id).find(item => item.id === doc.id)).toMatchObject({
      status: 'completed',
      embedded: true,
    })
  })
})

describe('default base management', () => {
  it('recognizes a blank local model and the explicit local default as the same encoder', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'default local', config: { embeddingProvider: 'local', embeddingModel: '' } })
    await service.createDirectory(base.id, 'existing')
    await service.renameBase(base.id, { config: { embeddingModel: 'onnx-community/Qwen3-Embedding-0.6B-ONNX ' } })
    await service.renameBase(base.id, { config: { embeddingModel: '' } })
  })

  it('reserves the default for local uploads even when the first base is a connected drive', async () => {
    const service = await mountService()
    const config = { sharepoint: { target: 'drive', driveId: 'drive' } }
    const drive = await service.createBase({ name: 'Drive', config })
    expect(service.getDefaultBaseId()).toBeUndefined()
    const local = await service.createBase({ name: 'Local' })
    await expect(service.setDefaultBase(drive.id)).rejects.toThrow(/connected drive/)
    expect(service.getDefaultBaseId()).toBe(local.id)
    const imported = await service.addFilesToDefault({ files: [fileItem('policy.md', 'policy')] })
    expect(imported.baseId).toBe(local.id)
    await service.waitForIdle()
    const next = await service.createBase({ name: 'Next' })
    await service.setDefaultBase(next.id)
    await service.renameBase(next.id, { config })
    expect(service.getDefaultBaseId()).toBeUndefined()
    expect((await service.ensureDefaultBase()).created).toBe(true)
  })

  it('preserves a cleared default across restart with one remaining local base', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-cleared-base-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
    const domain = persistentDomain()
    const path = join(dir, 'chunks.sqlite')
    const first = await mountPersistent(domain, path)
    const local = await first.service.createBase({ name: 'local' })
    await first.service.setDefaultBase(undefined)
    await first.dispose()
    const second = await mountPersistent(domain, path)
    onTestFinished(() => second.dispose())
    expect(second.service.getDefaultBaseId()).toBeUndefined()
    expect((await second.service.ensureDefaultBase()).base.id).not.toBe(local.id)
  })

  it('persists the default across a service restart', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-auto-base-'))
    onTestFinished(async () => { await rm(dir, { recursive: true, force: true }) })
    const domain = persistentDomain()
    const chunkStorePath = join(dir, 'chunks.sqlite')
    const first = await mountPersistent(domain, chunkStorePath)
    const imported = await first.service.addFilesToDefault({ files: [fileItem('persist.md', 'persist this drop')] })
    await first.service.waitForIdle()
    const baseId = imported.baseId
    await first.dispose()

    const second = await mountPersistent(domain, chunkStorePath)
    onTestFinished(async () => { await second.dispose() })
    expect(second.service.getDefaultBaseId()).toBe(baseId)
    expect(second.service.listBases().find(base => base.id === baseId)?.isDefault).toBe(true)

    const later = await second.service.addFilesToDefault({ files: [fileItem('after-restart.md', 'second drop')] })
    expect(later.baseCreated).toBe(false)
    expect(later.baseId).toBe(baseId)
    await second.service.waitForIdle()
    expect(second.service.listDocuments(baseId).map(doc => doc.fileName).sort()).toEqual(['after-restart.md', 'persist.md'])
  })

  it('keeps an explicit base selection authoritative over the default', async () => {
    const service = await mountService()
    const preferred = await service.createBase({ name: 'Preferred' })
    const explicit = await service.createBase({ name: 'Explicit' })
    await service.setDefaultBase(preferred.id)

    const result = await service.addFilesToDefault({
      baseId: explicit.id,
      files: [fileItem('explicit.md', 'explicit target content')],
    })
    expect(result).toMatchObject({ baseId: explicit.id, baseCreated: false })
    await service.waitForIdle()
    expect(service.listDocuments(explicit.id)).toHaveLength(1)
    expect(service.listDocuments(preferred.id)).toHaveLength(0)
    expect(service.getDefaultBaseId()).toBe(preferred.id)
  })

  it('lets the user change or clear the default and heals a deleted default', async () => {
    const service = await mountService()
    const first = await service.createBase({ name: 'First' })
    const second = await service.createBase({ name: 'Second' })
    // The first created base becomes the drop target until changed explicitly.
    expect(service.getDefaultBaseId()).toBe(first.id)
    await service.setDefaultBase(second.id)
    expect(service.getDefaultBaseId()).toBe(second.id)
    expect(service.listBases().find(base => base.id === second.id)?.isDefault).toBe(true)
    expect(service.listBases().find(base => base.id === first.id)?.isDefault).toBeUndefined()

    await service.deleteBase(second.id)
    expect(service.getDefaultBaseId()).toBeUndefined()
    const dropped = await service.addFilesToDefault({ files: [fileItem('after-delete.md', 'fresh default')] })
    expect(dropped.baseCreated).toBe(true)
    expect(dropped.baseId).not.toBe(first.id)
    expect(service.getDefaultBaseId()).toBe(dropped.baseId)
  })

  it('serves auto-base import and default-base routes over HTTP', async () => {
    const service = await mountService()
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing server address')
    const origin = `http://127.0.0.1:${address.port}`
    const headers = { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }

    const invalid = await fetch(`${origin}/knowledge/import`, {
      method: 'POST', headers, body: JSON.stringify({ files: [fileItem('good.md', 'valid'), fileItem('bad.xyz', 'invalid')] }),
    })
    expect(invalid.status).toBe(400)
    expect(service.listBases()).toEqual([])
    expect(service.getDefaultBaseId()).toBeUndefined()

    const imported = await fetch(`${origin}/knowledge/import`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ files: [fileItem('http-drop.md', 'HTTP auto-base import')] }),
    })
    expect(imported.status).toBe(200)
    const importedBody = await imported.json() as { ok: boolean; value: { status: string; baseId: string; baseCreated: boolean } }
    expect(importedBody).toMatchObject({ ok: true, value: { status: 'added', baseCreated: true } })
    const baseId = importedBody.value.baseId
    await service.waitForIdle()

    const defaultResponse = await fetch(`${origin}/knowledge/default-base`)
    expect(await defaultResponse.json()).toMatchObject({ ok: true, value: { baseId, base: { isDefault: true } } })

    const other = await service.createBase({ name: 'Other' })
    const changed = await fetch(`${origin}/knowledge/default-base`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ baseId: other.id }),
    })
    expect(await changed.json()).toMatchObject({ ok: true, value: { baseId: other.id, base: { isDefault: true } } })

    const cleared = await fetch(`${origin}/knowledge/default-base`, {
      method: 'PUT',
      headers,
      body: JSON.stringify({ baseId: null }),
    })
    expect(await cleared.json()).toMatchObject({ ok: true, value: { baseId: null, base: null } })
    expect(service.getDefaultBaseId()).toBeUndefined()
  })
})
