import { isolatedHome } from './helpers/isolated-home.js'
import { latch } from './helpers/latch.js'
import { cpuCache } from './helpers/cpu-cache.js'
/**
 * Global processing pause/resume.
 *
 * The service-level tests prove the admission gate, suspension of running
 * jobs, worker disposal and resume. The HTTP tests cover the settings
 * permission, the trusted-panel header on mutations, and the 409 shape an
 * import/upload receives while paused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { documentRevision } from '../src/knowledge/publication.js'
import { processingBudget } from '../src/knowledge/processor-transport.js'
import { MultiLaneEmbedder, resolveEmbeddingCpuTopology } from '../src/knowledge/multilane-embed.js'
import { ProcessingGate } from '../src/knowledge/processing-gate.js'
import { KnowledgeService, ProcessingPausedError } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import type { Config } from '../src/knowledge/config.js'

vi.mock('node:child_process', async original => {
  const module = await original<typeof import('node:child_process')>()
  return { ...module, fork: vi.fn(module.fork) }
})

beforeEach(isolatedHome)

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  while (cleanups.length > 0) await cleanups.pop()!()
})

function config(patch: Partial<Config> = {}): Config {
  return {
    embeddingProvider: 'none',
    embeddingModel: '',
    embeddingBaseUrl: '',
    embeddingApiKey: '',
    rerankModel: '',
    chunkStorePath: '',
    topK: 6,
    searchMode: 'auto',
    ...patch,
  } as unknown as Config
}

it('reports only the base currently recovering and clears the indicator after a failed restart', async () => {
  const service = await mountService({ resumeInterruptedOnStartup: true })
  const base = await service.createBase({ name: 'Recovering' })
  const other = await service.createBase({ name: 'Other' })
  const doc = await service.addTextDocument({ baseId: base.id, title: 'Saved', content: 'test document' })
  const internal = service as unknown as {
    recoverStartupDocuments(ids: string[]): Promise<void>
    resumeInterruptedDocuments(ids: string[], concurrency: number): Promise<void>
  }
  const started = latch(), release = latch()
  const resume = vi.spyOn(internal, 'resumeInterruptedDocuments').mockImplementation(async () => {
    started.resolve()
    await release.promise
    throw new Error('fixture stopped')
  })
  const recovery = internal.recoverStartupDocuments([doc.id])
  try {
    await started.promise
    expect(await service.pipelineSnapshot(base.id)).toMatchObject({ recoveringDocuments: true, import: null })
    expect(await service.pipelineSnapshot(other.id)).not.toHaveProperty('recoveringDocuments')
  } finally {
    release.resolve()
    await expect(recovery).rejects.toThrow('fixture stopped')
    resume.mockRestore()
  }
  expect(await service.pipelineSnapshot(base.id)).not.toHaveProperty('recoveringDocuments')
})

it('drains grouped publications when a combined encoder and group edit precedes pause', async () => {
  const service = await mountService()
  const base = await service.createBase({ name: 'settings' })
  const internal = service as unknown as {
    withGroupWrite(task: () => Promise<void>): Promise<void>
    trackPublication(task: () => Promise<void>): Promise<void>
  }
  const blocked = latch()
  const waiting = latch()
  const first = internal.withGroupWrite(() => blocked.promise)
  const edit = service.renameBase(base.id, { group: 'new', config: { embeddingBatchSize: 8 } })
  const publication = internal.trackPublication(() => {
    waiting.resolve()
    return internal.withGroupWrite(async () => {})
  })
  await waiting.promise
  const pause = service.pauseAllProcessing()
  await Promise.resolve()
  blocked.resolve()
  await Promise.all([first, edit, publication, pause])
  expect(service.processingStatus().paused).toBe(true)
  expect(service.listBases().find(row => row.id === base.id)?.group).toBe('new')
  await service.resumeAllProcessing()
})

it('waits for an admitted SQLite maintenance pass before reporting paused', async () => {
  const service = await mountService()
  const { promise, resolve } = latch()
  const store = (service as unknown as { store: { drainCheckpoint?: () => Promise<void> } }).store
  const draining = latch()
  store.drainCheckpoint = async () => { draining.resolve(); await promise }
  let paused = false
  const result = service.pauseAllProcessing().then(() => { paused = true })
  try {
    await draining.promise
    expect(paused).toBe(false)
  } finally { resolve(); await result }
  expect(paused).toBe(true)
})

function fakeWebServer() {
  return { host: '127.0.0.1', register() { return () => undefined } }
}

async function mountService(patch: Partial<Config> = {}): Promise<KnowledgeService> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(KnowledgeService, config({ localModelCacheDir: await cpuCache('fixture'), ...patch }))
  const service = ctx.get('knowledge') as unknown as KnowledgeService
  await service.whenReady()
  return service
}

async function startServer(service: KnowledgeService): Promise<string> {
  const route = knowledgeRoute(service)
  if (route.kind !== 'prefix') throw new Error('expected prefix route')
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing address')
  cleanups.push(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
  })
  return `http://127.0.0.1:${address.port}/knowledge`
}

interface Envelope<T> { ok: boolean; value?: T; error?: { code: string; message: string } }

async function call(
  root: string,
  method: string,
  path: string,
  options: { body?: unknown; cookie?: string; panel?: boolean } = {},
): Promise<{ status: number; body: Envelope<unknown>; headers: Headers }> {
  const response = await fetch(`${root}${path}`, {
    method,
    headers: {
      ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(method !== 'GET' && options.panel !== false ? { 'x-dsh-knowledge-management': '1' } : {}),
      ...(options.cookie !== undefined ? { cookie: options.cookie } : {}),
    },
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  })
  let body: Envelope<unknown>
  try { body = await response.json() as Envelope<unknown> }
  catch { body = { ok: false, error: { code: 'non_json', message: 'non-JSON' } } }
  return { status: response.status, body, headers: response.headers }
}

function cookieOf(headers: Headers): string {
  const set = headers.getSetCookie()[0]
  if (set === undefined) throw new Error('missing Set-Cookie')
  return set.split(';')[0]!
}

async function makeFiles(count: number): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-pause-import-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  for (let index = 0; index < count; index++) {
    await writeFile(join(dir, `document-${index}.md`), `# document ${index}\n\n${'pause cancellation body '.repeat(60)}`)
  }
  return dir
}

async function waitForJob(service: KnowledgeService, jobId: string, timeoutMs = 10_000): Promise<ReturnType<KnowledgeService['importJobs']>[number] | undefined> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const job = service.importJobs().find(entry => entry.jobId === jobId)
    if (job?.done === true) return job
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  return service.importJobs().find(entry => entry.jobId === jobId)
}

describe('processing pause (service)', () => {
  it('excludes time spent parked from the processing timeout and releases cancelled waiters', async () => {
    vi.useFakeTimers()
    const shutdown = new AbortController()
    const gate = new ProcessingGate(shutdown.signal, new Set())
    const budget = processingBudget(1000, undefined, gate)
    try {
      vi.advanceTimersByTime(700)
      gate.pause()
      vi.advanceTimersByTime(60_000)
      expect(budget.signal.aborted).toBe(false)
      const owner = new AbortController()
      const parked = gate.wait('b', owner.signal)
      owner.abort()
      await expect(parked).rejects.toMatchObject({ name: 'AbortError' })
      gate.resume()
      vi.advanceTimersByTime(299)
      expect(budget.signal.aborted).toBe(false)
      vi.advanceTimersByTime(1)
      expect(budget.signal.aborted).toBe(true)
    } finally { budget.dispose(); vi.useRealTimers() }
  })

  it('reports the same rank across bases in the job list and pipeline', async () => {
    const service = await mountService()
    const a = await service.createBase({ name: 'earlier' })
    const b = await service.createBase({ name: 'later' })
    const { jobs } = service as unknown as { jobs: Map<string, object> }
    const job = { kind: 'directory', done: false, cancelled: false, errors: [], skipped: 0, imported: 0, total: 2, current: '' }
    jobs.set('first', { ...job, baseId: a.id, startedAt: 1 })
    jobs.set('second', { ...job, baseId: b.id, startedAt: 2 })
    try {
      expect(service.importJobs().map(entry => entry.queuePosition)).toEqual([1, 2])
      expect(await service.pipelineSnapshot(b.id)).toMatchObject({ import: { jobId: 'second', queuePosition: 2 } })
      jobs.delete('first')
      expect(await service.pipelineSnapshot(b.id)).toMatchObject({ import: { queuePosition: 1 } })
    } finally { jobs.clear() }
  })

  it('drains an admitted browser folder write before reporting a released pause', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'upload' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const original = store.putDocument.bind(store)
    const queued = latch(), release = latch()
    vi.spyOn(store, 'putDocument').mockImplementationOnce(async (...args) => {
      queued.resolve()
      await release.promise
      return original(...args)
    })
    const creating = service.createDirectory(base.id, 'folder')
    await queued.promise
    const pause = service.pauseAllProcessing()
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(service.processingStatus()).toMatchObject({ paused: true, phase: 'draining' })
      expect(service.listDocuments(base.id)).toEqual([])
    } finally {
      release.resolve()
      await Promise.all([creating, pause])
    }
    expect(service.processingStatus().phase).toBe('released')
    expect(service.listDocuments(base.id)).toMatchObject([{ title: 'folder' }])
    await service.resumeAllProcessing()
  })

  it.each(['import', 'reindex'])('includes the %s library timestamp in the pause drain', async operation => {
    const service = await mountService()
    const base = await service.createBase({ name: 'pending timestamp' })
    const add = () => service.addTextDocument({ baseId: base.id, title: 'article', content: 'test document' })
    const prior = operation === 'reindex' ? await add() : undefined
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const patch = store.patchBase.bind(store)
    const queued = latch(), release = latch()
    const spy = vi.spyOn(store, 'patchBase').mockImplementationOnce(async (...args) => {
      queued.resolve()
      await release.promise
      return patch(...args)
    })
    const pending = prior ? service.reindexDocument(prior.id) : add()
    await queued.promise
    const pause = service.pauseAllProcessing()
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(service.processingStatus().phase).toBe('draining')
    } finally {
      release.resolve()
      await pause
      spy.mockRestore()
    }
    expect(service.processingStatus().phase).toBe('released')
    await service.resumeAllProcessing()
    await pending
  })

  it.each(['unchanged', 'failed'])('drains a pending %s scan record before releasing pause', async status => {
    const service = await mountService()
    const base = await service.createBase({ name: 'scan history' })
    const dir = await makeFiles(1)
    const { sourceId } = await service.importDirectoryTree(base.id, dir)
    if (status === 'failed') await rm(dir, { recursive: true })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const original = store.putDocument.bind(store)
    const queued = latch(), release = latch()
    const put = vi.spyOn(store, 'putDocument').mockImplementation(async (...args) => {
      if (args[0].id === sourceId && args[0].lastDirectorySync?.status === status) {
        queued.resolve()
        await release.promise
      }
      return original(...args)
    })
    const scan = service.reindexDocument(sourceId).catch(error => error)
    await queued.promise
    const pause = service.pauseAllProcessing()
    try {
      await new Promise(resolve => setImmediate(resolve))
      expect(service.processingStatus().phase).toBe('draining')
    } finally {
      release.resolve()
      await pause
      put.mockRestore()
    }
    expect(service.processingStatus().phase).toBe('released')
    expect(service.getDocument(sourceId).lastDirectorySync?.status).toBe(status)
    await service.resumeAllProcessing()
    const result = await scan
    if (status === 'failed') expect(result).toBeInstanceOf(Error)
    else expect(result.sync).toMatchObject({ status })
  })

  it('rejects folder upload containers while paused without mutating the base', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'paused' })
    await service.pauseAllProcessing()
    try {
      await expect(service.createDirectory(base.id, 'folder')).rejects.toMatchObject({ code: 'processing_paused' })
      expect(service.listDocuments(base.id)).toEqual([])
    } finally { await service.resumeAllProcessing() }
  })

  it('reports a directory walk separately from document extraction', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'scan' })
    const dir = await mkdtemp(join(tmpdir(), 'kb-scan-phase-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'item.txt'), 'unchanged')
    const source = (await service.importFromPath(base.id, dir)).sourceId!
    const sync = service as unknown as { syncDirectoryNode(input: unknown): Promise<void> }
    const walk = sync.syncDirectoryNode.bind(sync)
    let snapshot: Awaited<ReturnType<typeof service.pipelineSnapshot>> | undefined
    const spy = vi.spyOn(sync, 'syncDirectoryNode').mockImplementationOnce(async input => {
      snapshot = await service.pipelineSnapshot(base.id)
      return walk(input)
    })
    try {
      service.startDirectoryRescan(source)
      await vi.waitFor(() => expect(service.getDirectoryRescan(source).active).toBeUndefined())
      expect(snapshot).toMatchObject({ scanning: { done: false }, active: [{ documentId: source, stage: 'scanning' }] })
      expect(await service.pipelineSnapshot(base.id)).toMatchObject({ scanning: { done: true }, active: [] })
    } finally { spy.mockRestore() }
  })

  it('distinguishes published vectors, repairable rows and failures from completed empty results', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'progress' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    for (const [id, state] of [['empty', { incomplete: false }], ['damaged', { incomplete: true }], ['failed', { errorCode: 'parse_failed' }]] as const) {
      await store.putDocument({ id, baseId: base.id, title: id, rawText: 'prior text', charCount: 10, sourceType: 'text', chunkCount: 0, createdAt: 1, ...state })
    }
    const doc = await service.addTextDocument({ baseId: base.id, title: 'body', content: 'one searchable chunk' })
    const first = store.listChunksByDoc(doc.id)[0]!
    await store.putChunks([first, { ...first, id: first.id + '2', index: 1, embedding: [1, 0] }])
    await store.putDocument({ ...doc, chunkCount: 2 })
    const jobs = (service as unknown as { jobs: Map<string, unknown> }).jobs
    const startedAt = Date.now() - 86_400_000
    jobs.set('rebuild', { kind: 'reindex', baseId: base.id, total: 103, imported: 20, skipped: 20,
      current: 'file', cancelled: false, done: false, startedAt, attemptStartedAt: Date.now() - 110_000, pausedMs: 10_000,
      errors: Array.from({ length: 60 }, (_, i) => ({ file: String(i), error: 'error' })) })
    expect(await service.pipelineSnapshot(base.id)).toMatchObject({
      embedding: { chunkless: 3, repairable: 1, vectors: 1, chunks: 2, embedded: false },
      reindex: { startedAt, imported: 20, failed: 60, skipped: 20, doneCount: 100, etaSeconds: 3 },
    })
    await service.pauseAllProcessing()
    expect(await service.pipelineSnapshot(base.id)).toMatchObject({ reindex: { etaSeconds: null } })
    jobs.delete('rebuild')
  })

  it('does not fork a worker to remove a local model after pause', async () => {
    const model = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
    const service = await mountService({ localModelCacheDir: await cpuCache(model) })
    await service.pauseAllProcessing()
    const fork = vi.mocked((await import('node:child_process')).fork).mockClear()
    try {
      await service.deleteLocalModel(model)
      await service.pauseAllProcessing()
      expect(service.processingStatus().phase).toBe('released')
      expect(fork).not.toHaveBeenCalled()
    } finally { await service.resumeAllProcessing() }
  })

  it('does not switch the model cache during a pending operation', async () => {
    const service = await mountService()
    const state = service as unknown as { useModelCache(work: () => Promise<void>): Promise<void> }
    const before = service.getConfig().localModelCacheDir
    await state.useModelCache(async () => {
      await expect(service.setConfig({ localModelCacheDir: '/new-cache' })).rejects.toThrow(/downloads and validation/)
      expect(service.getConfig().localModelCacheDir).toBe(before)
    })
  })

  it('probes the default local width without previously installed weights', async () => {
    const service = await mountService()
    for (const model of ['', '  ']) {
      await expect(service.probeEmbeddingDimensions({ provider: 'local', model })).resolves.toBe(1024)
    }
  })

  it('prioritizes an active retry over the prior publication error', async () => {
    const service = await mountService()
    const state = service as unknown as {
      indexing: Map<string, unknown>
      indexStatus(doc: { id: string; errorCode: string }, available: boolean): string
    }
    const doc = { id: 'retry', errorCode: 'parse_failed' }
    expect(state.indexStatus(doc, false)).toBe('failed')
    state.indexing.set(doc.id, { phase: 'parsing' })
    try { expect(state.indexStatus(doc, false)).toBe('processing') }
    finally { state.indexing.delete(doc.id) }
    expect(state.indexStatus(doc, false)).toBe('failed')
  })

  it.each(['', '  test/my-encoder  '])('reports local embedding failures under the effective ID for %j', async embeddingModel => {
    const id = embeddingModel.trim() || 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
    const service = await mountService({ embeddingProvider: 'local', localEmbeddingDevice: 'cpu', embeddingModel, localModelCacheDir: await cpuCache(id) })
    const base = await service.createBase({ name: 'Local status' })
    const internal = service as unknown as { embedWithRetry(): Promise<number[][]> }
    const failed = vi.spyOn(internal, 'embedWithRetry').mockRejectedValue(new Error('CPU encoder stopped'))
    await service.addTextDocument({ baseId: base.id, title: 'failure', content: 'A unique test passage' })
    await service.waitForIdle()
    expect(failed).toHaveBeenCalled()
    expect(await service.getLocalModelStatus(id)).toMatchObject({ model: id, status: 'error' })
  })

  it('keeps document counts and lexical search when a loaded local encoder changes or is removed', async () => {
    // These placeholder weights exercise fingerprinting and lexical fallback.
    // Startup validation would race deletion by opening them in a native worker.
    vi.stubEnv('DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS', '1')
    const model = 'onnx-community/Qwen3-Embedding-0.6B-ONNX', cache = await cpuCache(model)
    const service = await mountService({ embeddingProvider: 'local', embeddingModel: model, localModelCacheDir: cache })
    expect((await service.getLocalModelStatus(model)).status).not.toBe('ready')
    const base = await service.createBase({ name: 'counts' })
    const user = { id: 'reader', name: 'reader', permissions: [], groups: [], kind: 'local' as const }
    const local = service as unknown as { prepareCpu(config: unknown, install: boolean): Promise<unknown>; embedTextsOnce(): Promise<number[][]> }
    expect(await local.prepareCpu(service.getConfig(), false)).toBeTruthy()
    await expect(service.probeEmbeddingDimensions({ model: 'different/missing' })).rejects.toThrow(/not installed/)
    vi.spyOn(local, 'embedTextsOnce').mockResolvedValue([[1, 0]])
    const doc = await service.addTextDocument({ baseId: base.id, title: 'proof', content: 'identifiable lexical passage' })
    await writeFile(join(cache, model, 'onnx', 'model_quantized.onnx'), 'modified fixture bytes')
    expect(service.stats(base.id)).toMatchObject({ documentCount: 1, encoderIssue: 'changed' })
    expect(await service.statsForUser(base.id, user)).toMatchObject({ documentCount: 1, encoderIssue: 'changed' })
    await service.deleteLocalModel(model)
    expect(service.stats(base.id)).toMatchObject({ documentCount: 1, encoderIssue: 'unavailable' })
    expect(await service.statsForUser(base.id, user)).toMatchObject({ documentCount: 1, encoderIssue: 'unavailable' })
    expect((await service.search({ baseId: base.id, query: 'identifiable', mode: 'lexical' })).hits[0]?.docId).toBe(doc.id)
  })

  it('renews authorization after a pause and drains an admitted ordinary publication', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'publication' })
    const target = service as unknown as {
      store: import('../src/knowledge/store.js').Store
      ingestDocument(input: { baseId: string; title: string; text: string; sourceType: string; authorize(): Promise<void> }): Promise<{ id: string }>
    }
    const checked = latch(), grant = latch(), writing = latch(), write = latch()
    let calls = 0
    const original = target.store.commitDocumentGeneration.bind(target.store)
    vi.spyOn(target.store, 'commitDocumentGeneration').mockImplementation(async (...args) => {
      writing.resolve()
      await write.promise
      return original(...args)
    })
    const added = target.ingestDocument({ baseId: base.id, title: 'hold', text: 'deferred publication', sourceType: 'text',
      authorize: async () => { if (++calls === 2) { checked.resolve(); await grant.promise } } })
    await checked.promise
    await service.pauseAllProcessing()
    grant.resolve()
    await new Promise<void>(done => setImmediate(done))
    expect(target.store.commitDocumentGeneration).not.toHaveBeenCalled()
    expect(service.stats(base.id).chunkCount).toBe(0)
    await service.resumeAllProcessing()
    await writing.promise
    let paused = false
    const pause = service.pauseAllProcessing().then(() => { paused = true })
    await new Promise<void>(done => setImmediate(done))
    expect(paused).toBe(false)
    write.resolve()
    await Promise.all([pause, added])
    expect(calls).toBe(3)
    expect(target.store.commitDocumentGeneration).toHaveBeenCalledTimes(1)
    expect(service.stats(base.id).chunkCount).toBe(1)
    await service.resumeAllProcessing()
  })

  it('returns path input capacity before embedding the extracted text', async () => {
    const service = await mountService(), base = await service.createBase({ name: 'input lifetime' })
    const dir = await mkdtemp(join(tmpdir(), 'kb-input-lifetime-')), file = join(dir, 'input.md')
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(file, 'A real file for the path importer.')
    const { sourceBufferBudget } = await import('../src/knowledge/source-files.js')
    const target = service as unknown as { ingestDocument(...args: unknown[]): Promise<unknown> }
    const ingest = target.ingestDocument.bind(target)
    const probe = vi.spyOn(target, 'ingestDocument').mockImplementation(async (...args) => {
      const release = await sourceBufferBudget.acquire(sourceBufferBudget.limit, AbortSignal.timeout(2000))
      release()
      return ingest(...args)
    })
    expect(await service.importFileFromPath(base.id, file)).toMatchObject({ imported: true })
    expect(probe).toHaveBeenCalledTimes(1)
  })

  it('deletes a parked direct text import without a resume or an orphaned batch', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'delete', config: { embeddingProvider: 'local', embeddingModel: 'fixture' } })
    const started = latch()
    const target = service as unknown as { embedTextsOnce(config: unknown, texts: string[], signal: AbortSignal): Promise<number[][]> }
    vi.spyOn(target, 'embedTextsOnce').mockImplementation(async (_config, _texts, signal) => {
      started.resolve()
      return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    const added = service.addTextDocument({ baseId: base.id, title: 'parked', content: 'cancel this direct upload' })
    const rejected = expect(added).rejects.toMatchObject({ name: 'AbortError' })
    await started.promise
    await service.pauseAllProcessing()
    const document = service.listDocuments(base.id)[0]!
    await service.deleteDocument(document.id)
    await rejected
    expect(service.processingStatus().active.documents).toBe(0)
    expect(service.listChunks(document.id)).toHaveLength(0)
    await service.resumeAllProcessing()
    expect(service.listDocuments(base.id)).toHaveLength(0)
  })

  it('shows an interrupted replacement as pending even with the previous vectors intact', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'old generation', config: { embeddingProvider: 'ollama', embeddingModel: 'fixture', embeddingBaseUrl: 'http://127.0.0.1:11434' } })
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json({ embeddings: [[0.6, 0.8]] }))
    try {
      const doc = await service.addTextDocument({ baseId: base.id, title: 'seed', content: 'previous version' })
      const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
      expect(service.listDocuments(base.id)[0]).toMatchObject({ embedded: true, status: 'completed' })
      await store.putDocument({ ...store.getDocument(doc.id)!, incomplete: true })
      expect(service.listDocuments(base.id)[0]).toMatchObject({ embedded: true, status: 'pending' })
      expect(service.modelInventory(base.id, 0, 10, true).rows[0]?.status).toBe('pending')
      expect(service.listBaseOutline(base.id).nodes[0]?.status).toBe('pending')
    } finally { post.mockRestore() }
  })

  it.each(['lexical', 'hybrid'] as const)('keeps a %s read available when paused mid-query', async mode => {
    const service = await mountService()
    const base = await service.createBase({ name: 'concurrent read' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'seed', content: 'identifiable lexical passage' })
    const { searchEngine } = service as unknown as { searchEngine: import('../src/knowledge/search.js').KnowledgeSearch }
    const original = searchEngine.search.bind(searchEngine)
    const started = latch(), release = latch()
    const search = vi.spyOn(searchEngine, 'search').mockImplementationOnce(async (...args) => {
      started.resolve()
      await release.promise
      return original(...args)
    })
    const result = service.search({ baseId: base.id, query: 'identifiable', mode }, { rerank: 'skip' })
    await started.promise
    await service.pauseAllProcessing()
    release.resolve()
    expect((await result).hits[0]?.docId).toBe(doc.id)
    expect(search).toHaveBeenCalledTimes(mode === 'lexical' ? 1 : 2)
  })

  it('blocks imports, uploads, directory jobs and reindexes while paused', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'paused' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'seed', content: 'seed body' })

    const paused = await service.pauseAllProcessing()
    expect(paused.paused).toBe(true)
    expect(service.processingStatus().paused).toBe(true)
    for (const mode of ['vector', 'hybrid', undefined] as const) {
      const result = await service.search({ baseId: base.id, query: 'seed', mode })
      expect(result.retrieval).toMatchObject({ requestedMode: mode ?? 'auto', effectiveMode: 'lexical', vector: { attempted: false } })
      expect(result.hits[0]?.docId).toBe(doc.id)
      for (const baseIds of [[base.id], []]) {
        const deep = await service.deepResearch({ baseIds, query: 'seed', mode })
        expect(deep.mode).toBe('lexical')
        expect(deep.retrieval).toMatchObject({ requestedMode: mode ?? 'auto', effectiveMode: 'lexical', vector: { attempted: false } })
        expect(deep.hits.length).toBe(baseIds.length)
      }
    }
    await expect(service.addTextDocument({ baseId: base.id, title: 'blocked', content: 'blocked' })).rejects.toBeInstanceOf(ProcessingPausedError)
    await expect(service.addFileDocument({ baseId: base.id, fileName: 'x.md', contentBase64: Buffer.from('x').toString('base64') }))
      .rejects.toMatchObject({ code: 'processing_paused' })
    await expect(service.reindexDocument(doc.id)).rejects.toMatchObject({ code: 'processing_paused' })
    await expect(service.startReindexBase(base.id)).rejects.toMatchObject({ code: 'processing_paused' })
    await expect(service.ensureSetup()).rejects.toMatchObject({ code: 'processing_paused' })
    await expect(service.downloadLocalModel('blocked')).rejects.toMatchObject({ code: 'processing_paused' })
    await expect(service.registerCustomLocalReranker('blocked')).rejects.toMatchObject({ code: 'processing_paused' })
    await expect(service.selfTestLocalModel('blocked')).rejects.toMatchObject({ code: 'processing_paused' })

    const resumed = await service.resumeAllProcessing()
    expect(resumed.paused).toBe(false)
    expect(service.processingStatus().paused).toBe(false)
    const added = await service.addTextDocument({ baseId: base.id, title: 'allowed', content: 'allowed again' })
    expect(added.title).toBe('allowed')
  })

  it('keeps the same job and cursor through repeated pauses without a durable resume store', async () => {
    const service = await mountService({ importConcurrency: 1 })
    const base = await service.createBase({ name: 'imports' })
    const dir = await makeFiles(24)
    const { jobId } = await service.importDirectory({ baseId: base.id, path: dir })
    for (let i = 0; i < 4; ++i) {
      await service.pauseAllProcessing()
      const count = service.directoryImportStatus(jobId)?.imported
      await new Promise(resolve => setTimeout(resolve, 25))
      expect(service.directoryImportStatus(jobId)).toMatchObject({ done: false, cancelled: false, imported: count })
      await service.resumeAllProcessing()
    }
    expect(await waitForJob(service, jobId)).toMatchObject({ imported: 24, errors: 0, skipped: 0, done: true, cancelled: false })
    expect(service.listDocuments(base.id)).toHaveLength(24)
  })

  it('uses the selected base concurrency when reindexing independent documents', async () => {
    const service = await mountService({ importConcurrency: 1 })
    const base = await service.createBase({ name: 'parallel', config: { importConcurrency: 3 } })
    for (let i = 0; i < 6; ++i) {
      await service.addTextDocument({ baseId: base.id, title: 'item-' + i, content: 'content ' + i })
    }
    await service.waitForIdle()
    const original = service.reindexDocument.bind(service)
    let active = 0
    let peak = 0
    vi.spyOn(service, 'reindexDocument').mockImplementation(async id => {
      peak = Math.max(peak, ++active)
      try {
        await new Promise(resolve => setTimeout(resolve, 10))
        return await original(id)
      } finally { active-- }
    })
    const started = await service.startReindexBase(base.id)
    expect(await waitForJob(service, started.jobId)).toMatchObject({ imported: 6, errors: 0 })
    expect(peak).toBe(3)
  })

  it('shares one fixed file budget across a bound tree and an independent reindex root', async () => {
    const service = await mountService({ importConcurrency: 2 })
    const base = await service.createBase({ name: 'shared budget' })
    const tree = await service.importDirectoryTree(base.id, await makeFiles(5))
    await service.addTextDocument({ baseId: base.id, title: 'manual', content: 'independent evidence' })
    await service.waitForIdle()
    const original = service.reindexDocument.bind(service)
    const config = service.getConfigFor.bind(service)
    let changed = false
    vi.spyOn(service, 'getConfigFor').mockImplementation(id => ({ ...config(id), importConcurrency: changed ? 5 : 2 }))
    let active = 0, peak = 0, leaves = 0
    vi.spyOn(service, 'reindexDocument').mockImplementation(async (id, options) => {
      changed = true
      if (id === tree.sourceId) return original(id, options)
      leaves++
      peak = Math.max(peak, ++active)
      try {
        await new Promise(resolve => setTimeout(resolve, 20))
        return await original(id, options)
      } finally { active-- }
    })
    const started = await service.startReindexBase(base.id)
    expect(await waitForJob(service, started.jobId)).toMatchObject({ imported: 2, errors: 0 })
    expect(leaves).toBe(6)
    expect(peak).toBe(2)
  })

  it('reindexes the leaves of unbound folders once even though the containers are skipped', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'manual folders' })
    const parent = await service.createDirectory(base.id, 'folder')
    const nested = await service.createDirectory(base.id, 'nested', parent.id)
    const leaf = await service.addTextDocument({ baseId: base.id, title: 'leaf', content: 'inside the folder', parentDirectoryId: nested.id })
    await service.waitForIdle()
    const calls = vi.spyOn(service, 'reindexDocument')
    const started = await service.startReindexBase(base.id)
    expect(started).toMatchObject({ total: 3, documentTotal: 3 })
    expect(await waitForJob(service, started.jobId)).toMatchObject({ imported: 1, skipped: 2, errors: 0 })
    expect(calls.mock.calls.map(args => args[0])).toEqual([leaf.id])
  })

  it.each(['sync', 'background'])('rebuilds manual and tracked leaves exactly once in a mixed %s job', async mode => {
    const service = await mountService()
    const base = await service.createBase({ name: 'mixed' })
    const tree = await service.importDirectoryTree(base.id, await makeFiles(1))
    const disk = service.listDocuments(base.id).find(doc => doc.sourceType === 'file')!
    const manual = await service.addFileDocument({ baseId: base.id, parentDirectoryId: tree.sourceId, fileName: 'manual.md',
      contentBase64: Buffer.from('independently uploaded').toString('base64') })
    const folder = await service.createDirectory(base.id, 'Notes', tree.sourceId)
    const note = await service.addTextDocument({ baseId: base.id, parentDirectoryId: folder.id, title: 'Note', content: 'independent note' })
    await service.waitForIdle()
    const calls = vi.spyOn(service, 'reindexDocument')
    if (mode === 'sync') expect((await service.reindexBase(base.id)).failed).toBe(0)
    else expect(await waitForJob(service, (await service.startReindexBase(base.id)).jobId)).toMatchObject({ done: true, errors: 0 })
    for (const leaf of [disk, manual, note]) expect(calls.mock.calls.filter(([id]) => id === leaf.id)).toHaveLength(1)
  })

  it.each(['base', 'parent first', 'leaves first'])('keeps manual leaves when a scan adopts their folder (%s)', async mode => {
    const service = await mountService()
    const base = await service.createBase({ name: 'partial adoption' })
    const path = await makeFiles(0)
    const { sourceId } = await service.importDirectoryTree(base.id, path)
    const folder = await service.createDirectory(base.id, 'Notes', sourceId)
    const parent = { baseId: base.id, parentDirectoryId: folder.id }
    const note = await service.addTextDocument({ ...parent, title: 'note', content: 'Manual note.' })
    const upload = (fileName: string) => service.addFileDocument({
      ...parent, fileName, contentBase64: Buffer.from(fileName + ' body').toString('base64'),
    })
    const matched = await upload('match.md')
    const local = await upload('local.md')
    await service.waitForIdle()
    await mkdir(join(path, 'Notes'))
    await writeFile(join(path, 'Notes', 'match.md'), 'match.md body')
    const calls = vi.spyOn(service, 'reindexDocument')
    const ids = [sourceId, folder.id, note.id, matched.id, local.id]
    const result = mode === 'base' ? await service.reindexBase(base.id)
      : await service.reindexDocuments(mode === 'parent first' ? ids : ids.reverse())
    expect(result.failed).toBe(0)
    expect(service.getDocumentHeader(folder.id).sourcePath).toBe(join(path, 'Notes'))
    for (const doc of [note, matched, local]) expect(calls.mock.calls.filter(([id]) => id === doc.id)).toHaveLength(1)
  })

  it('reports a busy leaf folded into a manual folder rebuild', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'busy leaf' })
    const parent = await service.createDirectory(base.id, 'folder')
    const child = await service.addTextDocument({ baseId: base.id, parentDirectoryId: parent.id, title: 'note', content: 'Body' })
    await service.waitForIdle()
    const indexing = (service as unknown as { indexing: Map<string, unknown> }).indexing
    indexing.set(child.id, { baseId: base.id, title: 'note', phase: 'parsing', progress: 0, total: 1 })
    try {
      const result = await service.reindexDocuments([parent.id, child.id])
      expect(result).toMatchObject({ reindexed: 0, failed: 1, items: [{ documentId: child.id, action: 'failed' }] })
    } finally { indexing.delete(child.id) }
    expect(await service.reindexDocuments([parent.id, child.id])).toMatchObject({ reindexed: 1, failed: 0 })
  })

  it.each(['base', 'selection', 'single'])('reports each failed leaf in nested manual folders for %s reindex', async mode => {
    const service = await mountService()
    const base = await service.createBase({ name: 'manual' })
    const parent = await service.createDirectory(base.id, 'parent')
    const nested = await service.createDirectory(base.id, 'sub', parent.id)
    const leaves: Awaited<ReturnType<typeof service.addTextDocument>>[] = []
    for (const title of ['one', 'two', 'three']) {
      leaves.push(await service.addTextDocument({ baseId: base.id, parentDirectoryId: nested.id, title, content: title }))
    }
    await service.waitForIdle()
    const original = service.reindexDocument.bind(service)
    vi.spyOn(service, 'reindexDocument').mockImplementation(async (id, opts) => {
      if (id === leaves[0]!.id) throw new Error('failed read')
      if (id === leaves[1]!.id) return { ...leaves[1]!, embeddingError: 'failed embedding' }
      return original(id, opts)
    })
    const result = mode === 'single' ? (await service.reindexDocument(parent.id)).sync!
      : mode === 'base' ? await service.reindexBase(base.id) : await service.reindexDocuments([parent.id])
    expect(result.failed).toBe(2)
    if ('reindexed' in result) expect(result.reindexed).toBe(0)
    else expect(result.status).toBe('partial')
    expect(result.items).toEqual(expect.arrayContaining(leaves.slice(0, 2).map(doc => expect.objectContaining({
      relativePath: 'sub/' + doc.title, documentId: doc.id, action: 'failed',
    }))))
    expect(service.reindexDocument).toHaveBeenCalledWith(leaves[2]!.id, expect.anything())
  })

  it.each(['root first', 'upload first', 'base', 'background'].flatMap(mode => [true, false].map(nested => ({ mode, nested }))))(
    'rebuilds an adopted upload exactly once ($mode, nested=$nested)', async ({ mode, nested }) => {
    const service = await mountService({ importConcurrency: 4 })
    const base = await service.createBase({ name: 'adoption' })
    const root = await makeFiles(0)
    const parent = nested ? await service.createDirectory(base.id, 'manual') : undefined
    const { sourceId } = await service.importDirectoryTree(base.id, root, parent?.id)
    const upload = await service.addFileDocument({ baseId: base.id, parentDirectoryId: sourceId, fileName: 'match.md',
      contentBase64: Buffer.from('Independent document').toString('base64') })
    await service.waitForIdle()
    const file = join(root, 'match.md')
    await writeFile(file, 'Independent document')
    const rebuild = vi.spyOn(service, 'reindexDocument')
    if (mode === 'background') {
      const started = await service.startReindexBase(base.id)
      expect(await waitForJob(service, started.jobId)).toMatchObject({ done: true, imported: 2, errors: 0 })
    } else {
      const selected = parent?.id ?? sourceId
      const ids = mode === 'root first' ? [selected, upload.id] : [upload.id, selected]
      const result = mode === 'base' ? await service.reindexBase(base.id) : await service.reindexDocuments(ids)
      expect(result).toMatchObject({ failed: 0, reindexed: 1 })
    }
    expect(rebuild.mock.calls.filter(([id]) => id === upload.id)).toHaveLength(1)
    expect(service.getDocumentHeader(upload.id).sourcePath).toBe(file)
  })

  it.each(['background', 'manual', 'base'].flatMap(mode => [true, false].map(changed => ({ mode, changed }))))(
    'rebuilds a standalone path under a selected disk tree once ($mode, changed=$changed)', async ({ mode, changed }) => {
      const service = await mountService({ importConcurrency: 4 })
      const base = await service.createBase({ name: 'standalone adoption' })
      const root = await makeFiles(0)
      const parent = mode === 'manual' ? await service.createDirectory(base.id, 'manual') : undefined
      const { sourceId } = await service.importDirectoryTree(base.id, root, parent?.id)
      const file = join(root, 'match.md')
      await writeFile(file, 'Independent document')
      await service.importFileFromPath(base.id, file)
      const id = service.listDocuments(base.id).find(row => row.sourceType === 'file')!.id
      expect(service.getDocumentHeader(id).parentDirectoryId).toBeUndefined()
      if (changed) await writeFile(file, 'Updated document')
      // If the job starts an independent parse, hold its indexing slot
      // until the tree has tried to claim the same file.
      if (mode === 'background') {
        const internal = service as unknown as {
          sourceTextOf(...args: unknown[]): Promise<unknown>
          syncDirectoryFile(...args: unknown[]): Promise<unknown>
        }
        const scan = latch()
        const parse = internal.sourceTextOf.bind(service)
        const sync = internal.syncDirectoryFile.bind(service)
        vi.spyOn(internal, 'sourceTextOf').mockImplementation(async (...args) => {
          if (!args[2]) await scan.promise
          return parse(...args)
        })
        vi.spyOn(internal, 'syncDirectoryFile').mockImplementation(async (...args) => {
          try { return await sync(...args) } finally { scan.resolve() }
        })
      }
      const rebuild = vi.spyOn(service, 'reindexDocument')
      if (mode === 'background') {
        const started = await service.startReindexBase(base.id)
        expect(await waitForJob(service, started.jobId)).toMatchObject({ done: true, imported: 2, errors: 0 })
      } else {
        const result = parent ? await service.reindexDocuments([id, parent.id]) : await service.reindexBase(base.id)
        expect(result).toMatchObject({ failed: 0, reindexed: 1 })
      }
      const calls = rebuild.mock.calls.filter(([leaf]) => leaf === id)
      expect(calls).toHaveLength(1)
      expect(calls[0]?.[1]?.mode).toBe(changed ? 'reparse' : 'rechunk')
      expect(service.getDocumentHeader(id).parentDirectoryId).toBe(sourceId)
      expect(service.listChunks(id)[0]?.text).toContain(changed ? 'Updated' : 'Independent')
    })

  it.each(['background', 'selection'].flatMap(mode => ['cancel', 'failure'].map(stop => ({ mode, stop }))))(
    'does not retry an attempted file or stop its siblings during a rebuild ($mode, $stop)', async ({ mode, stop }) => {
      const service = await mountService({ importConcurrency: 1 })
      const base = await service.createBase({ name: 'single attempt' })
      const root = await makeFiles(0)
      const { sourceId } = await service.importDirectoryTree(base.id, root)
      const path = join(root, 'first.md')
      await writeFile(path, 'Previous edition')
      await service.importFileFromPath(base.id, path)
      const id = service.listDocuments(base.id).find(row => row.sourceType === 'file')!.id
      await writeFile(path, 'New edition')
      await writeFile(join(root, 'second.md'), 'Other document')
      const internal = service as unknown as { sourceTextOf(doc: { id: string }, signal: AbortSignal): Promise<never> }
      const parse = vi.spyOn(internal, 'sourceTextOf').mockImplementationOnce(async (doc, signal) => {
        if (stop === 'cancel') {
          await service.cancelProcessing(doc.id)
          signal.throwIfAborted()
        }
        throw new Error('Test parser failure')
      })
      if (mode === 'background') {
        const started = await service.startReindexBase(base.id)
        expect(await waitForJob(service, started.jobId)).toMatchObject({ done: true, imported: 0, errors: 1, skipped: 1 })
      } else {
        expect(await service.reindexDocuments([sourceId!, id])).toMatchObject({ failed: 1, reindexed: 0, skipped: 1 })
      }
      expect(parse.mock.calls.filter(([doc]) => doc.id === id)).toHaveLength(1)
      expect(service.listChunks(id)[0]?.text).toContain('Previous edition')
      expect(service.listDocuments(base.id).some(row => row.fileName === 'second.md')).toBe(true)
    })

  it.each(['same', 'new source', 'new revision'])('checks recovered children during full tree replay (%s)', async change => {
    const service = await mountService()
    const base = await service.createBase({ name: 'tree replay' })
    const dir = await makeFiles(1)
    const { sourceId } = await service.importDirectoryTree(base.id, dir)
    const id = service.listDocuments(base.id).find(doc => doc.sourceType === 'file')!.id
    const internal = service as unknown as {
      store: import('../src/knowledge/store.js').Store
      launchReindex(baseId: string, plan: unknown, record: unknown, recovered: Map<string, string>): Promise<void>
    }
    const revision = documentRevision(internal.store.getDocument(id)!)
    if (change === 'new source') await writeFile(join(dir, 'document-0.md'), 'updated content')
    if (change === 'new revision') await service.renameDocument(id, 'revised title')
    const chunk = service.listChunks(id)[0]!.id
    const rebuild = vi.spyOn(service, 'reindexDocument')
    const jobId = 'recovered-tree'
    await internal.launchReindex(base.id, { roots: [sourceId], mode: 'full' },
      { jobId, startedAt: Date.now(), attempts: 1 }, new Map([[id, revision]]))
    expect(service.reindexJobStatus(jobId)).toMatchObject({ done: true, imported: 1, errors: [] })
    expect(rebuild.mock.calls.filter(([leaf]) => leaf === id)).toHaveLength(change === 'same' ? 0 : 1)
    if (change === 'same') expect(service.listChunks(id)[0]!.id).toBe(chunk)
  })

  it.each([false, true])('settles an unrelated failed scan before a full rebuild (cancel=%s)', async cancel => {
    const service = await mountService()
    const base = await service.createBase({ name: 'independent rebuild' })
    const { sourceId } = await service.importDirectoryTree(base.id, await makeFiles(1))
    const leaf = service.listDocuments(base.id).find(doc => doc.sourceType === 'file')!.id
    const internal = service as unknown as { syncDirectoryNode(input: unknown): Promise<void> }
    let release!: () => void
    const earlier = new Promise<void>(resolve => { release = resolve })
    const scan = vi.spyOn(internal, 'syncDirectoryNode').mockImplementationOnce(async () => {
      await earlier
      throw new Error('previous operator signed out')
    })
    const rebuild = vi.spyOn(service, 'reindexDocument')
    service.startDirectoryRescan(sourceId!)
    let jobId: string
    try {
      await vi.waitFor(() => expect(scan).toHaveBeenCalledOnce())
      jobId = (await service.startReindexBase(base.id)).jobId
      await vi.waitFor(() => expect(rebuild).toHaveBeenCalledWith(sourceId, { rebuildTree: true }))
      if (cancel) await service.cancelReindexJob(jobId)
    } finally { release() }
    expect(await waitForJob(service, jobId)).toMatchObject({ cancelled: cancel, errors: 0, imported: cancel ? 0 : 1 })
    expect(scan).toHaveBeenCalledTimes(cancel ? 1 : 2)
    expect(rebuild.mock.calls.some(([id]) => id === leaf)).toBe(!cancel)
  })

  it('stops dispatching leaves inside a running tree immediately after reindex cancellation', async () => {
    const service = await mountService({ importConcurrency: 1 })
    const base = await service.createBase({ name: 'cancel tree' })
    const path = await makeFiles(6)
    const tree = await service.importDirectoryTree(base.id, path)
    const rebuild = service.reindexDocument.bind(service)
    let leaves = 0
    let jobId = ''
    vi.spyOn(service, 'reindexDocument').mockImplementation(async (id, options) => {
      if (id !== tree.sourceId && ++leaves === 1) await service.cancelReindexJob(jobId)
      return rebuild(id, options)
    })
    jobId = (await service.startReindexBase(base.id)).jobId
    expect(await waitForJob(service, jobId)).toMatchObject({ cancelled: true, done: true })
    expect(leaves).toBe(1)
  })

  it('resumes every remaining reindex root in place', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'reindex' })
    for (let index = 0; index < 12; index++) {
      await service.addTextDocument({ baseId: base.id, title: 'doc-' + index, content: 'body ' + index + ' reindex work'.repeat(40) })
    }
    const started = await service.startReindexBase(base.id)
    await service.pauseAllProcessing()
    expect(service.reindexJobStatus(started.jobId)).toMatchObject({ cancelled: false, done: false })
    await service.resumeAllProcessing()
    expect(await waitForJob(service, started.jobId)).toMatchObject({ imported: 12, errors: 0, done: true })
  })

  it.each(['import', 'rescan'])('stops a %s at enumeration when base deletion starts', async mode => {
    const service = await mountService()
    const base = await service.createBase({ name: 'tree deletion' })
    const path = await makeFiles(0)
    const source = mode === 'rescan' ? await service.importDirectoryTree(base.id, path) : undefined
    await writeFile(join(path, 'next.md'), 'No new extraction after deletion.')
    const started = latch()
    const release = latch()
    const internal = service as unknown as {
      sourceEntries(...args: unknown[]): Promise<unknown>
      extractDocumentText(input: unknown): Promise<unknown>
    }
    const list = internal.sourceEntries.bind(service)
    vi.spyOn(internal, 'sourceEntries').mockImplementationOnce(async (...args) => {
      const entries = await list(...args)
      started.resolve()
      await release.promise
      return entries
    })
    const extract = vi.spyOn(internal, 'extractDocumentText')
    const scan = (source ? service.reindexDocument(source.sourceId!) : service.importDirectoryTree(base.id, path)).catch(error => error)
    await started.promise
    const deleting = service.deleteBase(base.id)
    release.resolve()
    await Promise.all([scan, deleting])
    expect(extract).not.toHaveBeenCalled()
    expect(service.listBases()).toHaveLength(0)
  })

  it('allows individual deletion behind a parked tree scan without unpausing other work', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'tree' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'leaf', content: 'individual deletion' })
    const path = await makeFiles(20)
    const scan = service.importDirectoryTree(base.id, path).catch(error => error)
    await service.pauseAllProcessing()
    await service.deleteDocument(doc.id)
    expect(service.processingStatus().paused).toBe(true)
    expect(service.listDocuments(base.id).some(row => row.id === doc.id)).toBe(false)
    await service.resumeAllProcessing()
    await scan
  }, 10_000)

  it('does not wake a cancelled import or deadlock a base delete while paused', async () => {
    const service = await mountService({ importConcurrency: 2 })
    const dir = await makeFiles(24)
    const left = await service.createBase({ name: 'left' })
    const right = await service.createBase({ name: 'right' })
    const cancelled = await service.importDirectory({ baseId: left.id, path: dir })
    const removed = await service.importDirectory({ baseId: right.id, path: dir })
    await service.pauseAllProcessing()
    service.cancelDirectoryImport(cancelled.jobId)
    await service.deleteBase(right.id)
    for (const job of [cancelled, removed]) {
      expect(await waitForJob(service, job.jobId, 2000)).toMatchObject({ cancelled: true, done: true })
    }
    const count = service.listDocuments(left.id).length
    await service.resumeAllProcessing()
    await service.waitForIdle()
    expect(service.listDocuments(left.id)).toHaveLength(count)
  })

  it.each(['legacy', 'retry'])('parks each Ollama %s attempt until resume', async mode => {
    const service = await mountService()
    const base = await service.createBase({ name: mode, config: { embeddingProvider: 'ollama', embeddingModel: 'fixture', embeddingBaseUrl: 'http://127.0.0.1:11434' } })
    const started = latch(), reply = latch()
    const calls: string[] = []
    const post = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
      calls.push(new URL(String(url)).pathname)
      if (calls.length === 1) {
        started.resolve()
        await reply.promise
        if (mode === 'retry') throw new TypeError('connection closed')
        return new Response('', { status: 404 })
      }
      return Response.json(mode === 'retry' ? { embeddings: [[0.6, 0.8]] } : { embedding: [0.6, 0.8] })
    })
    try {
      const upload = service.addTextDocument({ baseId: base.id, title: 'remote', content: 'one request' })
      await started.promise
      await service.pauseAllProcessing()
      reply.resolve()
      await new Promise(resolve => setTimeout(resolve, 50))
      expect(calls).toEqual(['/api/embed'])
      await service.resumeAllProcessing()
      expect((await upload).chunkCount).toBe(1)
      expect(calls).toEqual(['/api/embed', mode === 'retry' ? '/api/embed' : '/api/embeddings'])
    } finally { post.mockRestore() }
  })

  it('holds an accepted remote embedding response without paying for a replay', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'remote', config: { embeddingProvider: 'openai', embeddingModel: 'fixture', embeddingBaseUrl: 'https://example.invalid' } })
    const started = latch(), reply = latch()
    const target = service as unknown as { embedTextsOnce(config: unknown, texts: string[], signal: AbortSignal): Promise<number[][]> }
    const post = vi.spyOn(target, 'embedTextsOnce').mockImplementation(async (_config, texts, signal) => {
      started.resolve()
      await reply.promise
      signal.throwIfAborted()
      return texts.map(() => [0.6, 0.8])
    })
    const upload = service.addTextDocument({ baseId: base.id, title: 'remote', content: 'one request' })
    await started.promise
    await service.pauseAllProcessing()
    reply.resolve()
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(service.listDocuments(base.id)[0]?.chunkCount).toBe(0)
    await service.resumeAllProcessing()
    expect((await upload).chunkCount).toBe(1)
    expect(post).toHaveBeenCalledTimes(1)
  })

  it('interrupts only the unfinished embedding batch and never publishes a lexical downgrade', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'batch', config: { embeddingProvider: 'local', embeddingModel: 'fixture', embeddingBatchSize: 2, chunkSize: 128 } })
    const calls: string[][] = []
    const started = latch()
    const target = service as unknown as { embedTextsOnce(config: unknown, texts: string[], signal: AbortSignal): Promise<number[][]> }
    vi.spyOn(target, 'embedTextsOnce').mockImplementation(async (_config, texts, signal) => {
      calls.push(texts)
      if (calls.length === 2) {
        started.resolve()
        await new Promise<void>((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
      return texts.map(() => [0.6, 0.8])
    })
    const upload = service.addTextDocument({ baseId: base.id, title: 'batch', content: 'Long paragraph for a test. '.repeat(80) })
    await started.promise
    await service.pauseAllProcessing()
    await new Promise(resolve => setTimeout(resolve, 50))
    expect(calls).toHaveLength(2)
    expect(service.stats(base.id).chunkCount).toBe(0)
    await service.resumeAllProcessing()
    const doc = await upload
    expect(calls[2]).toEqual(calls[1])
    expect(doc.embeddingError).toBeUndefined()
    expect(doc.chunkCount).toBeGreaterThan(2)
    expect(service.listChunks(doc.id).every(row => row.embedding?.length === 2)).toBe(true)
  })

  it('drains caption extraction before releasing and resumes without rerunning the PDF text parser', async () => {
    const service = await mountService()
    const { processingGate: gate } = service as unknown as { processingGate: ProcessingGate }
    const { processDocumentFile } = await import('../src/knowledge/document-processing.js')
    const { ArtifactRepository } = await import('../src/knowledge/artifacts.js')
    const base = await service.createBase({ name: 'captions' })
    const started = latch(), cleanup = latch()
    const parse = vi.spyOn(await import('../src/knowledge/parse.js'), 'parseDocumentBuffer').mockResolvedValue('Body')
    const extract = vi.spyOn(await import('../src/knowledge/ocr.js'), 'extractPdfImages')
      .mockImplementationOnce(async (_, signal) => {
        started.resolve()
        await cleanup.promise
        signal?.throwIfAborted()
        return []
      }).mockResolvedValue([])
    const result = processDocumentFile({
      config: { ...service.getConfig(), imageCaptionProvider: 'openai', imageCaptionModel: 'test' },
      artifacts: new ArtifactRepository(), baseId: base.id, documentId: 'doc', gate,
      fileName: 'report.pdf', bytes: new TextEncoder().encode('test'),
    })
    try {
      await started.promise
      const pause = service.pauseAllProcessing()
      await new Promise(resolve => setImmediate(resolve))
      expect(service.processingStatus().phase).toBe('draining')
      cleanup.resolve()
      await pause
      expect(extract).toHaveBeenCalledTimes(1)
      await service.resumeAllProcessing()
      expect((await result).text).toBe('Body')
      expect(extract).toHaveBeenCalledTimes(2)
      expect(parse).toHaveBeenCalledTimes(1)
    } finally {
      cleanup.resolve()
      await service.resumeAllProcessing()
      await result.catch(() => {})
      extract.mockRestore()
      parse.mockRestore()
    }
  })

  it('waits for a real parser to unwind before reporting pause, then retries just that step', async () => {
    const service = await mountService()
    const { processingGate } = service as unknown as { processingGate: ProcessingGate }
    const started = latch(), stopped = latch()
    let attempts = 0
    const task = processingGate.parse('test', undefined, async signal => {
      if (++attempts === 1) {
        started.resolve()
        await stopped.promise
        signal.throwIfAborted()
      }
      return 'done'
    })
    await started.promise
    let paused = false
    const pause = service.pauseAllProcessing().then(() => { paused = true })
    await new Promise(resolve => setImmediate(resolve))
    expect(paused).toBe(false)
    expect(service.processingStatus()).toMatchObject({ paused: true, phase: 'draining' })
    stopped.resolve()
    await pause
    expect(attempts).toBe(1)
    await service.resumeAllProcessing()
    expect(await task).toBe('done')
    expect(attempts).toBe(2)
  })

  it('resumes the CPU fallback when an explicitly missing accelerator inventory is unchanged', async () => {
    const model = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
    const cache = await cpuCache(model)
    const service = await mountService({ embeddingProvider: 'local', embeddingModel: model, localModelCacheDir: cache,
      localEmbeddingDevice: 'auto', ovModelDir: join(cache, 'missing-ov') })
    expect(service.embeddingStatus().backend).toBe('onnx')
    for (let cycle = 0; cycle < 2; cycle++) {
      await service.pauseAllProcessing()
      await service.resumeAllProcessing()
      expect(service.processingStatus()).toMatchObject({ paused: false, phase: 'running' })
      expect(service.embeddingStatus().backend).toBe('onnx')
    }
  })

  it('retries a failed stop and rolls back a partial restart without reopening admission', async () => {
    const service = await mountService()
    const state = service as unknown as { localEmbedder: unknown; mineruDeployment: {
      pause(): Promise<void>; resume(): Promise<void>
    }; configureLocalEmbedding(): Promise<void> }
    const dispose = vi.fn().mockRejectedValueOnce(new Error('shutdown failed')).mockResolvedValue(undefined)
    state.localEmbedder = { dispose, status: () => ({}) }
    const stop = vi.spyOn(state.mineruDeployment, 'pause')
    const restart = vi.spyOn(state.mineruDeployment, 'resume')
    await expect(service.pauseAllProcessing()).rejects.toThrow('shutdown failed')
    expect(service.processingStatus()).toMatchObject({ paused: true, phase: 'stop_failed' })
    await service.pauseAllProcessing()
    expect(service.processingStatus()).toMatchObject({ paused: true, phase: 'released' })
    expect(dispose).toHaveBeenCalledTimes(2)
    vi.spyOn(state, 'configureLocalEmbedding').mockRejectedValueOnce(new Error('load failed'))
    await expect(service.resumeAllProcessing()).rejects.toThrow('load failed')
    expect(service.processingStatus().paused).toBe(true)
    expect(stop).toHaveBeenCalledTimes(3)
    expect(restart).toHaveBeenCalledTimes(1)
    await service.resumeAllProcessing()
    expect(service.processingStatus().paused).toBe(false)
  })

  it('keeps a worker available until the last concurrent tool write exits, even on failure', async () => {
    const service = await mountService()
    const internal = service as unknown as { bindAcceleration(pool: unknown): Promise<void> }
    const pool = Object.assign(Object.create(MultiLaneEmbedder.prototype), {
      setMainGpuAllowed: vi.fn(), setToolWriteActive: vi.fn(), setOcrActive: vi.fn(), dispose: vi.fn(),
    })
    const gate = latch()
    const first = service.withToolWrite(() => gate.promise)
    await internal.bindAcceleration({ embedder: pool, identity: {} })
    expect(pool.setToolWriteActive).toHaveBeenLastCalledWith(true)
    await expect(service.withToolWrite(async () => { throw new Error('failed import') })).rejects.toThrow('failed import')
    expect(pool.setToolWriteActive).not.toHaveBeenCalledWith(false)
    gate.resolve()
    await first
    expect(pool.setToolWriteActive).toHaveBeenLastCalledWith(false)
  })

  it('holds CPU capacity across replacement of the embedding pool and overlapping reranks', async () => {
    const service = await mountService()
    const internal = service as unknown as {
      bindAcceleration(pool: unknown): Promise<void>
      setEmbeddingSearchActive(active: boolean): void
    }
    const pool = () => Object.assign(Object.create(MultiLaneEmbedder.prototype), {
      setMainGpuAllowed: vi.fn(), setSearchActive: vi.fn(), setOcrActive: vi.fn(), dispose: vi.fn(),
    })
    const first = pool(), second = pool()
    await internal.bindAcceleration({ embedder: first, identity: {} })
    const rerank = async (gate: ReturnType<typeof latch>) => {
      internal.setEmbeddingSearchActive(true)
      try { await gate.promise } finally { internal.setEmbeddingSearchActive(false) }
    }
    const a = latch(), b = latch()
    const earlier = rerank(a)
    await internal.bindAcceleration({ embedder: second, identity: {} })
    expect(second.setSearchActive.mock.calls).toEqual([[true]])
    const later = rerank(b)
    a.resolve()
    await earlier
    expect(second.setSearchActive.mock.calls).toEqual([[true]])
    b.resolve()
    await later
    expect(second.setSearchActive.mock.calls).toEqual([[true], [false]])
  })

  it('resizes the shared parser queue without dropping waiters or preempting active files', async () => {
    const service = await mountService({ importConcurrency: 1 })
    const { processingQueue } = service as unknown as { processingQueue: import('../src/knowledge/processing-queue.js').ProcessingQueue }
    const signal = new AbortController().signal
    const gates = [latch(), latch(), latch()]
    const order: number[] = []
    const tasks = gates.map((gate, i) => processingQueue.run(async () => { order.push(i); await gate.promise }, signal))
    try {
      expect(order).toEqual([0])
      await service.setConfig({ importConcurrency: 2 })
      expect(order).toEqual([0, 1])
      await service.setConfig({ importConcurrency: 1 })
      gates[0].resolve()
      await tasks[0]
      expect(order).toEqual([0, 1])
      gates[1].resolve()
      await tasks[1]
      expect(order).toEqual([0, 1, 2])
    } finally { gates.forEach(g => g.resolve()); await Promise.all(tasks) }
  })

  it('retries local OCR saturation after remote failure without submitting twice', async () => {
    const service = await mountService({ documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', imageCaptionProvider: 'off' })
    const remote = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru').mockRejectedValue(new Error('unavailable'))
    const local = vi.spyOn(await import('../src/knowledge/parse.js'), 'parseDocumentBuffer')
      .mockRejectedValueOnce(Object.assign(new Error('busy'), { code: 'ocr_gpu_busy' })).mockResolvedValue('ready')
    try {
      const { id: baseId } = await service.createBase({ name: 'OCR fallback' })
      const { id } = await service.addFileDocument({ baseId, fileName: 'scan.pdf', contentBase64: Buffer.from('%PDF-1.7').toString('base64') })
      await service.waitForIdle(5000)
      expect(service.getDocument(id).rawText).toBe('ready')
      expect(remote).toHaveBeenCalledTimes(1)
      expect(local).toHaveBeenCalledTimes(2)
    } finally { remote.mockRestore(); local.mockRestore() }
  })

  it('retries a saturated local queue beyond the parse retry count and aborts backoff', async () => {
    const service = await mountService()
    const state = service as unknown as { withProcessorRetry(work: () => Promise<string>, signal: AbortSignal, doc: string): Promise<string> }
    const owner = new AbortController()
    vi.useFakeTimers()
    try {
      let calls = 0
      const work = async () => {
        if (++calls < 5) throw Object.assign(new Error('busy'), { code: calls % 2 ? 'ocr_gpu_busy' : 'busy' })
        return 'done'
      }
      const task = state.withProcessorRetry(work, owner.signal, 'test')
      await vi.advanceTimersByTimeAsync(2000)
      expect(await task).toBe('done')
      calls = 0
      const retry = state.withProcessorRetry(work, owner.signal, 'test')
      await vi.advanceTimersByTimeAsync(20)
      owner.abort()
      await expect(retry).rejects.toMatchObject({ name: 'AbortError' })
    } finally { vi.useRealTimers() }
  })

  it('queues a resume behind an overlapping worker shutdown', async () => {
    const service = await mountService()
    const stopping = latch()
    const started = latch()
    const fake = { status: () => ({}), dispose: async () => { started.resolve(); await stopping.promise } }
    ;(service as unknown as { localEmbedder: unknown }).localEmbedder = fake
    const pause = service.pauseAllProcessing()
    await started.promise
    const resume = service.resumeAllProcessing()
    await Promise.resolve()
    expect(service.processingStatus().paused).toBe(true)
    stopping.resolve()
    await Promise.all([pause, resume])
    expect(service.processingStatus().paused).toBe(false)
  })

  it('checks a paused CPU batch and accepts only a byte-identical restoration', async () => {
    const model = 'test/pinned', cache = await cpuCache(model)
    const service = await mountService({ embeddingProvider: 'local', localEmbeddingDevice: 'cpu',
      embeddingModel: model, localModelCacheDir: cache })
    const base = await service.createBase({ name: 'CPU' })
    const started = latch()
    const target = service as unknown as { embedTextsOnce(config: unknown, texts: string[], signal: AbortSignal): Promise<number[][]> }
    const embed = vi.spyOn(target, 'embedTextsOnce').mockImplementation(async (_, texts) => texts.map(() => [1, 0]))
    embed.mockImplementationOnce(async (_, _texts, signal) => {
      started.resolve()
      return new Promise<never>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    })
    const pending = service.addTextDocument({ baseId: base.id, title: 'pinned', content: 'Stand-alone CPU batch' })
    void pending.catch(() => {})
    await started.promise
    await service.pauseAllProcessing()
    const tokenizer = join(cache, model, 'tokenizer.json')
    try {
      await rm(tokenizer)
      await expect(service.resumeAllProcessing()).rejects.toThrow(/paused embedding encoder/)
      await writeFile(tokenizer, '{"changed":true}')
      await expect(service.resumeAllProcessing()).rejects.toThrow(/paused embedding encoder/)
      expect(service.processingStatus()).toMatchObject({ paused: true, phase: 'released' })
      expect(embed).toHaveBeenCalledTimes(1)
    } finally {
      await writeFile(tokenizer, '{}')
      await service.resumeAllProcessing()
      await pending.catch(() => {})
    }
    expect((await pending).chunkCount).toBe(1)
    expect(embed).toHaveBeenCalledTimes(2)
    // A completed batch must not pin an idle model indefinitely.
    await service.pauseAllProcessing()
    await rm(tokenizer)
    await service.resumeAllProcessing()
  })

  it('keeps a multi-batch generation paused until its original accelerator is restored', async () => {
    const home = await mkdtemp(join(tmpdir(), 'kb-pinned-'))
    vi.stubEnv('DSH_HOME', home)
    cleanups.push(() => rm(home, { recursive: true, force: true }))
    const dir = join(home, 'storages', 'knowledge-igpu', 'model')
    const python = join(home, 'worker')
    await mkdir(dir, { recursive: true })
    await writeFile(python, 'fixture')
    await writeFile(join(dir, 'openvino_model.xml'), '<net/>')
    for (const file of ['config.json', 'tokenizer_config.json', 'tokenizer.json']) await writeFile(join(dir, file), '{ "fixture": true }')
    await writeFile(join(dir, 'openvino_model.bin'), 'first')
    const service = await mountService({ embeddingProvider: 'local', localEmbeddingDevice: 'auto',
      localEmbeddingLanes: 'cpu:1', ovModelDir: '', ovPython: python, embeddingBatchSize: 2, chunkSize: 128 })
    const base = await service.createBase({ name: 'same-width' })
    const started = latch()
    const target = service as unknown as { embedTextsOnce(config: unknown, texts: string[], signal: AbortSignal): Promise<number[][]> }
    let calls = 0
    vi.spyOn(target, 'embedTextsOnce').mockImplementation(async (_config, texts, signal) => {
      if (++calls === 2) {
        started.resolve()
        await new Promise<void>((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
      return texts.map(() => [0.6, 0.8])
    })
    const pending = service.addTextDocument({ baseId: base.id, title: 'pinned',
      content: Array.from({ length: 90 }, (_, i) => 'Distinct paragraph ' + i + ' testing local embeddings.').join('\n\n') })
    await started.promise
    await service.pauseAllProcessing()
    const dispatchedBeforeResume = calls
    expect(dispatchedBeforeResume).toBeGreaterThanOrEqual(2)
    const weights = join(dir, 'openvino_model.bin')
    for (const change of [() => rm(weights), () => writeFile(weights, 'other'), async () => {
      await writeFile(weights, 'first')
      await rm(python)
    }]) {
      await change()
      await expect(service.resumeAllProcessing()).rejects.toThrow(/paused embedding encoder/)
      expect(service.processingStatus()).toMatchObject({ paused: true, phase: 'released', embedding: { workers: false } })
      expect(calls).toBe(dispatchedBeforeResume)
      expect(service.stats(base.id).chunkCount).toBe(0)
    }
    await writeFile(python, 'fixture')
    await service.resumeAllProcessing()
    expect((await pending).chunkCount).toBeGreaterThan(2)
    expect(calls).toBeGreaterThan(dispatchedBeforeResume)
  })

  it.each([true, false])('retains overlapping turns before a pool binds and releases each on idle (paused=%s)', async paused => {
    const service = await mountService()
    if (paused) await service.pauseAllProcessing()
    expect(service.beginInteractiveEmbedding('a')).toEqual({ paused })
    service.beginInteractiveEmbedding('a')
    service.beginInteractiveEmbedding('b')
    service.endInteractiveEmbedding('a')
    const owners = (service as unknown as { activeInteractiveAgents: Set<string> }).activeInteractiveAgents
    expect([...owners]).toEqual(['b'])
    service.endInteractiveEmbedding('b')
    expect(owners.size).toBe(0)
  })

  it.skipIf(process.platform === 'win32')('keeps settings available for a broken inventory and rejects an unsafe change before persistence', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-inventory-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'openvino_model.xml'), '<net/>')
    await symlink(join(dir, 'missing'), join(dir, 'tokenizer.json'))
    const service = await mountService({ embeddingProvider: 'local', localEmbeddingDevice: 'auto', localEmbeddingLanes: 'cpu:1', ovModelDir: dir, ovPython: process.execPath })
    expect(service.getConfig().localEmbeddingLanes).toBe('cpu:1')
    await expect(service.setConfig({ localEmbeddingLanes: 'cpu:2' })).rejects.toThrow()
    expect(service.getConfig().localEmbeddingLanes).toBe('cpu:1')
    await expect(service.setConfig({ ovPython: '/untrusted/python' })).rejects.toThrow(/host profile/)
    await service.setConfig({ localEmbeddingDevice: 'cpu' })
  })

  it('keeps identical accelerator artifacts portable and distinguishes the exact legacy path tag', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-portable-model-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const { mkdir } = await import('node:fs/promises')
    const { fingerprintRuntime } = await import('../src/knowledge/embedding-runtime.js')
    const config = (await mountService({})).getConfig()
    const fingerprint = async (location: string) => {
      const paths = ['primary', 'alternate', 'native'].map(key => join(root, location, key))
      for (const [index, path] of paths.entries()) {
        await mkdir(path, { recursive: true })
        await writeFile(join(path, 'config.json'), JSON.stringify({ index }))
      }
      return (await fingerprintRuntime(config, paths, false, undefined, paths[2]))!
    }
    const first = await fingerprint('first'), moved = await fingerprint('moved')
    expect(first.identity).toBe(moved.identity)
    expect(first.legacyIdentity).not.toBe(moved.legacyIdentity)
    expect(first.sharedIdentity).toBe(moved.sharedIdentity)
    await writeFile(join(root, 'moved', 'native', 'config.json'), 'different model')
    expect(moved.unchanged()).toBe(false)
    expect(first.unchanged()).toBe(true)
  })

  it.each(['cpu', 'igpu', 'npu'] as const)('allows a dormant main-only layout in single-device %s mode', async localEmbeddingDevice => {
    const service = await mountService({ localEmbeddingDevice: 'auto', localEmbeddingLanes: 'main', localEmbeddingMainGpu: true })
    await service.setConfig({ localEmbeddingDevice, localEmbeddingMainGpu: false })
    expect(service.getConfig()).toMatchObject({ localEmbeddingDevice, localEmbeddingLanes: 'main', localEmbeddingMainGpu: false })
    await expect(service.setConfig({ localEmbeddingDevice: 'auto' })).rejects.toThrow('main GPU')
    expect(service.getConfig().localEmbeddingDevice).toBe(localEmbeddingDevice)
    await service.setConfig({ localEmbeddingDevice: 'auto', localEmbeddingLanes: 'cpu:1' })
  })

  it.each(['main', 'invalid'])('falls back to CPU when startup lanes %s cannot start a worker', async localEmbeddingLanes => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-invalid-layout-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    for (const name of ['openvino_model.xml', 'openvino_model.bin', 'config.json', 'tokenizer_config.json', 'tokenizer.json']) {
      await writeFile(join(dir, name), '{}')
    }
    const service = await mountService({
      embeddingProvider: 'local', localEmbeddingDevice: 'auto', localEmbeddingLanes,
      localEmbeddingMainGpu: false, ovModelDir: dir, ovPython: process.execPath,
    })
    expect(service.embeddingStatus().backend).toBe('onnx')
    await service.pauseAllProcessing()
    await service.resumeAllProcessing()
    expect(service.embeddingStatus().backend).toBe('onnx')
    await service.setConfig({ localEmbeddingLanes: 'cpu:1' })
    expect(service.embeddingStatus().backend).toBe('pool')
  })

  it('binds accelerators to their model and worker settings and reopens the pool on a configuration change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-binding-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    await writeFile(join(dir, 'openvino_model.xml'), '<net/>')
    for (const file of ['config.json', 'tokenizer_config.json', 'tokenizer.json']) await writeFile(join(dir, file), '{ "fixture": true }')
    await writeFile(join(dir, 'openvino_model.bin'), 'a')
    const service = await mountService({
      embeddingProvider: 'local', localEmbeddingDevice: 'auto', localEmbeddingLanes: 'cpu:1',
      ovModelDir: dir, ovPython: process.execPath,
    })
    const owner = service as unknown as { runtimeFor(config: ReturnType<KnowledgeService['getConfig']>): import('../src/knowledge/embedding-runtime.js').EmbeddingRuntime | undefined }
    const config = service.getConfig()
    for (const localEmbeddingLanes of ['gpu', 'cpu:17', 'cpu:0', 'igpu,typo', 'npu,']) {
      await expect(service.setConfig({ localEmbeddingLanes })).rejects.toThrow('localEmbeddingLanes')
      await expect(service.createBase({ name: 'invalid', config: { localEmbeddingLanes } })).rejects.toThrow('localEmbeddingLanes')
    }
    await expect(service.setConfig({ localEmbeddingMainGpu: false, localEmbeddingLanes: 'gpu.1' })).rejects.toThrow('main GPU')
    expect(service.embeddingStatus()).toMatchObject({ configured: 'auto', layout: 'cpu:1', backend: 'pool', mainGpuAllowed: false })
    expect(service.setEmbeddingMainGpuAllowed(true)).toEqual({ supported: false, allowed: false })
    const model = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
    await service.setConfig({ embeddingProvider: 'none' })
    expect(owner.runtimeFor(config)).toBeUndefined()
    expect(await service.getLocalModelStatus(model)).toMatchObject({ model, status: 'ready', runtimeState: 'unloaded' })
    expect(owner.runtimeFor(config)).toBeUndefined()
    await service.setConfig({ embeddingProvider: 'local', embeddingModel: config.embeddingModel })
    const binding = owner.runtimeFor(config)!
    expect((await service.setupStatus()).steps[0]).toMatchObject({ id: 'embedding', state: 'ready' })
    expect(await service.getLocalModelStatus()).toMatchObject({ status: 'ready', runtimeState: 'unloaded' })
    const status = vi.spyOn(service, 'embeddingStatus').mockReturnValueOnce({
      ...service.embeddingStatus(), lanes: [{ qualified: true, enabled: true } as NonNullable<ReturnType<typeof service.embeddingStatus>['lanes']>[number]],
    })
    expect(await service.getLocalModelStatus()).toMatchObject({ status: 'ready', runtimeState: 'loaded' })
    status.mockRestore()
    const cpu = await service.createBase({ name: 'cpu override', config: { localEmbeddingDevice: 'cpu' } })
    expect((await service.getLocalModelStatus(undefined, cpu.id)).message).not.toContain('Accelerator')
    const { mkdir } = await import('node:fs/promises')
    await mkdir(dir + '-int8')
    cleanups.push(() => rm(dir + '-int8', { recursive: true, force: true }))
    await writeFile(join(dir + '-int8', 'config.json'), '{"unused":true}')
    expect(binding.unchanged()).toBe(true)
    const change = { localEmbeddingCpuReserve: 3, localEmbeddingCpuInstances: 2, localEmbeddingMainGpuMinFreeMiB: 4000 }
    const workers = service as unknown as { localEmbedder: { dispose(): Promise<void> }; store: { setConfigOverrides(): Promise<void> } }
    vi.spyOn(workers.localEmbedder, 'dispose').mockRejectedValueOnce(new Error('shutdown failed'))
    await expect(service.setConfig(change)).rejects.toThrow('shutdown failed')
    expect(service.getConfig()).toEqual(config)
    expect(owner.runtimeFor(config)?.identity).toBe(binding.identity)
    vi.spyOn(workers.store, 'setConfigOverrides').mockRejectedValueOnce(new Error('write failed'))
    await expect(service.setConfig(change)).rejects.toThrow('write failed')
    expect(service.getConfig()).toEqual(config)
    expect(owner.runtimeFor(config)?.identity).toBe(binding.identity)
    const previous = workers.localEmbedder
    await service.setConfig(change)
    expect(workers.localEmbedder).not.toBe(previous)
    expect(service.getConfig()).toMatchObject(change)
    expect(owner.runtimeFor(service.getConfig())?.identity).toBe(binding.identity)
    expect(owner.runtimeFor({ ...service.getConfig(), localModelCacheDir: 'new-cache' })?.identity).toBe(binding.identity)
    expect(owner.runtimeFor({ ...config, embeddingModel: 'another/model' })).toBeUndefined()
    expect(owner.runtimeFor({ ...config, localEmbeddingDevice: 'cpu' })).toBeUndefined()
    await writeFile(join(dir, 'openvino_model.bin'), 'b')
    expect(binding.unchanged()).toBe(false)
    expect((await service.setupStatus()).steps[0]).toMatchObject({
      state: 'error', manualRepair: true, detail: expect.stringContaining('Accelerator files changed'),
    })
    expect(await service.getLocalModelStatus()).toMatchObject({ status: 'error' })
    await service.pauseAllProcessing()
    expect(service.embeddingStatus()).toMatchObject({ configured: 'auto', layout: 'cpu:1', backend: 'paused' })
    await expect(service.resumeAllProcessing()).rejects.toThrow(/paused embedding encoder/)
    await writeFile(join(dir, 'openvino_model.bin'), 'a')
    await service.resumeAllProcessing()
    const weights = owner.runtimeFor(service.getConfig())!
    expect(weights.identity).toEqual(binding.identity)
    await writeFile(join(dir, 'tokenizer.json'), '{}')
    expect(weights.unchanged()).toBe(false)
    await service.setConfig({ localEmbeddingLanes: 'cpu:2' })
    expect(service.embeddingStatus().lanes).toHaveLength(resolveEmbeddingCpuTopology({ instances: 2 }).count)
    expect(service.getConfig().localEmbeddingLanes).toBe('cpu:2')
    expect(owner.runtimeFor(service.getConfig())?.identity).not.toEqual(weights.identity)
    await service.setConfig({ localEmbeddingDevice: 'cpu' })
    expect(service.processingStatus().embedding.workers).toBe(false)
  })

  it('disposes the embedding pool on pause and rebuilds it on resume', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-pause-model-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
    await writeFile(join(dir, 'openvino_model.xml'), '<net/>')
    for (const file of ['config.json', 'tokenizer_config.json', 'tokenizer.json']) await writeFile(join(dir, file), '{ "fixture": true }')
    await writeFile(join(dir, 'openvino_model.bin'), 'weights')
    const service = await mountService({
      embeddingProvider: 'local',
      localEmbeddingDevice: 'auto',
      localEmbeddingLanes: 'cpu:1',
      ovModelDir: dir,
      ovPython: process.execPath,
    })
    expect(service.processingStatus().embedding.workers).toBe(true)
    const fake = { dispose: vi.fn(async () => {}), status: () => ({}), embed: async () => [] }
    ;(service as unknown as { localEmbedder: unknown }).localEmbedder = fake
    const paused = await service.pauseAllProcessing()
    expect(paused.disposedEmbedder).toBe(true)
    expect(fake.dispose).toHaveBeenCalledTimes(1)
    expect(service.processingStatus().embedding.workers).toBe(false)

    const resumed = await service.resumeAllProcessing()
    expect(resumed.embedderRestored).toBe(true)
    expect(service.processingStatus().embedding.workers).toBe(true)
  })
})

describe('processing pause (HTTP)', () => {
  it('rejects malformed first batches and paused upload setup before creating a default base', async () => {
    const service = await mountService()
    const root = await startServer(service)
    const good = { fileName: 'good.md', contentBase64: 'YWJj' }
    for (const contentBase64 of ['SGVsbG8=V29ybGQ=', 'a', 'YQ=', 'YQ=X', 'YQ===', 'Y?==', 'YR==', 'YWK=']) {
      const files = [good, { fileName: 'bad.md', contentBase64 }]
      expect((await call(root, 'POST', '/import', { body: { files } })).status).toBe(400)
    }
    expect((await call(root, 'POST', '/import', { body: { files: [good], parentDirectoryId: 'stale' } })).status).toBe(404)
    expect(service.getDefaultBaseId()).toBeUndefined()
    for (const files of [[{ fileName: 'missing.md' }], [good, null], [good, {}]]) {
      expect((await call(root, 'POST', '/import', { body: { files } })).status).toBe(400)
    }
    await service.pauseAllProcessing()
    const response = await call(root, 'POST', '/bases', { body: { name: 'blocked', forUpload: true } })
    expect(response.status).toBe(409)
    expect(response.body.error?.code).toBe('processing_paused')
    expect(service.listBases()).toHaveLength(0)
    await service.resumeAllProcessing()
    const detected = await call(root, 'POST', '/import', { body: { files: [{ fileName: 'a.txt' }], conflict: 'detect' } })
    expect(detected.body.value).toMatchObject({ status: 'clean' })
  })

  it('rejects truncated replacement payloads without changing the publication', async () => {
    const service = await mountService()
    const root = await startServer(service)
    const { id } = await service.createBase({ name: 'uploads' })
    const original = await service.addFileDocument({ baseId: id, fileName: 'policy.md', contentBase64: 'SGVsbG8=' })
    await service.waitForIdle()
    const bad = { fileName: 'policy.md', contentBase64: 'SGVsbG8=V29ybGQ=', conflict: 'replace' }
    const batch = { files: [{ fileName: 'first.md', contentBase64: 'YQ==' }, bad], conflict: 'replace' }
    expect((await call(root, 'POST', `/bases/${id}/files-batch`, { body: batch })).status).toBe(400)
    expect((await call(root, 'POST', `/bases/${id}/documents`, { body: bad })).status).toBe(400)
    expect(service.listDocuments(id).map(doc => doc.id)).toEqual([original.id])
    expect(service.listChunks(original.id)[0]?.text).toBe('Hello')
  })

  it('keeps drive counts when the original listing exceeds the receipt budget', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'drive' })
    const root = await startServer(service)
    const operationId = 'large-drive-receipt'
    const items = Array.from({ length: 2000 }, () => ({ action: 'created' as const, path: 'a'.repeat(300) }))
    vi.spyOn(service, 'syncSharePointBase').mockResolvedValue({
      baseId, status: 'synced', startedAt: 10, finishedAt: 11, items, created: items.length, unchanged: 0,
      updated: 0, deleted: 0, failed: 0, deltaCommitted: true, truncated: false,
    })
    const sync = await call(root, 'POST', `/bases/${baseId}/sharepoint/sync`, { body: { operationId } })
    expect(sync.body.value).toMatchObject({ items: expect.any(Array) })
    expect((sync.body.value as { items: unknown[] }).items).toHaveLength(items.length)
    expect((await call(root, 'GET', `/operations/${operationId}`)).body.value)
      .toMatchObject({ state: 'completed', result: { created: 2000, items: [], deltaCommitted: true } })
  })

  it('requires the panel header for pause/resume mutations in trusted-local mode', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'http' })
    const root = await startServer(service)

    expect((await call(root, 'GET', '/processing')).body.value).toMatchObject({ paused: false })
    const unguarded = await call(root, 'POST', '/processing/pause', { panel: false })
    expect(unguarded.status).toBe(403)
    expect(unguarded.body.error?.message).toContain('knowledge panel')
    const guarded = await call(root, 'POST', '/processing/pause')
    expect(guarded.status).toBe(200)
    expect(guarded.body.value).toMatchObject({ paused: true })

    const operationId = 'paused-document-at-admission'
    const upload = await call(root, 'POST', `/bases/${base.id}/documents`, { body: { operationId, title: 'blocked', content: 'blocked' } })
    expect(upload.status).toBe(409)
    expect(upload.body.error?.code).toBe('processing_paused')
    expect((await call(root, 'GET', `/operations/${operationId}`)).body.value).toEqual({ state: 'unknown' })

    const tracked = 'paused-after-operation-tracking'
    const folder = await call(root, 'POST', `/bases/${base.id}/directories`, { body: { operationId: tracked, title: 'blocked' } })
    expect(folder.status).toBe(409)
    expect((await call(root, 'GET', `/operations/${tracked}`)).body.value)
      .toMatchObject({ state: 'failed', status: 409, code: 'processing_paused' })

    const resumed = await call(root, 'POST', '/processing/resume')
    expect(resumed.status).toBe(200)
    expect(resumed.body.value).toMatchObject({ paused: false })
  })

  it('requires the settings permission and returns 409 for paused imports', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-pause-auth-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
    const users = join(dir, 'users.json')
    const policy = join(dir, 'policy.json')
    await writeFile(users, JSON.stringify({
      users: {
        admin: { password: 'admin-pw', groups: ['KB-Admins'], paths: ['**'] },
        reader: { password: 'reader-pw', groups: ['KB-Readers', 'KB-Policy'], paths: ['**'] },
      },
    }))
    await writeFile(policy, JSON.stringify({
      read: ['KB-Readers'], settings: ['KB-Admins'], sync: ['KB-Admins'], models: ['KB-Admins'], policy: ['KB-Admins', 'KB-Policy'],
    }))
    const service = await mountService({ authMode: 'ad', adBackend: 'mock', adMockFile: users, adGroupPolicyFile: policy })
    const base = await service.createBase({ name: 'auth' })
    const root = await startServer(service)

    const readerLogin = await call(root, 'POST', '/auth/login', { body: { username: 'reader', password: 'reader-pw' } })
    expect(readerLogin.status).toBe(200)
    expect(readerLogin.body.value).toMatchObject({ canConfigure: false })
    const readerCookie = cookieOf(readerLogin.headers)
    expect((await call(root, 'GET', '/processing', { cookie: readerCookie })).status).toBe(403)
    const diagnostic = vi.spyOn(service, 'embeddingStatus').mockReturnValue({
      configured: 'auto', layout: 'auto', backend: 'pool', modelDir: '/secret/model',
      lanes: [{ device: 'GPU.1', backend: 'cuda', enabled: true, qualified: true, calibrated: true,
        pending: 0, completed: 0, texts: 0, textsPerSecond: 0, modelDir: '/secret/fallback', lastError: '/secret/trace', blockedReason: '/secret/probe' }],
    })
    const reader = await call(root, 'GET', '/embeddings/status', { cookie: readerCookie })
    expect(reader.status).toBe(200)
    expect(JSON.stringify(reader.body.value)).not.toContain('/secret')
    diagnostic.mockRestore()
    expect((await call(root, 'POST', '/processing/pause', { cookie: readerCookie })).status).toBe(403)

    const adminLogin = await call(root, 'POST', '/auth/login', { body: { username: 'admin', password: 'admin-pw' } })
    expect(adminLogin.status).toBe(200)
    const adminCookie = cookieOf(adminLogin.headers)
    expect((await call(root, 'GET', '/processing', { cookie: adminCookie })).status).toBe(200)
    expect((await call(root, 'POST', '/processing/pause', { cookie: adminCookie })).status).toBe(200)
    const upload = await call(root, 'POST', `/bases/${base.id}/documents`, {
      cookie: adminCookie,
      body: { title: 'blocked', content: 'blocked' },
    })
    expect(upload.status).toBe(409)
    expect(upload.body.error?.code).toBe('processing_paused')
    expect((await call(root, 'POST', '/processing/resume', { cookie: adminCookie })).status).toBe(200)
  })
})
