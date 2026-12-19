/**
 * Regression: citation-view must survive a rejected page-text batch (no HTTP
 * 500) and concurrent OCR requests for two different chunks on one page must
 * each receive their own highlight.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { OcrCapacityError, type OcrPage } from '../src/knowledge/citation-ocr.js'
import type { Store } from '../src/knowledge/store.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const pdfState = vi.hoisted(() => ({ holdNext: undefined as Promise<void> | undefined, failCount: false, fail: false, pages: 1, footer: false, lines: undefined as undefined | string[] }))
const ocrState = vi.hoisted(() => ({ page: undefined as OcrPage | undefined, error: undefined as OcrCapacityError | undefined, calls: [] as string[], hold: undefined as undefined | { start(signal: AbortSignal): void; wait: Promise<void> } }))

vi.mock('../src/knowledge/citation-pdf.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/knowledge/citation-pdf.js')>()
  return {
    ...actual,
    pdfPageCount: async () => {
      if (pdfState.failCount) throw new Error('queue full')
      return pdfState.lines?.length ?? pdfState.pages
    },
    readPdfPagesText: async (_bytes: Uint8Array, pages: readonly number[]) => {
      if (pages.some(page => page > 0)) await pdfState.holdNext
      if (pdfState.fail) throw new Error('internal mupdf batch failure')
      if (pdfState.lines) return pages.map(i => ({ width: 100, height: 100, pageCount: pdfState.lines!.length,
        text: pdfState.lines![i]!, lines: [{ text: pdfState.lines![i]!, x: 1, y: 20, w: 92, h: 2 }] }))
      // Every requested page is a scan: no text layer, so the viewer must use
      // the OCR fallback.
      return pages.map(() => ({ width: 100, height: 100, lines: pdfState.footer ? [{ text: 'Page 1', x: 0, y: 99, w: 1, h: 1 }] : [], text: '', pageCount: pdfState.pages }))
    },
  }

})

vi.mock('../src/knowledge/citation-ocr.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/knowledge/citation-ocr.js')>()
  return {
    ...actual,
    CitationOcrRuntime: class extends actual.CitationOcrRuntime {
      override async available() { return true }
    },
    ocrPageWords: async (_png: Uint8Array, quotedText = '', _languages?: readonly string[], signal?: AbortSignal) => {
      if (ocrState.hold && signal) { ocrState.hold.start(signal); await ocrState.hold.wait }
      ocrState.calls.push(quotedText)
      if (ocrState.error !== undefined) throw ocrState.error
      // Delay so two citation views actually overlap on the pending promise.
      await new Promise(resolve => setTimeout(resolve, 50))
      return ocrState.page
    },
  }
})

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
  smartChunk: true, chunkSeparator: '\n\n', chunkSize: 64, chunkOverlap: 0,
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
const servers: Server[] = []

afterEach(async () => {
  pdfState.pages = 1
  vi.unstubAllEnvs()
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})

/** A one-page PDF with a text layer (enough chunks for the OCR cache test). */
function makeTextPdf(text: string): Buffer {
  const escaped = text.replace(/([()\\])/g, '\\$1')
  const stream = `BT /F1 10 Tf 72 720 Td (${escaped}) Tj ET`
  const objects = [
    Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
    Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>'),
    Buffer.from('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>'),
    Buffer.from(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`),
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
  ]
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  objects.forEach((body, index) => {
    offsets.push(Buffer.concat(chunks).length)
    chunks.push(Buffer.concat([Buffer.from(`${index + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]))
  })
  const xrefPos = Buffer.concat(chunks).length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`))
  return Buffer.concat(chunks)
}

async function serviceFixture(externalOriginals = false): Promise<{ knowledge: KnowledgeService; docId: string }> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-citation-resilience-'))
  dirs.push(dir)
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {}, getOrigin: () => 'http://127.0.0.1:3097' })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, externalOriginals, chunkStorePath: join(dir, 'chunks.sqlite') })
  fibers.push(fiber)
  const knowledge = ctx.get('knowledge') as KnowledgeService
  const alpha = 'ALPHAUNIQUE alpha apple apricot arrangement accompanies another analysis about annual audits and accounting accuracy across all regional offices. '
  const beta = 'BETAUNIQUE beta banana blossom brings beyond because between behavior belongs beside below. '
  const text = alpha.repeat(2) + beta.repeat(3)
  const bytes = makeTextPdf(text)
  const base = await knowledge.createBase({ name: 'resilience' })
  if (externalOriginals) {
    const path = join(dir, 'tracked.pdf')
    await writeFile(path, bytes)
    await knowledge.importFileFromPath(base.id, path)
    await knowledge.waitForIdle()
    return { knowledge, docId: knowledge.listDocuments(base.id)[0]!.id }
  }
  const doc = await knowledge.addFileDocument({
    baseId: base.id,
    fileName: 'text.pdf',
    mimeType: 'application/pdf',
    contentBase64: bytes.toString('base64'),
  })
  await knowledge.waitForIdle()
  return { knowledge, docId: doc.id }
}

describe('citation view resilience', () => {
  it.each(['storage', 'page', 'text'])('yields background recognition immediately on foreground %s', async kind => {
    const { knowledge, docId } = await serviceFixture()
    const state = knowledge as unknown as {
      backfillCitationPage(): Promise<void>
      citationBackfill: { active: AbortController }
      trackStorage(work: () => Promise<void>): Promise<void>
      store: Store
    }
    let start!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>(resolve => { start = resolve })
    let finish!: () => void
    ocrState.hold = { start, wait: new Promise<void>(resolve => { finish = resolve }) }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    try {
      const background = state.backfillCitationPage()
      const worker = await started
      expect(worker.aborted).toBe(false)
      const backgroundRequest = state.citationBackfill.active.signal
      const foreground = kind === 'storage' ? state.trackStorage(async () => { expect(backgroundRequest.aborted).toBe(true) }) :
        kind === 'page' ? knowledge.getDocumentPageImage(docId, 0) : knowledge.getCitationText(docId, {})
      expect(backgroundRequest.aborted).toBe(true)
      // The shared work releases its last lease on the next microtask.
      await background
      expect(worker.aborted).toBe(true)
      finish()
      await foreground
      expect(state.store.citationWords?.generation(docId)?.nextPage).toBe(0)
    } finally { finish(); clock.mockRestore(); ocrState.hold = undefined }
  })

  it('recognizes scans while idle and reuses stored words when a citation opens', async () => {
    const { knowledge, docId } = await serviceFixture()
    const state = knowledge as unknown as {
      backfillCitationPage(): Promise<void>
      citationOcr: Map<string, unknown>
      store: Store
    }
    ocrState.calls.length = 0
    ocrState.page = { width: 120, height: 120, words: [
      { text: 'ALPHAUNIQUE', line: 1, x: .1, y: .5, w: .12, h: .04 },
      { text: 'alpha', line: 1, x: .3, y: .5, w: .12, h: .04 },
    ] }
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000)
    try {
      await state.backfillCitationPage()
      expect(ocrState.calls).toHaveLength(1)
      expect(state.store.citationWords?.generation(docId)?.nextPage).toBe(-1)
      state.citationOcr.clear()
      const view = await knowledge.getCitationView(docId, undefined, 0, 'ALPHAUNIQUE alpha')
      expect(view.source).toBe('ocr')
      expect(view.boxes.length).toBeGreaterThan(0)
      expect(ocrState.calls).toHaveLength(1)
    } finally { clock.mockRestore(); ocrState.page = undefined }
  })
  it('offers indexed text when a tracked non-PDF original goes offline', async () => {
    const { knowledge, docId } = await serviceFixture(true)
    const baseId = knowledge.getDocument(docId).baseId
    const file = join(dirs.at(-1)!, 'remote.txt')
    await writeFile(file, 'Only stored text remains available')
    await knowledge.importFileFromPath(baseId, file)
    await knowledge.waitForIdle()
    const doc = knowledge.listDocuments(baseId).find(d => d.fileName === 'remote.txt')!
    expect(knowledge.getDocument(doc.id).externalOriginal).toBe(true)
    await rm(file)
    expect(await knowledge.getCitationView(doc.id)).toMatchObject({ kind: 'unsupported' })
    expect(knowledge.getDocument(doc.id).rawText).toContain('Only stored text')
    await writeFile(file, 'A changed original')
    await expect(knowledge.getCitationView(doc.id)).rejects.toThrow()
  })

  it('displays extracted text without a PDF warning for an ordinary file', async () => {
    const { knowledge, docId } = await serviceFixture()
    const doc = await knowledge.addFileDocument({
      baseId: knowledge.getDocument(docId).baseId, fileName: 'notes.md',
      contentBase64: Buffer.from('Meeting notes').toString('base64'),
    })
    await knowledge.waitForIdle()
    const view = await knowledge.getCitationView(doc.id)
    expect(view.kind).toBe('unsupported')
    expect(view.reason).toBeUndefined()
  })

  it.each([100_001, 100_002])('only advertises addressable pages in a %i-page PDF', async pages => {
    const { knowledge, docId } = await serviceFixture()
    const prior = pdfState.pages
    pdfState.pages = pages
    try {
      const view = await knowledge.getCitationView(docId, undefined, 100_000)
      if (pages === 100_001) {
        expect(view.pageCount).toBe(pages)
        expect(view.imageUrl).toContain('page=100000&')
      } else {
        expect(view).toMatchObject({ kind: 'unsupported', pageCount: 0 })
        expect(view.reason).toContain('100001 pages')
        expect(view.imageUrl).toBeUndefined()
        expect(await knowledge.getDocumentPageImage(docId, 0)).toBeUndefined()
      }
    } finally { pdfState.pages = prior }
  })

  it('evicts warm citation buffers when the entire base is removed', async () => {
    const { knowledge, docId } = await serviceFixture()
    const baseId = knowledge.getDocument(docId).baseId
    await knowledge.getCitationView(docId, undefined, 0)
    await knowledge.getCitationText(docId, {})
    const caches = knowledge as unknown as { citationTextSources: Map<string, unknown>; citationPageTexts: Map<string, unknown> }
    expect(caches.citationTextSources.has(docId)).toBe(true)
    expect(caches.citationPageTexts.size).toBeGreaterThan(0)
    await knowledge.deleteBase(baseId)
    expect(caches.citationTextSources.size).toBe(0)
    expect(caches.citationPageTexts.size).toBe(0)
  })

  it.each([false, true])('opens a published PDF while a paused parser owns the background byte budget (tracked %s)', async tracked => {
    const { knowledge, docId } = await serviceFixture(tracked)
    expect(!!knowledge.getDocument(docId).externalOriginal).toBe(tracked)
    const { sourceBufferBudget } = await import('../src/knowledge/source-files.js')
    await knowledge.pauseAllProcessing()
    const store = (knowledge as unknown as { store: Store }).store, doc = store.getDocument(docId)!
    await store.putDocument({ ...doc, incomplete: true })
    if (tracked) expect(await knowledge.getRawFile(docId)).toBeUndefined()
    await store.putDocument({ ...doc, incomplete: true, reindexPrior: 'indexed' })
    const release = await sourceBufferBudget.acquire(sourceBufferBudget.limit)
    try {
      const view = await knowledge.getCitationView(docId, undefined, 0, '', AbortSignal.timeout(3000))
      expect(['pdf', 'scan']).toContain(view.kind)
      expect(view.pageCount).toBeGreaterThan(0)
      const file = await knowledge.openRawDownload(docId, AbortSignal.timeout(3000))
      try { expect(file?.fileName).toBe(tracked ? 'tracked.pdf' : 'text.pdf') } finally { await file?.release() }
    } finally { release(); await knowledge.resumeAllProcessing() }
  })

  it.each([false, true])('opens extracted text from a retained legacy PDF and pins scrolling to its text revision (no artifact %s)', async noArtifact => {
    const { knowledge, docId } = await serviceFixture()
    const store = (knowledge as unknown as { store: Store }).store, doc = store.getDocument(docId)!
    const { rawText: _text, ...legacy } = doc
    await store.putDocument(noArtifact ? { ...legacy, processing: undefined, contentHash: undefined } : legacy)
    const original = await knowledge.getCitationView(docId, undefined, 0)
    expect(original.revision).toBeTruthy()
    const window = await knowledge.getCitationText(docId, { revision: original.revision })
    expect(window.format).toBe('text')
    expect(window.text).toContain('ALPHAUNIQUE')
    expect(window.revision).not.toBe(original.revision)
    await expect(knowledge.getCitationText(docId, { after: 0, revision: original.revision })).rejects.toThrow(/changed/)
    await expect(knowledge.getCitationText(docId, { after: 0, revision: window.revision })).resolves.toHaveProperty('revision', window.revision)
    await store.putDocument({ ...store.getDocument(docId)!, updatedAt: (doc.updatedAt ?? doc.createdAt) + 1 })
    await expect(knowledge.getCitationText(docId, { revision: original.revision })).rejects.toThrow(/changed/)
  })

  it('opens an unquoted chat citation without marking the entire page or running OCR', async () => {
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]!
    const calls = ocrState.calls.length
    const view = await knowledge.getCitationView(docId, chunk.id, undefined, undefined, undefined, 0, undefined, undefined, true)
    expect(view).toMatchObject({ kind: 'no-match', page: 0, boxes: [] })
    expect(ocrState.calls).toHaveLength(calls)
  })

  it('requires an explicit quote to belong to the selected chunk', async () => {
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]!
    pdfState.lines = ['A phrase absent from this chunk']
    try {
      for (const id of [chunk.id, 'stale-chunk']) {
        const view = await knowledge.getCitationView(docId, id, undefined, pdfState.lines[0])
        expect(view).toMatchObject({ kind: 'no-match', page: 0, boxes: [] })
      }
    } finally { pdfState.lines = undefined }
  })

  it('queues a third unpaged citation while two scans are reading the next page', async () => {
    const { knowledge, docId } = await serviceFixture()
    const quote = 'was paid on June 18'
    pdfState.lines = ['unrelated words', quote]
    let release!: () => void
    pdfState.holdNext = new Promise<void>(resolve => { release = resolve })
    const capacity = (knowledge as unknown as { citationScans: { waiting: unknown[] } }).citationScans
    const scans = Array.from({ length: 3 }, () => knowledge.getCitationView(docId, undefined, undefined, quote))
    try {
      await vi.waitFor(() => expect(capacity.waiting).toHaveLength(1))
      release()
      for (const view of await Promise.all(scans)) expect(view).toMatchObject({ kind: 'pdf', page: 1 })
    } finally {
      release()
      await Promise.allSettled(scans)
      pdfState.holdNext = undefined
      pdfState.lines = undefined
    }
  })

  it('requires a unique quote across pages unless an explicit page is supplied', async () => {
    const { knowledge, docId } = await serviceFixture()
    const quote = 'the exact amount'
    pdfState.lines = [quote + ' remains disputed', quote + ' was paid on June 18']
    try {
      await expect(knowledge.getCitationView(docId, undefined, 99, quote)).rejects.toThrow(/outside this PDF/)
      for (const hint of [undefined, 0, 1, 99]) {
        expect(await knowledge.getCitationView(docId, undefined, undefined, quote, undefined, hint))
          .toMatchObject({ kind: 'no-match', boxes: [] })
      }
      expect(await knowledge.getCitationView(docId, undefined, 1, quote)).toMatchObject({ kind: 'pdf', page: 1 })
      expect(await knowledge.getCitationView(docId, undefined, undefined, 'was paid on June 18'))
        .toMatchObject({ kind: 'pdf', page: 1 })
    } finally { pdfState.lines = undefined }
  })

  it.each([false, true])('uses cross-page context for legacy chunks and leaves ties unmarked (tie %s)', async tie => {
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]!
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const here = 'in the 2024 account, the exact amount was paid on June 18'
    await store.putChunkBatch([{ ...chunk, text: here, sourceSpans: undefined }])
    pdfState.lines = [tie ? here : 'in a different account, the exact amount remains disputed', here]
    try {
      const navigation = await knowledge.getCitationView(docId, chunk.id, undefined, undefined, undefined, undefined, undefined, undefined, true)
      expect(navigation).toMatchObject({ page: tie ? 0 : 1, boxes: [] })
      const unrelated = 'Some unrelated text from a previous paragraph.'
      const hinted = await knowledge.getCitationView(docId, chunk.id, undefined, undefined, undefined, undefined, unrelated, undefined, true)
      expect(hinted).toMatchObject({ page: tie ? 0 : 1, boxes: [] })
      const explicit = await knowledge.getCitationView(docId, chunk.id, undefined, unrelated, undefined, undefined, undefined, undefined, true)
      expect(explicit).toMatchObject({ page: 0, boxes: [] })
      const found = await knowledge.getCitationView(docId, chunk.id, undefined, 'the exact amount', undefined, 0)
      if (tie) expect(found).toMatchObject({ kind: 'no-match', boxes: [] })
      else {
        expect(found).toMatchObject({ kind: 'pdf', page: 1, source: 'text' })
        expect(found.boxes).toHaveLength(1)
        expect(await knowledge.getCitationView(docId, chunk.id, 0, 'the exact amount')).toMatchObject({ kind: 'no-match', page: 0, boxes: [] })
      }
    } finally { pdfState.lines = undefined }
  })

  it('keeps a cached matching page through eviction while reading neighboring pages', async () => {
    const { knowledge, docId } = await serviceFixture()
    const quote = 'the exact amount was paid on June 18'
    pdfState.lines = Array.from({ length: 66 }, (_, i) => i === 2 ? quote : 'unrelated material in a separate section of this report')
    try {
      for (const i of [2, ...Array.from({ length: 58 }, (_, j) => j + 8)]) {
        await knowledge.getCitationView(docId, undefined, i, 'unrelated material')
      }
      expect(await knowledge.getCitationView(docId, undefined, undefined, quote)).toMatchObject({ kind: 'pdf', page: 2 })
    } finally { pdfState.lines = undefined }
  })

  it('allows retry after a transient page-count failure without caching the failure', async () => {
    const { knowledge, docId } = await serviceFixture()
    pdfState.failCount = true
    try {
      expect(await knowledge.getCitationView(docId, undefined, 0)).toMatchObject({ kind: 'unsupported', retryable: true })
    } finally { pdfState.failCount = false }
    expect((await knowledge.getCitationView(docId, undefined, 0)).pageCount).toBeGreaterThan(0)
  })

  it('returns an unsupported result with a static reason when the page batch rejects', async () => {
    pdfState.fail = true
    try {
      const { knowledge, docId } = await serviceFixture()
      const route = knowledgeRoute(knowledge)
      if (route.kind !== 'prefix') throw new Error('expected a prefix route')
      const server = createServer((req, res) => { void route.handler(req, res) })
      servers.push(server)
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('missing server address')
      const response = await fetch(`http://127.0.0.1:${address.port}/knowledge/documents/${docId}/citation-view`)
      expect(response.status).toBe(200)
      const payload = await response.json() as { ok: boolean; value: { kind: string; reason?: string } }
      expect(payload.ok).toBe(true)
      expect(payload.value.kind).toBe('unsupported')
      expect(payload.value.reason).toBe('The PDF page could not be rendered.')
    } finally {
      pdfState.fail = false
    }
  })

  it('computes each concurrent chunk match from the shared OCR page words', async () => {
    pdfState.pages = 2
    const { knowledge, docId } = await serviceFixture()
    const chunks = knowledge.listChunks(docId)
    const first = chunks.find(chunk => chunk.text.includes('ALPHAUNIQUE'))
    const second = chunks.find(chunk => chunk.text.includes('BETAUNIQUE'))
    expect(first, chunks.map(chunk => chunk.text).join(' | ')).toBeDefined()
    expect(second).toBeDefined()
    expect(first!.id).not.toBe(second!.id)

    const words = chunks.flatMap(chunk => chunk.text.split(/\s+/).filter(Boolean))
    ocrState.page = {
      width: 100,
      height: 100,
      words: words.map((text, index) => ({
        text,
        line: index + 1,
        x: Math.min(0.9, 0.01 + index * 0.005),
        y: 0.1,
        w: 0.004,
        h: 0.02,
      })),
    }
    try {
      const [one, two] = await Promise.all([
        knowledge.getCitationView(docId, first!.id),
        knowledge.getCitationView(docId, second!.id),
      ])
      expect(one.kind).toBe('scan')
      expect(two.kind).toBe('scan')
      expect(one.source).toBe('ocr')
      expect(two.source).toBe('ocr')
      expect(one.boxes.length).toBeGreaterThan(0)
      expect(two.boxes.length).toBeGreaterThan(0)
      // Before the fix the pending cache stored the first caller's boxes, so
      // both views showed the same highlight.
      expect(one.boxes).not.toEqual(two.boxes)
      expect(two.boxes[0]!.x).toBeGreaterThan(one.boxes[0]!.x)
    } finally {
      ocrState.page = undefined
    }
  })
  it('shares a PDF and OCR attempt until the last viewer leaves', async () => {
    const { knowledge, docId } = await serviceFixture()
    const raw = vi.spyOn(knowledge, 'getRawFile')
    let start!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>(resolve => { start = resolve })
    let finish!: () => void
    ocrState.hold = { start, wait: new Promise<void>(resolve => { finish = resolve }) }
    try {
      const first = new AbortController(), second = new AbortController()
      const open = (signal: AbortSignal) => knowledge.getCitationView(docId, undefined, 0, 'scanned quote', signal)
      const one = open(first.signal), two = open(second.signal)
      const worker = await started
      first.abort()
      await expect(one).rejects.toMatchObject({ name: 'AbortError' })
      expect(worker.aborted).toBe(false)
      second.abort()
      await expect(two).rejects.toMatchObject({ name: 'AbortError' })
      expect(worker.aborted).toBe(true)
      finish()
      ocrState.hold = undefined
      await knowledge.getCitationView(docId, undefined, 0)
      expect(raw).toHaveBeenCalledTimes(1)
    } finally { finish(); ocrState.hold = undefined; raw.mockRestore() }
  })

  it('treats prose tabs as whitespace and never paints a blank exact quote', async () => {
    const { knowledge, docId } = await serviceFixture()
    const content = 'Interest is 5\tpercent annually.'
    const doc = await knowledge.addTextDocument({ baseId: knowledge.getDocument(docId).baseId, title: 'Rates', content })
    await knowledge.waitForIdle()
    const chunkId = knowledge.listChunks(doc.id)[0]!.id
    const view = (quote: string) => knowledge.getCitationText(doc.id, { chunkId, quoteOnly: true, quote })
    for (const partial of ['Interest is 5', ' ', '\t\n']) expect((await view(partial)).focus).toBeUndefined()
    for (const quote of ['', ' ', '\n']) {
      expect((await knowledge.getCitationText(doc.id, { chunkId, quote })).focus).toBeUndefined()
      const fileChunk = knowledge.listChunks(docId)[0]!
      expect((await knowledge.getCitationView(docId, fileChunk.id, undefined, quote)).boxes).toEqual([])
    }
    expect((await view('Interest is 5 percent')).focus).toEqual({ start: 0, end: 21 })
  })

  it('opens a late unquoted text citation at the current chunk without painting the chunk', async () => {
    const { knowledge, docId } = await serviceFixture()
    const end = 'The archives open after commissioning.'
    const text = 'Office notes and supply orders.\n\n'.repeat(2400) + end
    const doc = await knowledge.addFileDocument({ baseId: knowledge.getDocument(docId).baseId,
      fileName: 'long.txt', mimeType: 'text/plain', contentBase64: Buffer.from(text).toString('base64') })
    await knowledge.waitForIdle()
    const count = knowledge.getDocument(doc.id).chunkCount
    const chunk = knowledge.listChunks(doc.id, 1, count - 1)[0]!
    const window = await knowledge.getCitationText(doc.id, { chunkId: chunk.id, quoteOnly: true })
    expect(window.focus).toBeUndefined()
    expect(window.start).toBeGreaterThan(65536)
    expect(window.pageOffset).toBe(window.start)
    expect(window.text).toContain(end)
  })

  it('does not highlight an earlier passage revision even when its text still matches', async () => {
    const { knowledge, docId } = await serviceFixture()
    const { store } = knowledge as unknown as { store: Store }
    const chunk = knowledge.listChunks(docId)[0]!
    const text = knowledge.getDocument(docId).rawText!
    const legacy = vi.spyOn(store, 'getChunk').mockReturnValue({ ...chunk, text, processingRevision: 'old', sourceSpans: [] })
    try {
      const view = await knowledge.getCitationText(docId, { chunkId: chunk.id, page: 0 })
      expect(view.focus).toBeUndefined()
      expect(view.pageOffset).toBeUndefined()
      legacy.mockReturnValue({ ...chunk, text, processingRevision: undefined, sourceSpans: [] })
      expect((await knowledge.getCitationText(docId, { chunkId: chunk.id })).focus).toEqual({ start: 0, end: text.length })
    } finally { legacy.mockRestore() }
  })

  it('does not reuse page geometry from an older processing revision', async () => {
    const { knowledge, docId } = await serviceFixture()
    const store = (knowledge as unknown as { store: Store }).store
    const chunk = knowledge.listChunks(docId)[0]!
    const text = 'repeated passage in two versions'
    const read = store.getChunk.bind(store)
    const legacy = vi.spyOn(store, 'getChunk').mockImplementation((id, vectors) =>
      id !== chunk.id ? read(id, vectors) : { ...chunk, text, processingRevision: 'old',
        sourceSpans: [{ blockId: 'body', blockType: 'text', pageIndex: 1, revision: 'old',
          blockStart: 0, blockEnd: text.length, chunkStart: 0, chunkEnd: text.length }] })
    pdfState.lines = [text, text]
    try {
      const view = await knowledge.getCitationView(docId, chunk.id, undefined, text)
      expect(view).toMatchObject({ kind: 'no-match', page: 0, boxes: [] })
      expect(view.reason).toContain('earlier revision')
    } finally { pdfState.lines = undefined; legacy.mockRestore() }
  })

  it.each([0.4, 0.2])('checks even sole native and OCR matches against the cited region at %s', async y => {
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]!
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const text = 'exact passage evidence'
    await store.putChunkBatch([{ ...chunk, text, sourceSpans: [{ blockId: 'body', blockType: 'text', pageIndex: 0,
      revision: chunk.processingRevision ?? 'test', blockStart: 0, blockEnd: text.length, chunkStart: 0, chunkEnd: text.length,
      bbox: { coordinateSpace: 'normalized', x0: 0, y0: 0.35, x1: 1, y1: 0.6 } }] }])
    pdfState.lines = [text]
    ocrState.page = { width: 100, height: 100, words: text.split(' ').map((word, i) =>
      ({ text: word, line: 1, x: 0.1 + 0.2 * i, y, w: 0.15, h: 0.05 })) }
    try {
      const view = await knowledge.getCitationView(docId, chunk.id, undefined, text)
      if (y === 0.4) {
        expect(view.source).toBe('ocr')
        expect(view.boxes.length).toBeGreaterThan(0)
      } else expect(view.boxes).toEqual([])
    } finally { pdfState.lines = undefined; ocrState.page = undefined }
  })

  it('keeps separate numeric rows through the chunk precheck and OCR lookup', async () => {
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]!
    const { store } = knowledge as unknown as { store: import('../src/knowledge/store.js').Store }
    await store.putChunkBatch([{ ...chunk, text: '42\n123', sourceSpans: [] }])
    ocrState.page = { width: 100, height: 100, words: ['42', '123'].map((text, i) =>
      ({ text, line: i + 1, x: .1, y: i ? .6 : .1, w: .15, h: .05 })) }
    try {
      const find = (quote: string) => knowledge.getCitationView(docId, chunk.id, 0, quote)
      expect((await find('42 123')).boxes).toEqual([])
      expect((await find('42')).boxes.map(box => box.y)).toEqual([.1])
      expect((await find('123')).boxes.map(box => box.y)).toEqual([.6])
      expect((await find('42\n123')).boxes).toHaveLength(2)
    } finally { ocrState.page = undefined }
  })

  it('locates a scanned quote on a page with an unrelated native footer', async () => {
    pdfState.footer = true
    const { knowledge, docId } = await serviceFixture()
    ocrState.page = { width: 100, height: 100, words: ['exact', 'passage', 'evidence'].map((text, i) =>
      ({ text, line: 1, x: 0.1 + 0.2 * i, y: 0.4, w: 0.15, h: 0.05 })) }
    try {
      const view = await knowledge.getCitationView(docId, undefined, 0, 'exact passage evidence')
      expect(view.source).toBe('ocr')
      expect(view.boxes.length).toBeGreaterThan(0)
    } finally { pdfState.footer = false; ocrState.page = undefined }
  })
  it('re-runs OCR when a later quote selects a different script set', async () => {
    const { knowledge, docId } = await serviceFixture()
    const revision = (await knowledge.getCitationView(docId, undefined, 0)).revision!
    const original = knowledge.getDocumentPageImage.bind(knowledge)
    knowledge.getDocumentPageImage = async () => ({ width: 100, height: 100, png: new Uint8Array([1]), pageCount: 1 })
    const internals = knowledge as unknown as {
      ocrCitationBoxes(id: string, page: number, revision: string, text: string): Promise<unknown>
    }
    ocrState.page = { width: 100, height: 100, words: [] }
    ocrState.calls.length = 0
    try {
      // The first recognition fills the page cache for the English script set.
      await internals.ocrCitationBoxes(docId, 0, revision, 'plain english citation')
      await internals.ocrCitationBoxes(docId, 0, revision, 'plain english citation')
      expect(ocrState.calls).toHaveLength(1)
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000)
      try {
        await internals.ocrCitationBoxes(docId, 0, revision, 'plain english citation')
        // The memory entry has expired, but the persisted words survive.
        expect(ocrState.calls).toHaveLength(1)
      } finally { clock.mockRestore() }
      // The CJK quote requests eng+chi_sim. The old page-keyed cache reused the
      // English-only result and never recognized the CJK glyphs.
      await internals.ocrCitationBoxes(docId, 0, revision, '这是中文测试内容')
      expect(ocrState.calls).toHaveLength(2)
      expect(ocrState.calls[1]).toContain('中文测试')
    } finally {
      knowledge.getDocumentPageImage = original
      ocrState.page = undefined
    }
  })

  it('rejects overlong exact quotes instead of verifying only their prefixes', async () => {
    const { knowledge, docId } = await serviceFixture()
    const route = knowledgeRoute(knowledge)
    if (route.kind !== 'prefix') throw new Error('expected a prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing server address')
    const prefix = 'a'.repeat(2000)
    const chunk = knowledge.listChunks(docId)[0]!
    const store = (knowledge as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await store.putChunks([{ ...chunk, text: prefix + 'b' }])
    for (const mode of ['citation-view', 'text-window']) {
      const url = `http://127.0.0.1:${address.port}/knowledge/documents/${docId}/${mode}?chunkId=${chunk.id}&quote=${prefix}c`
      expect((await fetch(url)).status).toBe(400)
    }
    expect((await knowledge.getCitationView(docId, chunk.id, 0, prefix + 'c')).boxes).toEqual([])
  })

  it('maps OCR capacity pressure to HTTP 429 instead of a generic 500', async () => {
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]
    expect(chunk).toBeDefined()
    ocrState.error = new OcrCapacityError()
    try {
      const route = knowledgeRoute(knowledge)
      if (route.kind !== 'prefix') throw new Error('expected a prefix route')
      const server = createServer((req, res) => { void route.handler(req, res) })
      servers.push(server)
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
      const address = server.address()
      if (address === null || typeof address === 'string') throw new Error('missing server address')
      const response = await fetch(`http://127.0.0.1:${address.port}/knowledge/documents/${docId}/citation-view?chunkId=${chunk!.id}`)
      expect(response.status).toBe(429)
      const payload = await response.json() as { ok: boolean; error: { code: string; message: string } }
      expect(payload.ok).toBe(false)
      expect(payload.error.code).toBe('ocr_busy')
    } finally {
      ocrState.error = undefined
    }
  })

})
