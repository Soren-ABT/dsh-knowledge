import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { hashEmbeddingText } from '../src/knowledge/chunkdb.js'
import { Config } from '../src/knowledge/config.js'
import type { KnowledgeService as KnowledgeServiceType } from '../src/knowledge/index.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { EmbeddingProvider } from '../src/knowledge/types.js'
import type { ProcessFileInput, ProcessedFile } from '../src/knowledge/document-processing.js'

const processorGate = vi.hoisted(() => ({
  actual: null as null | ((input: ProcessFileInput) => Promise<ProcessedFile>),
  handle: null as null | ((input: ProcessFileInput) => Promise<ProcessedFile>),
}))

vi.mock('../src/knowledge/document-processing.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/knowledge/document-processing.js')>()
  processorGate.actual = actual.processDocumentFile
  return {
    ...actual,
    processDocumentFile: (input: ProcessFileInput) =>
      processorGate.handle === null ? actual.processDocumentFile(input) : processorGate.handle(input),
  }
})

vi.mock('../src/knowledge/embed.js', () => ({
  DEFAULT_LOCAL_MODEL: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
  embedTexts: vi.fn(async (_provider: EmbeddingProvider, _baseUrl: string, _model: string, _apiKey: string, texts: readonly string[]) =>
    texts.map(text => {
      const hex = hashEmbeddingText(text)
      const parts = [0, 1, 2, 3].map(i => (parseInt(hex.slice(i * 2, i * 2 + 2), 16) ?? 0) / 255 + 0.1)
      const norm = Math.sqrt(parts.reduce((sum, v) => sum + v * v, 0))
      return parts.map(v => v / norm)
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
  applyGlobalProxy: vi.fn(),
}))

import { embedTexts } from '../src/knowledge/embed.js'

const embedTextsMock = vi.mocked(embedTexts)
const normalEmbedding = embedTextsMock.getMockImplementation()!

function fakeWebServer() {
  return { register: () => () => {} }
}

async function mountService(): Promise<KnowledgeServiceType> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(KnowledgeService, Config({} as Config))
  return ctx.get('knowledge') as unknown as KnowledgeServiceType
}

function gatedEmbedding() {
  let started!: () => void
  let release!: () => void
  const embeddingStarted = new Promise<void>(resolve => { started = resolve })
  const gate = new Promise<void>(resolve => { release = resolve })
  embedTextsMock.mockImplementation(async (provider, baseUrl, model, apiKey, texts, signal) => {
    started()
    await new Promise<void>((resolve, reject) => {
      const onAbort = (): void => {
        clearTimeout(timer)
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted', 'AbortError'))
      }
      // Fail loudly instead of hanging forever if a regression stops
      // propagating the cancellation signal.
      const timer = setTimeout(() => reject(new Error('embedding was not cancelled in time')), 10_000)
      if (signal?.aborted === true) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      void gate.then(() => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve()
      })
    })
    return normalEmbedding(provider, baseUrl, model, apiKey, texts, signal)
  })
  onTestFinished(() => { embedTextsMock.mockImplementation(normalEmbedding) })
  return { embeddingStarted, release }
}

async function mountEmbeddingBase(name: string): Promise<{ service: KnowledgeServiceType; baseId: string }> {
  const service = await mountService()
  const base = await service.createBase({
    name,
    config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'test-cancel', embeddingApiKey: 'k' },
  })
  return { service, baseId: base.id }
}

/** Hold real document extraction for the named files until released or aborted. */
function gateProcessing(fileNames: readonly string[]) {
  const gates = new Map(fileNames.map(name => {
    let started!: () => void
    let release!: () => void
    const startedPromise = new Promise<void>(resolve => { started = resolve })
    const releasePromise = new Promise<void>(resolve => { release = resolve })
    return [name, { started, release, startedPromise, releasePromise }] as const
  }))
  processorGate.handle = async input => {
    const gate = gates.get(input.fileName)
    if (gate === undefined) return processorGate.actual!(input)
    gate.started()
    await new Promise<void>((resolve, reject) => {
      const signal = input.signal
      const onAbort = (): void => {
        reject(signal?.reason instanceof Error ? signal.reason : new DOMException('The operation was aborted', 'AbortError'))
      }
      if (signal?.aborted === true) {
        onAbort()
        return
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      void gate.releasePromise.then(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      })
    })
    return processorGate.actual!(input)
  }
  onTestFinished(() => { processorGate.handle = null })
  return {
    started: (name: string): Promise<void> => gates.get(name)!.startedPromise,
    release: (name: string): void => gates.get(name)!.release(),
  }
}

