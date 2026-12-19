/**
 * Directory imports used to run strictly sequentially, which left the
 * out-of-process embedding worker idle between documents. `runDirectoryImport`
 * now runs a small bounded pool of independent documents; the pool must not
 * change the resulting chunks, must isolate per-file failures, and must stop
 * scheduling new files once the job is cancelled.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { inflateRawSync } from 'node:zlib'
import { createHash, randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, mkdtemp, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { recordExport, recoverExports } from '../src/knowledge/export-recovery.js'
import { sourceBufferBudget } from '../src/knowledge/source-files.js'
import { hashEmbeddingText } from '../src/knowledge/chunkdb.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeService as KnowledgeServiceType } from '../src/knowledge/index.js'
import { KnowledgeService } from '../src/knowledge/index.js'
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

/** Deterministic 4-dim vector: the same chunk text always embeds the same way. */
function vectorFor(text: string): number[] {
  const hex = hashEmbeddingText(text)
  const parts = [0, 1, 2, 3].map(index => (parseInt(hex.slice(index * 2, index * 2 + 2), 16) ?? 0) / 255 + 0.1)
  const norm = Math.sqrt(parts.reduce((sum, value) => sum + value * value, 0))
  return parts.map(value => value / norm)
}

const TEST_CONFIG: Config = {
  embeddingProvider: 'openai',
  embeddingBaseUrl: 'http://embed.invalid/v1',
  embeddingModel: 'test-embedding',
  embeddingApiKey: 'test-key',
  rerankModel: '',
  rerankBaseUrl: '',
  rerankApiKey: '',
  localRerankTimeoutMs: 60000,
  smartChunk: true,
  chunkSeparator: '\n\n',
  // Small chunks so every fixture exercises several batch writes per document.
  chunkSize: 240,
  chunkOverlap: 40,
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

type Mounted = { service: KnowledgeServiceType }

const dirs: string[] = []
const fibers: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  vi.unstubAllGlobals()
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
})

async function mount(importConcurrency?: number, integrityScanMinutes = 0): Promise<Mounted> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-import-concurrency-'))
  dirs.push(dir)
  vi.stubEnv('DSH_HOME', dir)
  // The real OpenAI-compatible path is exercised, but the HTTP response is a
  // deterministic local stub: no network, no model download, repeatable chunks.
  vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit | undefined) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { input?: string[] }
    return new Response(JSON.stringify({ data: (body.input ?? []).map(text => ({ embedding: vectorFor(text) })) }))
  }))
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, {
    ...TEST_CONFIG,
    integrityScanMinutes,
    ...(importConcurrency !== undefined ? { importConcurrency } : {}),
    chunkStorePath: join(dir, 'chunks.sqlite'),
  })
  fibers.push(fiber)
  return { service: ctx.get('knowledge') as KnowledgeServiceType }
}

async function waitFor(predicate: () => boolean, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for directory import')
    await new Promise(resolve => setTimeout(resolve, 20))
  }
}

/** Wait for the detached boot resume pass: a tree import writes its intent
 *  record before its sync, and a still-running boot pass could otherwise pick
 *  that record up and race the same tree. */
async function waitForBootResumePass(service: KnowledgeServiceType): Promise<void> {
  const directory = (service as unknown as { resumeStore: { directory: string } }).resumeStore.directory
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    try {
      const names = await readdir(directory)
      if (!names.some(name => name.startsWith('.resume-'))) {
        // Give the detached pass one more turn to start before declaring it
        // done (it may not have reached acquireLock yet).
        await new Promise(resolve => setTimeout(resolve, 50))
        const again = await readdir(directory)
        if (!again.some(name => name.startsWith('.resume-'))) return
      }
    } catch {
      // Directory not created yet: the pass has not reached acquireLock.
    }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('timed out waiting for the boot resume pass')
}

async function makeScanDir(name: string, files: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `kb-import-${name}-`))
  dirs.push(dir)
  for (const [fileName, content] of Object.entries(files)) {
    await writeFile(join(dir, fileName), content, 'utf8')
  }
  return dir
}

/** Content long enough to produce several 240-char chunks with headings. */
function markdownFor(index: number): string {
  const paragraphs: string[] = []
  for (let p = 0; p < 4; p += 1) {
    paragraphs.push(`## Section ${p + 1}\n\nDocument ${index} paragraph ${p + 1}: ` + `token${index}x${p} `.repeat(18).trim())
  }
  return `# Document ${index}\n\n` + paragraphs.join('\n\n')
}

function chunkSnapshot(service: KnowledgeServiceType, baseId: string): Array<{
  fileName: string
  status: string | undefined
  embedded: boolean
  chunks: Array<{ index: number; text: string; heading?: string; context?: string; embedding?: number[] }>
}> {
  return service.listDocuments(baseId)
    .filter(doc => doc.sourceType === 'file')
    .sort((left, right) => (left.fileName ?? left.title).localeCompare(right.fileName ?? right.title))
    .map(doc => ({
      fileName: doc.fileName ?? doc.title,
      status: doc.status,
      embedded: doc.embedded,
      chunks: service.listChunks(doc.id).map(chunk => ({
        index: chunk.index,
        text: chunk.text,
        ...(chunk.heading !== undefined ? { heading: chunk.heading } : {}),
        ...(chunk.context !== undefined ? { context: chunk.context } : {}),
        ...(chunk.embedding !== undefined ? { embedding: chunk.embedding } : {}),
      })),
    }))
}

describe('headless indexing history', () => {
  it('evicts completed and failed progress on the maintenance timer without a status request', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval')
    try {
      const { service } = await mount()
      const history = service as unknown as { progressLinger: Map<string, { expireAt: number }>; indexingFailures: Map<string, { expireAt: number }> }
      for (const map of [history.progressLinger, history.indexingFailures]) {
        map.set('old', { expireAt: Date.now() - 1 })
        map.set('current', { expireAt: Date.now() + 15000 })
      }
      const timer = intervals.mock.calls.find(([, delay]) => delay === 30000)?.[0]
      expect(typeof timer).toBe('function')
      ;(timer as () => void)()
      for (const map of [history.progressLinger, history.indexingFailures]) expect([...map.keys()]).toEqual(['current'])
    } finally { intervals.mockRestore() }
  })
})

