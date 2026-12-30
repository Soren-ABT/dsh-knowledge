/**
 * Regression suite for CitationViewer resilience and audit fixes:
 * - survives rejected page-text batches (no HTTP 500)
 * - deduplicates concurrent OCR requests while giving each chunk its own boxes
 * - normalizes tab-separated chunk text before exact/hint matching
 * - returns NotFoundError (HTTP 404, not 500) for missing documents
 * - propagates ConflictError (HTTP 409) instead of swallowing it during page/OCR loads
 * - maps OCR capacity pressure to HTTP 429 and rejects overlong quotes with HTTP 400
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Context } from '@deepseek-ai/cordis'
import type { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { OcrCapacityError, type OcrPage } from '../src/knowledge/citation-ocr.js'
import { ConflictError, NotFoundError } from '../src/knowledge/service-errors.js'
import type { Store } from '../src/knowledge/store.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const pdfState = vi.hoisted(() => ({
  failCount: false,
  fail: false,
  conflict: false,
  pages: 1,
  footer: false,
  lines: undefined as undefined | string[],
}))
const ocrState = vi.hoisted(() => ({
  page: undefined as OcrPage | undefined,
  error: undefined as Error | undefined,
  calls: [] as string[],
}))

vi.mock('../src/knowledge/citation-pdf.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/knowledge/citation-pdf.js')>()
  return {
    ...actual,
    pdfPageCount: async () => {
      if (pdfState.failCount) throw new Error('queue full')
      return pdfState.lines?.length ?? pdfState.pages
    },
    readPdfPagesText: async (_bytes: Uint8Array, pages: readonly number[]) => {
      if (pdfState.conflict) throw new ConflictError('document revised mid-read')
      if (pdfState.fail) throw new Error('internal mupdf batch failure')
      if (pdfState.lines) {
        return pages.map(i => ({
          width: 100,
          height: 100,
          pageCount: pdfState.lines!.length,
          text: pdfState.lines![i]!,
          lines: [{ text: pdfState.lines![i]!, x: 1, y: 20, w: 92, h: 2 }],
        }))
      }
      return pages.map(() => ({
        width: 100,
        height: 100,
        lines: pdfState.footer ? [{ text: 'Page 1', x: 0, y: 99, w: 1, h: 1 }] : [],
        text: '',
        pageCount: pdfState.pages,
      }))
    },
  }
})

vi.mock('../src/knowledge/citation-ocr.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/knowledge/citation-ocr.js')>()
  return {
    ...actual,
    CitationOcrRuntime: class extends actual.CitationOcrRuntime {
      override async available() { return true }
      override async installed() { return ['eng', 'chi_sim'] }
    },
    ocrPageWords: async (_png: Uint8Array, quotedText = '') => {
      ocrState.calls.push(quotedText)
      if (ocrState.error !== undefined) throw ocrState.error
      await new Promise(resolve => setTimeout(resolve, 40))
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

function makePdf(text: string): Buffer {
  const objects: string[] = []
  const add = (body: string): number => { objects.push(body); return objects.length }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = `BT /F1 18 Tf 72 720 Td (${text}) Tj ET`
  add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>')
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n')]
  const offsets: number[] = []
  objects.forEach(body => {
    offsets.push(Buffer.concat(chunks).length)
    chunks.push(Buffer.from(`${offsets.length} 0 obj\n${body}\nendobj\n`))
  })
  const xrefPos = Buffer.concat(chunks).length
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) xref += `${String(offset).padStart(10, '0')} 00000 n \n`
  chunks.push(Buffer.from(`${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`))
  return Buffer.concat(chunks)
}

const dirs: string[] = []
const servers: Server[] = []
const fibers: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  pdfState.failCount = false
  pdfState.fail = false
  pdfState.conflict = false
  pdfState.pages = 1
  pdfState.footer = false
  pdfState.lines = undefined
  ocrState.page = undefined
  ocrState.error = undefined
  ocrState.calls.length = 0
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})

async function serviceFixture(text = 'First chunk alpha paragraph.\n\nSecond chunk beta paragraph.') {
  const dir = await mkdtemp(join(tmpdir(), 'kb-citation-resilience-'))
  dirs.push(dir)
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {}, getOrigin: () => 'http://127.0.0.1:3097' })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  fibers.push(fiber)
  const knowledge = ctx.get('knowledge') as KnowledgeService
  const base = await knowledge.createBase({ name: 'scans' })
  const doc = await knowledge.addFileDocument({
    baseId: base.id,
    fileName: 'scan.pdf',
    mimeType: 'application/pdf',
    contentBase64: makePdf(text).toString('base64'),
  })
  await knowledge.waitForIdle()
  return { knowledge, baseId: base.id, docId: doc.id }
}

async function mountHttp(knowledge: KnowledgeService): Promise<string> {
  const route = knowledgeRoute(knowledge)
  if (route.kind !== 'prefix') throw new Error('expected a prefix route')
  const server = createServer((req, res) => { void route.handler(req, res) })
  servers.push(server)
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('missing server address')
  return `http://127.0.0.1:${address.port}`
}

describe('citation view resilience & audit regressions', () => {
  it('returns NotFoundError (HTTP 404, not 500) when requesting citation-view for a missing document', async () => {
    const { knowledge } = await serviceFixture()
    await expect(knowledge.getCitationView('nonexistent-doc')).rejects.toBeInstanceOf(NotFoundError)
    const origin = await mountHttp(knowledge)
    const res = await fetch(`${origin}/knowledge/documents/nonexistent-doc/citation-view`)
    expect(res.status).toBe(404)
    const body = await res.json() as { ok: boolean; error: { code: string } }
    expect(body.ok).toBe(false)
    expect(body.error.code).toBe('not_found')
  })

  it('propagates ConflictError (HTTP 409) instead of swallowing it during page text or OCR loads', async () => {
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]!
    const origin = await mountHttp(knowledge)

    // 1. ConflictError from loadPageTexts must propagate (not turn into unavailable).
    pdfState.conflict = true
    await expect(knowledge.getCitationView(docId, chunk.id, 0)).rejects.toBeInstanceOf(ConflictError)
    const res1 = await fetch(`${origin}/knowledge/documents/${docId}/citation-view?chunkId=${chunk.id}&page=0`)
    expect(res1.status).toBe(409)

    // 2. ConflictError from ocrCitationBoxes must also propagate.
    pdfState.conflict = false
    ocrState.error = new ConflictError('document revised mid-ocr')
    await expect(knowledge.getCitationView(docId, chunk.id, 0, 'First chunk')).rejects.toBeInstanceOf(ConflictError)
    const res2 = await fetch(`${origin}/knowledge/documents/${docId}/citation-view?chunkId=${chunk.id}&page=0&quote=First%20chunk`)
    expect(res2.status).toBe(409)
  })

  it('matches space-folded quotes against tab-separated chunk text without tab mismatch', async () => {
    const { knowledge, docId } = await serviceFixture('Region Revenue 2026')
    const chunk = knowledge.listChunks(docId)[0]!
    const store = (knowledge as unknown as { store: Store }).store
    // Chunk stored with tabs (common in PDF/table extraction), while PDF/quote uses spaces.
    await store.putChunks([{ ...chunk, text: 'Region\tRevenue\t2026\nNorth\t420\tActive', sourceSpans: [] }])
    pdfState.lines = ['Region Revenue 2026']
    const view = await knowledge.getCitationView(docId, chunk.id, 0, 'Region Revenue 2026')
    expect(view.source).toBe('text')
    expect(view.boxes.length).toBeGreaterThan(0)
    // Also verify quoteHint with space folding works against the tab-separated chunk.
    const hinted = await knowledge.getCitationView(docId, chunk.id, 0, undefined, undefined, undefined, 'Region Revenue 2026')
    expect(hinted.source).toBe('text')
    expect(hinted.boxes.length).toBeGreaterThan(0)
  })

  it('survives a rejected page-text batch without returning HTTP 500', async () => {
    pdfState.fail = true
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]!
    const origin = await mountHttp(knowledge)
    const res = await fetch(`${origin}/knowledge/documents/${docId}/citation-view?chunkId=${chunk.id}&page=0`)
    expect(res.status).toBe(200)
    const payload = await res.json() as { ok: boolean; value: { kind: string; retryable?: boolean; boxes: unknown[] } }
    expect(payload.ok).toBe(true)
    expect(payload.value.kind).toBe('unsupported')
    expect(payload.value.retryable).toBe(true)
    expect(payload.value.boxes).toEqual([])
  })

  it('deduplicates concurrent OCR on one page while delivering distinct highlights per chunk', async () => {
    const { knowledge, docId } = await serviceFixture()
    const store = (knowledge as unknown as { store: Store }).store
    const baseChunk = knowledge.listChunks(docId)[0]!
    await store.putChunks([
      { ...baseChunk, id: 'chunk-a', index: 0, text: 'Alpha settlement clause', sourceSpans: [] },
      { ...baseChunk, id: 'chunk-b', index: 1, text: 'Beta delivery schedule', sourceSpans: [] },
    ])
    ocrState.page = {
      width: 1000,
      height: 1000,
      words: [
        { text: 'Alpha', line: 1, x: 0.1, y: 0.1, w: 0.1, h: 0.04 },
        { text: 'settlement', line: 1, x: 0.22, y: 0.1, w: 0.15, h: 0.04 },
        { text: 'clause', line: 1, x: 0.39, y: 0.1, w: 0.1, h: 0.04 },
        { text: 'Beta', line: 2, x: 0.1, y: 0.6, w: 0.1, h: 0.04 },
        { text: 'delivery', line: 2, x: 0.22, y: 0.6, w: 0.15, h: 0.04 },
        { text: 'schedule', line: 2, x: 0.39, y: 0.6, w: 0.12, h: 0.04 },
      ],
    }
    const [a, b] = await Promise.all([
      knowledge.getCitationView(docId, 'chunk-a', 0),
      knowledge.getCitationView(docId, 'chunk-b', 0),
    ])
    expect(ocrState.calls).toHaveLength(1)
    expect(a.source).toBe('ocr')
    expect(b.source).toBe('ocr')
    expect(a.boxes[0]!.y).toBeCloseTo(0.1)
    expect(b.boxes[0]!.y).toBeCloseTo(0.6)
  })

  it('keeps numeric row breaks distinct in scanned OCR citation matching', async () => {
    const { knowledge, docId } = await serviceFixture()
    const chunk = knowledge.listChunks(docId)[0]!
    const store = (knowledge as unknown as { store: Store }).store
    await store.putChunks([{ ...chunk, text: '42\n123', sourceSpans: [] }])
    ocrState.page = {
      width: 100,
      height: 100,
      words: ['42', '123'].map((text, i) => ({ text, line: i + 1, x: 0.1, y: i ? 0.6 : 0.1, w: 0.15, h: 0.05 })),
    }
    const find = (quote: string) => knowledge.getCitationView(docId, chunk.id, 0, quote)
    expect((await find('42 123')).boxes).toEqual([])
    expect((await find('42')).boxes.map(box => box.y)).toEqual([0.1])
    expect((await find('123')).boxes.map(box => box.y)).toEqual([0.6])
    expect((await find('42\n123')).boxes).toHaveLength(2)
  })

  it('locates a scanned quote on a page with an unrelated native footer', async () => {
    pdfState.footer = true
    const { knowledge, docId } = await serviceFixture()
    ocrState.page = {
      width: 100,
      height: 100,
      words: ['exact', 'passage', 'evidence'].map((text, i) => ({ text, line: 1, x: 0.1 + 0.2 * i, y: 0.4, w: 0.15, h: 0.05 })),
    }
    const view = await knowledge.getCitationView(docId, undefined, 0, 'exact passage evidence')
    expect(view.source).toBe('ocr')
    expect(view.boxes.length).toBeGreaterThan(0)
  })

  it('re-runs OCR when a later quote selects a different script set and persists words across memory expiry', async () => {
    const { knowledge, docId } = await serviceFixture()
    const read = (quote: string) => knowledge.getCitationView(docId, undefined, 0, quote)
    ocrState.page = { width: 100, height: 100, words: [] }
    await read('plain english citation')
    await read('plain english citation')
    expect(ocrState.calls).toHaveLength(1)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000)
    try {
      await read('plain english citation')
      expect(ocrState.calls).toHaveLength(1)
    } finally {
      clock.mockRestore()
    }
    await read('这是中文测试内容')
    expect(ocrState.calls).toHaveLength(2)
    expect(ocrState.calls[1]).toContain('中文测试')
  })

  it('rejects overlong exact quotes with HTTP 400 and maps OCR capacity pressure to HTTP 429', async () => {
    const { knowledge, docId } = await serviceFixture()
    const origin = await mountHttp(knowledge)
    const prefix = 'a'.repeat(2000)
    const chunk = knowledge.listChunks(docId)[0]!
    const store = (knowledge as unknown as { store: Store }).store
    await store.putChunks([{ ...chunk, text: prefix + 'b' }])
    for (const mode of ['citation-view', 'text-window']) {
      const url = `${origin}/knowledge/documents/${docId}/${mode}?chunkId=${chunk.id}&quote=${prefix}c`
      expect((await fetch(url)).status).toBe(400)
    }
    expect((await knowledge.getCitationView(docId, chunk.id, 0, prefix + 'c')).boxes).toEqual([])

    ocrState.error = new OcrCapacityError()
    const response = await fetch(`${origin}/knowledge/documents/${docId}/citation-view?chunkId=${chunk.id}`)
    expect(response.status).toBe(429)
    const payload = await response.json() as { ok: boolean; error: { code: string } }
    expect(payload.ok).toBe(false)
    expect(payload.error.code).toBe('ocr_busy')
  })
})
