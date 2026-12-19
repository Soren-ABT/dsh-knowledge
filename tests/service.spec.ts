import { IgpuEmbedder } from '../src/knowledge/igpu-embed.js'
import { nativeOwner, withNativeOwner } from '../src/knowledge/native-scope.js'
import { embeddingKey, runtimeSettings } from '../src/knowledge/embedding-runtime.js'
import JSZip from 'jszip'
import { createHash } from 'node:crypto'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { basename, join, relative, resolve } from 'node:path'
import { clampRawTextLimit, KnowledgeService, MAX_RAW_TEXT_LIMIT, NotFoundError } from '../src/knowledge/index.js'
import { estimateContextTokens, serializeContextWindow } from '../src/knowledge/context.js'
import type { Config } from '../src/knowledge/config.js'
import type { KnowledgeService as KnowledgeServiceType } from '../src/knowledge/index.js'
import type { SearchHit, SearchResult } from '../src/knowledge/types.js'
import type { Store } from '../src/knowledge/store.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { KnowledgeApi } from '../src/ui/client/api.js'
import { setAddressResolver } from '../src/knowledge/net.js'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/index.js'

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
  const routes: unknown[] = []
  return {
    routes,
    register(route: unknown) {
      routes.push(route)
      return () => {}
    },
  }
}

