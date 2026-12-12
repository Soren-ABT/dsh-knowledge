import { latch } from './helpers/latch.js'
import { setAddressResolver } from '../src/knowledge/net.js'
import { ProcessingGate } from '../src/knowledge/processing-gate.js'
import { afterEach, describe, expect, it, vi } from 'vitest'
import JSZip from 'jszip'
import { Context } from '@deepseek-ai/cordis'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { KnowledgeService } from '../src/knowledge/index.js'
import { processDocumentFile } from '../src/knowledge/document-processing.js'
import { Config, resolveConfig } from '../src/knowledge/config.js'
import type { Store } from '../src/knowledge/store.js'
import { extractWithMineruLocal, probeMineruLocal } from '../src/knowledge/mineru-local.js'
import { normalizeMineruArchive } from '../src/knowledge/parsed-document.js'
import { ArtifactRepository } from '../src/knowledge/artifacts.js'
import { ProcessorTransport, processingBudget } from '../src/knowledge/processor-transport.js'

const source = new TextEncoder().encode('synthetic PDF fixture, not a user document')
async function archive(extra?: (zip: JSZip) => void) {
  const zip = new JSZip()
  zip.file('middle_json.json', JSON.stringify({ schema: 'docvortex.middle', schema_version: '2.0', is_full_document: true,
    pages: [{ page_idx: 0, blocks: [
      { type: 'doc_title', content: 'Laboratory results', bbox: [0.1, 0.1, 0.9, 0.2] },
      { type: 'table', content: [{ type: 'table_body', content: '<table><tr><th>Sample</th><th>Mass</th></tr><tr><td>A</td><td>42 kg</td></tr></table>' }] },
      { type: 'equation', content: 'E = mc^2 - 7' },
      { type: 'image', content: [{ type: 'image_body', content: '', image_path: 'images/figure.png' }, { type: 'image_caption', content: 'Figure 1. Measured sample.' }] },
    ] }] }))
  zip.file('images/figure.png', Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]))
  extra?.(zip)
  return zip.generateAsync({ type: 'uint8array' })
}
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
async function mockService(options: { interrupted?: boolean; running?: boolean; invalidId?: boolean; stallPost?: boolean; version?: string } = {}) {
  setAddressResolver(async () => [{ address: '93.184.216.34', family: 4 }])
  const zip = await archive()
  const calls: Array<{ url: string; method: string; headers: Headers; body: unknown }> = []
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const method = init?.method ?? 'GET'
    calls.push({ url, method, headers: new Headers(init?.headers), body: init?.body })
    if (url.endsWith('/v1/health')) return json({ status: 'ok', version: options.version ?? '4.0.6', features: { sources: ['file_id'], output_formats: ['zip'] } })
    if (url.endsWith('/v1/tiers')) return json({ object: 'list', data: [{ id: 'basic' }] })
    if (url.endsWith('/v1/uploads')) return json({ id: 'upload-1', status: 'pending', upload_method: 'PUT', upload_url: 'http://storage.test/object', upload_headers: {} })
    if (url === 'http://storage.test/object') return new Response(null, { status: 200 })
    if (url.endsWith('/complete')) return json({ id: 'upload-1', status: 'completed', file: { id: 'file-1', bytes: source.length, purpose: 'parse' } })
    if (options.stallPost && url.endsWith('/v1/parse/jobs')) {
      return new Promise<Response>((_, reject) => init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }))
    }
    if (options.interrupted && method === 'GET' && (url.endsWith('/job-1') || url.endsWith('/content'))) return new Response(null, { status: 503 })
    if (method === 'DELETE') return new Response(null, { status: 204 })
    if (url.includes('/v1/parse/jobs')) return json({ job_id: options.invalidId && method === 'GET' ? 'wrong' : 'job-1',
      status: options.running ? 'running' : 'completed', files: [{ status: 'completed', output_files: { zip: { file_id: 'result-1', bytes: zip.length } } }] })
    if (url.endsWith('/v1/files/result-1/content')) return new Response(Uint8Array.from(zip).buffer)
    throw new Error('unexpected test request')
  })
  vi.stubGlobal('fetch', fetcher)
  return { calls, fetcher }
}
afterEach(() => { setAddressResolver(undefined); vi.unstubAllGlobals(); vi.unstubAllEnvs() })