describe('staged replacement controls', () => {
  it('skips a busy replacement in both sweep modes and rejects direct reindex', async () => {
    const { service } = await mount()
    const { id: baseId } = await service.createBase({ name: 'Busy' })
    const file = (s: string) => ({ baseId, fileName: 'note.txt', contentBase64: Buffer.from(s).toString('base64') })
    const original = await service.addFileDocument(file('old text'))
    await service.waitForIdle()
    let release!: () => void
    const blocked = new Promise<void>(resolve => { release = resolve })
    const fetcher = vi.mocked(fetch)
    const send = fetcher.getMockImplementation()!
    fetcher.mockImplementationOnce(async (...args) => { await blocked; return send(...args) })
    const pending = service.addFileDocument({ ...file('new text'), conflict: 'replace' })
    try {
      await waitFor(() => service.indexingStatus().some(row => row.status === 'running' && row.phase === 'embedding'))
      await expect(service.reindexBase(baseId)).resolves.toMatchObject({ reindexed: 0, skipped: 1, failed: 0 })
      await expect(service.reindexDocuments([original.id])).resolves.toMatchObject({ skipped: 1 })
      await expect(service.reindexDocument(original.id)).rejects.toThrow(/still being indexed/)
      await expect(service.renameDocument(original.id, 'stale title')).rejects.toThrow(/Finish indexing/)
      const job = await service.startReindexBase(baseId)
      await waitFor(() => !!service.reindexJobStatus(job.jobId)?.done)
      expect(service.reindexJobStatus(job.jobId)).toMatchObject({ skipped: 1, imported: 0 })
    } finally {
      release()
      await pending
    }
  })

  it('reports a failed replacement on the original and retires its history after success', async () => {
    const { service } = await mount()
    const { id: baseId } = await service.createBase({ name: 'History' })
    const file = (s: string) => ({ baseId, fileName: 'note.txt', contentBase64: Buffer.from(s).toString('base64') })
    const original = await service.addFileDocument(file('original text'))
    await service.waitForIdle()
    const replacement = { ...file('new text'), conflict: 'replace' as const }
    vi.mocked(fetch).mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] })))
    await expect(service.addFileDocument(replacement)).rejects.toThrow(/embedding failed/)
    expect(service.indexingStatus()).toMatchObject([{ docId: original.id, status: 'failed', phase: 'embedding' }])
    const published = await service.addFileDocument(replacement)
    expect(service.indexingStatus()).toMatchObject([{ docId: published.id, status: 'completed' }])
    await service.deleteDocument(published.id)
    expect(service.indexingStatus()).toEqual([])
  })

  it.each(['extract', 'embed', 'paused'] as const)('cancels or deletes by visible ID during %s', async stage => {
    for (const action of ['cancel', 'delete']) {
      const { service } = await mount()
      const { id: baseId } = await service.createBase({ name: 'Replace' })
      const file = (s: string) => ({ baseId, fileName: 'note.txt', contentBase64: Buffer.from(s).toString('base64') })
      const original = await service.addFileDocument(file('keep original'))
      await service.waitForIdle()
      const internal = service as unknown as {
        store: import('../src/knowledge/store.js').Store
        extractDocumentText(input: { signal: AbortSignal }): Promise<unknown>
      }
      let active: AbortSignal | undefined
      const block = (signal: AbortSignal) => new Promise<never>((_, reject) => {
        active = signal
        signal.throwIfAborted()
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
      if (stage === 'embed') {
        vi.mocked(fetch).mockImplementationOnce((_url, init) => block(init!.signal!))
      } else {
        vi.spyOn(internal, 'extractDocumentText').mockImplementationOnce(input => block(input.signal))
      }
      const pending = service.addFileDocument({ ...file('new text'), conflict: 'replace' }).then(() => 'published', () => 'stopped')
      await waitFor(() => !!active)
      if (stage === 'paused') await service.pauseAllProcessing()
      try {
        expect(service.listDocuments(baseId)[0]).toMatchObject({ id: original.id, status: 'processing' })
        expect(service.indexingStatus().filter(x => x.status === 'running').map(x => x.docId)).toEqual([original.id])
        if (action === 'delete') await service.deleteDocument(original.id)
        else expect(await service.cancelProcessing(original.id)).toEqual({ cancelled: true })
        expect(active?.aborted).toBe(true)
        expect(await pending).toBe('stopped')
        expect(service.indexingStatus().some(row => row.status === 'running')).toBe(false)
        const rows = internal.store.listDocuments(baseId)
        expect(rows.map(doc => doc.rawText)).toEqual(action === 'delete' ? [] : ['keep original'])
      } finally {
        if (stage === 'paused') await service.resumeAllProcessing()
      }
    }
  })
})