/** Build a minimal, structurally valid single-page PDF with one text line. */
function makeTestPdf(text: string): Buffer {
  const objects: string[] = []
  const add = (body: string): number => {
    objects.push(body)
    return objects.length
  }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
  add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>`)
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

async function mountService(ctx = new Context(), patch: Partial<Config> = {}): Promise<KnowledgeServiceType> {
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(KnowledgeService, { ...DEFAULT_CONFIG, ...patch })
  return ctx.get('knowledge') as unknown as KnowledgeServiceType
}

function expectOrderedContextWindow(hit: SearchHit): void {
  const window = hit.contextWindow
  expect(window).toBeDefined()
  const ordered = [...window!.before, window!.anchor, ...window!.after]
  const indices = ordered.map(chunk => chunk.index)
  expect(indices).toEqual([...indices].sort((a, b) => a - b))
  expect(window!.anchorChunkId).toBe(hit.chunkId)
  expect(window!.anchorIndex).toBe(hit.index)
  expect(window!.anchor.chunkId).toBe(hit.chunkId)
  expect(ordered.filter(chunk => chunk.chunkId === hit.chunkId)).toHaveLength(1)
  expect(window!.estimatedTokens).toBe(estimateContextTokens(serializeContextWindow(window!)))
  expect(window!.estimatedTokens).toBeLessThanOrEqual(768)
}

describe('KnowledgeService', () => {
  it('creates a base, adds a text document, and searches lexically', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'docs' })
    await service.addTextDocument({
      baseId: base.id,
      title: 'foxes',
      content: 'The quick brown fox jumps over the lazy dog. Foxes are quick and brown.',
    })
    const lease = vi.spyOn(service as unknown as { setEmbeddingSearchActive(value: boolean): void }, 'setEmbeddingSearchActive')
    const result = await service.search({ query: 'quick brown fox', mode: 'lexical', baseId: base.id }, { rerank: 'skip' })
    await service.search({ query: '', baseId: base.id })
    expect(lease).not.toHaveBeenCalled()
    expect(result.hits.length).toBeGreaterThan(0)
    expect(result.hits[0].documentTitle).toBe('foxes')
  })

  it('keeps the previous SharePoint raw source when the new generation fails', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-sharepoint-raw-'))
    try {
      const service = await mountService(new Context(), { chunkStorePath: join(dir, 'chunks.sqlite') })
      const base = await service.createBase({ name: 'graph' })
      const doc = await service.addTextDocument({ baseId: base.id, title: 'old', content: 'old source' })
      const store = (service as unknown as { store: Store }).store
      const oldBytes = Buffer.from('%PDF-old-source')
      const files = new Map<string, Uint8Array>()
      const raw = {
        write: async (baseId: string, documentId: string, extension: string, bytes: Uint8Array) => {
          const path = `${baseId}/${documentId}${extension}`
          files.set(path, bytes)
          return path
        },
        writeRel: async (_baseId: string, relativePath: string, bytes: Uint8Array) => {
          files.set(relativePath, bytes)
          return relativePath
        },
        read: async (path: string) => files.get(path),
        delete: async (path: string) => { files.delete(path) },
        deleteBase: async () => { files.clear() },
        size: async (path: string) => files.get(path)?.byteLength ?? null,
      }
      Object.defineProperty(store, 'raw', { value: raw })
      const rawFilePath = await raw.write(base.id, doc.id, '.pdf', oldBytes)
      await store.putDocument({
        ...store.getDocument(doc.id)!,
        rawFilePath,
        sharePointDriveId: 'drive-1',
        sharePointItemId: 'item-1',
        sharePointPath: '/old.pdf',
        acl: [],
        updatedAt: Date.now(),
      })
      const ingest = (service as unknown as { ingestSharePointItem(input: unknown): Promise<unknown> }).ingestSharePointItem
      await expect(ingest.call(service, {
        baseId: base.id, driveId: 'drive-1', itemId: 'item-1', name: 'old.pdf',
        bytes: Buffer.from('not a PDF at all'), relPath: '/old.pdf', acl: [],
      })).rejects.toThrow()
      const kept = store.getDocument(doc.id)
      expect(kept?.rawFilePath).toBe(rawFilePath)
      expect(Buffer.from((await raw.read(rawFilePath!))!).toString()).toBe('%PDF-old-source')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('injects heading context into chunks', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'docs' })
    const doc = await service.addTextDocument({
      baseId: base.id,
      title: 'guide',
      content: '# Intro\n\nhello\n\n## Methods\n\nbody text here',
    })
    const chunks = service.listChunks(doc.id)
    const methods = chunks.find(c => c.text === 'body text here')
    expect(methods?.heading).toBe('Intro > Methods')
    expect(methods?.context).toBe('guide > Intro > Methods')
  })

  it('indexes Markdown file paragraphs in their original sections on upload and rebuild', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'Markdown' })
    const content = '# 指南\n\n## 步骤\n\n记录目标。\n\n---\n\n填写依据。\n\n## 步骤\n\n核对签名。'
    const doc = await service.addFileDocument({
      baseId: base.id, fileName: 'guide.md', contentBase64: Buffer.from(content).toString('base64'),
    })
    await service.waitForIdle()
    const expected = [
      { text: '记录目标。\n\n填写依据。', heading: '指南 > 步骤' },
      { text: '核对签名。', heading: '指南 > 步骤' },
    ]
    expect(service.listChunks(doc.id)).toMatchObject(expected)
    await service.reindexDocument(doc.id)
    expect(service.listChunks(doc.id)).toMatchObject(expected)
    const { hits } = await service.search({ baseId: base.id, query: '核对签名', mode: 'lexical' })
    expect(hits[0]?.text).toBe('核对签名。')
  })

  it('reports a committed prefix and stops after a later replacement fails', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'partial uploads' })
    const file = (fileName: string, text: string) => ({ fileName, contentBase64: Buffer.from(text).toString('base64') })
    await service.addFileDocument({ baseId, ...file('b.txt', 'old content') })
    await service.waitForIdle()
    const result = await service.addFiles({ baseId, conflict: 'replace',
      files: [file('new.txt', 'new content'), file('b.txt', '   '), file('later.txt', 'not sent')] })
    expect(result).toMatchObject({ status: 'partial', accepted: [{ fileName: 'new.txt' }], uncertainFile: 'b.txt', unattempted: 1 })
    await service.waitForIdle()
    expect(service.listDocuments(baseId).map(doc => doc.fileName).sort()).toEqual(['b.txt', 'new.txt'])
  })

  it('attaches sibling chunks as context around a search hit', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'siblings' })
    // Three paragraph blocks → three chunks (smart chunking splits on blanks;
    // each paragraph stays above the short-block merge threshold).
    await service.addTextDocument({
      baseId: base.id,
      title: 'report',
      content: [
        `first paragraph about costs ${'a'.repeat(40)}`,
        `second paragraph about revenue targets ${'b'.repeat(40)}`,
        `third paragraph about profits ${'c'.repeat(40)}`,
      ].join('\n\n'),
    })
    const result = await service.search({ query: 'revenue', baseId: base.id })
    expect(result.hits.length).toBeGreaterThan(0)
    const hit = result.hits[0]
    expect(hit.text).toContain('revenue')
    // Sibling context carries the surrounding paragraphs (default radius 1),
    // in reading order, without the hit's own text.
    expect(hit.siblingContext).toBeDefined()
    expect(hit.siblingContext).toContain('first paragraph')
    expect(hit.siblingContext).toContain('third paragraph')
    expect(hit.siblingContext).not.toContain('revenue')
    expectOrderedContextWindow(hit)
    expect([
      ...hit.contextWindow!.before,
      hit.contextWindow!.anchor,
      ...hit.contextWindow!.after,
    ].map(chunk => chunk.index)).toEqual([0, 1, 2])

    const request = { query: 'paragraph', baseId: base.id, mode: 'lexical' as const, topK: 1 }
    const first = (await service.search(request)).hits[0]!
    const omitted = new Set([first.chunkId, hit.chunkId])
    for (const search of [service.search.bind(service), service.deepResearch.bind(service)]) {
      const next = await search(request, { omitted })
      expect(next.hits).toHaveLength(1)
      expect(omitted.has(next.hits[0]!.chunkId)).toBe(false)
      expect(JSON.stringify(next.hits)).not.toContain('revenue')
    }

    // Radius 0 disables legacy siblings but still returns an anchor-only
    // ContextWindow, so every 0.3.8 search hit has one stable evidence shape.
    await service.setConfig({ siblingChunks: 0 })
    const without = await service.search({ query: 'revenue', baseId: base.id })
    expect(without.hits[0].siblingContext).toBeUndefined()
    expectOrderedContextWindow(without.hits[0])
    expect(without.hits[0].contextWindow!.before).toEqual([])
    expect(without.hits[0].contextWindow!.after).toEqual([])
    expect(without.hits[0].contextWindow!.anchor.text).toBe(without.hits[0].text)
  })

  it('loads merged context ranges once instead of once per search hit', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'context-batch',
      config: { smartChunk: false, chunkSeparator: '||', siblingChunks: 1 },
    })
    await service.addTextDocument({
      baseId: base.id,
      title: 'many adjacent matches',
      content: Array.from({ length: 5 }, (_, index) => `needle evidence chunk ${index}`).join('||'),
    })
    const internal = service as unknown as {
      store: {
        listChunksByIndexRanges(ranges: readonly { docId: string; fromIdx: number; toIdx: number }[]): unknown[]
      }
    }
    const rangeLoads = vi.spyOn(internal.store, 'listChunksByIndexRanges')

    const result = await service.search({ query: 'needle evidence', baseId: base.id, topK: 5 })

    expect(result.hits.length).toBeGreaterThan(1)
    expect(result.hits.every(hit => hit.contextWindow !== undefined)).toBe(true)
    expect(rangeLoads).toHaveBeenCalledTimes(1)
    expect(rangeLoads.mock.calls[0][0]).toHaveLength(1)
    rangeLoads.mockRestore()
  })

  it('searches legacy 0.3.7-shaped chunks without migration, writes, or re-embedding', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'legacy-0.3.7',
      config: { smartChunk: false, chunkSeparator: '||' },
    })
    const doc = await service.addTextDocument({
      baseId: base.id,
      title: 'legacy document',
      content: 'legacy opening||legacy searchable evidence||legacy ending',
    })
    // KnowledgeChunk's durable 0.3.7 shape has no ContextWindow fields; the
    // new evidence window is derived at read time and must never rewrite it.
    const before = structuredClone(service.listChunks(doc.id))
    expect(before.every(chunk => !('contextWindow' in chunk))).toBe(true)
    const internal = service as unknown as {
      store: {
        putChunks(chunks: readonly unknown[]): Promise<void>
        putChunkBatch(chunks: readonly unknown[]): Promise<void>
      }
    }
    const writes = vi.spyOn(internal.store, 'putChunks')
    const batchWrites = vi.spyOn(internal.store, 'putChunkBatch')

    const result = await service.search({ query: 'searchable evidence', baseId: base.id })

    expect(result.hits.length).toBeGreaterThan(0)
    expectOrderedContextWindow(result.hits[0])
    expect(service.listChunks(doc.id)).toEqual(before)
    expect(writes).not.toHaveBeenCalled()
    expect(batchWrites).not.toHaveBeenCalled()
    writes.mockRestore()
    batchWrites.mockRestore()
  })

  it('rejects duplicate content within a base', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'docs' })
    await service.addTextDocument({ baseId: base.id, title: 'one', content: 'same content' })
    await expect(service.addTextDocument({ baseId: base.id, title: 'two', content: 'same content' }))
      .rejects.toThrow(/duplicate/)
  })

  it('reindexes a document after a chunk-size change', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'docs' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'long', content: 'word '.repeat(2000) })
    const before = service.listChunks(doc.id).length

    await service.setConfig({ chunkSize: 300 })
    const reindexed = await service.reindexDocument(doc.id)
    const after = service.listChunks(reindexed.id).length
    expect(after).toBeGreaterThan(before)
  })

  it('rebuilds a whole base as a background job', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'docs' })
    await service.addTextDocument({ baseId: base.id, title: 'one', content: 'alpha '.repeat(60) })
    await service.addTextDocument({ baseId: base.id, title: 'two', content: 'beta '.repeat(60) })
    await service.createDirectory(base.id, 'folder')

    const started = await service.startReindexBase(base.id)
    expect(started.total).toBe(3)

    // Poll the job until it settles (fast with the lexical-only provider). A
    // wall-clock deadline, not a fixed iteration count: a contended runner needs
    // more event-loop turns than any small constant allows, and this is the
    // pattern that already caused one intermittent CI failure.
    let status = service.reindexJobStatus(started.jobId)
    const deadline = process.hrtime.bigint() + 10_000_000_000n
    while ((status === undefined || !status.done) && process.hrtime.bigint() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 10))
      status = service.reindexJobStatus(started.jobId)
    }
    expect(status?.done).toBe(true)
    expect(status?.imported).toBe(2) // two files re-embedded
    expect(status?.skipped).toBe(1) // directory container skipped
    expect(status?.errors).toHaveLength(0)
  })

  it('reports aggregate stats', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'stats' })
    await service.addTextDocument({ baseId: base.id, title: 'a', content: 'hello world '.repeat(10) })
    await service.addTextDocument({ baseId: base.id, title: 'b', content: 'another document' })

    const stats = service.stats(base.id)
    expect(stats.documentCount).toBe(2)
    expect(stats.chunkCount).toBe(2)
    expect(stats.charCount).toBeGreaterThan(0)
    expect(stats.tokenCount).toBeGreaterThan(0)
  })

  it('rejects stats for an unknown base instead of returning zeros', async () => {
    const service = await mountService()
    expect(() => service.stats('missing-base')).toThrow(NotFoundError)
    expect(() => service.stats('missing-base')).toThrow(/not found/)
    // The no-baseId form still aggregates every base (the documented all view).
    expect(service.stats().documentCount).toBe(0)
  })

  it('clamps rawTextLimit into the supported range', async () => {
    // Pure bounds: missing/non-finite means "no cap"; a negative cap is 0;
    // anything above the hard maximum is capped.
    expect(clampRawTextLimit(undefined)).toBeUndefined()
    expect(clampRawTextLimit(Number.NaN)).toBeUndefined()
    expect(clampRawTextLimit(Number.POSITIVE_INFINITY)).toBeUndefined()
    expect(clampRawTextLimit(-5)).toBe(0)
    expect(clampRawTextLimit(12.9)).toBe(12)
    expect(clampRawTextLimit(MAX_RAW_TEXT_LIMIT * 2)).toBe(MAX_RAW_TEXT_LIMIT)

    const service = await mountService()
    const base = await service.createBase({ name: 'raw-limit' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'text', content: 'abcdefghij' })
    // A negative limit caps to zero instead of slicing from the end.
    const negative = service.getDocument(doc.id, { rawTextLimit: -5, includeChunks: false })
    expect(negative.rawText).toBe('')
    expect(negative.rawTextTruncated).toBe(true)
    // A normal limit keeps the head prefix and reports truncation.
    const capped = service.getDocument(doc.id, { rawTextLimit: 4, includeChunks: false })
    expect(capped.rawText).toBe('abcd')
    expect(capped.rawTextTruncated).toBe(true)
    // No limit returns the whole text (and is not reported as truncated).
    const full = service.getDocument(doc.id, { includeChunks: false })
    expect(full.rawText).toBe('abcdefghij')
    expect(full.rawTextTruncated).toBeUndefined()
  })

  it('keeps the chosen retrieval mode for each library in a combined search', async () => {
    const service = await mountService(new Context(), { searchMode: 'vector' })
    const baseIds = []
    for (const searchMode of ['lexical', 'lexical', 'vector'] as const) {
      const base = await service.createBase({ name: 'test' + baseIds.length, config: { searchMode, embeddingProvider: 'none' } })
      baseIds.push(base.id)
      await service.addTextDocument({ baseId: base.id, title: 'Report', content: 'quarterly revenue' })
    }
    const query = 'revenue'
    const both = await service.search({ baseIds: baseIds.slice(0, 2), query })
    expect(both.retrieval?.requestedMode).toBe('lexical')
    expect(both.hits).toHaveLength(2)
    const mixed = await service.search({ baseIds, query, queries: ['quarterly'] })
    expect(new Set(mixed.hits.map(hit => hit.baseId))).toEqual(new Set(baseIds.slice(0, 2)))
    expect((await service.search({ baseIds, query, mode: 'lexical' })).hits).toHaveLength(3)
    expect((await service.search({ baseIds, query, mode: 'vector' })).hits).toHaveLength(0)
    await service.pauseAllProcessing()
    try {
      expect((await service.search({ baseIds, query, mode: 'vector' })).hits).toHaveLength(3)
    } finally { await service.resumeAllProcessing() }
  })

  it('applies per-base config overrides without touching the global config', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'custom', config: { chunkSize: 200, topK: 8 } })
    expect(service.getConfigFor(base.id).chunkSize).toBe(200)
    expect(service.getConfigFor(base.id).topK).toBe(8)
    expect(service.getConfig().chunkSize).toBe(800)

    await service.renameBase(base.id, { config: { embeddingModel: 'per-base-model' } })
    expect(service.getConfigFor(base.id).embeddingModel).toBe('per-base-model')
    expect(service.getConfigFor(base.id).chunkSize).toBe(200)
  })

  it('applies per-base threshold / mmr / mode / batch overrides without touching the global config', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'thr',
      config: { similarityThreshold: 0.4, mmrDiversity: 0.2, searchMode: 'vector', embeddingBatchSize: 8 },
    })
    const cfg = service.getConfigFor(base.id)
    expect(cfg.similarityThreshold).toBe(0.4)
    expect(cfg.mmrDiversity).toBe(0.2)
    expect(cfg.searchMode).toBe('vector')
    expect(cfg.embeddingBatchSize).toBe(8)
    expect(service.getConfig().similarityThreshold).toBe(0)
    expect(service.getConfig().searchMode).toBe('auto')

    await service.renameBase(base.id, { config: { similarityThreshold: 0, mmrDiversity: 0 } })
    expect(service.getConfigFor(base.id).similarityThreshold).toBe(0)
    expect(service.getConfigFor(base.id).mmrDiversity).toBe(0)
  })

  it('deletes a base and hides its documents and chunks', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'tmp' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'd', content: 'some content here' })
    expect(service.listChunks(doc.id).length).toBeGreaterThan(0)

    await service.deleteBase(base.id)
    expect(service.listBases()).toHaveLength(0)
    // Base deletion is a single write on whole-unit-rewrite backends; child
    // records are orphaned but unreachable through every base-scoped read.
    expect(service.stats().documentCount).toBe(0)
    const stale = await service.search({ query: 'content', baseId: base.id })
    expect(stale.hits).toHaveLength(0)
  })

  it('stores and returns runtime config overrides', async () => {
    const service = await mountService()
    expect(service.getConfig().topK).toBe(6)
    await service.setConfig({ topK: 7, searchMode: 'hybrid' })
    expect(service.getConfig().topK).toBe(7)
    expect(service.getConfig().searchMode).toBe('hybrid')
  })

  it.each(['||', '||\n', '\n||', '\\n||\\n'])('retains citations when the saved separator %s changes', async chunkSeparator => {
    const service = await mountService()
    const base = await service.createBase({ name: 'report', config: { smartChunk: true, chunkSeparator } })
    const quote = 'Allocation is 500 USD.'
    const content = '# Budget' + chunkSeparator.replace(/\\n/g, '\r\n') + quote
    const doc = await service.addTextDocument({ baseId: base.id, title: 'Policy.md', content })
    await service.waitForIdle()
    const chunk = service.listChunks(doc.id).find(c => c.text === quote)!
    expect(chunk.heading).toBe('Budget')
    const locate = () => service.getCitationText(doc.id, { chunkId: chunk.id, quote, quoteOnly: true })
    const first = await locate()
    expect(first.text.slice(first.focus!.start, first.focus!.end)).toBe(quote)
    await service.renameBase(base.id, { config: { chunkSeparator: '\t' } })
    expect((await locate()).focus).toEqual(first.focus)
    await service.renameDocument(doc.id, 'Current policy.md')
    expect((await locate()).focus).toEqual(first.focus)
  })

  it('keeps boolean config overrides and splits on the separator when smart chunking is off', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'sep', config: { smartChunk: false, chunkSeparator: '##END##' } })
    expect(service.getConfigFor(base.id).smartChunk).toBe(false)
    const doc = await service.addTextDocument({ baseId: base.id, title: 'sep', content: 'aaa##END##bbb##END##ccc' })
    expect(service.listChunks(doc.id)).toHaveLength(3)
  })

  it('reports search latency and rerank status', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'latency' })
    await service.addTextDocument({ baseId: base.id, title: 'd', content: 'hello world content here' })
    const result = await service.search({ query: 'hello', baseId: base.id })
    expect(result.reranked).toBe(false)
    expect(result.elapsedMs).toBeGreaterThanOrEqual(0)
  })

  it('reports the effective retrieval lanes and visible score meaning without inspecting one hit', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'retrieval-contract' })
    await service.addTextDocument({ baseId: base.id, title: 'd', content: 'invoice approval workflow' })

    const single = await service.search({ query: 'invoice', baseId: base.id, mode: 'auto' })
    expect(single.mode).toBe('lexical')
    expect(single.scoreKind).toBe('lexical_relevance')
    expect(single.retrieval).toMatchObject({
      requestedMode: 'auto', effectiveMode: 'lexical',
      lexical: { attempted: true, succeeded: true, returnedCount: 1 },
      vector: { attempted: false, succeeded: false, returnedCount: 0 },
    })

    const multi = await service.search({ query: 'invoice', queries: ['approval'], baseId: base.id, mode: 'auto' })
    expect(multi.mode).toBe('lexical')
    expect(multi.scoreKind).toBe('rrf')
    expect(multi.retrieval?.lexical).toMatchObject({ attempted: true, succeeded: true, returnedCount: 2 })
  })

  it('reports lexical scores when the memory store has no compatible vectors', async () => {
    const service = await mountService()
    const send = vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
    vi.stubGlobal('fetch', send)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const base = await service.createBase({ name: 'memory before backfill', config: {
      embeddingProvider: 'openai', embeddingBaseUrl: 'https://vector-cache.test', embeddingModel: 'fixture',
    } })
    send.mockImplementation(async () => new Response('offline', { status: 400 }))
    const doc = await service.addTextDocument({ baseId: base.id, title: 'd', content: 'invoice approval' })
    await service.waitForIdle()
    expect(service.listChunks(doc.id)[0]?.embedding).toBeUndefined()
    send.mockReset().mockImplementation(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
    const result = await service.search({ baseId: base.id, query: 'invoice', mode: 'auto' })
    expect(send).toHaveBeenCalled()
    expect(result).toMatchObject({ mode: 'lexical', scoreKind: 'lexical_relevance',
      retrieval: { vector: { attempted: true, succeeded: false } } })
    expect(result.hits).toHaveLength(1)
  })

  it('keeps recently used query vectors when the per-service cache fills', async () => {
    const service = await mountService()
    const send = vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
    vi.stubGlobal('fetch', send)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const base = await service.createBase({ name: 'vector cache', config: { embeddingProvider: 'openai',
      embeddingBaseUrl: 'https://vector-cache.test', embeddingModel: 'fixture', searchMode: 'vector' } })
    await service.addTextDocument({ baseId: base.id, title: 'fixture', content: 'cached evidence' })
    const search = (n: number) => service.search({ baseId: base.id, query: 'query ' + n })
    for (let n = 0; n < 256; n++) await search(n)
    send.mockClear()
    await search(0)
    await search(256)
    await search(0)
    expect(send).toHaveBeenCalledTimes(1)
    await search(1)
    expect(send).toHaveBeenCalledTimes(2)
  })

  it('propagates owner cancellation through remote embedding without lexical fallback', async () => {
    const service = await mountService()
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] })))
    const base = await service.createBase({ name: 'embedding-abort', config: {
      embeddingProvider: 'openai', embeddingBaseUrl: 'https://embedding.invalid',
      embeddingModel: 'embedding-model', searchMode: 'vector',
    } })
    await service.addTextDocument({ baseId: base.id, title: 'doc', content: 'alpha cancellation evidence' })
    let markStarted!: () => void
    const started = new Promise<void>(resolve => { markStarted = resolve })
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      markStarted()
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted === true) {
          reject(signal.reason)
          return
        }
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
      })
    }))
    const controller = new AbortController()
    const reason = new DOMException('owner cancelled embedding', 'AbortError')
    try {
      const pending = service.search({ query: 'alpha', baseId: base.id, mode: 'vector' }, { signal: controller.signal })
      await started
      controller.abort(reason)
      await expect(pending).rejects.toBe(reason)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('narrows search by document metadata filters', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'filters' })
    const a = await service.addTextDocument({ baseId: base.id, title: '排队论讲义', content: '排队论的队长和等待时间分析' })
    const b = await service.addTextDocument({ baseId: base.id, title: '蒙特卡洛笔记', content: '排队论的随机模拟方法' })
    const c = await service.addTextDocument({ baseId: base.id, title: '英语词汇', content: 'vocabulary for queuing theory' })

    // titleIncludes narrows to one document.
    const byTitle = await service.search({ query: '排队论', baseId: base.id, filter: { titleIncludes: '蒙特卡洛' } })
    expect(byTitle.hits.length).toBeGreaterThan(0)
    expect(byTitle.hits.every(hit => hit.docId === b.id)).toBe(true)

    // docIds restrict to the explicit set.
    const byIds = await service.search({ query: '排队论', baseId: base.id, filter: { docIds: [a.id, c.id] } })
    expect(byIds.hits.every(hit => hit.docId === a.id || hit.docId === c.id)).toBe(true)

    // An explicitly empty allow-list is fail-closed. It must never widen to
    // every document merely because the storage lane treats undefined as
    // unrestricted.
    const byNoIds = await service.search({ query: '排队论', baseId: base.id, filter: { docIds: [] } })
    expect(byNoIds.hits).toHaveLength(0)

    // sourceTypes: 'text' matches all three; a nonexistent type matches none.
    const byType = await service.search({ query: '排队论', baseId: base.id, filter: { sourceTypes: ['file'] } })
    expect(byType.hits).toHaveLength(0)
    const byNoTypes = await service.search({ query: '排队论', baseId: base.id, filter: { sourceTypes: [] } })
    expect(byNoTypes.hits).toHaveLength(0)

    // updatedAfter excludes everything when the documents are old.
    const byTime = await service.search({ query: '排队论', baseId: base.id, filter: { updatedAfter: Date.now() + 1000 } })
    expect(byTime.hits).toHaveLength(0)
  })

  it('combines exact ID and literal title exclusions with inclusion metadata (#39)', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'exclusions' })
    const foreignBase = await service.createBase({ name: 'foreign' })
    const body = await service.addTextDocument({ baseId: base.id, title: 'Manual 正文', content: 'needle body evidence' })
    const catalog = await service.addTextDocument({ baseId: base.id, title: 'Manual CATALOG', content: 'needle appendixonlymarker' })
    const record = await service.addTextDocument({ baseId: base.id, title: 'Manual [Record]%', content: 'needle processing log' })
    const foreign = await service.addTextDocument({ baseId: foreignBase.id, title: 'Manual 正文', content: 'needle foreign evidence' })
    const query = { query: 'needle', baseId: base.id, topK: 10 }
    const combined = await service.search({ ...query, filter: {
      docIds: [body.id, catalog.id, record.id, foreign.id], titleIncludes: 'manual',
      sourceTypes: ['text'], updatedAfter: 0, updatedBefore: Date.now() + 1_000,
      excludeDocIds: [catalog.id, catalog.id, 'unknown'], titleExcludes: [' [RECORD]% ', ''],
    } })
    expect(combined.hits.map(hit => hit.docId)).toEqual([body.id])

    const byTitle = await service.search({ ...query, filter: { titleExcludes: [' CATALOG ', '[record]%', 'catalog'] } })
    expect(byTitle.hits.map(hit => hit.docId)).toEqual([body.id])
    const appendix = await service.search({ query: 'appendixonlymarker', baseId: base.id, filter: { excludeDocIds: [catalog.id] } })
    expect(appendix.hits.every(hit => hit.docId !== catalog.id)).toBe(true)

    const baseline = await service.search(query)
    const noop = await service.search({ ...query, filter: { excludeDocIds: ['unknown', foreign.id], titleExcludes: ['', '  '] } })
    expect(noop.hits).toEqual(baseline.hits)
    expect((await service.search({ ...query, filter: { excludeDocIds: [], titleExcludes: [] } })).hits).toEqual(baseline.hits)
    expect((await service.search({ ...query, filter: { docIds: [body.id], excludeDocIds: [body.id] } })).hits).toEqual([])
    expect((await service.search({ ...query, filter: { docIds: [], titleExcludes: ['catalog'] } })).hits).toEqual([])
    expect((await service.search({ ...query, baseId: undefined, baseIds: [], filter: { excludeDocIds: [catalog.id] } })).hits).toEqual([])
  })

  it('fills TopK from eligible memory-store documents in every retrieval mode (#39)', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'memory-exclusion-pool' })
    const catalogs = []
    for (let index = 0; index < 40; index += 1) {
      catalogs.push(await service.addTextDocument({ baseId: base.id, title: `目录 ${index}`, content: `needle needle needle catalog-${index}` }))
    }
    const bodies = []
    for (let index = 0; index < 2; index += 1) {
      bodies.push(await service.addTextDocument({ baseId: base.id, title: `正文 ${index}`, content: `needle body-${index} ${'body context '.repeat(20)}` }))
    }
    const store = (service as unknown as { store: Store }).store
    const catalogIds = catalogs.map(doc => doc.id)
    await store.setConfigOverrides({ embeddingProvider: 'openai', embeddingBaseUrl: 'https://embed.invalid', embeddingModel: 'test', mmrDiversity: 0.5 })
    await store.putChunkBatch(store.listChunks(base.id).map(chunk => ({
      ...chunk, embeddingModel: embeddingKey(service.getConfigFor(base.id)), embedding: catalogIds.includes(chunk.docId) ? [1, 0] : [0.9, 0.1],
    })))
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: [{ embedding: [1, 0] }] }))))
    try {
      for (const mode of ['lexical', 'vector', 'hybrid', 'auto'] as const) {
        const baseline = await service.search({ query: 'needle', baseId: base.id, topK: 2, mode, mmr: false })
        expect(baseline.hits.every(hit => catalogIds.includes(hit.docId)), mode).toBe(true)
        for (const filter of [{ excludeDocIds: catalogIds }, { titleExcludes: ['目录'] }]) {
          const result = await service.search({ query: 'needle', baseId: base.id, topK: 2, mode, filter })
          expect(new Set(result.hits.map(hit => hit.docId)), mode).toEqual(new Set(bodies.map(doc => doc.id)))
          expect(result.total).toBe(2)
        }
      }
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('honors exclusion arrays through the HTTP route and rejects malformed values (#39)', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'http-exclusions' })
    const body = await service.addTextDocument({ baseId: base.id, title: '正文', content: 'needle body evidence' })
    const catalog = await service.addTextDocument({ baseId: base.id, title: 'CATALOG 书目信息', content: 'needle appendixonlymarker' })
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing server address')
    const post = (filter: unknown, query = 'needle') => fetch(`http://127.0.0.1:${address.port}/knowledge/search`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' },
      body: JSON.stringify({ query, baseId: base.id, topK: 5, filter }),
    })
    try {
      for (const filter of [{ excludeDocIds: [catalog.id] }, { titleExcludes: [' CATALOG '] }, { excludeDocIds: [catalog.id], titleExcludes: ['书目信息'] }]) {
        const response = await post(filter)
        expect(response.status).toBe(200)
        const envelope = await response.json() as { ok: boolean; value: SearchResult }
        expect(envelope.ok).toBe(true)
        expect(envelope.value.hits.map(hit => hit.docId)).toEqual([body.id])
      }
      expect(await (await post({ docIds: [catalog.id], excludeDocIds: [catalog.id] }, 'appendixonlymarker')).json())
        .toMatchObject({ ok: true, value: { hits: [] } })
      for (const filter of [null, [], 'invalid', { excludeDocIds: catalog.id }, { excludeDocIds: [42] }, { titleExcludes: 'catalog' }, { titleExcludes: [null] }]) {
        const response = await post(filter)
        expect(response.status, JSON.stringify(filter)).toBe(400)
        expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
      }
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    }
  })

  it('opens a cited passage from a legacy row without stored raw text', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'legacy' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'Notes', content: 'A unique paragraph for the citation.' })
    const store = (service as unknown as { store: Store }).store
    const previous = store.getDocument(doc.id)!
    const [chunk] = store.listChunksByDoc(doc.id)
    await store.putDocument({ ...previous, rawText: undefined })
    const window = await service.getCitationText(doc.id, { chunkId: chunk!.id, quote: 'unique paragraph' })
    expect(window.text).toContain('unique paragraph')
    expect(window.text.slice(window.focus!.start, window.focus!.end)).toBe('unique paragraph')
  })

  it('recovers original text and citation offsets from the matched artifact when stored passages overlap', async () => {
    const service = await mountService(), base = await service.createBase({name: 'restored'})
    const source = 'First chapter. Common boundary. Last chapter has a measured answer.'
    const doc = await service.addFileDocument({ baseId: base.id, fileName: 'chapters.md', contentBase64: Buffer.from(source).toString('base64') })
    await service.waitForIdle()
    const store = (service as unknown as { store: Store }).store, row = store.getDocument(doc.id)!
    expect(row.processing).toBeDefined()
    await store.putDocument({ ...row, rawText: undefined, rawFilePath: undefined })
    await store.putChunks([{ id: 'begin', baseId: base.id, docId: doc.id, index: 0, text: 'First chapter. Common boundary.' },
      { id: 'end', baseId: base.id, docId: doc.id, index: 1, text: 'Common boundary. Last chapter has a measured answer.' }])
    const read = await service.readDocumentText(doc.id)
    expect(read.content).toBe(source)
    expect(read.approximate).toBeUndefined()
    const view = await service.getCitationText(doc.id, {chunkId: 'end', quote: 'measured answer'})
    expect(view.focus?.start).toBe(source.indexOf('measured answer'))
    // A verified artifact can recover the published text but cannot prove
    // that an explicit parse of the missing original succeeded.
    await expect(service.reindexDocument(doc.id, { mode: 'reparse' })).rejects.toThrow('Original file unavailable')
    expect(store.getDocument(doc.id)?.rawText).toBeUndefined()
    await service.reindexDocument(doc.id)
    expect(store.getDocument(doc.id)?.rawText).toBe(source)
  })

  it('reads a bounded context window by a stable chunk anchor', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'anchored-read',
      config: { smartChunk: false, chunkSeparator: '||' },
    })
    const doc = await service.addTextDocument({
      baseId: base.id,
      title: 'manual',
      content: 'first section||second section has the focus||third section||fourth section',
    })
    const chunks = service.listChunks(doc.id)
    expect(chunks.length).toBeGreaterThanOrEqual(3)

    const byId = service.getDocumentContext(doc.id, {
      anchorChunkId: chunks[1].id,
      before: 1,
      after: 1,
      maxTokens: 128,
      focus: 'focus',
    })
    expect(byId.contextWindow.anchorChunkId).toBe(chunks[1].id)
    expect([
      ...byId.contextWindow.before,
      byId.contextWindow.anchor,
      ...byId.contextWindow.after,
    ].map(chunk => chunk.index)).toEqual([0, 1, 2])

    const byIndex = service.getDocumentContext(doc.id, { anchorIndex: 2, before: 0, after: 1 })
    expect(byIndex.contextWindow.anchorIndex).toBe(2)
    expect(byIndex.contextWindow.after.map(chunk => chunk.index)).toEqual([3])
    expect(() => service.getDocumentContext(doc.id, { anchorIndex: 1.5 })).toThrow('anchorIndex is outside this document')
    expect(() => service.getDocumentContext(doc.id, { anchorChunkId: 'stale-chunk' })).toThrow(/stale|no longer exists/)

    const other = await service.addTextDocument({ baseId: base.id, title: 'other', content: 'unrelated' })
    const otherChunk = service.listChunks(other.id)[0]
    expect(() => service.getDocumentContext(doc.id, { anchorChunkId: otherChunk.id })).toThrow(/does not belong/)
  })

  it('keeps decimal worksheet cells on separate rows when locating excerpts', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'prices' })
    const book = new JSZip()
    book.file('xl/worksheets/sheet1.xml', '<worksheet><row><c><v>123</v></c></row><row><c t="inlineStr"><is><t>.45</t></is></c></row></worksheet>')
    const doc = await service.addFileDocument({ baseId, fileName: 'values.xlsx', contentBase64: await book.generateAsync({ type: 'base64' }) })
    await service.waitForIdle()
    const chunkId = service.listChunks(doc.id)[0]!.id
    const view = (quote: string) => service.getCitationText(doc.id, { chunkId, quoteOnly: true, quote })
    expect((await view('123 .45')).focus).toBeUndefined()
    expect((await view('123')).focus).toEqual({ start: 0, end: 3 })
    expect((await view('.45')).focus).toEqual({ start: 4, end: 7 })
  })

  it('preserves the workbook parser when renaming a suffix-only upload', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'workbooks' })
    const upload = async (value: string) => {
      const book = new JSZip()
      book.file('xl/workbook.xml', '<workbook xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet r:id="s"/></sheets></workbook>')
      book.file('xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="s" Target="worksheets/sheet1.xml"/></Relationships>')
      book.file('xl/worksheets/sheet1.xml', `<worksheet><row><c t="inlineStr"><is><t>${value}</t></is></c></row><row r="4"><c r="B4"><v>11</v></c></row></worksheet>`)
      return service.addFileDocument({ baseId, fileName: '.xlsx', conflict: 'rename',
        contentBase64: await book.generateAsync({ type: 'base64', compression: 'DEFLATE' }) })
    }
    const first = await upload('Oranges')
    const second = await upload('Apples')
    await service.waitForIdle()
    expect(service.getDocument(first.id)).toMatchObject({ fileName: '.xlsx', rawText: expect.stringContaining('Oranges') })
    expect(service.listChunks(first.id).map(c => c.text)).toEqual(['Oranges\n\n\n\t11'])
    expect(service.getDocument(second.id)).toMatchObject({ fileName: '_1.xlsx', rawText: expect.stringContaining('Apples') })
  })

  it('uses the renamed filename when the supplied title is blank', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'titles' })
    const upload = (value: string, title?: string) => service.addFileDocument({
      baseId, fileName: 'x.md', conflict: 'rename', title, contentBase64: Buffer.from(value).toString('base64'),
    })
    await upload('original')
    expect(await upload('second', '   ')).toMatchObject({ fileName: 'x_1.md', title: 'x_1.md' })
    expect(await upload('third', '  Notes ')).toMatchObject({ fileName: 'x_2.md', title: 'Notes_2' })
    await service.waitForIdle()
  })

  it('scopes upload collisions and replacement to a single destination', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'siblings' })
    const a = await service.createDirectory(baseId, 'A')
    const b = await service.createDirectory(baseId, 'B')
    const upload = (parentDirectoryId: string, value: string, conflict: 'rename' | 'replace' | 'keep') =>
      service.addFileDocument({ baseId, fileName: 'readme.md', parentDirectoryId, conflict, contentBase64: Buffer.from(value).toString('base64') })
    const first = await upload(a.id, 'first', 'rename')
    const detect = (parentDirectoryId?: string) => service.addFiles({ baseId, parentDirectoryId, conflict: 'detect', files: [{ fileName: 'readme.md' }] })
    expect((await detect(b.id)).status).toBe('clean')
    expect((await detect()).status).toBe('clean')
    const other = await service.createBase({ name: 'other' })
    const wrong = await service.createDirectory(other.id, 'different base')
    for (const id of ['missing', first.id, wrong.id]) {
      await expect(upload(id, 'invalid', 'replace')).rejects.toThrow(/parentDirectoryId/)
      await expect(detect(id)).rejects.toThrow(/parentDirectoryId/)
      await expect(service.createDirectory(baseId, 'invalid', id)).rejects.toThrow(/parentDirectoryId/)
    }
    const second = await upload(b.id, 'second', 'keep')
    expect(second.skipped).not.toBe(true)
    expect((await detect(b.id)).status).toBe('conflicts')
    expect((await upload(b.id, 'other', 'keep')).skipped).toBe(true)
    const replacement = await upload(b.id, 'revised', 'replace')
    expect(replacement.id).not.toBe(second.id)
    expect(service.listDocuments(baseId).find(row => row.id === first.id)?.parentDirectoryId).toBe(a.id)
    expect(service.listDocuments(baseId).find(row => row.id === replacement.id)?.parentDirectoryId).toBe(b.id)
    expect((await upload(b.id, 'another', 'rename')).fileName).toBe('readme_1.md')
    await service.waitForIdle()
  })

  it('applies the source budget before parsing replacements and preserves the original on refusal', async () => {
    const { sourceBufferBudget } = await import('../src/knowledge/source-files.js')
    const service = await mountService()
    const base = await service.createBase({ name: 'conflict' })
    const upload = (text: string) => service.addFileDocument({
      baseId: base.id, fileName: 'notes.txt', conflict: 'replace', contentBase64: Buffer.from(text).toString('base64'),
    })
    const old = await upload('original notes')
    await vi.waitFor(() => expect(service.getDocument(old.id).chunkCount).toBeGreaterThan(0))
    const reserve = vi.spyOn(sourceBufferBudget, 'acquire').mockRejectedValueOnce(new Error('budget exceeded'))
    try {
      await expect(upload('larger replacement')).rejects.toThrow('budget exceeded')
      expect(reserve).toHaveBeenCalledWith(18, expect.any(AbortSignal))
      expect(service.getDocument(old.id).rawText).toContain('original notes')
    } finally { reserve.mockRestore() }
  })

  it('replaces a same-name file entry when conflict is replace', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'conflict' })
    const content = Buffer.from('first version of the document').toString('base64')
    const doc = await service.addFileDocument({
      baseId: base.id,
      fileName: 'notes.txt',
      contentBase64: content,
    })
    const content2 = Buffer.from('second version of the document').toString('base64')
    const doc2 = await service.addFileDocument({
      baseId: base.id,
      fileName: 'notes.txt',
      contentBase64: content2,
      conflict: 'replace',
    })
    expect(doc2.id).not.toBe(doc.id)
    expect(service.listDocuments(base.id)).toHaveLength(1)
  })

  it('renames a same-name file entry by default (Cherry rename strategy)', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'rename-conflict' })
    const content = Buffer.from('first version').toString('base64')
    await service.addFileDocument({ baseId: base.id, fileName: 'notes.txt', contentBase64: content })
    const content2 = Buffer.from('second version').toString('base64')
    const renamed = await service.addFileDocument({ baseId: base.id, fileName: 'notes.txt', contentBase64: content2 })
    expect(renamed.fileName).toBe('notes_1.txt')
    expect(service.listDocuments(base.id)).toHaveLength(2)
  })

  it('detects a same-name conflict and raises ConflictError (409 on the HTTP layer)', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'detect-conflict' })
    const content = Buffer.from('first version').toString('base64')
    await service.addFileDocument({ baseId: base.id, fileName: 'notes.txt', contentBase64: content })
    const content2 = Buffer.from('second version').toString('base64')
    const { ConflictError } = await import('../src/knowledge/index.js')
    await expect(service.addFileDocument({
      baseId: base.id,
      fileName: 'notes.txt',
      contentBase64: content2,
      conflict: 'detect',
    })).rejects.toBeInstanceOf(ConflictError)
    expect(service.listDocuments(base.id)).toHaveLength(1)
  })

  it('does not resurrect a file deleted while its queued import was running', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'delete-race' })
    const doc = await service.addFileDocument({
      baseId: base.id,
      fileName: 'race.txt',
      contentBase64: Buffer.from('race condition content').toString('base64'),
    })
    // Delete the placeholder row before the queued parse+ingest settles.
    await service.deleteDocument(doc.id)
    expect(service.listDocuments(base.id)).toHaveLength(0)
    await service.waitForIdle()
    // The in-flight task must NOT have recreated the row or any chunks
    // (Cherry's deleting-guard).
    expect(service.listDocuments(base.id)).toHaveLength(0)
    expect(service.listChunks(doc.id)).toHaveLength(0)
  })

  it('does not recreate chunks under a base deleted while imports were queued', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'base-race' })
    const doc = await service.addFileDocument({
      baseId: base.id,
      fileName: 'race2.txt',
      contentBase64: Buffer.from('base race content').toString('base64'),
    })
    await service.deleteBase(base.id)
    await service.waitForIdle()
    // deleteBase collects the base's document rows, so nothing is left to
    // re-index under the removed base; the in-flight task must not write chunks
    // back either (Cherry's deleting-guard).
    expect(service.listDocuments(base.id)).toEqual([])
    expect(service.listChunks(doc.id)).toHaveLength(0)
  })

  it('uploads a PDF end to end: row lands, pool parses, chunks are indexed', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'pdf-upload' })
    const doc = await service.addFileDocument({
      baseId: base.id,
      fileName: 'upload.pdf',
      mimeType: 'application/pdf',
      contentBase64: makeTestPdf('Knowledge base PDF upload works').toString('base64'),
    })
    // Row exists immediately (Cherry: created before processing)…
    expect(service.listDocuments(base.id)).toHaveLength(1)
    // …and the background pool settles it with indexed chunks.
    await service.waitForIdle()
    const settled = service.listDocuments(base.id)[0]
    expect(settled.chunkCount).toBeGreaterThan(0)
    const text = service.listChunks(doc.id).map(c => c.text).join(' ')
    expect(text).toContain('Knowledge base PDF upload works')
  })

  it('semantic chunking runs on the full import path (not bypassed by pre-chunking)', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'semantic-import' })
    await service.setConfig({ semanticChunk: true, semanticChunkThreshold: 0.9, chunkSize: 10000 })
    const segments = ['第一段内容关于排队论。'.repeat(5), '```text\n\n---\n\n```', '第三段内容关于排队论。'.repeat(5)]
    const text = segments.join('\n\n---\n\n')
    const requests: string[][] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: unknown, init: RequestInit) => {
      const { input } = JSON.parse(String(init.body)) as { input: string[] }
      requests.push(input)
      return Response.json({ data: input.map(() => ({ embedding: [1, 0, 0] })) })
    }))
    try {
      await service.setConfig({ embeddingProvider: 'openai', embeddingBaseUrl: 'http://127.0.0.1:1', embeddingModel: 'test-embed' })
      await service.addTextDocument({ baseId: base.id, title: 'semantic doc', content: text })
      await service.waitForIdle()
      const doc = service.listDocuments(base.id)[0]
      const chunks = service.listChunks(doc.id)
      expect(requests.flat()).toEqual([...segments, 'semantic doc\n' + segments.join('\n')])
      expect(chunks.map(chunk => chunk.text)).toEqual([segments.join('\n')])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('rejects unsupported file types before creating a row', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'reject-ext' })
    // Cherry's `assertSupportedKnowledgeFilePath`: a binary/image/archive must
    // never be decoded into garbage text and imported as a real document.
    await expect(service.addFileDocument({
      baseId: base.id,
      fileName: 'screenshot.png',
      contentBase64: Buffer.from('not a document').toString('base64'),
    })).rejects.toThrow(/Unsupported knowledge file type/)
    expect(service.listDocuments(base.id)).toHaveLength(0)
  })

  it('queues a large batch of file uploads and settles every row', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'batch' })
    // Fire all uploads without awaiting (rows land immediately), then wait for
    // the background per-base pool to drain — every row must settle.
    const pending = []
    for (let i = 0; i < 30; i += 1) {
      pending.push(service.addFileDocument({
        baseId: base.id,
        fileName: `file-${i}.txt`,
        contentBase64: Buffer.from(`batch content number ${i} here`, 'utf8').toString('base64'),
      }))
    }
    const rows = await Promise.all(pending)
    expect(rows).toHaveLength(30)
    // All rows exist immediately (Cherry: created before processing)…
    expect(service.listDocuments(base.id)).toHaveLength(30)
    // The background pool settles every lexical-only document with searchable chunks.
    await service.waitForIdle()
    const settled = service.listDocuments(base.id)
    expect(settled.every(doc => doc.status !== 'processing' && doc.chunkCount > 0)).toBe(true)
  })

  it('routes embedding-model changes like Cherry: empty saves, BM25-only backfills, configured must rebuild', async () => {
    const service = await mountService()
    // 1. Empty base: the model change saves directly.
    const empty = await service.createBase({ name: 'route-empty' })
    await service.renameBase(empty.id, {
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm1' },
    })
    expect(service.getConfigFor(empty.id).embeddingModel).toBe('m1')

    // 2. BM25-only base with documents: enabling a model commits and backfills
    //    in place (enable-in-place). The change is allowed and the model lands;
    //    the actual backfill vectors are covered in embedding-reuse.spec (the
    //    mock environment), since a real embed call would wait on the network.
    const lexical = await service.createBase({ name: 'route-lexical' })
    await service.addTextDocument({ baseId: lexical.id, title: 'd', content: 'backfill me please' })
    await service.waitForIdle()
    await service.renameBase(lexical.id, {
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://127.0.0.1:1', embeddingModel: 'm2', embeddingApiKey: 'k' },
    })
    expect(service.getConfigFor(lexical.id).embeddingModel).toBe('m2')

    // 3. Switching an already-configured model on a non-empty base is refused
    //    with rebuild guidance (Cherry's restore route). 127.0.0.1:1 fails
    //    fast so the embed attempt cannot hang the test on DNS.
    const configured = await service.createBase({
      name: 'route-switch',
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://127.0.0.1:1', embeddingModel: 'm3', embeddingApiKey: 'k' },
    })
    await service.addTextDocument({ baseId: configured.id, title: 'd', content: 'already embedded' })
    await service.waitForIdle()
    await expect(service.renameBase(configured.id, {
      config: { embeddingModel: 'm4' },
    })).rejects.toThrow(/重建知识库|rebuild/i)
    // Nothing changed.
    expect(service.getConfigFor(configured.id).embeddingModel).toBe('m3')
  })

  it('falls back to the local pipeline when the MinerU remote processor fails', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'mineru-fallback',
      config: {
        documentProcessorProvider: 'mineru',
        mineruApiKey: 'invalid-key',
        mineruApiHost: 'http://127.0.0.1:1', // connection refused → fast failure
      },
    })
    const doc = await service.addFileDocument({
      baseId: base.id,
      fileName: 'notes.txt',
      contentBase64: Buffer.from('plain text survives mineru failure', 'utf8').toString('base64'),
    })
    await service.waitForIdle()
    const settled = service.listDocuments(base.id).find(d => d.id === doc.id)
    expect(settled?.chunkCount).toBeGreaterThan(0)
    const text = service.listChunks(doc.id).map(c => c.text).join(' ')
    expect(text).toContain('plain text survives mineru failure')
  })

  it('creates, renames and deletes groups, moving member bases with them', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'a', group: '工作' })
    expect(service.listGroups()).toEqual(['工作'])

    await service.createGroup('研究')
    expect(service.listGroups()).toEqual(['工作', '研究'])

    await service.renameGroup('工作', '工作笔记')
    expect(service.listBases().find(b => b.id === base.id)?.group).toBe('工作笔记')

    await service.deleteGroup('工作笔记')
    expect(service.listBases().find(b => b.id === base.id)?.group).toBeUndefined()
  })

  it('bumps base updatedAt when documents are added or removed', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'touch' })
    const before = service.listBases()[0].updatedAt
    await new Promise(resolve => setTimeout(resolve, 5))
    const doc = await service.addTextDocument({ baseId: base.id, title: 'd', content: 'fresh content' })
    const afterAdd = service.listBases()[0].updatedAt
    expect(afterAdd).toBeGreaterThan(before)
    await new Promise(resolve => setTimeout(resolve, 5))
    await service.deleteDocument(doc.id)
    const afterDelete = service.listBases()[0].updatedAt
    expect(afterDelete).toBeGreaterThan(afterAdd)
  })

  it('bulk reindexes and deletes multiple documents', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'bulk' })
    const a = await service.addTextDocument({ baseId: base.id, title: 'a', content: 'alpha content here' })
    const b = await service.addTextDocument({ baseId: base.id, title: 'b', content: 'beta content here' })
    const c = await service.addTextDocument({ baseId: base.id, title: 'c', content: 'gamma content here' })
    expect(service.listDocuments(base.id)).toHaveLength(3)

    const reindexed = await service.reindexDocuments([a.id, b.id])
    expect(reindexed.reindexed).toBe(2)

    const deleted = await service.deleteDocuments([a.id, b.id])
    expect(deleted.deleted).toBe(2)
    expect(service.listDocuments(base.id).map(doc => doc.id)).toEqual([c.id])
  })

  it('reports lexical fallback only after publication and never on a rejected rebuild', async () => {
    const ctx = new Context()
    const service = await mountService(ctx)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    onTestFinished(() => { warn.mockRestore() })
    // Point at a closed port so the OpenAI-compatible call fails fast and deterministically.
    const base = await service.createBase({
      name: 'embed-fail',
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://127.0.0.1:1', embeddingModel: 'x' },
    })
    await service.addTextDocument({ baseId: base.id, title: 'd', content: 'hello world' })
    const summary = service.listDocuments(base.id)[0]
    expect(summary.embedded).toBe(false)
    expect(summary.embeddingError).toBeTruthy()
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('published lexical-only chunks'))
    warn.mockClear()
    // Reproduce the same failure without waiting through a second retry cycle.
    vi.spyOn(service as unknown as { embedWithRetry(): Promise<number[][]> }, 'embedWithRetry')
      .mockRejectedValueOnce(new Error(summary.embeddingError))
    await expect(service.reindexDocument(summary.id)).rejects.toThrow('previous document generation was preserved')
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('embedding failed'))
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('lexical-only'))
  })

  it('clears a per-base config override back to the global value', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'clear',
      config: { embeddingProvider: 'openai', embeddingBaseUrl: 'http://x', embeddingModel: 'm' },
    })
    expect(service.getConfigFor(base.id).embeddingProvider).toBe('openai')

    await service.renameBase(base.id, { config: { embeddingProvider: 'none', embeddingBaseUrl: '', embeddingModel: '' } })
    expect(service.getConfigFor(base.id).embeddingProvider).toBe('none')
    expect(service.getConfigFor(base.id).embeddingBaseUrl).toBe('')
    expect(service.getConfigFor(base.id).embeddingModel).toBe('')
  })

  it('drains one tracked removal, then rechecks a missing folder after resume', async () => {
    const service = await mountService(), base = await service.createBase({ name: 'pause rescan' })
    const root = await mkdtemp(join(tmpdir(), 'kb-paused-prune-')), child = join(root, 'sub')
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await mkdir(child)
    for (let i = 0; i < 4; i++) await writeFile(join(child, i + '.md'), 'source file ' + i)
    const { sourceId } = await service.importDirectoryTree(base.id, root)
    await rm(child, { recursive: true })
    const store = (service as unknown as { store: Store }).store
    let start!: () => void, release!: () => void, removals = 0
    const started = new Promise<void>(done => { start = done }), held = new Promise<void>(done => { release = done })
    const remove = store.deleteDocument.bind(store)
    vi.spyOn(store, 'deleteDocument').mockImplementation(async id => {
      if (++removals === 1) { start(); await held }
      return remove(id)
    })
    const syncing = service.reindexDocument(sourceId)
    await started
    const pause = service.pauseAllProcessing()
    await new Promise<void>(done => setImmediate(done))
    release()
    await pause
    expect(removals).toBe(1)
    await mkdir(child)
    for (let i = 0; i < 4; i++) await writeFile(join(child, i + '.md'), 'source file ' + i)
    await service.resumeAllProcessing()
    const result = await syncing
    expect(removals).toBe(1)
    expect(result.sync?.failed).toBeGreaterThan(0)
    expect(service.listDocuments(base.id).filter(doc => doc.sourceType === 'file')).toHaveLength(3)
  })

  it.each([false, true])('protects unbound uploads from same-name disk files (replace %s)', async replace => {
    const service = await mountService(), base = await service.createBase({ name: 'manual upload' })
    const root = await mkdtemp(join(tmpdir(), 'kb-manual-collision-'))
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    const disk = join(root, 'manual.md')
    if (replace) await writeFile(disk, 'Original disk text')
    const { sourceId } = await service.importDirectoryTree(base.id, root)
    const upload = await service.addFileDocument({ baseId: base.id, fileName: 'manual.md', parentDirectoryId: sourceId,
      conflict: 'replace', contentBase64: Buffer.from('Independent upload').toString('base64') })
    await service.waitForIdle()
    await writeFile(disk, 'New disk text')
    const result = await service.reindexDocument(sourceId)
    expect(result.sync?.items).toContainEqual(expect.objectContaining({ action: 'failed', error: expect.objectContaining({ code: 'source_path_conflict' }) }))
    expect(service.getDocumentHeader(upload.id).sourcePath).toBeUndefined()
    expect(service.listChunks(upload.id)[0]?.text).toContain('Independent upload')
    await service.renameDocument(upload.id, 'Another display title')
    const retry = await service.reindexDocument(sourceId)
    expect(retry.sync?.items.find(item => item.action === 'failed')?.error?.message).toContain('Rename the file on disk')
    await rename(disk, join(root, 'separate.md'))
    expect((await service.reindexDocument(sourceId)).sync?.failed).toBe(0)
    expect(service.getDocumentHeader(upload.id).sourcePath).toBeUndefined()
    await writeFile(disk, 'Independent upload')
    expect((await service.reindexDocument(sourceId)).sync?.failed).toBe(0)
    expect(service.getDocumentHeader(upload.id).sourcePath).toBe(disk)
  })

  it.each(['removed', 'replaced with a file'])('preserves manual documents when their tracked folder is %s', async transition => {
    const service = await mountService(), base = await service.createBase({ name: 'mixed hierarchy' })
    const root = await mkdtemp(join(tmpdir(), 'kb-mixed-tree-')), child = join(root, 'sources')
    onTestFinished(() => rm(root, { recursive: true, force: true }))
    await mkdir(child)
    await writeFile(join(child, 'tracked.md'), 'Disk content')
    const { sourceId } = await service.importDirectoryTree(base.id, root)
    const sub = service.listDocuments(base.id).find(d => d.sourcePath === child)!
    const upload = await service.addFileDocument({ baseId: base.id, fileName: 'manual.md', parentDirectoryId: sub.id,
      contentBase64: Buffer.from('Manual upload survives').toString('base64') })
    const folder = await service.createDirectory(base.id, 'Manual folder', sub.id)
    const note = await service.addTextDocument({ baseId: base.id, title: 'Note', content: 'Independent note survives', parentDirectoryId: folder.id })
    await service.waitForIdle()
    await rm(child, { recursive: true })
    if (transition !== 'removed') await writeFile(child, 'Replacement disk content')
    const result = await service.reindexDocument(sourceId)
    expect(result.sync?.items.filter(i => i.action === 'deleted').map(i => i.documentId)).not.toContain(upload.id)
    expect(service.getDocumentHeader(upload.id).parentDirectoryId).toBe(sourceId)
    expect(service.getDocumentHeader(folder.id).parentDirectoryId).toBe(sourceId)
    expect(service.getDocumentHeader(note.id).parentDirectoryId).toBe(folder.id)
    expect(service.listChunks(upload.id)[0]?.text).toContain('Manual upload survives')
    expect(service.listDocuments(base.id).some(d => d.id === sub.id || d.title === 'tracked.md')).toBe(false)
  })

  it('imports a directory as a nested tree and deletes it recursively', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'tree' })
    const root = await mkdtemp(join(tmpdir(), 'dsh-kb-tree-'))
    await writeFile(join(root, 'a.txt'), 'alpha content here')
    await mkdir(join(root, 'sub'))
    await writeFile(join(root, 'sub', 'b.txt'), 'beta content here')

    const result = await service.importDirectoryTree(base.id, root)
    expect(result.imported).toBe(2)
    expect(result.directories).toBe(2)

    const docs = service.listDocuments(base.id)
    const rootDir = docs.find(doc => doc.sourceType === 'directory' && doc.title === basename(root))
    expect(rootDir).toBeDefined()
    const subDir = docs.find(doc => doc.sourceType === 'directory' && doc.title === 'sub')
    expect(subDir?.parentDirectoryId).toBe(rootDir!.id)
    expect(rootDir!.childCount).toBe(2)
    const fileB = docs.find(doc => doc.title === 'b.txt')
    expect(fileB?.parentDirectoryId).toBe(subDir!.id)

    await service.deleteDocument(rootDir!.id, { recursive: true })
    expect(service.listDocuments(base.id)).toHaveLength(0)

    await rm(root, { recursive: true, force: true })
  })

  it('marks indexed lexical-only documents ready without claiming vector coverage', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'status' })
    await service.addTextDocument({ baseId: base.id, title: 's', content: 'hello world' })
    const summary = service.listDocuments(base.id)[0]
    expect(summary.status).toBe('completed')
    expect(summary.embedded).toBe(false)
  })

  it('toggles knowledge invocation and the base scope', async () => {
    const service = await mountService()
    expect(service.isEnabled()).toBe(true)
    expect(service.enabledScope()).toBeUndefined() // empty = all bases

    await service.setEnabled(false)
    expect(service.isEnabled()).toBe(false)

    const a = await service.createBase({ name: 'a' })
    const b = await service.createBase({ name: 'b' })
    await service.setEnabledBaseIds([a.id, b.id])
    expect([...(service.enabledScope() ?? [])].sort()).toEqual([a.id, b.id].sort())
    expect(service.enabledBases().map(base => base.id).sort()).toEqual([a.id, b.id].sort())

    // A deleted base id is dropped from the scope instead of silently narrowing search.
    await service.setEnabledBaseIds([a.id, 'ghost-id'])
    expect(service.enabledScope()).toEqual([a.id])
    await service.deleteBase(a.id)
    // A non-empty saved selection that becomes entirely stale fails closed;
    // it must never broaden back to every remaining base.
    expect(service.enabledScope()).toEqual([])
    expect(service.enabledBases()).toEqual([])
  })

  it('treats an explicit empty baseIds search scope as no bases', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'scope-empty' })
    await service.addTextDocument({ baseId: base.id, title: 'private', content: 'strict scope secret content' })
    for (const baseIds of [[], ['other']]) {
      const request = { query: 'strict scope secret', baseId: base.id, baseIds }
      await expect(service.search(request)).rejects.toThrow('either baseId or baseIds')
      await expect(service.deepResearch(request)).rejects.toThrow('either baseId or baseIds')
    }
    await expect(service.search({ query: 'strict scope secret', baseId: ' ' })).rejects.toThrow('non-empty')
    const result = await service.search({ query: 'strict scope secret', baseIds: [] })
    expect(result.hits).toEqual([])
    expect(result.total).toBe(0)
  })

  it('uses a readable restore default for callers that omit the new name', async () => {
    const service = await mountService()
    const source = await service.createBase({ name: 'Records' })
    const restored = await service.restoreBase(source.id, '  ')
    expect(restored.name).toBe('Records (restored)')
    expect((await service.restoreBase(source.id, '  档案副本  ')).name).toBe('档案副本')
  })

  it.each(['base', 'global'])('uses keyword search on a copy rebuilt from %s vector settings', async origin => {
    const service = await mountService()
    if (origin === 'global') await service.setConfig({ searchMode: 'vector' })
    const source = await service.createBase({ name: 'source', config: origin === 'base' ? { searchMode: 'vector' } : {} })
    await service.addTextDocument({ baseId: source.id, title: 'handbook', content: 'the deployment calendar' })
    const copy = await service.restoreBase(source.id, 'keyword copy', { embeddingProvider: 'none', searchMode: 'lexical' })
    expect(service.getConfigFor(source.id).searchMode).toBe('vector')
    expect(service.getConfigFor(copy.id).searchMode).toBe('lexical')
    const found = await service.search({ baseId: copy.id, query: 'deployment calendar' })
    expect(found.hits[0]?.text).toContain('deployment calendar')
  })

  it('restores a base into a fresh copy with the same documents', async () => {
    const service = await mountService()
    const source = await service.createBase({ name: 'src' })
    await service.addTextDocument({ baseId: source.id, title: 'a', content: 'alpha text' })
    await service.addTextDocument({ baseId: source.id, title: 'b', content: 'beta text' })

    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const list = vi.spyOn(store, 'listDocuments')
    const restored = await service.restoreBase(source.id, 'restored')
    // The in-memory store may enumerate the source once to project headers.
    expect(list).not.toHaveBeenCalledWith(restored.id)
    expect(list.mock.calls.length).toBeLessThanOrEqual(1)
    list.mockRestore()
    expect(restored.id).not.toBe(source.id)
    expect(restored.name).toBe('restored')

    const sourceDocs = service.listDocuments(source.id)
    const restoredDocs = service.listDocuments(restored.id)
    expect(restoredDocs).toHaveLength(2)
    expect(restoredDocs.map(doc => doc.title).sort()).toEqual(['a', 'b'])
    expect(sourceDocs).toHaveLength(2) // source is left untouched
  })

  it('retains an independent group creation and all memberships during a group rename', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'First', group: 'old' })
    const [_, other] = await Promise.all([service.renameGroup('old', 'new'), service.createBase({ name: 'Second', group: 'parallel' }), service.createGroup('empty')])
    expect(service.listGroups()).toEqual(['empty', 'new', 'parallel'])
    expect(service.listBases().find(item => item.id === base.id)?.group).toBe('new')
    expect(service.listBases().find(item => item.id === other.id)?.group).toBe('parallel')
  })

  it('preserves a concurrent access revocation during group registration and never recreates a deleted base', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'live', config: { shared: true } })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    vi.spyOn(store, 'setGroups').mockImplementationOnce(async () => { await service.renameBase(base.id, { config: { shared: false } }) })
    await service.renameBase(base.id, { group: 'new' })
    expect(store.getBase(base.id)?.config?.shared).toBe(false)
    vi.spyOn(store, 'setGroups').mockImplementationOnce(async () => { await service.deleteBase(base.id) })
    await expect(service.renameBase(base.id, { group: 'other' })).rejects.toThrow()
    expect(store.getBase(base.id)).toBeUndefined()
  })

  it('retains the source and removes a failed restore when the selected model rejects the work', async () => {
    const service = await mountService()
    const source = await service.createBase({ name: 'before' })
    await service.addTextDocument({ baseId: source.id, title: 'keep', content: 'retained source' })
    let exposed: boolean | undefined
    vi.stubGlobal('fetch', vi.fn(async () => {
      exposed = service.listBases().some(base => base.name === 'failed')
      return Response.json({ error: 'no model' }, { status: 400 })
    }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    await expect(service.restoreBase(source.id, 'failed', {
      embeddingProvider: 'openai', embeddingBaseUrl: 'http://127.0.0.1:1', embeddingModel: 'missing',
    })).rejects.toThrow('restore failed')
    expect(service.listDocuments(source.id)).toHaveLength(1)
    expect(exposed).toBe(false)
    expect(service.listBases().some(base => base.name === 'failed')).toBe(false)
  })

  it('copies pathless folders and parsed evidence while rejecting publication overrides', async () => {
    const service = await mountService()
    const source = await service.createBase({ name: 'folders', config: {
      ownerId: 'owner', shared: false, smb: { server: 'server', share: 'share', prefix: 'folder' },
    } })
    const root = await service.createDirectory(source.id, 'root')
    const leaf = await service.createDirectory(source.id, 'leaf', root.id)
    const file = await service.addFileDocument({ baseId: source.id, fileName: 'upload.md',
      parentDirectoryId: leaf.id, contentBase64: Buffer.from('retained upload').toString('base64') })
    await service.waitForIdle()
    const restored = await service.restoreBase(source.id, 'copy', { ownerId: 'other', shared: true })
    expect(restored.config).toMatchObject({ ownerId: 'owner', shared: false })
    const rows = service.listDocuments(restored.id)
    expect(rows).toHaveLength(3)
    const item = rows.find(row => row.title === 'upload.md')!
    expect(item.parentDirectoryId).toBe(rows.find(row => row.title === 'leaf')?.id)
    expect(service.getDocument(item.id).rawText).toContain('retained upload')
    expect(service.getDocument(item.id).processing?.revision).toBeTruthy()
    expect(service.getDocument(item.id).processing?.revision).not.toBe(service.getDocument(file.id).processing?.revision)
  })

  it('denies a restore of withheld Graph content before creating a base or contacting a provider in trusted mode', async () => {
    const service = await mountService()
    const source = await service.createBase({ name: 'pending' })
    const doc = await service.addTextDocument({ baseId: source.id, title: 'source', content: 'pending revision' })
    const store = (service as unknown as { store: Store }).store
    await store.putBase({ ...source, config: { sharepoint: { target: 'drive', driveId: 'd' } } })
    await store.putDocument({ ...store.getDocument(doc.id)!, sharePointDriveId: 'd', sharePointItemId: 'item', sharePointWithheld: true })
    const sender = vi.fn()
    vi.stubGlobal('fetch', sender)
    try {
      await expect(service.restoreBase(source.id, 'copy', { embeddingProvider: 'openai', embeddingBaseUrl: 'https://fixture.test',
        embeddingModel: 'm' })).rejects.toThrow(/every source document/)
      expect(sender).not.toHaveBeenCalled()
      expect(service.listBases().some(base => base.name === 'copy')).toBe(false)
    } finally { vi.unstubAllGlobals() }
  })

  it('preserves SMB and SharePoint security config when restore switches models', async () => {
    const service = await mountService()
    const source = await service.createBase({
      name: 'src-acl',
      config: {
        smb: { server: 'fs01', share: 'Dept', prefix: 'Eng', localRoot: '/srv/dept', verifyFiles: true },
      },
    })
    const doc = await service.addTextDocument({ baseId: source.id, title: 'a', content: 'alpha text' })
    const store = (service as unknown as { store: Store }).store
    await store.putBase({ ...source, config: { ...source.config,
      sharepoint: { target: 'https://contoso.sharepoint.com/sites/dept', driveId: 'drive-1', deltaToken: 'delta-1' } } })
    await store.putDocument({ ...store.getDocument(doc.id)!, sharePointDriveId: 'drive-1', sharePointItemId: 'item' })
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] })))
    onTestFinished(() => { vi.unstubAllGlobals() })
    const restored = await service.restoreBase(source.id, 'restored-acl', {
      embeddingProvider: 'openai', embeddingBaseUrl: 'http://127.0.0.1:1', embeddingModel: 'm2', embeddingApiKey: 'k',
    })
    expect(restored.config?.smb).toEqual({ server: 'fs01', share: 'Dept', prefix: 'Eng', localRoot: '/srv/dept', verifyFiles: true })
    expect(restored.config?.sharepoint?.driveId).toBe('drive-1')
    expect(restored.config?.sharepoint?.deltaToken).toBe('delta-1')
    expect(restored.config?.embeddingModel).toBe('m2')
    expect(restored.config?.ownerId).toBeUndefined()
  }, 30_000)

  it('preserves SMB source identity and file metadata inside localRoot', async () => {
    const service = await mountService()
    const dir = await mkdtemp(join(tmpdir(), 'kb-restore-smb-'))
    try {
      const file = join(dir, 'dept.md')
      await writeFile(file, 'SMB source content')
      const source = await service.createBase({
        name: 'smb-source',
        config: { smb: { server: 'fs01', share: 'Dept', prefix: 'Eng', localRoot: dir } } as never,
      })
      await service.importFileFromPath(source.id, file)
      await service.addTextDocument({ baseId: source.id, title: 'note', content: 'note text' })
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ embeddings: [[1, 0]] })))
      onTestFinished(() => { vi.unstubAllGlobals() })
      const restored = await service.restoreBase(source.id, 'smb-restored', {
        embeddingProvider: 'ollama', embeddingModel: 'm2',
      } as never)
      const store = (service as unknown as { store: { getDocument(id: string): {
        sourcePath?: string; sourceHash?: string; fileSize?: number; fileMtime?: number
      } | undefined; listDocuments(baseId: string): Array<{ id: string }> } }).store
      const restoredDocs = store.listDocuments(restored.id)
      expect(restoredDocs).toHaveLength(2)
      const copied = store.getDocument(restoredDocs.find(row => row.id !== undefined && (row as { title?: string }).title === 'dept')?.id ?? restoredDocs[0]!.id)!
      expect(copied.sourcePath).toBe(file)
      expect(copied.sourceHash).toBeDefined()
      expect(copied.fileSize).toBeGreaterThan(0)
      expect(copied.fileMtime).toBeGreaterThan(0)
      expect(restored.config?.smb?.localRoot).toBe(dir)
      expect(restored.config?.embeddingModel).toBe('m2')
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('preserves SMB source identity outside localRoot and without a localRoot', async () => {
    const service = await mountService()
    const internals = service as unknown as {
      store: {
        putDocument(doc: unknown): Promise<void>
        getDocument(id: string): { sourcePath?: string } | undefined
        listDocuments(baseId: string): Array<{ id: string; title: string }>
      }
    }
    for (const config of [
      { smb: { server: 'fs01', share: 'Dept', prefix: 'Eng', localRoot: '/srv/dept' } },
      { smb: { server: 'fs01', share: 'Dept', prefix: 'Eng' } },
    ]) {
      const source = await service.createBase({ name: `smb-${config.smb.localRoot ?? 'nolocal'}`, config: config as never })
      await internals.store.putDocument({
        id: `doc-${config.smb.localRoot ?? 'nolocal'}`,
        baseId: source.id,
        title: 'outside.md',
        sourceType: 'file',
        sourcePath: '/srv/elsewhere/outside.md',
        rawText: 'outside the mounted root',
        charCount: 24,
        chunkCount: 0,
        incomplete: true,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      })
      const restored = await service.restoreBase(source.id, `restored-${config.smb.localRoot ?? 'nolocal'}`)
      const document = internals.store.listDocuments(restored.id).map(doc => internals.store.getDocument(doc.id))[0]
      expect(document?.sourcePath).toBe('/srv/elsewhere/outside.md')
    }
  })

  it('refreshes the stored source hash when reindexing a changed file', async () => {
    const service = await mountService()
    const dir = await mkdtemp(join(tmpdir(), 'kb-hash-'))
    try {
      const file = join(dir, 'changed.md')
      await writeFile(file, 'first version of the source')
      const base = await service.createBase({ name: 'hash' })
      await service.importFileFromPath(base.id, file)
      const doc = service.listDocuments(base.id)[0]!
      await writeFile(file, 'second version of the source')
      await service.reindexDocument(doc.id)
      const rebuilt = (service as unknown as { store: { getDocument(id: string): { sourceHash?: string } | undefined } }).store.getDocument(doc.id)!
      expect(rebuilt.sourceHash).toBe(createHash('sha256').update('second version of the source').digest('hex'))
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reads a document slice and greps with offsets', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'read' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'r', content: 'the quick brown fox\njumps over the lazy dog' })

    const slice = await service.readDocumentText(doc.id, 4, 9)
    expect(slice.content).toBe('quick')
    expect(slice.truncated).toBe(true)
    expect(slice.totalChars).toBeGreaterThan(9)

    const mixed = await service.addTextDocument({ baseId: base.id, title: 'mixed',
      content: 'first\rsecond\r\nthird\nfourth' })
    const lines = await service.grepDocument(mixed.id, '^(second|third|fourth)$')
    expect(lines.matches.map(({ line, charStart, charEnd }) => [line, charStart, charEnd]))
      .toEqual([[2, 6, 12], [3, 14, 19], [4, 20, 26]])
    const grep = await service.grepDocument(doc.id, 'the')
    expect(grep.totalMatches).toBe(2) // "the quick" + "the lazy"
    expect(grep.matches[0].line).toBe(1)
    expect(grep.matches[1].line).toBe(2)
    await expect(service.grepDocument(doc.id, '(')).rejects.toThrow(/invalid regex/)
    const slow = await service.addTextDocument({ baseId: doc.baseId, title: 'adversarial', content: 'a'.repeat(800) + '!' })
    const result = service.grepDocument(slow.id, '^(a+)+$')
    const tick = await Promise.race([result.then(() => false, () => false), new Promise(resolve => setTimeout(() => resolve(true), 25))])
    expect(tick).toBe(true)
    await expect(result).rejects.toThrow(/timed out/)
    expect((await service.grepDocument(slow.id, 'a', 2)).totalMatches).toBe(800)
  })

  it('checks whole lines, bounds snippets and flags incomplete grep counts', async () => {
    const { documentGrep } = await import('../src/knowledge/document-grep.js')
    const { renderKnowledgeReadResult } = await import('../src/tool-knowledge/render.js')
    const scan = (text: string, pattern: string) => documentGrep(text, pattern, false, 2, new AbortController().signal)
    const line = 'x'.repeat(5000) + 'invoice\r\n'
    expect((await scan(line, 'invoice$')).matches[0]).toMatchObject({ line: 1, charStart: 5000, charEnd: 5007 })
    expect((await scan(line, 'x$')).totalMatches).toBe(0)
    const wide = (await scan(line, '^.+$')).matches[0]!
    expect(wide.charEnd).toBe(5007)
    expect(wide.snippet.length).toBeLessThan(2200)
    expect(await scan('x\n'.repeat(50000), 'x')).toMatchObject({ totalMatches: 50000, truncated: false })
    const capped = await scan('x\n'.repeat(50001), 'x')
    expect(capped).toMatchObject({ totalMatches: 50000, truncated: true })
    expect(renderKnowledgeReadResult({ title: 'ledger', ...capped })).toContain('at least 50000')
  })

  it('outlines a base tree with depths', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'tree' })
    await service.addTextDocument({ baseId: base.id, title: 'root.md', content: 'x' })
    const dir = await service.createDirectory(base.id, 'folder')
    await service.createDirectory(base.id, 'sub', dir.id)

    const outline = service.listBaseOutline(base.id)
    expect(outline.totalItems).toBe(3)
    const folderNode = outline.nodes.find(n => n.docId === dir.id)
    expect(folderNode?.depth).toBe(0)
    expect(folderNode?.type).toBe('directory')
    const subNode = outline.nodes.find(n => n.title === 'sub')
    expect(subNode?.depth).toBe(1)
  })

  it('previews leaves without scanning the base and shares one directory index per base', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'preview' })
    const left = await service.createDirectory(baseId, 'left')
    const right = await service.createDirectory(baseId, 'right')
    const leaves = await Promise.all([left, right].map(folder => service.addTextDocument({
      baseId, parentDirectoryId: folder.id, title: 'leaf', content: 'leaf in ' + folder.title,
    })))
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const scan = store.listDocumentHeaders ? vi.spyOn(store, 'listDocumentHeaders') : vi.spyOn(store, 'listDocuments')
    expect(service.getDeleteImpacts(leaves.map(row => row.id))).toHaveLength(2)
    expect(scan).not.toHaveBeenCalled()
    expect(service.getDeleteImpacts([left.id, right.id, ...leaves.map(row => row.id)])).toHaveLength(2)
    expect(scan).toHaveBeenCalledTimes(1)
  })

  it('deletes a directory subtree and folds nested selections to the outermost root', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'fold-delete' })
    const root = await service.createDirectory(base.id, 'root')
    const child = await service.createDirectory(base.id, 'child', root.id)
    const leaf = await service.addFileDocument({
      baseId: base.id, title: 'leaf', fileName: 'leaf.txt',
      contentBase64: Buffer.from('leaf content here', 'utf8').toString('base64'),
      parentDirectoryId: child.id,
    })
    const top = await service.addTextDocument({ baseId: base.id, title: 'top', content: 'top content here' })
    expect(service.listDocuments(base.id)).toHaveLength(4)

    // Selecting the directory AND one of its descendants folds to the root:
    // the subtree is deleted once, everything below it goes with it.
    const deleted = await service.deleteDocuments([root.id, leaf.id, top.id], { recursive: true })
    // `deleted` counts DOCUMENTS removed (the whole root subtree: root, child,
    // leaf — plus top), while `roots` reports how many folded selections did the
    // work. Reporting only the folded count made the confirmation dialog ("delete
    // these 3 rows") and the result disagree about the same action.
    expect(deleted.deleted).toBe(4)
    expect(deleted.roots).toBe(2)
    expect(service.listDocuments(base.id)).toHaveLength(0)
  })

  it('keeps a bound tree when an empty mountpoint replaces its source until an explicit rebind', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'mounted tree' })
    const parent = await mkdtemp(join(tmpdir(), 'kb-replaced-'))
    const root = join(parent, 'share')
    try {
      await mkdir(root)
      await writeFile(join(root, 'policy.md'), 'Keep this original')
      const { sourceId } = await service.importDirectoryTree(base.id, root)
      const original = service.listDocuments(base.id).find(doc => doc.fileName === 'policy.md')!
      await rename(root, join(parent, 'offline'))
      await mkdir(root)
      await expect(service.importDirectoryTree(base.id, root)).rejects.toThrow(/replaced or unmounted/)
      await writeFile(join(root, 'policy.md'), 'Different volume')
      for (const id of [original.id, sourceId]) {
        await expect(service.reindexDocument(id, { mode: 'reparse' })).rejects.toThrow(/replaced or unmounted/)
        expect(service.getDocument(original.id).rawText).toContain('Keep this original')
      }
      await rm(join(root, 'policy.md'))
      expect(service.getDocument(original.id).rawText).toContain('Keep this original')
      await service.setBaseSourcePath(base.id, sourceId, root)
      expect(service.listDocuments(base.id).some(doc => doc.id === original.id)).toBe(false)
      await writeFile(join(root, 'new.md'), 'current mount')
      await service.importDirectoryTree(base.id, root)
      await rm(join(root, 'new.md'))
      expect((await service.importDirectoryTree(base.id, root)).sync.deleted).toBe(1)
    } finally { await rm(parent, { recursive: true, force: true }) }
  })

  it('preserves an independently bound child through reapproval and an interrupted parent move', async () => {
    const service = await mountService()
    const { id } = await service.createBase({ name: 'independent mounts' })
    const root = await mkdtemp(join(tmpdir(), 'kb-distinct-'))
    const a = join(root, 'A'), b = join(root, 'B'), moved = join(root, 'moved')
    try {
      for (const path of [a, b, moved]) await mkdir(path)
      await writeFile(join(a, 'note.md'), 'old parent evidence')
      await writeFile(join(b, 'other.md'), 'independent evidence')
      await writeFile(join(moved, 'note.md'), 'new parent evidence')
      const parent = await service.importDirectoryTree(id, a)
      const child = await service.importDirectoryTree(id, b, parent.sourceId)
      const independentRoot = await realpath(b)
      const { store } = service as unknown as { store: Store }
      const file = store.listDocuments(id).find(row => row.fileName === 'other.md')!
      const verify = () => {
        expect(store.getDocument(child.sourceId)?.sourcePath).toBe(independentRoot)
        expect(store.getDocument(file.id)?.rawText).toContain('independent evidence')
        expect(service.listChunks(file.id).length).toBeGreaterThan(0)
      }
      await service.setBaseSourcePath(id, parent.sourceId, a)
      verify()
      const interrupt = vi.spyOn(store, 'commitDocumentGeneration').mockRejectedValueOnce(new Error('test interruption'))
      await expect(service.setBaseSourcePath(id, parent.sourceId, moved)).rejects.toThrow(/unresolved/)
      interrupt.mockRestore()
      verify()
      await service.setBaseSourcePath(id, parent.sourceId, moved)
      verify()
      expect(store.getDocument(parent.sourceId)?.relocationRoots).toBeUndefined()
      expect(store.listDocuments(id).find(row => row.fileName === 'note.md')?.rawText).toContain('new parent evidence')
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('does not carry permission to replace a child mount across an interrupted move', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'nested tree' })
    const root = await mkdtemp(join(tmpdir(), 'kb-moved-'))
    const child = join(root, 'sub')
    try {
      await mkdir(child)
      await writeFile(join(child, 'policy.md'), 'Keep this original')
      const { sourceId } = await service.importDirectoryTree(base.id, root)
      const original = service.listDocuments(base.id).find(doc => doc.fileName === 'policy.md')!
      const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
      await store.putDocument({ ...store.getDocument(sourceId)!, relocatingSource: true })
      await rm(child, { recursive: true })
      await mkdir(child)
      expect((await service.importDirectoryTree(base.id, root)).sync.failed).toBeGreaterThan(0)
      expect(service.getDocument(original.id).rawText).toContain('Keep this original')
      await service.setBaseSourcePath(base.id, sourceId, root)
      expect(service.listDocuments(base.id).some(doc => doc.id === original.id)).toBe(false)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('advances a capped directory scan past a completed markup-only file', async () => {
    const service = await mountService()
    Object.assign(service, { directoryMaxFiles: 1 })
    const base = await service.createBase({ name: 'empty markup' })
    const root = await mkdtemp(join(tmpdir(), 'kb-markup-only-'))
    try {
      await writeFile(join(root, 'a.md'), '---')
      await writeFile(join(root, 'b.txt'), 'a real passage')
      const initial = await service.importDirectoryTree(base.id, root)
      expect(initial.sync.items.some(item => item.error?.code === 'max_files')).toBe(true)
      const next = await service.importDirectoryTree(base.id, root)
      expect(next.sync.items).toContainEqual(expect.objectContaining({ relativePath: 'a.md', action: 'unchanged' }))
      expect(next.sync.items).toContainEqual(expect.objectContaining({ relativePath: 'b.txt', action: 'created' }))
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('reports an overlapping nested import without creating a second container', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'overlap' })
    const root = await mkdtemp(join(tmpdir(), 'kb-overlap-'))
    try {
      const child = join(root, 'child')
      await mkdir(child)
      await writeFile(join(child, 'leaf.md'), 'Unique nested document')
      const first = await service.importDirectoryTree(base.id, child)
      const parent = await service.importDirectoryTree(base.id, root)
      expect(parent.sync.items).toContainEqual(expect.objectContaining({ relativePath: 'child', action: 'failed',
        error: expect.objectContaining({ code: 'source_path_conflict' }) }))
      expect(service.listDocuments(base.id).filter(doc => doc.sourcePath === child)).toHaveLength(1)
      expect((await service.importDirectoryTree(base.id, child)).sourceId).toBe(first.sourceId)
    } finally { await rm(root, { recursive: true, force: true }) }
  })

  it('reindexes a directory subtree recursively and folds duplicate selections', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'fold-reindex' })
    const root = await service.createDirectory(base.id, 'root')
    const child = await service.createDirectory(base.id, 'child', root.id)
    const a = await service.addFileDocument({
      baseId: base.id, title: 'a', fileName: 'a.txt',
      contentBase64: Buffer.from('alpha content here', 'utf8').toString('base64'),
      parentDirectoryId: child.id,
    })
    // addFileDocument returns as soon as the row is created; the parse+ingest
    // runs on the background pool, so wait for it before reindexing.
    await service.waitForIdle()
    const b = await service.addTextDocument({ baseId: base.id, title: 'b', content: 'beta content here' })

    // Selecting the root directory (recurses into both leaves) plus the
    // already-covered leaf 'a' must not reindex 'a' twice.
    const result = await service.reindexDocuments([root.id, a.id, b.id])
    expect(result.reindexed).toBe(2) // root (subtree) + b
    const after = service.listDocuments(base.id)
    expect(after.find(d => d.id === a.id)?.chunkCount).toBeGreaterThan(0)
    expect(after.find(d => d.id === b.id)?.chunkCount).toBeGreaterThan(0)
  })

  it('reindexes a whole base with directories without double work', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'fold-base' })
    const root = await service.createDirectory(base.id, 'root')
    await service.addFileDocument({
      baseId: base.id, title: 'a', fileName: 'a.txt',
      contentBase64: Buffer.from('alpha content here', 'utf8').toString('base64'),
      parentDirectoryId: root.id,
    })
    await service.waitForIdle()
    await service.addTextDocument({ baseId: base.id, title: 'b', content: 'beta content here' })

    const result = await service.reindexBase(base.id)
    expect(result.reindexed).toBe(2) // root (subtree) + b — no double work
  })

  it('places an uploaded file inside a directory container', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'nest' })
    const dir = await service.createDirectory(base.id, 'folder')
    const contentBase64 = Buffer.from('nested file content', 'utf8').toString('base64')
    const doc = await service.addFileDocument({
      baseId: base.id,
      fileName: 'nested.txt',
      mimeType: 'text/plain',
      contentBase64,
      parentDirectoryId: dir.id,
    })
    const summary = service.listDocuments(base.id).find(d => d.id === doc.id)
    expect(summary?.parentDirectoryId).toBe(dir.id)
    const outline = service.listBaseOutline(base.id)
    expect(outline.nodes.find(n => n.docId === doc.id)?.depth).toBe(1)
  })

  it.each(['vector', 'hybrid'] as const)('rechecks title filters when a rename overlaps %s query embedding', async mode => {
    const service = await mountService()
    const answer = () => Response.json({ data: [{ embedding: [1, 0] }] })
    const send = vi.fn(async () => answer())
    vi.stubGlobal('fetch', send)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const { id: baseId } = await service.createBase({ name: 'review', config: { embeddingProvider: 'openai',
      embeddingBaseUrl: 'https://rename.test', embeddingModel: 'fixture' } })
    const { id } = await service.addTextDocument({ baseId, title: 'Approved', content: 'Policy body' })
    let release!: (response: Response) => void
    send.mockImplementationOnce(() => new Promise<Response>(resolve => { release = resolve }))
    const result = service.search({ baseId, mode, query: 'Approved', filter: { titleIncludes: 'Approved' } })
    await vi.waitFor(() => expect(release).toBeDefined())
    try { await service.renameDocument(id, 'Draft') } finally { release(answer()) }
    expect((await result).hits).toEqual([])
  })

  it('publishes renamed contexts and vectors atomically without invalidating existing citations', async () => {
    const service = await mountService()
    const send = vi.fn(async () => Response.json({ data: [{ embedding: [1, 0] }] }))
    vi.stubGlobal('fetch', send)
    onTestFinished(() => { vi.unstubAllGlobals() })
    const { id: baseId } = await service.createBase({ name: 'retitle', config: { embeddingProvider: 'openai',
      embeddingBaseUrl: 'https://rename.test', embeddingModel: 'fixture' } })
    const { id } = await service.addTextDocument({ baseId, title: 'before', content: 'body' })
    const prior = service.listChunks(id)[0]!
    send.mockResolvedValueOnce(Response.json({ data: [{ embedding: [0, 1] }] }))
    await service.renameDocument(id, 'after')
    const latest = service.listChunks(id)[0]!
    expect(latest).toMatchObject({ context: 'after', id: prior.id, embedding: [0, 1] })
    expect(latest.embedding).not.toEqual(prior.embedding)
    expect(JSON.stringify(send.mock.calls.at(-1))).toContain('after')
    expect(JSON.stringify(send.mock.calls.at(-1))).not.toContain('before')
    vi.spyOn(service as unknown as { embedWithRetry(): Promise<number[][]> }, 'embedWithRetry')
      .mockRejectedValueOnce(new Error('failed')).mockRejectedValueOnce(new Error('failed'))
    await expect(service.renameDocument(id, 'failed')).rejects.toThrow()
    expect(service.getDocument(id).title).toBe('after')
    expect(service.listChunks(id)[0]).toEqual(latest)
    const failed = await service.addTextDocument({ baseId, title: 'broken', content: 'provider temporarily down' })
    expect(failed.errorCode).toBe('embedding_provider')
    send.mockResolvedValue(Response.json({ data: [{ embedding: [1, 0] }] }))
    const repaired = await service.renameDocument(failed.id, 'fixed')
    expect(repaired.embeddingError).toBeUndefined()
    expect(repaired.errorCode).toBeUndefined()
    expect(service.listDocuments(baseId).find(doc => doc.id === failed.id)?.status).toBe('completed')
    expect((service as unknown as { indexingFailures: Map<string, unknown> }).indexingFailures.has(failed.id)).toBe(false)
  })

  it('supplies the default text document name for a whitespace-only title', async () => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'Notes' })
    const doc = await service.addTextDocument({ baseId, title: '   ', content: 'Note text' })
    expect(doc.title).toBe('untitled')
    expect(service.listChunks(doc.id)[0]?.context).toBe('untitled')
  })

  it.each([true, false])('publishes the final embedding outcome after an early rename (retry succeeds = %s)', async success => {
    const service = await mountService()
    const { id: baseId } = await service.createBase({ name: 'Renamed', config: {
      embeddingProvider: 'openai', embeddingBaseUrl: 'https://rename.test', embeddingModel: 'fixture',
    } })
    const internal = service as unknown as {
      embedWithRetry(): Promise<number[][]>
      indexingFailures: Map<string, unknown>
    }
    const embed = vi.spyOn(internal, 'embedWithRetry').mockImplementationOnce(async () => {
      const pending = service.listDocuments(baseId)[0]!
      await service.renameDocument(pending.id, 'Corrected')
      throw new Error('First failed')
    })
    if (success) embed.mockResolvedValueOnce([[1, 0]])
    else embed.mockRejectedValueOnce(new Error('Second failed'))
    const saved = await service.addTextDocument({ baseId, title: 'Draft', content: 'Preserve original words' })
    expect(saved.title).toBe('Corrected')
    const [chunk] = service.listChunks(saved.id)
    expect(chunk).toMatchObject({ context: 'Corrected', text: 'Preserve original words' })
    expect(chunk?.embedding).toEqual(success ? [1, 0] : undefined)
    expect(saved.embeddingError).toEqual(success ? undefined : 'Second failed')
    expect(saved.errorCode).toEqual(success ? undefined : 'embedding_provider')
    expect(internal.indexingFailures.has(saved.id)).toBe(!success)
  })

  it('preserves a rename during first publication and releases rejected indexing tasks', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'in flight' })
    const store = (service as unknown as { store: Store }).store
    const build = service as unknown as { buildChunks(...args: unknown[]): Promise<unknown> }
    const original = build.buildChunks.bind(build)
    vi.spyOn(build, 'buildChunks').mockImplementationOnce(async (...args) => {
      await service.renameDocument(String(args[1]), 'edited')
      return original(...args)
    })
    const saved = await service.addTextDocument({ baseId: base.id, title: 'original', content: 'body' })
    expect(saved.title).toBe('edited')
    expect(service.listChunks(saved.id)[0]?.context).toBe('edited')
    expect(service.getDocument(saved.id).title).toBe('edited')
    vi.spyOn(store, 'commitDocumentGeneration').mockRejectedValueOnce(new Error('disk full'))
    await expect(service.addTextDocument({ baseId: base.id, title: 'reject', content: 'failed' })).rejects.toThrow('disk full')
    expect((service as unknown as { indexing: Map<string, unknown> }).indexing.size).toBe(0)
  })

  it('keeps a concurrent rename when a reindex fails after marking the document incomplete', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'concurrent-rename' })
    const doc = await service.addFileDocument({
      baseId: base.id,
      fileName: 'rename.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('content that survives a failed rebuild', 'utf8').toString('base64'),
    })
    await service.waitForIdle()
    const store = (service as unknown as { store: Store }).store
    const build = vi.spyOn(service as unknown as { buildChunks(): Promise<never> }, 'buildChunks').mockImplementationOnce(async () => {
      expect(store.getDocument(doc.id)?.incomplete).toBe(true)
      expect(store.getStagedDocument(doc.id)).toBeDefined()
      const current = store.getDocument(doc.id)
      if (current !== undefined) await store.putDocument({ ...current, title: 'renamed while rebuilding', updatedAt: Date.now() + 1 })
      throw new Error('simulated rebuild failure')
    })
    await expect(service.reindexDocument(doc.id)).rejects.toThrow(/simulated rebuild failure/)
    build.mockRestore()
    const after = store.getDocument(doc.id)
    expect(after?.title).toBe('renamed while rebuilding')
    expect(after?.incomplete).toBeUndefined()
  })

  it.each(['rename', 'delete'])('honors a concurrent %s while repairing missing raw bytes', async action => {
    const service = await mountService(), base = await service.createBase({ name: 'repair race' })
    const text = 'exact UTF-8 bytes', bytes = Buffer.from(text)
    const doc = await service.addFileDocument({ baseId: base.id, fileName: 'repair.txt', contentBase64: bytes.toString('base64') })
    await service.waitForIdle()
    const store = (service as unknown as { store: Store }).store
    const saved = { ...store.getDocument(doc.id)!, rawFilePath: 'missing.txt', sourceHash: createHash('sha256').update(bytes).digest('hex') }
    await store.putDocument(saved)
    const files = new Map<string, Uint8Array>()
    let start!: () => void, release!: () => void, first = true
    const started = new Promise<void>(done => { start = done }), held = new Promise<void>(done => { release = done })
    Object.defineProperty(store, 'raw', { value: {
      size: async (path: string) => { if (first) { first = false; start(); await held }; return files.get(path)?.byteLength ?? null },
      write: async (_base: string, id: string, ext: string, data: Uint8Array) => { files.set(id + ext, data); return id + ext },
      read: async (path: string) => files.get(path), delete: async (path: string) => { files.delete(path) },
    } })
    const attempt = service.reindexDocument(doc.id)
    void attempt.catch(() => {})
    await started
    try {
      if (action === 'delete') await service.deleteDocument(doc.id)
      else await service.renameDocument(doc.id, 'retained title')
    } finally { release() }
    if (action === 'delete') {
      await expect(attempt).rejects.toThrow()
      expect(store.getDocument(doc.id)).toBeUndefined()
      expect(files.size).toBe(0)
    } else {
      await attempt
      expect(store.getDocument(doc.id)?.title).toBe('retained title')
      expect(Buffer.from(files.get(store.getDocument(doc.id)!.rawFilePath!)!)).toEqual(bytes)
    }
  })

  it('reindexes a file document from its persisted raw source bytes', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'raw-reindex' })
    const doc = await service.addFileDocument({
      baseId: base.id,
      fileName: 'notes.txt',
      mimeType: 'text/plain',
      contentBase64: Buffer.from('version one content here', 'utf8').toString('base64'),
    })
    // The row is created immediately; wait for the background parse+ingest.
    await service.waitForIdle()
    // In-memory stores have no raw file backend; the persisted-text path still works.
    expect(doc.rawFilePath).toBeUndefined()
    const result = await service.search({ query: 'version one', baseId: base.id })
    expect(result.hits.length).toBeGreaterThan(0)
    // Reindex from the stored text (the raw file backend is absent here).
    const reindexed = await service.reindexDocument(doc.id)
    expect(reindexed.chunkCount).toBeGreaterThan(0)
  })

  it('rejects SSRF targets and non-HTTP protocols when importing URLs', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'ssrf' })
    // Loopback / private hosts are refused before any request is made.
    await expect(service.addUrlDocument({ baseId: base.id, url: 'http://127.0.0.1:8080/secret' }))
      .rejects.toThrow(/host not allowed/)
    await expect(service.addUrlDocument({ baseId: base.id, url: 'http://localhost/admin' }))
      .rejects.toThrow(/host not allowed/)
    await expect(service.addUrlDocument({ baseId: base.id, url: 'http://169.254.169.254/latest/meta-data' }))
      .rejects.toThrow(/host not allowed/)
    await expect(service.addUrlDocument({ baseId: base.id, url: 'http://192.168.1.1/status' }))
      .rejects.toThrow(/host not allowed/)
    // IPv6 loopback, unspecified and private/link-local ranges. These used to
    // pass: the deny-list held BRACKETED literals while the lookup stripped the
    // brackets first, so every IPv6 host bypassed the guard.
    for (const url of [
      'http://[::1]:8080/secret',
      'http://[::]/',
      'http://[fd00::1]/internal',
      'http://[fe80::1]/internal',
      'http://[::ffff:127.0.0.1]:11434/api/tags',
      'http://[::ffff:7f00:1]/x',
      'http://[ff02::1]/x',
    ]) {
      await expect(service.addUrlDocument({ baseId: base.id, url })).rejects.toThrow(/host not allowed/)
    }
    // CGNAT and benchmarking ranges are not legitimate targets either.
    await expect(service.addUrlDocument({ baseId: base.id, url: 'http://100.64.0.1/' }))
      .rejects.toThrow(/host not allowed/)
    await expect(service.addUrlDocument({ baseId: base.id, url: 'http://198.18.0.1/' }))
      .rejects.toThrow(/host not allowed/)
    await expect(service.addUrlDocument({ baseId: base.id, url: 'file:///etc/passwd' }))
      .rejects.toThrow(/protocol not allowed/)
    await expect(service.addUrlDocument({ baseId: base.id, url: 'ftp://example.com/file' }))
      .rejects.toThrow(/protocol not allowed/)
    // A malformed URL is rejected cleanly too.
    await expect(service.addUrlDocument({ baseId: base.id, url: 'not a url' }))
      .rejects.toThrow(/invalid URL/)
  })

  // These tests stub HTTP. Local DNS delays must not leave a refresh
  // pending until the next test has installed its own fetch stub.
  function resolveFixtureHost() {
    setAddressResolver(async host => {
      if (host !== 'example.com') throw new Error('Unexpected fixture host')
      return [{ address: '93.184.216.34', family: 4 }]
    })
    onTestFinished(() => setAddressResolver(undefined))
  }

  it('releases pending and new renames when a URL refresh pauses', async () => {
    resolveFixtureHost()
    const fetchMock = vi.fn(async () => new Response('first version', { headers: { 'content-type': 'text/plain' } }))
    vi.stubGlobal('fetch', fetchMock)
    const service = await mountService()
    let finish!: () => void
    const held = new Promise<void>(resolve => { finish = resolve })
    try {
      const base = await service.createBase({ name: 'paused URL' })
      const doc = await service.addUrlDocument({ baseId: base.id, url: 'https://example.com/notes.md' })
      fetchMock.mockImplementationOnce(async () => {
        await held
        return new Response('second version', { headers: { 'content-type': 'text/plain' } })
      })
      const refresh = service.refreshUrlDocument(doc.id)
      const waiting = expect(service.renameDocument(doc.id, 'pending')).rejects.toMatchObject({ code: 'processing_paused' })
      await service.pauseAllProcessing()
      await waiting
      await expect(service.renameDocument(doc.id, 'paused')).rejects.toMatchObject({ code: 'processing_paused' })
      finish()
      await service.resumeAllProcessing()
      await expect(refresh).resolves.toMatchObject({ changed: true })
      expect((await service.renameDocument(doc.id, 'resumed')).title).toBe('resumed')
    } finally {
      finish()
      vi.unstubAllGlobals()
    }
  })

  it('reads a live webpage only on request and keeps the indexed version intact', async () => {
    resolveFixtureHost()
    const fetchMock = vi.fn(async () => new Response('<h1>Notice</h1><p>Initial date</p>', { headers: { 'content-type': 'text/html' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const service = await mountService()
      const base = await service.createBase({ name: 'test pages' })
      const url = 'https://example.com/notice?edition=3'
      const doc = await service.addUrlDocument({ baseId: base.id, url })
      const indexed = await service.getCitationText(doc.id, {})
      expect(indexed.text).toContain('Initial date')
      expect(indexed.webUrl).toBeUndefined()
      expect(fetchMock).toHaveBeenCalledTimes(1)
      fetchMock.mockResolvedValueOnce(new Response('<h1>Changed</h1><form><input value="data"></form><script>extra()</script><table><tr><td>Total</td><td>45</td></tr></table>', { headers: { 'content-type': 'text/html' } }))
      const view = (await service.getCitationOriginal(doc.id))!
      expect(view.original).toMatchObject({ kind: 'web', format: 'html', webUrl: undefined })
      if (view.original?.kind !== 'web') throw new Error('no page')
      expect(view.original.text).toContain('<h1>Changed</h1>')
      expect(view.original.text).toContain('<td>45</td>')
      expect(view.original.text).not.toMatch(/extra|form|input|script/)
      expect((await service.getCitationText(doc.id, { revision: view.revision })).text).toBe(indexed.text)
      expect(fetchMock).toHaveBeenCalledTimes(2)
    } finally { vi.unstubAllGlobals() }
  })

  it('snapshots a URL and refreshes it when the page changes (public host via mocked fetch)', async () => {
    resolveFixtureHost()
    let page = '<html><head><title>Live Page</title></head><body><p>first version text</p></body></html>'
    const fetchMock = vi.fn(async () => new Response(page, { headers: { 'content-type': 'text/html; charset=utf-8' } }))
    vi.stubGlobal('fetch', fetchMock)
    try {
      const service = await mountService()
      const base = await service.createBase({ name: 'urls' })
      const url = 'https://example.com/page'
      const doc = await service.addUrlDocument({ baseId: base.id, url })
      expect(doc.title).toBe('Live Page')
      expect((await service.getCitationText(doc.id, {})).webUrl).toBe(url)
      expect(doc.rawText).toContain('first version text')

      // Even with automatic refresh disabled, remember the successful check.
      await new Promise(resolve => setTimeout(resolve, 5))
      const checkedAfter = Date.now()
      const unchanged = await service.refreshUrlDocument(doc.id)
      expect(unchanged.changed).toBe(false)
      expect(service.getDocumentHeader(doc.id).urlCheckedAt).toBeGreaterThanOrEqual(checkedAfter)

      // Refresh with changed content: snapshot + index update.
      page = '<html><head><title>Live Page</title></head><body><p>second version text</p></body></html>'
      const changed = await service.refreshUrlDocument(doc.id)
      expect(changed.changed).toBe(true)
      expect(changed.chunkCount).toBeGreaterThan(0)
      const after = service.listDocuments(base.id)[0]
      // The mock resolves instantly, so timestamps can land in the same ms.
      expect(after.updatedAt).toBeGreaterThanOrEqual(doc.updatedAt ?? 0)
      // The index now holds the new content only.
      const chunksAfter = service.listChunks(doc.id).map(c => c.text)
      expect(chunksAfter.some(text => text.includes('second version'))).toBe(true)
      expect(chunksAfter.some(text => text.includes('first version'))).toBe(false)
      const result = await service.search({ query: 'second version', baseId: base.id })
      expect(result.hits.length).toBeGreaterThan(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('resolves model scope and named exclusions without reading document summaries', async () => {
    const service = await mountService()
    const wiki = await service.createBase({ name: 'team-wiki' })
    const other = await service.createBase({ name: 'private-library' })
    const docs = vi.spyOn((service as unknown as { store: Store }).store, 'listDocuments')
    await service.setEnabledBaseIds([wiki.id, 'removed-base'])
    expect(service.resolveInvocationScope([other.id]).baseIds).toEqual([])
    expect(service.resolveInvocationScope([]).enabled).toEqual([])
    expect(service.resolveInvocationScope([wiki.id, other.id]).enabled).toEqual([{ id: wiki.id, name: wiki.name }])
    const search = vi.spyOn(service, 'search')
    const agent = { id: 'scope-cost', inject: vi.fn() }
    await expect(buildAutoRetrieveMessage(service, agent, 'Search private-library for the policy')).resolves.toBeUndefined()
    expect(search).not.toHaveBeenCalled()
    expect(docs).not.toHaveBeenCalled()
    await service.setEnabledBaseIds([])
    expect(service.resolveInvocationScope().baseIds).toBeUndefined()
    expect(service.resolveInvocationScope([other.id, other.id]).baseIds).toEqual([other.id])
  })

  it('rejects malformed HTTP scope updates before changing either invocation setting', async () => {
    const service = await mountService()
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected prefix route')
    const server = createServer(route.handler)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing server address')
    const request = (path: string, method: string, body: unknown) => fetch(`http://127.0.0.1:${address.port}/knowledge/${path}`, {
      method, headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }, body: JSON.stringify(body),
    })
    try {
      const selected = await service.createBase({ name: 'selected' })
      await service.setInvocationSettings({ enabled: false, enabledBaseIds: [selected.id] })
      const invalid = await request('knowledge-toggle', 'PUT', { enabled: true, enabledBaseIds: [null] })
      expect(invalid.status).toBe(400)
      expect(service.isEnabled()).toBe(false)
      expect(service.getEnabledBaseIds()).toEqual([selected.id])
      expect((await request('search', 'POST', { query: 'notes', baseIds: {} })).status).toBe(400)
      const none = await request('knowledge-toggle', 'PUT', { enabled: true, enabledBaseIds: null })
      expect(await none.json()).toMatchObject({ value: { enabled: true, enabledBaseIds: null, hasSelection: true } })
      expect(service.resolveInvocationScope([selected.id]).enabled).toEqual([])
      expect(service.enabledScope()).toEqual([])
      const mixed = await request('knowledge-toggle', 'PUT', { enabledBaseIds: null, baseId: selected.id, selected: true })
      expect(mixed.status).toBe(400)
      expect(service.getEnabledBaseIds()).toBeNull()
      const select = (value: boolean) => request('knowledge-toggle', 'PUT', { baseId: selected.id, selected: value })
      expect((await select(true)).status).toBe(200)
      expect(service.enabledScope()).toEqual([selected.id])
      const last = await select(false)
      expect(await last.json()).toMatchObject({ value: { enabled: true, enabledBaseIds: null } })
      await service.setEnabled(false)
      await service.setEnabled(true)
      expect(service.enabledScope()).toEqual([])
      await select(true)
      await service.deleteBase(selected.id)
      const stale = await request('knowledge-toggle', 'PUT', { enabled: true })
      expect(await stale.json()).toMatchObject({ value: { enabledBaseIds: [], hasSelection: true } })
      expect(service.resolveInvocationScope().enabled).toEqual([])
      const valid = await request('knowledge-toggle', 'PUT', { enabled: true, enabledBaseIds: [] })
      expect(await valid.json()).toMatchObject({ ok: true, value: { enabled: true, enabledBaseIds: [] } })
    } finally {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    }
  })

  it('schedules the first refresh from the URL fetch even after a later rename', async () => {
    resolveFixtureHost()
    const ctx = new Context()
    onTestFinished(() => ctx.fiber.dispose())
    const service = await mountService(ctx)
    const base = await service.createBase({ name: 'Daily', config: { urlRefreshHours: 24 } })
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
    vi.stubGlobal('fetch', async () => new Response('# Daily update', { headers: { 'content-type': 'text/markdown' } }))
    try {
      const doc = await service.addUrlDocument({ baseId: base.id, url: 'https://example.com/news' })
      clock.mockReturnValue(now + 23 * 3600_000)
      const renamed = await service.renameDocument(doc.id, 'Latest news')
      expect(renamed.urlCheckedAt).toBe(now)
      const refresh = vi.spyOn(service, 'refreshUrlDocument').mockResolvedValue({ changed: false, title: 'Latest news', chunkCount: 1 })
      const sweep = () => (service as unknown as { refreshStaleUrls(): Promise<void> }).refreshStaleUrls()
      await sweep()
      expect(refresh).not.toHaveBeenCalled()
      clock.mockReturnValue(now + 25 * 3600_000)
      await sweep()
      expect(refresh).toHaveBeenCalledWith(doc.id)
    } finally {
      clock.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('defers a scheduled URL sweep while paused and rechecks policies before continuing', async () => {
    const ctx = new Context()
    ctx.provide('webServer', fakeWebServer())
    const fiber = await ctx.plugin(KnowledgeService, DEFAULT_CONFIG)
    try {
      const service = ctx.get('knowledge') as KnowledgeService
      const internal = service as unknown as { store: Store; refreshStaleUrls(): Promise<void> }
      for (const id of ['start', 'disabled', 'last']) {
        const base = await service.createBase({ name: id, config: { urlRefreshHours: 1 } })
        await internal.store.putDocument({ id, baseId: base.id, title: id, url: 'https://example.com/' + id,
          sourceType: 'url', createdAt: 1, updatedAt: 1, charCount: 0, chunkCount: 0 })
      }
      const ids = internal.store.listDocumentHeaders!().map(doc => doc.id)
      const refresh = vi.spyOn(service, 'refreshUrlDocument').mockImplementation(async id => {
        if (id === ids[0]) await service.pauseAllProcessing()
        return { title: id, changed: false, chunkCount: 0 }
      })
      const sweep = internal.refreshStaleUrls()
      await vi.waitFor(() => expect(service.processingStatus().paused).toBe(true))
      await service.renameBase(internal.store.getDocument(ids[1]!)!.baseId, { config: { urlRefreshHours: 0 } })
      expect(refresh).toHaveBeenCalledTimes(1)
      await service.resumeAllProcessing()
      await sweep
      expect(refresh.mock.calls.map(([id]) => id)).toEqual([ids[0], ids[2]])
    } finally { await fiber.dispose() }
  })

  it('checks the current per-base URL refresh settings and skips recently checked content', async () => {
    resolveFixtureHost()
    vi.useFakeTimers()
    const fetchMock = vi.fn(async (url: string) => new Response(`<p>Content of ${url}</p>`, { headers: { 'content-type': 'text/html' } }))
    vi.stubGlobal('fetch', fetchMock)
    const ctx = new Context()
    ctx.provide('webServer', fakeWebServer())
    const fiber = await ctx.plugin(KnowledgeService, DEFAULT_CONFIG)
    try {
      const service = ctx.get('knowledge') as KnowledgeService
      // Let the independent startup artifact sweep finish before measuring URL sweeps.
      await vi.advanceTimersByTimeAsync(0)
      const on = await service.createBase({ name: 'on' })
      await service.createBase({ name: 'another scheduled base' })
      const off = await service.createBase({ name: 'off', config: { urlRefreshHours: 0 } })
      const first = await service.addUrlDocument({ baseId: on.id, url: 'https://example.com/on' })
      await service.addUrlDocument({ baseId: off.id, url: 'https://example.com/off' })
      await service.setConfig({ urlRefreshHours: 2 })
      vi.setSystemTime(Date.now() + 3 * 3600_000)
      fetchMock.mockClear()
      const store = (service as unknown as { store: Store }).store
      const listings = vi.spyOn(store, 'listDocumentHeaders')
      const bodies = vi.spyOn(store, 'listDocuments')
      await vi.advanceTimersByTimeAsync(5 * 60_000)
      expect(listings.mock.calls).toEqual([[undefined]])
      expect(bodies).not.toHaveBeenCalled()
      // URL resolution is real DNS I/O; fake timers advance the sweep but do
      // not await that I/O, so wait for the fetch instead of racing it.
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalled(), { timeout: 5000 })
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://example.com/on'])
      expect(service.listDocuments(on.id)[0].updatedAt).toBe(first.updatedAt)
      await vi.advanceTimersByTimeAsync(3600_000)
      expect(fetchMock).toHaveBeenCalledTimes(1)
      await service.setConfig({ urlRefreshHours: 0 })
      await service.renameBase(off.id, { config: { urlRefreshHours: 1 } })
      await vi.advanceTimersByTimeAsync(3600_000)
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2), { timeout: 5000 })
      expect(fetchMock.mock.calls.map(([url]) => url)).toEqual(['https://example.com/on', 'https://example.com/off'])
      await service.renameBase(off.id, { config: { urlRefreshHours: 0 } })
      listings.mockClear()
      await vi.advanceTimersByTimeAsync(3600_000)
      expect(listings).not.toHaveBeenCalled()
    } finally {
      await fiber.dispose()
      vi.useRealTimers()
      vi.unstubAllGlobals()
    }
  })

  it('cancels a pending URL body on plugin disposal', async () => {
    resolveFixtureHost()
    const ctx = new Context()
    ctx.provide('webServer', fakeWebServer())
    const fiber = await ctx.plugin(KnowledgeService, DEFAULT_CONFIG)
    const service = ctx.get('knowledge') as KnowledgeService
    const base = await service.createBase({ name: 'cancel-url' })
    let reading!: () => void
    const started = new Promise<void>(resolve => { reading = resolve })
    const cancel = vi.fn()
    vi.stubGlobal('fetch', async () => new Response(new ReadableStream({ pull: reading, cancel }, { highWaterMark: 0 }), {
      headers: { 'content-type': 'text/markdown' },
    }))
    try {
      const result = service.addUrlDocument({ baseId: base.id, url: 'https://example.com/wiki.md' })
      const rejected = expect(result).rejects.toMatchObject({ name: 'AbortError' })
      await started
      await fiber.dispose()
      await rejected
      expect(cancel).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('merges multi-query variants by chunk id with rank fusion', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'multi-query' })
    await service.addTextDocument({ baseId: base.id, title: '排队论讲义', content: '排队论研究顾客到达与服务台服务的随机过程，Little 定律描述平均队长与等待时间的关系。' })
    await service.addTextDocument({ baseId: base.id, title: '库存模型', content: '经济订货批量模型 EOQ 平衡订货成本与持有成本，确定最优订货量。' })
    await service.waitForIdle()
    // One variant hits 排队论, another hits 库存模型 — the merge keeps both.
    const result = await service.search({
      query: '排队论',
      baseId: base.id,
      queries: ['经济订货批量'],
      topK: 5,
    })
    const texts = result.hits.map(hit => hit.text).join(' ')
    expect(texts).toContain('排队论')
    expect(texts).toContain('EOQ')
    expect(result.total).toBe(service.stats(base.id).chunkCount)
  })

  it('attaches ordered ContextWindows to both single and multi-query results', async () => {
    const service = await mountService()
    const base = await service.createBase({
      name: 'multi-query-context',
      config: { smartChunk: false, chunkSeparator: '||', siblingChunks: 1 },
    })
    await service.addTextDocument({
      baseId: base.id,
      title: 'ordered evidence',
      content: 'alpha opening evidence||neutral bridge context||omega closing evidence',
    })

    const single = await service.search({ query: 'alpha evidence', baseId: base.id, topK: 3 })
    expect(single.hits.length).toBeGreaterThan(0)
    for (const hit of single.hits) expectOrderedContextWindow(hit)

    const multi = await service.search({
      query: 'alpha evidence',
      queries: ['omega evidence'],
      baseId: base.id,
      topK: 3,
    })
    expect(multi.hits.length).toBeGreaterThan(1)
    expect(multi.hits.some(hit => hit.text.includes('alpha'))).toBe(true)
    expect(multi.hits.some(hit => hit.text.includes('omega'))).toBe(true)
    for (const hit of multi.hits) expectOrderedContextWindow(hit)
  })

  it('deduplicates and caps extra query variants at three', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'multi-query-cap' })
    for (const term of ['alpha', 'beta', 'gamma', 'delta', 'epsilon']) {
      await service.addTextDocument({ baseId: base.id, title: term, content: `Reference for ${term}` })
    }
    const request = { query: 'alpha', baseId: base.id, mode: 'lexical' as const, topK: 5 }
    const single = await service.search(request)
    const expected = await service.search({ ...request, queries: ['beta', 'gamma', 'delta'] })
    const actual = await service.search({
      ...request,
      queries: [' ALPHA ', 'beta', 'BETA', 'gamma', 'delta', 'epsilon'],
    })
    expect(actual.hits).toEqual(expected.hits)
    expect(single.retrieval!.lexical.returnedCount).toBeGreaterThan(0)
    expect(actual.retrieval!.lexical.returnedCount).toBe(4 * single.retrieval!.lexical.returnedCount)
  })

  it('reranks a multi-query fusion only once', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'multi-query-rerank' })
    await service.addTextDocument({ baseId: base.id, title: `oversized-${'title '.repeat(700)}`, content: 'alpha reimbursement process and approval' })
    await service.addTextDocument({ baseId: base.id, title: 'two', content: 'beta reimbursement invoice workflow' })
    const excluded = await service.addTextDocument({ baseId: base.id, title: '处理记录', content: 'alpha beta reimbursement MUST-NOT-REACH-RERANKER' })
    await service.setConfig({ rerankModel: 'test-reranker', rerankBaseUrl: 'https://rerank.invalid' })
    let requests = 0
    let rerankBody: { query: string; documents: string[] } | undefined
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      requests += 1
      const body = JSON.parse(String(init?.body)) as { query: string; documents: string[] }
      rerankBody = body
      return new Response(JSON.stringify({
        results: body.documents.map((_document, index) => ({ index, relevance_score: 0.9 - index * 0.1 })),
      }), { status: 200, headers: { 'content-type': 'application/json' } })
    }))
    try {
      const longQuery = `alpha reimbursement ${'qualifier '.repeat(180)}final-condition`
      const result = await service.search({
        query: longQuery,
        baseId: base.id,
        queries: ['beta invoice', 'reimbursement workflow'],
        topK: 2,
        filter: { titleExcludes: ['处理记录'] },
      })
      expect(requests).toBe(1)
      expect(rerankBody).toBeDefined()
      expect(estimateContextTokens(rerankBody!.query)).toBeLessThanOrEqual(128)
      expect(rerankBody!.query).toContain('alpha reimbursement')
      expect(rerankBody!.query).toContain('final-condition')
      expect(rerankBody!.documents.every(document => estimateContextTokens(document) <= 352)).toBe(true)
      expect(rerankBody!.documents.every(document => !document.includes('MUST-NOT-REACH-RERANKER'))).toBe(true)
      expect(result.hits.every(hit => hit.docId !== excluded.id)).toBe(true)
      expect(rerankBody!.documents.every(document =>
        estimateContextTokens(document) + estimateContextTokens(rerankBody!.query) <= 480)).toBe(true)
      expect(result.reranked).toBe(true)
      expect(result.rerank).toMatchObject({
        configured: true,
        provider: 'remote',
        status: 'applied',
        attempted: true,
        applied: true,
      })
      expect(result.reranked).toBe(result.rerank?.applied)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps retrieval order and reports structured degradation for an empty rerank response', async () => {
    const ctx = new Context()
    const service = await mountService(ctx)
    const base = await service.createBase({ name: 'rerank-fallback' })
    await service.addTextDocument({ baseId: base.id, title: 'one', content: 'alpha reimbursement approval workflow' })
    await service.addTextDocument({ baseId: base.id, title: 'two', content: 'alpha invoice submission policy' })
    await service.waitForIdle()
    const baseline = await service.search({ query: 'alpha reimbursement', baseId: base.id, topK: 2 })
    for (const hit of baseline.hits) expectOrderedContextWindow(hit)
    await service.setConfig({ rerankModel: 'remote-reranker', rerankBaseUrl: 'https://rerank.invalid' })
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ results: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }))
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    vi.stubGlobal('fetch', fetchMock)
    try {
      const skipped = await service.search(
        { query: 'alpha reimbursement', baseId: base.id, topK: 2 },
        { rerank: 'skip' },
      )
      expect(fetchMock).not.toHaveBeenCalled()
      expect(skipped.hits.map(hit => hit.chunkId)).toEqual(baseline.hits.map(hit => hit.chunkId))
      expect(skipped.reranked).toBe(false)
      expect(skipped.rerank).toBeUndefined()
      for (const hit of skipped.hits) expectOrderedContextWindow(hit)

      const result = await service.search({ query: 'alpha reimbursement', baseId: base.id, topK: 2 })
      expect(result.hits.map(hit => hit.chunkId)).toEqual(baseline.hits.map(hit => hit.chunkId))
      expect(result.reranked).toBe(false)
      expect(result.rerank).toMatchObject({
        status: 'degraded',
        attempted: true,
        applied: false,
        error: { code: 'invalid_response', retryable: false },
      })
      expect(fetchMock).toHaveBeenCalledTimes(1)
      for (const hit of result.hits) expectOrderedContextWindow(hit)
      const repeated = await service.search({ query: 'alpha reimbursement', baseId: base.id, topK: 2 })
      expect(repeated.rerank?.error?.code).toBe('invalid_response')
      expect(warn).toHaveBeenCalledTimes(1)
      expect(warn).toHaveBeenCalledWith(expect.stringMatching(/^knowledge: rerank degraded model="remote-reranker" code=invalid_response /))
    } finally {
      warn.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('reports a configured reranker as not needed for one candidate', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'rerank-not-needed' })
    await service.addTextDocument({ baseId: base.id, title: 'one', content: 'only candidate text' })
    await service.waitForIdle()
    await service.setConfig({ rerankModel: 'remote-reranker', rerankBaseUrl: 'https://rerank.invalid' })
    const result = await service.search({ query: 'candidate', baseId: base.id, topK: 1 })
    expect(result.rerank).toMatchObject({ status: 'not_needed', attempted: false, applied: false, candidateCount: 1 })
    expect(result.reranked).toBe(false)
  })

  it('prepares the effective default cache only on explicit directory opening (#42)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'kb-open-default-'))
    vi.stubEnv('DSH_HOME', tmp)
    const service = await mountService()
    const expected = join(tmp, 'cache', 'dsh-knowledge', 'local-models')
    const save = vi.spyOn(service, 'setConfig')
    try {
      await service.listLocalModels()
      expect(existsSync(expected)).toBe(false)
      expect(await service.prepareLocalModelCacheDirectory('   ')).toEqual({ path: expected })
      expect(existsSync(expected)).toBe(true)
      expect(service.getConfig().localModelCacheDir).toBe('')
      expect(save).not.toHaveBeenCalled()
    } finally {
      save.mockRestore()
      vi.unstubAllEnvs()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('normalizes draft and configured cache paths without saving or moving models (#42)', async () => {
    const service = await mountService()
    const tmp = await mkdtemp(join(tmpdir(), 'kb-open-draft-'))
    const configured = join(tmp, 'configured')
    mkdirSync(join(configured, 'fake-model'), { recursive: true })
    writeFileSync(join(configured, 'fake-model', 'model.onnx'), 'fake weights')
    await service.setConfig({ localModelCacheDir: configured })
    const save = vi.spyOn(service, 'setConfig')
    const migrate = vi.spyOn(service, 'migrateLocalModels')
    try {
      expect(await service.prepareLocalModelCacheDirectory()).toEqual({ path: resolve(configured) })
      const draft = join(tmp, 'draft')
      expect(await service.prepareLocalModelCacheDirectory(`  ${relative(process.cwd(), draft)}  `))
        .toEqual({ path: resolve(draft) })
      // Both ~/ and ~\ expand to the host home; traversal resolves into our
      // own temp fixture, so the test creates no directories in the real home.
      for (const prefix of ['~/', '~\\']) {
        const target = join(tmp, prefix === '~/' ? 'tilde-slash' : 'tilde-backslash')
        expect(await service.prepareLocalModelCacheDirectory(prefix + relative(homedir(), target)))
          .toEqual({ path: resolve(target) })
        expect(existsSync(target)).toBe(true)
      }
      const file = join(tmp, 'not-a-directory')
      await writeFile(file, 'file')
      await expect(service.prepareLocalModelCacheDirectory(file)).rejects.toThrow()
      expect(existsSync(join(configured, 'fake-model', 'model.onnx'))).toBe(true)
      expect(service.getConfig().localModelCacheDir).toBe(configured)
      expect(save).not.toHaveBeenCalled()
      expect(migrate).not.toHaveBeenCalled()
    } finally {
      save.mockRestore()
      migrate.mockRestore()
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('prepares cache directories through the real HTTP route and client (#42)', async () => {
    const tmp = await mkdtemp(join(tmpdir(), 'kb-open-http-'))
    vi.stubEnv('DSH_HOME', tmp)
    const service = await mountService()
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing server address')
    const origin = `http://127.0.0.1:${address.port}`
    const nativeFetch = globalThis.fetch
    const transport = vi.fn((input: RequestInfo | URL, init?: RequestInit) => nativeFetch(`${origin}${input}`, init))
    vi.stubGlobal('fetch', transport)
    const api = new KnowledgeApi()
    try {
      const expected = join(tmp, 'cache', 'dsh-knowledge', 'local-models')
      await api.listLocalModels()
      expect(existsSync(expected)).toBe(false)
      expect(await api.prepareLocalModelCacheDirectory()).toEqual({ path: expected })
      expect(transport).toHaveBeenLastCalledWith('/knowledge/local-models/cache-directory', expect.objectContaining({
        method: 'POST', body: JSON.stringify({ path: '' }),
      }))
      expect(existsSync(expected)).toBe(true)
      const draft = join(tmp, 'chosen folder')
      expect(await api.prepareLocalModelCacheDirectory(` ${draft} `)).toEqual({ path: resolve(draft) })
      expect(existsSync(draft)).toBe(true)
      for (const path of [null, 42, [], {}, true]) {
        const response = await nativeFetch(`${origin}/knowledge/local-models/cache-directory`, {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }, body: JSON.stringify({ path }),
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toMatchObject({ ok: false, error: { code: 'invalid_request' } })
      }
      for (const to of [undefined, null, 42, []]) {
        const response = await nativeFetch(origin + '/knowledge/local-models/migrate', {
          method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }, body: JSON.stringify({ to }),
        })
        expect(response.status).toBe(400)
      }
      // Drop the acknowledgement after a real move. Reconnect to its
      // receipt, without issuing a second destructive POST.
      transport.mockImplementationOnce(async (input, init) => {
        const response = await nativeFetch(`${origin}${input}`, init)
        await response.text()
        throw new TypeError('connection lost')
      })
      const moves = vi.spyOn(service, 'migrateLocalModels')
      expect((await api.migrateLocalModels(draft)).to).toBe(resolve(draft))
      expect(moves).toHaveBeenCalledTimes(1)
      expect(transport).toHaveBeenLastCalledWith(expect.stringMatching(/^\/knowledge\/maintenance\//), expect.objectContaining({ method: 'GET' }))
      expect((await api.migrateLocalModels('')).to).toBe(expected)
      expect(service.getConfig().localModelCacheDir).toBe('')
    } finally {
      vi.unstubAllGlobals()
      vi.unstubAllEnvs()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('migrates local models to a new cache directory and switches the config', async () => {

    const tmp = await mkdtemp(join(tmpdir(), 'kb-migrate-'))
    const from = join(tmp, 'from')
    const to = join(tmp, 'to')
    mkdirSync(join(from, 'fake-model'), { recursive: true })
    writeFileSync(join(from, 'fake-model', 'model.onnx'), 'fake weights')
    mkdirSync(join(from, 'ocr'), { recursive: true })
    writeFileSync(join(from, 'ocr', 'ppocrv5_dict.txt'), 'a')
    const service = await mountService(new Context(), { localModelCacheDir: from })
    try {
      const result = await service.migrateLocalModels(to)
      expect(result.moved).toBe(2)
      expect(existsSync(join(to, 'fake-model', 'model.onnx'))).toBe(true)
      expect(existsSync(join(to, 'ocr', 'ppocrv5_dict.txt'))).toBe(true)
      expect(existsSync(join(from, 'fake-model'))).toBe(false)
      expect(service.getConfig().localModelCacheDir).toBe(resolve(to))
    } finally {
      await rm(tmp, { recursive: true, force: true })

    }
  })

  it('migrate to the same directory is a no-op', async () => {

    const tmp = await mkdtemp(join(tmpdir(), 'kb-migrate-same-'))
    const service = await mountService(new Context(), { localModelCacheDir: tmp })
    try {
      const result = await service.migrateLocalModels(tmp)
      expect(result.moved).toBe(0)
    } finally {
      await rm(tmp, { recursive: true, force: true })

    }
  })

  it('migrates the real transformers.js layout (namespaced dirs + nested onnx/) and keeps models discoverable', async () => {

    const tmp = await mkdtemp(join(tmpdir(), 'kb-migrate-real-'))
    const from = join(tmp, 'from')
    const to = join(tmp, 'to')
    // Real download layout: <namespace>/<model>/onnx/model_quantized.onnx,
    // plus the ocr/ directory next to the namespaces.
    const qwenOnnx = join(from, 'onnx-community', 'Qwen3-Embedding-0.6B-ONNX', 'onnx')
    mkdirSync(qwenOnnx, { recursive: true })
    writeFileSync(join(qwenOnnx, 'model_quantized.onnx'), 'fake weights')
    writeFileSync(join(from, 'onnx-community', 'Qwen3-Embedding-0.6B-ONNX', 'config.json'), '{}')
    writeFileSync(join(from, 'onnx-community', 'Qwen3-Embedding-0.6B-ONNX', 'tokenizer.json'), '{}')
    writeFileSync(join(from, 'onnx-community', 'Qwen3-Embedding-0.6B-ONNX', 'tokenizer_config.json'), '{}')
    const bgeOnnx = join(from, 'Xenova', 'bge-small-zh-v1.5', 'onnx')
    mkdirSync(bgeOnnx, { recursive: true })
    writeFileSync(join(bgeOnnx, 'model_quantized.onnx'), 'fake weights')
    writeFileSync(join(from, 'Xenova', 'bge-small-zh-v1.5', 'config.json'), '{}')
    writeFileSync(join(from, 'Xenova', 'bge-small-zh-v1.5', 'tokenizer.json'), '{}')
    writeFileSync(join(from, 'Xenova', 'bge-small-zh-v1.5', 'tokenizer_config.json'), '{}')
    mkdirSync(join(from, 'ocr'), { recursive: true })
    writeFileSync(join(from, 'ocr', 'ppocrv5_det.onnx'), 'x')
    const service = await mountService(new Context(), { localModelCacheDir: from })
    const { isLocalModelDownloaded } = await import('../src/knowledge/embed.js')
    const present = (model: string) => withNativeOwner(service[nativeOwner], () => isLocalModelDownloaded(model))
    try {
      expect(await present('onnx-community/Qwen3-Embedding-0.6B-ONNX')).toBe(true)
      const result = await service.migrateLocalModels(to)
      expect(result.moved).toBe(3)
      // Discoverability follows the new cache dir: same check, new location.
      expect(await present('onnx-community/Qwen3-Embedding-0.6B-ONNX')).toBe(true)
      expect(await present('Xenova/bge-small-zh-v1.5')).toBe(true)
      expect(existsSync(join(to, 'onnx-community', 'Qwen3-Embedding-0.6B-ONNX', 'onnx', 'model_quantized.onnx'))).toBe(true)
      expect(existsSync(join(to, 'Xenova', 'bge-small-zh-v1.5', 'onnx', 'model_quantized.onnx'))).toBe(true)
      expect(existsSync(join(to, 'ocr', 'ppocrv5_det.onnx'))).toBe(true)
      expect(existsSync(join(from, 'onnx-community'))).toBe(false)
      expect(existsSync(join(from, 'Xenova'))).toBe(false)
      expect(existsSync(join(from, 'ocr'))).toBe(false)
      expect(service.getConfig().localModelCacheDir).toBe(resolve(to))
    } finally {
      await rm(tmp, { recursive: true, force: true })

    }
  })

  it('migrating into a subdirectory of the configured cache dir skips the target itself and dot-entries', async () => {
    // from = parent, target = parent/target: the target directory appears as
    // an entry of `from` and must be skipped — copying a directory into
    // itself is a hard EINVAL on every platform.

    const tmp = await mkdtemp(join(tmpdir(), 'kb-migrate-nested-'))
    const from = join(tmp, 'models')
    const to = join(from, '.dsh_native')
    mkdirSync(join(from, 'fake-model'), { recursive: true })
    writeFileSync(join(from, 'fake-model', 'model.onnx'), 'fake weights')
    mkdirSync(join(from, '.ollama'), { recursive: true })
    const service = await mountService(new Context(), { localModelCacheDir: from })
    try {
      const result = await service.migrateLocalModels(to)
      // Only the real model directory moves; the target itself and the
      // unrelated dot-directory are never treated as models.
      expect(result.moved).toBe(1)
      expect(existsSync(join(to, 'fake-model', 'model.onnx'))).toBe(true)
      expect(existsSync(join(to, '.ollama'))).toBe(false)
      expect(existsSync(join(to, '.dsh_native'))).toBe(false)
      expect(service.getConfig().localModelCacheDir).toBe(resolve(to))
    } finally {
      await rm(tmp, { recursive: true, force: true })

    }
  })

  it('round-trips a subdir cache target (sub → parent → sub) without loss', async () => {

    const tmp = await mkdtemp(join(tmpdir(), 'kb-migrate-roundtrip-'))
    const parent = join(tmp, 'models')
    const sub = join(parent, '.dsh_native')
    mkdirSync(join(sub, 'fake-model'), { recursive: true })
    writeFileSync(join(sub, 'fake-model', 'model.onnx'), 'fake weights')
    mkdirSync(join(sub, 'ocr'), { recursive: true })
    writeFileSync(join(sub, 'ocr', 'ppocrv5_det.onnx'), 'x')
    const service = await mountService(new Context(), { localModelCacheDir: sub })
    try {
      // sub → parent (target dir empties, models land in the parent)
      const up = await service.migrateLocalModels(parent)
      expect(up.moved).toBe(2)
      expect(existsSync(join(parent, 'fake-model', 'model.onnx'))).toBe(true)
      expect(existsSync(join(parent, 'ocr', 'ppocrv5_det.onnx'))).toBe(true)
      expect(existsSync(join(sub, 'fake-model'))).toBe(false)
      expect(service.getConfig().localModelCacheDir).toBe(resolve(parent))
      // parent → sub (back): the now-empty target dir is dot-skipped, the
      // models move home, nothing is duplicated or lost.
      const down = await service.migrateLocalModels(sub)
      expect(down.moved).toBe(2)
      expect(existsSync(join(sub, 'fake-model', 'model.onnx'))).toBe(true)
      expect(existsSync(join(sub, 'ocr', 'ppocrv5_det.onnx'))).toBe(true)
      expect(existsSync(join(parent, 'fake-model'))).toBe(false)
      expect(existsSync(join(parent, 'ocr'))).toBe(false)
      expect(service.getConfig().localModelCacheDir).toBe(resolve(sub))
    } finally {
      await rm(tmp, { recursive: true, force: true })

    }
  })

  it.skipIf(process.platform !== 'win32')(
    'guards a case-mismatched target inside the source (win32 only)',
    async () => {

      const tmp = await mkdtemp(join(tmpdir(), 'kb-migrate-case-'))
      // Config path casing differs from the target's parent — the SAME
      // directory on Windows, but path.relative is case-sensitive string
      // math and would otherwise report a long `..\..\` detour, defeating
      // the self-copy guard and re-triggering the EINVAL.
      const from = join(tmp, 'Models')
      const to = join(tmp, 'models', 'models2')
      mkdirSync(join(from, 'fake-model'), { recursive: true })
      writeFileSync(join(from, 'fake-model', 'model.onnx'), 'fake weights')
      mkdirSync(join(from, 'models2'), { recursive: true })
      const service = await mountService(new Context(), { localModelCacheDir: from })
      try {
        const result = await service.migrateLocalModels(to)
        // The target dir itself (models2 — which IS `from`'s child on
        // Windows) must be skipped; only the real model moves.
        expect(result.moved).toBe(1)
        expect(existsSync(join(to, 'fake-model', 'model.onnx'))).toBe(true)
        expect(existsSync(join(to, 'models2'))).toBe(false)
        expect(existsSync(join(from, 'models2'))).toBe(true)
        expect(existsSync(join(from, 'fake-model'))).toBe(false)
      } finally {
        await rm(tmp, { recursive: true, force: true })

      }
    },
  )

  it('reindexing a directory container rescans its source path (new files in, removed files out)', async () => {
    const service = await mountService()
    const tmp = await mkdtemp(join(tmpdir(), 'kb-rescan-'))
    const src = join(tmp, 'src')
    mkdirSync(join(src, 'sub'), { recursive: true })
    writeFileSync(join(src, 'a.txt'), 'alpha content here')
    writeFileSync(join(src, 'sub', 'b.txt'), 'beta content here')
    try {
      const base = await service.createBase({ name: 'docs' })
      const imported = await service.importDirectoryTree(base.id, src)
      expect(imported.imported).toBe(2)
      const store = (service as unknown as { store: { getDocument(id: string): { id: string; title: string; sourceType: string; parentDirectoryId?: string; sourcePath?: string } | undefined } }).store
      const rootSummary = service.listDocuments(base.id).find(doc => doc.sourceType === 'directory' && doc.parentDirectoryId === undefined)
      const root = store.getDocument(rootSummary!.id)
      // A stored local source path is the resolved real path: on macOS the
      // temp directory is reached through /var, which is a symlink to
      // /private/var, and only the resolved form is a stable identity.
      expect(root?.sourcePath).toBe(await realpath(src))

      // Disk changes: a.txt removed, c.txt added — the reindex must sync.
      await rm(join(src, 'a.txt'))
      await writeFile(join(src, 'c.txt'), 'gamma content here')

      await service.reindexDocument(root!.id)
      const docs = service.listDocuments(base.id)
      expect(docs.some(doc => doc.fileName === 'a.txt')).toBe(false)
      expect(docs.some(doc => doc.fileName === 'b.txt')).toBe(true)
      expect(docs.some(doc => doc.fileName === 'c.txt')).toBe(true)
    } finally {
      await rm(tmp, { recursive: true, force: true })
    }
  })

  it('reports setup incomplete when the Ovis OCR pipeline is missing', async () => {
    const service = await mountService()
    vi.spyOn((service as unknown as { ocr3Installer: { supported: boolean } }).ocr3Installer, 'supported', 'get').mockReturnValue(true)
    vi.spyOn(service, 'getOcrStatus').mockReturnValue({ status: 'idle', progress: 0, message: 'not installed' })
    const setup = await service.setupStatus()
    expect(setup.ready).toBe(false)
    const ocr = setup.steps.find(step => step.id === 'ocr')
    expect(ocr?.optional).toBeUndefined()
    expect(ocr?.state).toBe('pending')
    expect(setup.steps.every(step => step.state === 'ready')).toBe(false)
  })

  it('does not start managed OCR on unsupported hosts and redirects obsolete mutations', async () => {
    const service = await mountService()
    const installer = (service as unknown as { ocr3Installer: { supported: boolean } }).ocr3Installer
    vi.spyOn(installer, 'supported', 'get').mockReturnValue(false)
    const install = vi.spyOn(service, 'startOcrInstall')
    expect((await service.setupStatus()).steps.find(step => step.id === 'ocr')?.optional).toBe(true)
    await service.ensureSetup()
    expect(install).not.toHaveBeenCalled()
    await expect(service.downloadOcr()).rejects.toMatchObject({ status: 409, code: 'ocr_managed' })
    await expect(service.deleteOcr()).rejects.toMatchObject({ status: 409, code: 'ocr_managed' })
  })

  it('uses the configured accelerator offline without requiring a second ONNX download', async () => {
    const service = await mountService()
    const config = { ...service.getConfig(), embeddingProvider: 'local' as const, embeddingModel: '', rerankModel: '' }
    vi.spyOn(service, 'getConfig').mockReturnValue(config)
    vi.spyOn(service, 'getOcrStatus').mockReturnValue({ status: 'ready', progress: 100, message: 'ready' })
    const list = vi.spyOn(service, 'listLocalModels').mockRejectedValue(new Error('offline'))
    const download = vi.spyOn(service, 'downloadLocalModel')
    const unchanged = vi.fn(() => true)
    Object.assign(service, { binding: { identity: 'fixture', settings: runtimeSettings(config), unchanged } })
    expect(await service.ensureSetup()).toEqual({ started: [], ready: true })
    expect(list).not.toHaveBeenCalled()
    expect(download).not.toHaveBeenCalled()
    const lane = new IgpuEmbedder({ python: process.execPath, modelDir: '.', device: 'NPU',
      workerPath: resolve('tests/fixtures/fake-igpu-worker.mjs') })
    Object.assign(service, { localEmbedder: lane })
    const starting = lane.embed(['fast'])
    expect((await service.getLocalModelStatus()).runtimeState).toBe('loading')
    await starting
    await expect(lane.embed(['null'])).rejects.toThrow(/envelope/)
    expect((await service.setupStatus()).steps[0]).toMatchObject({ id: 'embedding', state: 'error' })
    await lane.embed(['fast'])
    expect((await service.ensureSetup()).ready).toBe(true)
    unchanged.mockReturnValue(false)
    expect((await service.setupStatus()).steps[0]).toMatchObject({ id: 'embedding', state: 'error' })
  })

  it('provisions the implicit embedding default and flags missing rerankers', async () => {
    const service = await mountService()
    const id = 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
    vi.spyOn(service, 'getConfig').mockReturnValue({
      ...service.getConfig(), embeddingProvider: 'local', embeddingModel: ' ', rerankModel: 'local:custom/deleted',
    })
    vi.spyOn(service, 'getOcrStatus').mockReturnValue({ status: 'ready', progress: 100, message: '' })
    const list = vi.spyOn(service, 'listLocalModels').mockResolvedValue([{ id, kind: 'embedding', status: 'not_downloaded' }] as never)
    const download = vi.spyOn(service, 'downloadLocalModel').mockResolvedValue({} as never)
    expect((await service.setupStatus()).steps[1]).toMatchObject({ state: 'error', unregistered: true })
    expect(await service.ensureSetup()).toEqual({ started: ['embedding'], ready: false })
    list.mockResolvedValue([{ id, kind: 'embedding', status: 'validating' }] as never)
    expect((await service.ensureSetup()).started).toEqual([])
    expect(download.mock.calls).toEqual([[id]])
  })

  it('keeps setup not-ready while a configured local embedding model is not downloaded', async () => {
    const service = await mountService()
    vi.spyOn(service, 'getConfig').mockReturnValue({
      ...service.getConfig(),
      embeddingProvider: 'local',
      embeddingModel: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    })
    vi.spyOn(service, 'listLocalModels').mockResolvedValue([{
      id: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
      name: 'Qwen3 Embedding',
      kind: 'embedding',
      status: 'downloading',
      health: 'unchecked',
      progress: 42,
      message: '',
    }] as never)
    const setup = await service.setupStatus()
    expect(setup.ready).toBe(false)
    expect(setup.steps.find(step => step.id === 'embedding')).toMatchObject({
      state: 'downloading',
      progress: 42,
    })
  })

  it('rejects malformed search bodies with 400 instead of a 500', async () => {
    const service = await mountService()
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing server address')
    const post = (body: unknown) => fetch(`http://127.0.0.1:${address.port}/knowledge/search`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-dsh-knowledge-management': '1' }, body: JSON.stringify(body),
    })
    try {
      expect((await post({ query: 'x'.repeat(2001) })).status).toBe(400)
      expect((await post({ query: 'ok', queries: Array.from({ length: 17 }, () => 'q') })).status).toBe(400)
      expect((await post({ query: 'ok', queries: Array.from({ length: 16 }, (_, i) => 'variant' + i) })).status).toBe(200)
      expect((await post({ query: 'ok', queries: ['q', 42] })).status).toBe(400)
      expect((await post({ query: 'ok', queries: ['x'.repeat(2001)] })).status).toBe(400)
      // The same shape inside the service still clamps/thresholds normally.
      expect((await post({ query: 'ok', queries: ['one', 'two', 'three'] })).status).toBe(200)
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
        server.closeAllConnections()
      })
    }
  })

})