describe('self-hosted MinerU V1', () => {
  it('disposes pause subscriptions even when transport setup fails', async () => {
    const gate = new ProcessingGate(new AbortController().signal, new Set())
    const unsubscribe = vi.fn()
    vi.spyOn(gate, 'onChange').mockReturnValue(unsubscribe)
    await expect(extractWithMineruLocal(source, 'scan.pdf', { apiUrl: 'localhost:8000' }, { gate })).rejects.toMatchObject({ code: 'invalid_config' })
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('keeps the submission guard if the deadline expires before job headers', async () => {
    const { calls } = await mockService({ stallPost: true })
    vi.useFakeTimers()
    try {
      const pending = expect(extractWithMineruLocal(source, 'scan.pdf', { apiUrl: 'http://mineru.test', tier: 'basic', timeoutMs: 10000 }))
        .rejects.toMatchObject({ code: 'submission_unknown' })
      await vi.advanceTimersByTimeAsync(10001)
      await pending
      expect(calls.filter(call => call.url.endsWith('/v1/parse/jobs'))).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })

  it('preserves SQLite search citations, reuses artifacts for rechunk, and shares upload/path processing', async () => {
    const outage = { running: false, interrupted: false }
    const { calls } = await mockService(outage)
    const dir = await mkdtemp(join(tmpdir(), 'dsh-mineru-integration-'))
    vi.stubEnv('DSH_HOME', dir)
    const tables = new Map<string, Map<string, unknown>>()
    let global: unknown = { overrides: {}, enabled: true, enabledBaseIds: [], groups: [] }
    const domain = { global: { get: () => global, set: async (value: unknown) => { global = value } }, close: async () => {},
      table: (name: string) => {
        const map = tables.get(name) ?? new Map<string, unknown>(); tables.set(name, map)
        return { get: (id: string) => map.get(id), entries: () => map.entries(),
          put: async (id: string, value: unknown) => { map.set(id, value) }, delete: async (id: string) => map.delete(id) }
      } }
    const ctx = new Context()
    ctx.provide('webServer', { routes: [], register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => domain })
    await ctx.plugin(KnowledgeService, { ...Config({} as Config), embeddingProvider: 'none',
      documentProcessorProvider: 'mineru-local', mineruLocalUrl: 'http://mineru.test', mineruTier: 'basic',
      chunkStorePath: join(dir, 'chunks.sqlite'), localModelCacheDir: join(dir, 'models') })
    const service = ctx.get('knowledge') as KnowledgeService
    const store = (service as unknown as { store: Store }).store
    try {
      const base = await service.createBase({ name: 'structured fixture' })
      const doc = await service.addFileDocument({ baseId: base.id, fileName: 'test.pdf', contentBase64: Buffer.from(source).toString('base64') })
      await service.waitForIdle()
      const before = service.getDocument(doc.id)
      expect(before.processing?.provider).toBe('mineru-local')
      const result = await service.search({ baseId: base.id, query: 'Mass 42 kg', mode: 'lexical' })
      expect(result.hits.some(hit => hit.text.includes('42 kg'))).toBe(true)
      for (const hit of result.hits) {
        expect(hit.processingRevision).toBe(before.processing?.revision)
        expect(hit.contextWindow?.anchor.sourceSpans?.[0].pageIndex).toBe(0)
      }
      const posts = () => calls.filter(call => call.method === 'POST' && call.url.endsWith('/v1/parse/jobs')).length
      expect(posts()).toBe(1)
      await service.reindexDocument(doc.id, { mode: 'rechunk' })
      expect(posts()).toBe(1)
      expect(service.getDocument(doc.id).processing?.revision).toBe(before.processing?.revision)
      const evidence = await service.readDocumentEvidence(doc.id, { pageIndex: 0 })
      expect(evidence.blocks.some(block => block.type === 'table' && block.text.includes('42 kg'))).toBe(true)
      expect(evidence.assets).toHaveLength(1)
      await expect(service.getEvidenceAsset(doc.id, evidence.assets[0]!.id, 'stale')).rejects.toThrow('revision')
      await service.reindexDocument(doc.id, { mode: 'reparse' })
      expect(posts()).toBe(2)
      expect(service.getDocument(doc.id).processing?.revision).not.toBe(before.processing?.revision)
      await expect(service.readDocumentEvidence(doc.id, { revision: before.processing!.revision })).rejects.toThrow('revision')
      const anotherBase = await service.createBase({ name: 'path fixture' })
      const path = join(dir, 'test.pdf'); await writeFile(path, source)
      outage.interrupted = outage.running = true
      await expect(service.importFileFromPath(anotherBase.id, path)).rejects.toMatchObject({ code: 'poll_interrupted' })
      const retained = service.listDocuments(anotherBase.id)[0]!
      expect(retained.errorCode).toBe('parse_failed')
      outage.running = false
      await expect(service.importFileFromPath(anotherBase.id, path)).rejects.toMatchObject({ code: 'poll_interrupted' })
      outage.interrupted = false
      await service.importFileFromPath(anotherBase.id, path)
      expect(service.listDocuments(anotherBase.id)[0]!.id).toBe(retained.id)
      expect(posts()).toBe(3)
      expect(service.listDocuments(anotherBase.id)[0]!.processing?.provider).toBe('mineru-local')
      const pathDoc = service.listDocuments(anotherBase.id)[0]!
      expect(service.getDocument(pathDoc.id).rawText).toBe(before.rawText)

      const revised = Buffer.from(source)
      revised[0] = 65
      const replace = () => service.addFileDocument({ baseId: base.id, fileName: 'test.pdf',
        conflict: 'replace', contentBase64: revised.toString('base64') })
      const prior = service.getDocument(doc.id)
      outage.interrupted = outage.running = true
      await expect(replace()).rejects.toMatchObject({ code: 'poll_interrupted' })
      expect(service.getDocument(doc.id).processing).toEqual(prior.processing)
      expect(posts()).toBe(4)
      outage.running = false
      await expect(replace()).rejects.toMatchObject({ code: 'poll_interrupted' })
      expect(posts()).toBe(4)
      outage.interrupted = false
      const replaced = await replace()
      expect(replaced.id).not.toBe(doc.id)
      expect(replaced.processing?.provider).toBe('mineru-local')
      expect(service.listDocuments(base.id).map(row => row.id)).toEqual([replaced.id])
      expect(posts()).toBe(4)
    } finally { await store.close(); await rm(dir, { recursive: true, force: true }) }
  })

  it('negotiates capabilities, uploads once and keeps credentials on the configured origin', async () => {
    const { calls } = await mockService()
    const output = await extractWithMineruLocal(source, 'document.pdf', { apiUrl: 'http://mineru.test', apiKey: 'local-secret', tier: 'basic' })
    expect(output.document.completeness).toBe('complete')
    expect(output.document.text).toContain('42 kg')
    expect(output.document.text).toContain('E = mc^2 - 7')
    expect(calls.filter(call => call.url.endsWith('/v1/parse/jobs'))).toHaveLength(1)
    expect(calls.find(call => call.url === 'http://storage.test/object')?.headers.has('authorization')).toBe(false)
    expect(calls.filter(call => call.url.startsWith('http://mineru.test')).every(call => call.headers.get('authorization') === 'Bearer local-secret')).toBe(true)
    for (const block of output.document.blocks) expect(output.document.text.slice(block.textStart, block.textEnd)).toBe(block.text)
    // Exercise storage too: normalized asset identities must be valid filesystem components.
    const artifacts = new ArtifactRepository()
    const info = await artifacts.save('base', 'document', output)
    expect((await artifacts.readAsset('base', 'document', info, output.document.assets[0]!.id))?.mimeType).toBe('image/png')
  })

  it('resumes a known job without another upload/submission', async () => {
    const { calls } = await mockService()
    await extractWithMineruLocal(source, 'doc.pdf', { apiUrl: 'http://mineru.test', tier: 'basic' }, { resumeJobId: 'job-1' })
    expect(calls.every(call => call.method === 'GET')).toBe(true)
  })

  it('rejects unsupported versions before sending a document', async () => {
    const { calls } = await mockService({ version: '3.9.0' })
    await expect(probeMineruLocal({ apiUrl: 'http://mineru.test' })).rejects.toMatchObject({ code: 'unsupported_version' })
    expect(calls).toHaveLength(1)
  })

  it('checks resumed job identity and never resubmits a mismatched response', async () => {
    const { calls } = await mockService({ invalidId: true })
    await expect(extractWithMineruLocal(source, 'doc.pdf', { apiUrl: 'http://mineru.test', tier: 'basic' }, { resumeJobId: 'job-1' }))
      .rejects.toMatchObject({ code: 'invalid_response' })
    expect(calls.every(call => call.method === 'GET')).toBe(true)
  })

  it('parks a submitted job without polling, consuming its timeout or submitting again', async () => {
    const state = { running: true }
    const { calls } = await mockService(state)
    const gate = new ProcessingGate(new AbortController().signal, new Set())
    const result = extractWithMineruLocal(source, 'doc.pdf', { apiUrl: 'http://mineru.test', tier: 'basic', timeoutMs: 800 }, {
      gate, onProgress: progress => { if (progress.jobId && state.running) gate.pause() },
    })
    await vi.waitFor(() => expect(gate.paused).toBe(true))
    await new Promise(resolve => setTimeout(resolve, 1200))
    expect(calls.filter(c => c.url.includes('/parse/jobs'))).toHaveLength(1)
    state.running = false
    gate.resume()
    await expect(result).resolves.toHaveProperty('document')
    expect(calls.filter(c => c.method === 'POST' && c.url.includes('/parse/jobs'))).toHaveLength(1)
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
  })

  it('waits for local ZIP parsing on pause and keeps the downloaded result', async () => {
    const { calls } = await mockService()
    const gate = new ProcessingGate(new AbortController().signal, new Set())
    const started = latch()
    const finish = latch()
    const load = JSZip.loadAsync.bind(JSZip)
    const parser = vi.spyOn(JSZip, 'loadAsync').mockImplementationOnce(async (...args) => {
      started.resolve()
      await finish.promise
      return load(...args)
    })
    const result = extractWithMineruLocal(source, 'doc.pdf', { apiUrl: 'http://mineru.test', tier: 'basic' }, { gate })
    try {
      await started.promise
      gate.pause()
      let drained = false
      const pause = gate.drainParsers().then(() => { drained = true })
      await new Promise(resolve => setImmediate(resolve))
      expect(drained).toBe(false)
      finish.resolve()
      await pause
      gate.resume()
      await expect(result).resolves.toHaveProperty('document')
      expect(calls.filter(c => c.url.endsWith('/content'))).toHaveLength(1)
      expect(calls.filter(c => c.method === 'POST' && c.url.endsWith('/parse/jobs'))).toHaveLength(1)
    } finally {
      finish.resolve()
      gate.resume()
      await result.catch(() => {})
      parser.mockRestore()
    }
  })

  it('retains the known job across a failure to save its result', async () => {
    const { calls } = await mockService()
    const config = resolveConfig({ ...Config({} as Config), documentProcessorProvider: 'mineru-local',
      mineruLocalUrl: 'http://mineru.test', mineruTier: 'basic' }, {})
    const artifacts = new ArtifactRepository()
    const input = { config, artifacts, baseId: 'base', documentId: 'doc', bytes: source, fileName: 'doc.pdf' }
    vi.spyOn(artifacts, 'save').mockRejectedValueOnce(new Error('disk full'))
    await expect(processDocumentFile(input)).rejects.toMatchObject({ code: 'result_not_saved' })
    expect(await artifacts.getJob('base', 'doc')).toMatchObject({ state: 'failed', progress: { jobId: 'job-1' } })
    await expect(processDocumentFile(input)).resolves.toHaveProperty('text')
    expect(calls.filter(c => c.method === 'POST' && c.url.endsWith('/v1/parse/jobs'))).toHaveLength(1)
  })

  it('parks an accepted local job at shutdown and polls it without resubmission', async () => {
    const options = { running: true }
    const { calls } = await mockService(options)
    const controller = new AbortController()
    const config = { ...Config({} as Config), documentProcessorProvider: 'mineru-local' as const,
      mineruLocalUrl: 'http://mineru.test', mineruTier: 'basic' as const }
    const artifacts = new ArtifactRepository()
    const input = { config: resolveConfig(config, {}), artifacts, baseId: 'base', documentId: 'doc', bytes: source, fileName: 'doc.pdf' }
    await expect(processDocumentFile({ ...input, signal: controller.signal, shutdown: controller.signal,
      onProgress: value => { if (value.jobId) controller.abort() } })).rejects.toMatchObject({ name: 'AbortError' })
    expect(await artifacts.getJob('base', 'doc')).toMatchObject({ state: 'running', progress: { jobId: 'job-1' } })
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
    options.running = false
    await processDocumentFile({ ...input, resume: true })
    expect(calls.filter(c => c.method === 'POST' && c.url.endsWith('/v1/parse/jobs'))).toHaveLength(1)
    expect(calls.some(c => c.method === 'GET' && c.url.endsWith('/job-1'))).toBe(true)
  })

  it('cancels polling promptly and issues bounded best-effort job deletion', async () => {
    const { calls } = await mockService({ running: true })
    const controller = new AbortController()
    await expect(extractWithMineruLocal(source, 'doc.pdf', { apiUrl: 'http://mineru.test', tier: 'basic' }, {
      signal: controller.signal, onProgress: progress => { if (progress.stage === 'parsing') controller.abort() },
    })).rejects.toMatchObject({ name: 'AbortError' })
    expect(calls.some(call => call.method === 'DELETE' && call.url.endsWith('/job-1'))).toBe(true)
  })

  it('includes response-body reads in the deadline', async () => {
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ start(stream) { stream.enqueue(new TextEncoder().encode('{')) } })))
    const budget = processingBudget(30)
    try { await expect(new ProcessorTransport('http://mineru.test', '', budget.signal).json('/v1/health')).rejects.toMatchObject({ code: 'timeout' }) }
    finally { budget.dispose() }
  })

  it.each(['null', '[]', '{"long":"0123456789"}'])('keeps the submission barrier on an unusable POST reply %s', async body => {
    const fetcher = vi.fn(async () => new Response(body))
    vi.stubGlobal('fetch', fetcher)
    const budget = processingBudget(1000)
    try {
      await expect(new ProcessorTransport('http://mineru.test', '', budget.signal).json('/v1/parse/jobs',
        { method: 'POST', ambiguousSubmission: true, maxBytes: 10 })).rejects.toMatchObject({ code: 'submission_unknown' })
      expect(fetcher).toHaveBeenCalledOnce()
    } finally { budget.dispose() }
  })

  it('does not retry an ambiguously submitted job', async () => {
    const fetcher = vi.fn(async () => { throw new Error('connection reset') })
    vi.stubGlobal('fetch', fetcher)
    const budget = processingBudget(1000)
    try { await expect(new ProcessorTransport('http://mineru.test', '', budget.signal).json('/v1/parse/jobs', { method: 'POST', ambiguousSubmission: true })).rejects.toMatchObject({ code: 'submission_unknown' }) }
    finally { budget.dispose() }
    expect(fetcher).toHaveBeenCalledTimes(1)
  })

  it('rejects path traversal, duplicate manifests and unsupported schemas', async () => {
    await expect(normalizeMineruArchive(await archive(zip => { zip.file('../outside.txt', 'bad') }), source, { tier: 'basic' })).rejects.toMatchObject({ code: 'unsafe_archive' })
    await expect(normalizeMineruArchive(await archive(zip => { zip.file('other/middle_json.json', '{}') }), source, { tier: 'basic' })).rejects.toMatchObject({ code: 'unsupported_schema' })
    await expect(normalizeMineruArchive(await archive(zip => { zip.file('middle_json.json', '{}') }), source, { tier: 'basic' })).rejects.toMatchObject({ code: 'unsupported_schema' })
  })
})