describe('indexing activity and base-wide cancellation', () => {
  it('records per-file duration and actions for a completed rescan', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-indexing-activity-'))
    onTestFinished(() => rm(path, { recursive: true, force: true }))
    await writeFile(join(path, 'note.md'), 'Research evidence with a formula: $E=mc^2$.')
    const { service, baseId } = await mountEmbeddingBase('activity')
    const imported = await service.importDirectoryTree(baseId, path)
    expect(imported.sync).toMatchObject({ status: 'synced', created: 2, failed: 0 })
    expect(imported.sync.items.find(item => item.relativePath === 'note.md')).toMatchObject({ action: 'created' })

    const created = service.indexingActivity(baseId)
    expect(created.some(event => event.kind === 'scan' && event.status === 'completed')).toBe(true)
    expect(created.find(event => event.kind === 'file')).toMatchObject({
      title: 'note.md', status: 'completed', action: 'created',
    })
    const timed = created.find(event => event.kind === 'file')!
    expect(timed.startedAt).toBeGreaterThan(0)
    expect(timed.finishedAt).toBeGreaterThanOrEqual(timed.startedAt)
    expect(timed.durationMs).toBeGreaterThanOrEqual(0)

    await writeFile(join(path, 'note.md'), 'Updated research evidence with another formula: $E=mc^2$.')
    const rescanned = await service.reindexDocument(imported.sourceId)
    expect(rescanned.sync).toMatchObject({ status: 'synced', updated: 1, failed: 0 })
    const events = service.indexingActivity(baseId)
    expect(events.filter(event => event.kind === 'file' && event.action === 'updated')).toMatchObject([
      { title: 'note.md', status: 'completed' },
    ])
  })

  it('aborts the current embedding, records a cancelled scan, stops before the next file, and allows a retry', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-indexing-cancel-'))
    onTestFinished(() => rm(path, { recursive: true, force: true }))
    const { service, baseId } = await mountEmbeddingBase('cancel')
    // Import an empty tracked directory first, so the later rescan ingests the
    // files we add and the embedding request can be held mid-file.
    const root = await service.importDirectoryTree(baseId, path)

    await writeFile(join(path, 'a.md'), 'First note with research evidence and enough text to embed.')
    await writeFile(join(path, 'b.md'), 'Second note that must never be embedded after a stop.')
    embedTextsMock.mockClear()
    const { embeddingStarted } = gatedEmbedding()

    const scan = service.reindexDocument(root.sourceId)
    await embeddingStarted
    const liveStatus = service.indexingStatus()
    expect(liveStatus.some(entry => entry.baseId === baseId && entry.status === 'running' && entry.phase === 'embedding')).toBe(true)
    const liveFeed = service.indexingActivity(baseId)
    expect(liveFeed.some(event => event.kind === 'file' && event.status === 'running' && event.phase === 'embedding')).toBe(true)

    const cancelled = service.cancelBaseIndexing(baseId)
    expect(cancelled.cancelled).toBe(true)
    expect(cancelled.active).toBeGreaterThan(0)
    await expect(scan).rejects.toMatchObject({ name: 'AbortError' })

    await vi.waitFor(() => {
      expect(service.getDocument(root.sourceId).lastDirectorySync?.status).toBe('cancelled')
      expect(service.getDirectoryRescan(root.sourceId).active).toBeUndefined()
      expect(service.indexingStatus().filter(entry => entry.baseId === baseId)).toEqual([])
    })
    const feed = service.indexingActivity(baseId)
    expect(feed.some(event => event.kind === 'scan' && event.status === 'cancelled')).toBe(true)
    expect(feed.some(event => event.kind === 'file' && event.status === 'cancelled')).toBe(true)
    expect(feed.some(event => event.kind === 'file' && event.title === 'b.md')).toBe(false)
    expect(embedTextsMock).toHaveBeenCalledTimes(1)
    expect(service.listDocuments(baseId).filter(doc => doc.sourceType === 'file')).toEqual([])

    // A stop request must not poison the base: a later rescan indexes both files.
    embedTextsMock.mockImplementation(normalEmbedding)
    const retried = await service.reindexDocument(root.sourceId)
    expect(retried.sync).toMatchObject({ status: 'synced', created: 2, failed: 0 })
    expect(service.listDocuments(baseId).filter(doc => doc.sourceType === 'file' && doc.embedded)).toHaveLength(2)
  })

  it('marks only live indexing entries as running, keeps a completed linger, and clears linger on Stop', async () => {
    const path = await mkdtemp(join(tmpdir(), 'kb-indexing-linger-'))
    onTestFinished(() => rm(path, { recursive: true, force: true }))
    await writeFile(join(path, 'note.md'), 'Original research evidence with $E=mc^2$.')
    const { service, baseId } = await mountEmbeddingBase('linger')
    const imported = await service.importDirectoryTree(baseId, path)
    const noteId = service.listDocuments(baseId).find(doc => doc.fileName === 'note.md')!.id

    const { embeddingStarted, release } = gatedEmbedding()
    await writeFile(join(path, 'note.md'), 'Changed research evidence with a different formula: $E=mc^2$.')
    const scan = service.reindexDocument(imported.sourceId)
    await embeddingStarted
    expect(service.indexingStatus().filter(entry => entry.docId === noteId)).toMatchObject([
      { baseId, docId: noteId, phase: 'embedding', status: 'running' },
    ])
    release()
    await scan

    const settled = service.indexingStatus().filter(entry => entry.docId === noteId)
    expect(settled).toHaveLength(1)
    expect(settled[0]).toMatchObject({ baseId, docId: noteId, phase: 'embedding', progress: 100 })
    expect(settled[0]?.status).toBeUndefined()

    // A Stop with no live work still clears the base's completed linger so the
    // UI spinner does not persist for the full 60s TTL.
    const stopped = service.cancelBaseIndexing(baseId)
    expect(stopped).toEqual({ cancelled: false, active: 0 })
    expect(service.indexingStatus().filter(entry => entry.baseId === baseId)).toEqual([])
  })

  it('cancels a queued upload mid-extraction without marking it parse_failed', async () => {
    const { service, baseId } = await mountEmbeddingBase('cancel-upload')
    const gate = gateProcessing(['note.md'])
    const uploaded = await service.addFileDocument({
      baseId,
      fileName: 'note.md',
      contentBase64: Buffer.from('Research evidence cancelled while extraction is in flight.').toString('base64'),
    })
    await gate.started('note.md')
    expect(service.cancelBaseIndexing(baseId).cancelled).toBe(true)
    await vi.waitFor(() => {
      expect(service.indexingStatus().filter(entry => entry.baseId === baseId)).toEqual([])
    })

    const stored = service.getDocument(uploaded.id)
    expect(stored).toBeDefined()
    expect(stored?.errorCode).toBeUndefined()
    expect(stored?.embeddingError).toBeUndefined()
    expect(service.listDocuments(baseId).some(doc => doc.errorCode === 'parse_failed')).toBe(false)
    expect(service.indexingStatus().some(entry => entry.status === 'failed')).toBe(false)
  })

  it('still marks a genuine processor failure as parse_failed', async () => {
    const { service, baseId } = await mountEmbeddingBase('parse-failed')
    processorGate.handle = async () => {
      throw Object.assign(new Error('broken source'), { code: 'parse_failed' })
    }
    onTestFinished(() => { processorGate.handle = null })
    const uploaded = await service.addFileDocument({
      baseId,
      fileName: 'broken.md',
      contentBase64: Buffer.from('Content whose processor throws.').toString('base64'),
    })
    await vi.waitFor(() => {
      expect(service.getDocument(uploaded.id)?.errorCode).toBe('parse_failed')
      expect(service.indexingStatus().find(entry => entry.docId === uploaded.id)).toMatchObject({
        status: 'failed',
        error: { code: 'parse_failed' },
      })
    })
  })

  it('cancelling base A leaves a queued upload in base B finishing normally', async () => {
    const service = await mountService()
    const config = { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'test-cancel', embeddingApiKey: 'k' }
    const baseA = await service.createBase({ name: 'a', config })
    const baseB = await service.createBase({ name: 'b', config })
    const gate = gateProcessing(['a.md', 'b.md'])
    const docA = await service.addFileDocument({
      baseId: baseA.id, fileName: 'a.md',
      contentBase64: Buffer.from('Base A document cancelled while parsing.').toString('base64'),
    })
    const docB = await service.addFileDocument({
      baseId: baseB.id, fileName: 'b.md',
      contentBase64: Buffer.from('Base B document that must keep parsing.').toString('base64'),
    })
    await Promise.all([gate.started('a.md'), gate.started('b.md')])
    expect(service.cancelBaseIndexing(baseA.id).cancelled).toBe(true)
    gate.release('b.md')
    await vi.waitFor(() => {
      expect(service.getDocument(docB.id)?.chunkCount).toBeGreaterThan(0)
      expect(service.indexingStatus().filter(entry => entry.baseId === baseB.id && entry.status === 'failed')).toEqual([])
    })
    expect(service.getDocument(docB.id)?.errorCode).toBeUndefined()
    expect(service.getDocument(docA.id)?.errorCode).toBeUndefined()
    expect(service.indexingStatus().filter(entry => entry.baseId === baseA.id)).toEqual([])
  })
})