describe('single base export', () => {
  it('archives originals, parsed evidence and vectors without other bases or provider credentials', async () => {
    const { service } = await mount()
    const dir = await makeScanDir('export', {})
    const { id } = await service.createBase({ name: 'Only this base', config: { embeddingApiKey: 'exclude-this-setting' } })
    const other = await service.createBase({ name: 'Other' })
    await service.addTextDocument({ baseId: other.id, title: 'unrelated', content: 'other-base-marker' })
    const text = markdownFor(0).repeat(35)
    const file = await service.addFileDocument({ baseId: id, fileName: 'hello.md', contentBase64: Buffer.from(text).toString('base64') })
    await service.waitForIdle()
    const out = await service.exportBase(id, dir)
    expect(service.processingStatus().paused).toBe(false)
    expect(out).toMatchObject({ documents: 1, originals: 1, resumeFailed: false })
    expect(out.vectors).toBeGreaterThan(128)
    const bytes = await readFile(out.path)
    expect(bytes.length).toBe(out.bytes)
    expect(bytes.subarray(0, 6).toString('hex')).toBe('377abcaf271c')
    const tar = inflateRawSync(bytes.subarray(32, 32 + Number(bytes.readBigUInt64LE(12))))
    expect(createHash('sha256').update(tar).digest('hex')).toBe(out.tarSha256)
    expect(tar.includes('exclude-this-setting')).toBe(false)
    expect(tar.includes('other-base-marker')).toBe(false)
    const members = new Map<string, Buffer>()
    for (let at = 0; tar[at];) {
      const header = Buffer.from(tar.subarray(at, at + 512))
      const checksum = parseInt(header.toString('ascii', 148, 154), 8)
      header.fill(0x20, 148, 156)
      expect(header.reduce((sum, byte) => sum + byte, 0)).toBe(checksum)
      const name = tar.toString('utf8', at, tar.indexOf(0, at))
      const size = parseInt(tar.toString('ascii', at + 124, at + 135), 8)
      members.set(name, tar.subarray(at + 512, at + 512 + size))
      at += 512 + Math.ceil(size / 512) * 512
    }
    expect(members.get('documents/0/original.bin')?.toString()).toBe(text)
    expect(JSON.parse(members.get('documents/0/document.json')!.toString()).id).toBe(file.id)
    expect(members.get('documents/0/parsed.json')).toBeDefined()
    expect(members.get('documents/0/vectors-128.f32')?.length).toBeGreaterThan(0)
    expect(JSON.parse(members.get('manifest.json')!.toString())).toMatchObject({ vectors: out.vectors, chunks: out.chunks })
    expect(await readdir(dir)).toHaveLength(1)
  })

  it('rejects a truncated legacy original even without a digest', async () => {
    const { service } = await mount()
    await waitForBootResumePass(service)
    const { id: baseId } = await service.createBase({ name: 'Legacy' })
    const dir = await makeScanDir('legacy-size', {})
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const id = randomUUID()
    const rawFilePath = await store.raw!.write(baseId, id, '.txt', Buffer.from('truncated'))
    await store.putDocument({ id, baseId, title: 'Legacy', sourceType: 'file', fileName: 'legacy.txt',
      rawFilePath, fileSize: 85, charCount: 0, chunkCount: 0, createdAt: Date.now() })
    await expect(service.exportBase(baseId, dir)).rejects.toThrow(/retained original/)
    expect(service.processingStatus().paused).toBe(false)
    expect(await readdir(dir)).toEqual([])
  })

  it('recovers a dead writer without touching live, replaced or published files', async () => {
    const root = await makeScanDir('journal', {})
    const directory = await realpath(await makeScanDir('interrupted-export', {}))
    const warn = vi.fn()
    const fixture = async (active = false) => {
      const token = randomUUID()
      const path = join(directory, '.knowledge-' + token + '.part')
      const file = await open(path, 'wx')
      const record = await recordExport(root, directory, token, file)
      await file.writeFile('test archive')
      await file.close()
      if (!active) {
        const data = JSON.parse(await readFile(record, 'utf8'))
        await writeFile(record, JSON.stringify({ ...data, pid: 2147483647 }))
      }
      return { path, record }
    }
    const live = await fixture(true)
    const dead = await fixture()
    const other = await fixture()
    const final = join(directory, 'published.tar.7z')
    await link(dead.path, final)
    await rename(other.path, other.path + '.moved')
    await writeFile(other.path, 'replacement')
    await recoverExports(root, warn)
    expect(warn).toHaveBeenCalledOnce()
    expect(await readFile(final, 'utf8')).toBe('test archive')
    expect(await readFile(live.path, 'utf8')).toBe('test archive')
    expect(await readFile(other.path, 'utf8')).toBe('replacement')
    await expect(readFile(dead.record)).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(readFile(dead.path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('excludes recovery copies and marks pending uploads without changing finished empty files', async () => {
    const { service } = await mount()
    await waitForBootResumePass(service)
    const dir = await makeScanDir('reference-export', {})
    const { id: baseId } = await service.createBase({ name: 'References' })
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const paths: string[] = []
    for (const title of ['interrupted', 'failed', 'queued', 'empty']) {
      const id = randomUUID()
      const externalOriginal = title === 'interrupted' || title === 'failed'
      const data = Buffer.from(externalOriginal ? 'temporary recovery copy' : 'stored-' + title)
      const rawFilePath = await store.raw!.write(baseId, id, '.txt', data)
      if (externalOriginal) paths.push(rawFilePath)
      await store.putDocument({ id, baseId, title, sourceType: 'file', fileName: title + '.txt',
        externalOriginal, rawFilePath, fileSize: externalOriginal ? 1000000 : data.length,
        sourcePath: externalOriginal ? '/external/' + title : undefined,
        incomplete: title === 'queued' ? undefined : title === 'interrupted',
        errorCode: title === 'failed' ? 'parse_failed' : undefined,
        charCount: 0, chunkCount: 0, createdAt: Date.now() })
    }
    const out = await service.exportBase(baseId, dir)
    expect(out).toMatchObject({ documents: 4, originals: 2, external: 2, incomplete: 2 })
    const bytes = await readFile(out.path)
    const tar = inflateRawSync(bytes.subarray(32, 32 + Number(bytes.readBigUInt64LE(12))))
    for (const path of paths) expect(tar.includes(path)).toBe(false)
    expect(tar.includes('temporary recovery copy')).toBe(false)
    expect(tar.includes('stored-queued')).toBe(true)
    expect(tar.includes('/external/interrupted')).toBe(true)
    const rows = tar.toString().split('\0').filter(s => s.startsWith('{')).map(s => JSON.parse(s))
    expect(rows.find(row => row.title === 'queued')).toMatchObject({ incomplete: true })
    expect(rows.find(row => row.title === 'empty')).toMatchObject({ incomplete: false })
  })

  it('closes cancellation before workers resume and keeps the published result', async () => {
    const { service } = await mount()
    const dir = await makeScanDir('late-cancel', {})
    const { id } = await service.createBase({ name: 'Late cancel' })
    const exportId = randomUUID()
    const internal = service as unknown as { resumeLocked(): Promise<unknown> }
    const resume = internal.resumeLocked.bind(service)
    const observed: unknown[] = []
    vi.spyOn(internal, 'resumeLocked').mockImplementationOnce(async () => {
      observed.push(service.processingStatus().exporting?.cancellable, service.cancelBaseExport(id, exportId))
      return resume()
    })
    const out = await service.exportBase(id, dir, undefined, undefined, exportId)
    expect(observed).toEqual([false, { cancelled: false }])
    expect(out.resumeFailed).toBe(false)
    expect(service.processingStatus().paused).toBe(false)
    expect((await readFile(out.path)).length).toBe(out.bytes)
  })

  it('preserves a prior pause, rejects conflicting actions and cleans up on cancellation or missing originals', async () => {
    const { service } = await mount()
    const dir = await makeScanDir('cancel-export', {})
    const { id } = await service.createBase({ name: 'Export' })
    const file = await service.addFileDocument({ baseId: id, fileName: 'x.txt', contentBase64: Buffer.from('sample').toString('base64') })
    await service.waitForIdle()
    await service.pauseAllProcessing()
    const out = await service.exportBase(id, dir)
    expect(service.processingStatus().paused).toBe(true)
    await service.resumeAllProcessing()
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const raw = store.raw!
    const get = raw.size.bind(raw)
    const exportId = 'export-job-12345678'
    vi.spyOn(raw, 'size').mockImplementationOnce(async path => {
      expect(service.processingStatus()).toMatchObject({ paused: true, phase: 'released' })
      await expect(service.resumeAllProcessing()).rejects.toThrow(/export/)
      await expect(service.exportBase(id, dir)).rejects.toThrow(/already/)
      expect(service.cancelBaseExport(id, 'old')).toEqual({ cancelled: false })
      expect(service.cancelBaseExport(id, exportId)).toEqual({ cancelled: true })
      return get(path)
    })
    await expect(service.exportBase(id, dir, undefined, undefined, exportId)).rejects.toMatchObject({ code: 'export_cancelled' })
    expect(service.processingStatus().paused).toBe(false)
    await raw.delete(store.getDocument(file.id)!.rawFilePath!)
    await expect(service.exportBase(id, dir)).rejects.toThrow(/retained original/)
    expect(service.processingStatus().paused).toBe(false)
    expect(await readdir(dir)).toHaveLength(1)
    expect((await readFile(out.path)).length).toBe(out.bytes)
  })
})

describe('file integrity sweeps', () => {
  it('is disabled by default', async () => {
    expect((await mount()).service.integrityStatus()).toBeUndefined()
  })

  it('checks content, not just length, parks on pause, repairs lost vectors and keeps missing sources', async () => {
    const { service } = await mount(2, 60)
    await waitForBootResumePass(service)
    const { id } = await service.createBase({ name: 'Integrity' })
    const dir = await makeScanDir('integrity', { 'changed.txt': 'First text', 'missing.txt': 'Keep this', 'same.txt': 'Stable' })
    await service.importDirectoryTree(id, dir)
    const { integrity, store } = service as unknown as {
      integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker
      store: import('../src/knowledge/store.js').Store
    }
    const row = (name: string) => service.listDocuments(id).find(doc => doc.fileName === name)!
    const stable = row('same.txt')
    const original = row('changed.txt')
    await service.pauseAllProcessing()
    await writeFile(join(dir, 'changed.txt'), 'Other text')
    await rm(join(dir, 'missing.txt'))
    const run = integrity.run()
    expect(integrity.run()).toBe(run)
    await new Promise(resolve => setTimeout(resolve, 25))
    expect(service.integrityStatus()).toMatchObject({ running: true, repaired: 0, verified: 0, attention: 0 })
    await service.resumeAllProcessing()
    await run
    expect(service.integrityStatus()).toMatchObject({ running: false, repaired: 1, verified: 1, attention: 1 })
    expect(store.listChunksByDoc(original.id)[0]?.text).toContain('Other text')
    expect(store.listChunksByDoc(row('missing.txt').id)[0]?.text).toContain('Keep this')
    expect(row('same.txt').updatedAt).toBe(stable.updatedAt)
    const chunks = store.listChunksByDoc(stable.id)
    await store.putChunks(chunks.map(({ embedding, ...rest }) => rest))
    await integrity.run()
    expect(service.integrityStatus()).toMatchObject({ repaired: 1, verified: 1, attention: 1 })
    expect(store.vectorProgress(id, [stable.id]).vectors).toBe(chunks.length)
    await integrity.run()
    expect(service.integrityStatus()).toMatchObject({ verified: 2, repaired: 0, attention: 1 })
  })

  it('never refreshes a stale path during an interrupted move', async () => {
    const { service } = await mount(2, 60)
    const { id } = await service.createBase({ name: 'Move' })
    const first = await makeScanDir('before', { 'note.md': 'Original content' })
    const second = await makeScanDir('after', { 'note.md': 'Moved content' })
    const { sourceId } = await service.importDirectoryTree(id, first)
    const { integrity, store } = service as unknown as {
      integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker
      store: import('../src/knowledge/store.js').Store
    }
    const fail = vi.spyOn(store, 'commitDocumentGeneration').mockRejectedValueOnce(new Error('interruption'))
    await expect(service.setBaseSourcePath(id, sourceId, second)).rejects.toThrow(/unresolved/)
    fail.mockRestore()
    await writeFile(join(first, 'note.md'), 'Retired volume')
    await integrity.run()
    expect(integrity.status()).toMatchObject({ deferred: 1, repaired: 0 })
    expect(store.listDocuments(id).find(row => row.fileName === 'note.md')?.rawText).toContain('Original content')
    await service.setBaseSourcePath(id, sourceId, second)
    await integrity.run()
    expect(integrity.status()).toMatchObject({ verified: 1 })
  })

  it('interrupts a blocked integrity read when deleting its base', async () => {
    const { service } = await mount(2, 60)
    await waitForBootResumePass(service)
    const { id } = await service.createBase({ name: 'Remove tracked folder' })
    const dir = await makeScanDir('blocked-read', { 'note.txt': 'Original' })
    await service.importDirectoryTree(id, dir)
    const { integrity } = service as unknown as { integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker }
    const release = await sourceBufferBudget.acquire(sourceBufferBudget.limit)
    const acquire = vi.spyOn(sourceBufferBudget, 'acquire')
    const run = integrity.run()
    let removal: Promise<void> | undefined
    try {
      await waitFor(() => acquire.mock.calls.length > 0, 2000)
      const signal = acquire.mock.calls[0]![1]
      removal = service.deleteBase(id)
      expect(signal?.aborted).toBe(true)
      await removal
    } finally {
      release()
      acquire.mockRestore()
      await Promise.all([run, removal])
    }
    expect(integrity.status()).toMatchObject({ deferred: 1, attention: 0 })
  })

  it('interrupts a blocked repair when deleting its parent directory', async () => {
    const { service } = await mount(2, 60)
    const { id } = await service.createBase({ name: 'Delete' })
    const dir = await makeScanDir('blocked', { 'note.txt': 'Original' })
    const { sourceId } = await service.importDirectoryTree(id, dir)
    const internal = service as unknown as {
      integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker
      extractDocumentText(input: { signal: AbortSignal }): Promise<never>
    }
    await writeFile(join(dir, 'note.txt'), 'Changed')
    const blocked = vi.spyOn(internal, 'extractDocumentText').mockImplementationOnce(({ signal }) =>
      new Promise<never>((_, reject) => {
        signal.throwIfAborted()
        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
      }))
    const run = internal.integrity.run()
    await waitFor(() => blocked.mock.calls.length > 0)
    await service.deleteDocument(sourceId, { recursive: true })
    await run
    expect(internal.integrity.status()).toMatchObject({ deferred: 1, attention: 0 })
    expect(service.listDocuments(id)).toHaveLength(0)
  })

  it('keeps cancelled failed uploads out of integrity repair until an explicit reparse', async () => {
    const { service } = await mount(2, 60)
    await waitForBootResumePass(service)
    const { id: baseId } = await service.createBase({ name: 'Interrupted' })
    const internal = service as unknown as {
      integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker
      store: import('../src/knowledge/store.js').Store
      extractDocumentText(input: { signal: AbortSignal }): Promise<unknown>
    }
    const extract = vi.spyOn(internal, 'extractDocumentText').mockRejectedValueOnce(new Error('Initial parse failed'))
    const file = await service.addFileDocument({ baseId, fileName: 'retry.txt', contentBase64: Buffer.from('test upload').toString('base64') })
    await service.waitForIdle()
    const current = () => internal.store.getDocument(file.id)!
    expect(current().errorCode).toBe('parse_failed')
    extract.mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
      signal.throwIfAborted()
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const started = service.reindexDocument(file.id, { mode: 'reparse' }).catch(() => undefined)
    await waitFor(() => extract.mock.calls.length === 2)
    expect(await service.cancelProcessing(file.id)).toEqual({ cancelled: true })
    await started
    expect(current().errorCode).toBe('interrupted')
    await internal.integrity.run()
    expect(extract).toHaveBeenCalledTimes(2)
    expect(internal.integrity.status()).toMatchObject({ deferred: 1, repaired: 0 })
    await service.reindexDocument(file.id, { mode: 'reparse' })
    expect(current().errorCode).toBeUndefined()
    expect(current().chunkCount).toBeGreaterThan(0)
  })

  it.each([true, false])('preserves lexical chunks after cancelled vector repair with prior errors = %s', async priorError => {
    const { service } = await mount(2, 60)
    await waitForBootResumePass(service)
    const { id: baseId } = await service.createBase({ name: 'Cancelled embeddings' })
    const file = await service.addFileDocument({ baseId, fileName: 'lexical.txt', contentBase64: Buffer.from('saved text').toString('base64') })
    await service.waitForIdle()
    const internal = service as unknown as {
      integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker
      store: import('../src/knowledge/store.js').Store
      extractDocumentText(input: { signal: AbortSignal }): Promise<unknown>
    }
    const { store, integrity } = internal
    const current = () => store.getDocument(file.id)!
    const chunks = store.listChunksByDoc(file.id).map(({ embedding, ...chunk }) => chunk)
    await store.putChunks(chunks)
    if (priorError) await store.putDocument({ ...current(), errorCode: 'embedding_provider', embeddingError: 'Provider offline' })
    else expect(current().errorCode).toBeUndefined()
    const extract = vi.spyOn(internal, 'extractDocumentText').mockImplementationOnce(({ signal }) => new Promise((_, reject) => {
      signal.throwIfAborted()
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }))
    const started = service.reindexDocument(file.id, { mode: 'reparse' }).catch(() => undefined)
    await waitFor(() => extract.mock.calls.length === 1)
    await service.cancelProcessing(file.id)
    await started
    expect(current().errorCode).toBe('interrupted')
    await integrity.run()
    expect(extract).toHaveBeenCalledTimes(1)
    expect(store.listChunksByDoc(file.id).map(c => c.text)).toEqual(chunks.map(c => c.text))
    await service.renameDocument(file.id, 'Renamed while cancelled')
    expect(current()).toMatchObject({ title: 'Renamed while cancelled', errorCode: 'interrupted' })
    expect(store.vectorProgress(baseId, [file.id]).vectors).toBe(0)
    expect(store.listChunksByDoc(file.id).map(c => c.text)).toEqual(chunks.map(c => c.text))
    await service.reindexDocument(file.id, { mode: 'reparse' })
    expect(current().errorCode).toBeUndefined()
    expect(store.vectorProgress(baseId, [file.id]).vectors).toBeGreaterThan(0)
  })

  it.each(['tracked', 'standalone', 'upload'])('defers interrupted repairs on scheduled sync until a change or explicit retry (%s)', async origin => {
    const { service } = await mount(2)
    await waitForBootResumePass(service)
    const base = await service.createBase({ name: 'Scheduled repairs' })
    const dir = await makeScanDir('scheduled-repairs', {})
    await mkdir(join(dir, 'nested'))
    const path = join(dir, 'nested', 'note.txt')
    if (origin === 'tracked') await writeFile(path, 'Saved note')
    const { sourceId } = await service.importDirectoryTree(base.id, dir)
    if (origin !== 'tracked') await writeFile(path, 'Saved note')
    if (origin === 'standalone') await service.importFileFromPath(base.id, path)
    if (origin === 'upload') {
      const nested = service.listDocuments(base.id).find(item => item.title === 'nested')!
      await service.addFileDocument({ baseId: base.id, parentDirectoryId: nested.id, fileName: 'note.txt',
        contentBase64: Buffer.from('Saved note').toString('base64') })
    }
    await service.waitForIdle()
    await service.setDirectorySyncInterval(sourceId, 5)
    const file = service.listDocuments(base.id).find(item => item.fileName === 'note.txt')!
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const current = () => store.getDocument(file.id)!
    const interrupt = async () => {
      await store.putChunks(store.listChunksByDoc(file.id).map(({ embedding, ...chunk }) => chunk))
      await store.putDocument({ ...current(), errorCode: 'interrupted' })
    }
    const scheduled = () => service.reindexDocument(sourceId, { scheduleCurrent: () => true })
    await interrupt()
    await scheduled()
    expect(current().errorCode).toBe('interrupted')
    expect(store.vectorProgress(base.id, [file.id]).vectors).toBe(0)
    await service.reindexDocument(sourceId)
    expect(current().errorCode).toBeUndefined()
    expect(store.vectorProgress(base.id, [file.id]).vectors).toBeGreaterThan(0)
    await interrupt()
    await writeFile(path, 'Changed note')
    await scheduled()
    expect(current().errorCode).toBeUndefined()
    expect(store.listChunksByDoc(file.id)[0]?.text).toContain('Changed note')
  })

  it('advances the base publication on file and folder renames and schedule changes', async () => {
    const { service } = await mount()
    const { id } = await service.createBase({ name: 'Watch', config: { embeddingProvider: 'none' } })
    const dir = await makeScanDir('schedule-change', { 'before.txt': 'Unchanged text' })
    const { sourceId } = await service.importDirectoryTree(id, dir)
    await service.waitForIdle()
    const row = service.listDocuments(id).find(doc => doc.fileName === 'before.txt')!
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const stamp = () => store.getBase(id)!.updatedAt
    let previous = stamp()
    for (const change of [() => service.renameDocument(row.id, 'After'), () => service.renameDocument(sourceId, 'Folder'),
      () => service.setDirectorySyncInterval(sourceId, 15), () => service.setDirectorySyncInterval(sourceId, 0)]) {
      await change()
      expect(stamp()).toBeGreaterThan(previous)
      previous = stamp()
    }
  })

  it('requests completed extraction reuse only on automatic upload repair', async () => {
    const { service } = await mount(2, 60)
    const { id: baseId } = await service.createBase({ name: 'Recover' })
    const file = await service.addFileDocument({ baseId, fileName: 'x.txt', contentBase64: Buffer.from('original').toString('base64') })
    await service.waitForIdle()
    const internal = service as unknown as {
      integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker
      store: import('../src/knowledge/store.js').Store
      extractDocumentText(input: { reuseCompleted?: boolean }): Promise<unknown>
    }
    const { store, integrity } = internal
    await store.putChunks(store.listChunksByDoc(file.id).map(({ embedding, ...chunk }) => chunk))
    const extract = vi.spyOn(internal, 'extractDocumentText')
    await integrity.run()
    expect(integrity.status()).toMatchObject({ repaired: 1 })
    await service.reindexDocument(file.id, { mode: 'reparse' })
    expect(extract.mock.calls.map(([input]) => input.reuseCompleted)).toEqual([true, false])
  })

  it('leaves uploaded bytes with a mismatched digest alone', async () => {
    const { service } = await mount(2, 60)
    const { id: baseId } = await service.createBase({ name: 'Uploaded' })
    const file = await service.addFileDocument({ baseId, fileName: 'x.txt', contentBase64: Buffer.from('original').toString('base64') })
    await service.waitForIdle()
    const { integrity, store } = service as unknown as {
      integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker
      store: import('../src/knowledge/store.js').Store
    }
    const row = store.getDocument(file.id)!
    await store.raw!.delete(row.rawFilePath!)
    await integrity.run()
    expect(service.integrityStatus()).toMatchObject({ attention: 1, repaired: 0 })
    expect(store.listChunksByDoc(file.id)[0]?.text).toContain('original')
  })
})

describe('directory import concurrency', () => {
  it('overlaps bound tree files, preserving order and reserving the last change slots exactly once', async () => {
    const { service } = await mount(4)
    const base = await service.createBase({ name: 'tree concurrency' })
    const files = Object.fromEntries(Array.from({ length: 10 }, (_, index) => [`doc-${index}.md`, markdownFor(index)]))
    const path = await makeScanDir('bounded-tree', files)
    const internals = service as unknown as {
      directoryMaxFiles: number
      ingestDirectoryFile(...args: unknown[]): Promise<unknown>
    }
    internals.directoryMaxFiles = 6
    const ingest = internals.ingestDirectoryFile.bind(internals)
    let active = 0
    let peak = 0
    internals.ingestDirectoryFile = async (...args) => {
      peak = Math.max(peak, ++active)
      try {
        if (args[3] === 'doc-0.md') await new Promise(resolve => setTimeout(resolve, 20))
        return await ingest(...args)
      } finally { active-- }
    }
    const result = await service.importFromPath(base.id, path)
    expect(peak).toBe(4)
    expect(active).toBe(0)
    expect(result.sync?.items.filter(row => row.kind === 'file').map(row => row.relativePath)).toEqual(Object.keys(files).slice(0, 7))
    expect(result.sync?.items.at(-1)?.error?.code).toBe('max_files')
    expect(chunkSnapshot(service, base.id)).toHaveLength(6)
    const again = await service.reindexDocument(result.sourceId!)
    expect(again.sync?.failed).toBe(0)
    expect(again.sync?.created).toBe(4)
    expect(chunkSnapshot(service, base.id)).toHaveLength(10)
  })

  it('keeps the stat snapshot of the bytes read when a source changes during embedding', async () => {
    const { service } = await mount(2)
    const base = await service.createBase({ name: 'snapshot' })
    const path = await makeScanDir('snapshot', { 'changed.md': markdownFor(5) })
    const internals = service as unknown as { ingestDocument(...args: unknown[]): Promise<unknown> }
    const ingest = internals.ingestDocument.bind(internals)
    internals.ingestDocument = async (...args) => {
      await writeFile(join(path, 'changed.md'), 'A different article written during import.')
      return ingest(...args)
    }
    const { jobId } = await service.importDirectory({ baseId: base.id, path })
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    const doc = service.listDocuments(base.id)[0]!
    const store = (service as unknown as { requireStore(): { getDocument(id: string): { fileSize: number } } }).requireStore()
    expect(store.getDocument(doc.id).fileSize).toBe(Buffer.byteLength(markdownFor(5)))
    expect(service.getDocument(doc.id).rawText).toContain('Document 5')
  })

  it('produces identical chunk content for concurrency 1 and 4', async () => {
    const files = Object.fromEntries(Array.from({ length: 8 }, (_, index) => [`doc-${index}.md`, markdownFor(index)]))
    const scanDir = await makeScanDir('equivalence', files)

    const collect = async (concurrency: number) => {
      const { service } = await mount(concurrency)
      // Count how many documents are inside the per-document ingestion path at
      // the same time. This is the actual pool bound, not just an outcome that
      // could also be produced by a sequential loop.
      const internals = service as unknown as {
        ingestPathFile(baseId: string, sourcePath: string, fileName: string, parentDirectoryId?: string): Promise<unknown>
      }
      const ingestOnce = internals.ingestPathFile.bind(internals)
      let active = 0
      let peak = 0
      internals.ingestPathFile = async (...args) => {
        active += 1
        peak = Math.max(peak, active)
        try { return await ingestOnce(...args) } finally { active -= 1 }
      }
      const base = await service.createBase({ name: `c${concurrency}` })
      const { jobId, total } = await service.importDirectory({ baseId: base.id, path: scanDir })
      expect(total).toBe(8)
      await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
      const job = service.directoryImportStatus(jobId)!
      expect(job.errors).toEqual([])
      expect(job.skipped).toBe(0)
      expect(job.imported).toBe(8)
      const snapshot = chunkSnapshot(service, base.id)
      // Every document must be fully published (all chunks + all vectors).
      expect(snapshot).toHaveLength(8)
      for (const doc of snapshot) {
        expect(doc.status).toBe('completed')
        expect(doc.embedded).toBe(true)
        expect(doc.chunks.length).toBeGreaterThan(1)
        expect(doc.chunks.every(chunk => chunk.embedding !== undefined)).toBe(true)
      }
      return { snapshot, peak }
    }

    const sequential = await collect(1)
    const concurrent = await collect(4)
    expect(sequential.peak).toBe(1)
    expect(concurrent.peak).toBe(4)
    expect(concurrent.snapshot).toEqual(sequential.snapshot)
  })

  it('shows finished siblings during a slow first rescan and restores file order in the report', async () => {
    const scanDir = await makeScanDir('slow-rescan', {})
    const { service } = await mount(2)
    const base = await service.createBase({ name: 'rescan progress' })
    const { sourceId } = await service.importDirectoryTree(base.id, scanDir)
    await writeFile(join(scanDir, 'a.md'), markdownFor(1))
    await writeFile(join(scanDir, 'b.md'), markdownFor(2))
    const target = service as unknown as { ingestPathFile(...args: unknown[]): Promise<unknown> }
    const ingest = target.ingestPathFile.bind(service)
    let finish!: () => void
    const hold = new Promise<void>(resolve => { finish = resolve })
    vi.spyOn(target, 'ingestPathFile').mockImplementationOnce(async (...args) => {
      await hold
      return ingest(...args)
    })
    const pending = service.reindexDocument(sourceId)
    try {
      await vi.waitFor(() => expect(service.getDirectoryRescan(sourceId).active).toMatchObject({ processed: 2, lastPath: 'b.md' }))
    } finally { finish() }
    expect((await pending).sync?.items.filter(row => row.kind === 'file').map(row => row.relativePath)).toEqual(['a.md', 'b.md'])
  })

  it('counts settled failures while an earlier file holds up the ordered details', async () => {
    const scanDir = await makeScanDir('slow-first', { 'a.md': '', 'b.md': '', 'c.md': '' })
    const { service } = await mount(2)
    const base = await service.createBase({ name: 'progress' })
    const target = service as unknown as { ingestPathFile(): Promise<never> }
    let finish!: () => void
    const hold = new Promise<void>(resolve => { finish = resolve })
    vi.spyOn(target, 'ingestPathFile').mockRejectedValue(new Error('fast failure')).mockImplementationOnce(async () => {
      await hold
      throw new Error('first failure')
    })
    const { jobId } = await service.importDirectory({ baseId: base.id, path: scanDir })
    try {
      await waitFor(() => service.directoryImportStatus(jobId)?.failed === 2)
      expect(service.directoryImportStatus(jobId)?.errors).toEqual([])
      expect(service.importJobs().find(item => item.jobId === jobId)?.errors).toBe(2)
      expect(await service.pipelineSnapshot(base.id)).toMatchObject({ import: { doneCount: 2, failed: 2, etaSeconds: expect.any(Number) } })
    } finally { finish() }
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    expect(service.directoryImportStatus(jobId)?.errors.map(row => row.error)).toEqual(['first failure', 'fast failure', 'fast failure'])
  })

  it('isolates failing files at concurrency 4 and reports them in file order', async () => {
    const files: Record<string, string> = { '00-broken.md': '', '99-broken.md': '' }
    for (let index = 0; index < 6; index += 1) files[`doc-${index}.md`] = markdownFor(index)
    const scanDir = await makeScanDir('failure', files)

    const { service } = await mount(4)
    const base = await service.createBase({ name: 'isolation' })
    const { jobId, total } = await service.importDirectory({ baseId: base.id, path: scanDir })
    expect(total).toBe(8)
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    const job = service.directoryImportStatus(jobId)!

    expect(job.imported).toBe(6)
    expect(job.skipped).toBe(0)
    // Workers finish out of order, but the failure ledger keeps file order.
    expect(job.errors.map(entry => entry.file.split(/[\\/]/).pop())).toEqual(['00-broken.md', '99-broken.md'])
    expect(job.errors.every(entry => /empty/i.test(entry.error))).toBe(true)
    // The failed placeholders are removed and the six healthy documents are ready.
    const snapshot = chunkSnapshot(service, base.id)
    expect(snapshot.map(doc => doc.fileName)).toEqual(['doc-0.md', 'doc-1.md', 'doc-2.md', 'doc-3.md', 'doc-4.md', 'doc-5.md'])
    for (const doc of snapshot) {
      expect(doc.status).toBe('completed')
      expect(doc.chunks.length).toBeGreaterThan(0)
    }
  })

  it('keeps content dedupe correct when identical files import together', async () => {
    const content = markdownFor(999)
    const scanDir = await makeScanDir('duplicates', { 'dup-a.md': content, 'dup-b.md': content })

    const { service } = await mount(4)
    const base = await service.createBase({ name: 'duplicates' })
    const { jobId, total } = await service.importDirectory({ baseId: base.id, path: scanDir })
    expect(total).toBe(2)
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    const job = service.directoryImportStatus(jobId)!

    // The per-base dedupe lock still admits exactly one of them; the other is a
    // skip (not a failure) and leaves no placeholder or orphan chunks behind.
    expect(job.imported).toBe(1)
    expect(job.skipped).toBe(1)
    expect(job.errors).toEqual([])
    const docs = service.listDocuments(base.id).filter(doc => doc.sourceType === 'file')
    expect(docs).toHaveLength(1)
    expect(docs[0]?.status).toBe('completed')
    expect(service.listChunks(docs[0]!.id).length).toBeGreaterThan(0)
  })

  it('publishes one row for concurrent imports of a mapped file and keeps separate path permissions', async () => {
    const { service } = await mount(4)
    await waitForBootResumePass(service)
    const dir = await makeScanDir('mapped-files', { 'a.md': markdownFor(1), 'b.md': markdownFor(1) })
    const base = await service.createBase({ name: 'mapped', config: { smb: { server: 'files.example', share: 'Docs', localRoot: dir } } })
    const first = await Promise.all([0, 1].map(() => service.importFileFromPath(base.id, join(dir, 'a.md'))))
    expect(first.map(row => row.imported).sort()).toEqual([false, true])
    expect((await service.importFileFromPath(base.id, join(dir, 'b.md'))).imported).toBe(true)
    const files = () => service.listDocuments(base.id).filter(doc => doc.sourceType === 'file')
    const ids = files().map(doc => doc.id).sort()
    expect(new Set(ids).size).toBe(2)
    const tree = await service.importDirectoryTree(base.id, dir)
    expect(tree.sync?.failed).toBe(0)
    expect(files().map(doc => doc.id).sort()).toEqual(ids)
    expect(files().every(doc => doc.parentDirectoryId === tree.sourceId)).toBe(true)
    expect((await service.importFileFromPath(base.id, join(dir, 'a.md'))).imported).toBe(false)
  })

  it('reports partial flat imports at the file limit', async () => {
    const dir = await makeScanDir('cap', { 'one.md': 'one', 'two.md': 'two' })
    const { service } = await mount(1)
    Object.assign(service, { directoryMaxFiles: 1 })
    const base = await service.createBase({ name: 'limited' })
    const started = await service.importDirectory({ baseId: base.id, path: dir })
    expect(started).toMatchObject({ total: 1, partial: true })
    await waitFor(() => service.directoryImportStatus(started.jobId)?.done === true)
    expect(service.directoryImportStatus(started.jobId)?.errors[0]?.error).toMatch(/partial import/i)
    expect(service.importJobs().find(job => job.jobId === started.jobId)).toMatchObject({ imported: 1, errors: 0, total: 1, partial: true })
  })

  it('stops scheduling new files when the job is cancelled', async () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, index) => [`doc-${index}.md`, markdownFor(index)]))
    const scanDir = await makeScanDir('cancel', files)

    const { service } = await mount(2)
    const base = await service.createBase({ name: 'cancel' })
    const { jobId, total } = await service.importDirectory({ baseId: base.id, path: scanDir })
    expect(total).toBe(12)
    // Cancel immediately: only the files the pool already claimed may finish.
    service.cancelDirectoryImport(jobId)
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
    const job = service.directoryImportStatus(jobId)!

    expect(job.cancelled).toBe(true)
    const finished = job.imported + job.skipped + job.errors.length
    expect(finished).toBeLessThan(total)
    expect(finished).toBeLessThanOrEqual(2)
    // Cancelled imports still leave the started documents fully committed, not
    // half-written: the stored rows are exactly the imported count.
    expect(job.imported).toBe(finished)
    expect(service.listDocuments(base.id).filter(doc => doc.sourceType === 'file')).toHaveLength(job.imported)
  })

  it.each(['base', 'selection'])('rebuilds unchanged sources after a chunk size change (%s)', async scope => {
    const dir = await makeScanDir('full-tool', { 'a.md': Array.from({ length: 900 }, (_, i) => 'A different sentence ' + i + '.').join(' ') })
    const { service } = await mount(3)
    const base = await service.createBase({ name: 'tool', config: { chunkSize: 1200, chunkOverlap: 0 } })
    const tree = await service.importDirectoryTree(base.id, dir)
    const doc = service.listDocuments(base.id).find(row => row.sourceType === 'file')!
    const previous = service.listChunks(doc.id).length
    await service.renameBase(base.id, { config: { chunkSize: 120, chunkOverlap: 0 } })
    const result = scope === 'base' ? await service.reindexBase(base.id) : await service.reindexDocuments([tree.sourceId, doc.id])
    expect(result.failed).toBe(0)
    expect(result.reindexed).toBe(1)
    expect(service.listChunks(doc.id).length).toBeGreaterThan(previous)
  })

  it.each(['single', 'flat', 'tree'])('repairs a lexical generation on an unchanged %s rescan', async mode => {
    const dir = await makeScanDir('vector-gap', { 'a.md': markdownFor(3) })
    const { service } = await mount(2)
    await waitForBootResumePass(service)
    const { id: baseId } = await service.createBase({ name: 'vector-gap' })
    const scan = async () => {
      if (mode === 'single') await service.importFromPath(baseId, join(dir, 'a.md'))
      else if (mode === 'tree') await service.importDirectoryTree(baseId, dir)
      else {
        const { jobId } = await service.importDirectory({ baseId, path: dir })
        await waitFor(() => service.directoryImportStatus(jobId)?.done === true)
        expect(service.directoryImportStatus(jobId)?.errors).toEqual([])
      }
    }
    await scan()
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const doc = service.listDocuments(baseId).find(row => row.sourceType === 'file')!
    const chunks = store.listChunksByDoc(doc.id)
    expect(chunks.length).toBeGreaterThan(0)
    await store.putChunks(chunks.map(({ embedding, ...chunk }) => chunk))
    expect(store.vectorProgress(baseId).vectors).toBe(0)
    await scan()
    expect(store.vectorProgress(baseId, [doc.id])).toEqual({ chunks: chunks.length, vectors: chunks.length })
  })

  it('reindexes a tree file whose bytes match but whose row is incomplete', async () => {
    const scanDir = await makeScanDir('tree-incomplete', { 'a.md': markdownFor(7) })
    const { service } = await mount(2)
    await waitForBootResumePass(service)
    const base = await service.createBase({ name: 'tree-incomplete' })
    const imported = await service.importDirectoryTree(base.id, scanDir)
    const file = service.listDocuments(base.id).find(doc => doc.sourceType === 'file')!
    expect(service.listChunks(file.id).length).toBeGreaterThan(0)

    // A crash can leave the raw snapshot intact while the document row is not
    // settled. The next rescan must not call that "unchanged" and skip it.
    const store = (service as unknown as {
      store: {
        getDocument(id: string): { chunkCount: number; incomplete?: boolean } | undefined
        putDocument(doc: unknown): Promise<void>
      }
    }).store
    const current = store.getDocument(file.id)!
    await store.putDocument({ ...current, chunkCount: 0, incomplete: true })
    const synced = await service.importDirectoryTree(base.id, scanDir)
    expect(synced.sync?.items.some(item => item.documentId === file.id && item.action === 'updated')).toBe(true)
    expect(store.getDocument(file.id)?.chunkCount).toBeGreaterThan(0)
    expect(store.getDocument(file.id)?.incomplete).toBeUndefined()
    expect(service.listChunks(file.id).length).toBeGreaterThan(0)
    expect(imported.sourceId).toBe(synced.sourceId)
  })
})
