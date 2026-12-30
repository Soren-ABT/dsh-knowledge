/**
 * End-to-end wiring: a real KnowledgeService search must emit an absolute
 * same-origin citation that the mounted raw route can serve byte-for-byte.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Context } from '@deepseek-ai/cordis'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import type { Store } from '../src/knowledge/store.js'
import type { Config } from '../src/knowledge/config.js'
import { citationOf, renderKnowledgeSearchResult } from '../src/tool-knowledge/render.js'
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
const servers: Server[] = []
const fibers: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  await Promise.all(servers.splice(0).map(server => new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})

/** Minimal valid two-page PDF carrying searchable text. */
function makeTestPdf(text: string): Buffer {
  const objects: string[] = []
  const add = (body: string): number => { objects.push(body); return objects.length }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>')
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
  add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>')
  add(`<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`)
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  const second = 'BT /F1 24 Tf 72 720 Td (Appendix original scan) Tj ET'
  add('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R /Resources << /Font << /F1 5 0 R >> >> >>')
  add(`<< /Length ${second.length} >>\nstream\n${second}\nendstream`)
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

describe('search citation -> original raw route', () => {
  it('opens the exact uploaded PDF through the citation link', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-citation-e2e-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    let origin = ''
    const ctx = new Context()
    ctx.provide('webServer', { routes: [], register: () => () => {}, getOrigin: () => origin })
    ctx.provide('storageDomain', { open: async () => fakeDomain() })
    const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
    fibers.push(fiber)
    const knowledge = ctx.get('knowledge') as KnowledgeService
    const route = knowledgeRoute(knowledge)
    if (route.kind !== 'prefix') throw new Error('expected a prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing server address')
    origin = `http://127.0.0.1:${address.port}`

    const bytes = makeTestPdf('citation fixture opens the original scan')
    const base = await knowledge.createBase({ name: 'scans' })
    const doc = await knowledge.addFileDocument({
      baseId: base.id,
      fileName: 'scan.pdf',
      mimeType: 'application/pdf',
      contentBase64: bytes.toString('base64'),
    })
    await knowledge.waitForIdle()

    const result = await knowledge.search({ query: 'citation fixture', baseId: base.id, mode: 'lexical' })
    expect(result.hits.length).toBeGreaterThan(0)
    const hit = result.hits[0]!
    const citation = knowledge.citationFor(hit)
    expect(citation).toBeDefined()
    expect(new URL(knowledge.citationPathFor(hit)!, origin).href).toBe(citation!.href)
    expect(citation!.href).toBe(`${origin}/knowledge/documents/${doc.id}/raw?inline=1&chunk=${hit.chunkId}&processingRevision=${hit.processingRevision}#page=1`)
    expect(citation!.label).toBe('scan.pdf, p. 1')

    const rendered = renderKnowledgeSearchResult(result, () => 'scans', { citationFor: candidate => knowledge.citationFor(candidate) })
    expect(rendered).toContain(`source: [scan.pdf, p. 1](${citation!.href})`)

    const response = await fetch(citation!.href)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(bytes)

    const transcript = new URL(citation!.href)
    transcript.pathname = transcript.pathname.replace('/raw', '/text-window')
    const pageText = async (page: number) => {
      transcript.searchParams.set('page', String(page))
      return (await (await fetch(transcript)).json()).value
    }
    expect(await pageText(0)).toMatchObject({ pageOffset: 0 })
    const appendix = await pageText(1)
    expect(appendix.pageOffset).toBeGreaterThan(0)
    expect(appendix.start).toBe(appendix.pageOffset)
    expect(appendix.text).toMatch(/^Appendix/)
    expect(appendix).not.toHaveProperty('focus')
    expect(await pageText(42)).not.toHaveProperty('pageOffset')
    transcript.searchParams.set('quote', 'original scan')
    const repeated = await pageText(1)
    expect(repeated.start).toBe(appendix.pageOffset)
    expect(repeated.focus).toBeUndefined()
    transcript.searchParams.set('quote', 'absent phrase')
    transcript.searchParams.set('chunkId', hit.chunkId)
    const unverified = await pageText(1)
    expect(unverified.start).toBe(appendix.pageOffset)
    expect(unverified.focus).toBeUndefined()
    transcript.searchParams.set('chunkId', 'missing')
    expect(await pageText(1)).not.toHaveProperty('pageOffset')

    const companion = new URL(citation!.href)
    companion.searchParams.delete('chunk')
    expect(citationOf(hit, citation)).toContain(`[original](${companion.href})`)
    const store = (knowledge as unknown as { store: Store }).store
    const current = store.getDocument(doc.id)!
    await store.putDocument({ ...current, processing: { ...current.processing!, revision: 'replacement' } })
    for (const link of [citation!.href, companion.href]) {
      const stale = await fetch(link)
      expect(stale.status).toBe(409)
      await stale.arrayBuffer()
    }
  })

  it('marks text documents without an uploaded original as source unavailable', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-citation-text-'))
    dirs.push(dir)
    vi.stubEnv('DSH_HOME', dir)
    const ctx = new Context()
    ctx.provide('webServer', { routes: [], register: () => () => {}, getOrigin: () => 'http://127.0.0.1:3097' })
    ctx.provide('storageDomain', { open: async () => fakeDomain() })
    const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
    fibers.push(fiber)
    const knowledge = ctx.get('knowledge') as KnowledgeService
    const base = await knowledge.createBase({ name: 'notes' })
    const doc = await knowledge.addTextDocument({ baseId: base.id, title: 'note', content: 'citation needle lives in pasted text' })
    await knowledge.waitForIdle()

    const result = await knowledge.search({ query: 'citation needle', baseId: base.id, mode: 'lexical' })
    expect(result.hits.length).toBeGreaterThan(0)
    expect(knowledge.citationFor(result.hits[0]!)).toBeUndefined()
    expect(knowledge.citationPathFor(result.hits[0]!)).toBeUndefined()
    const rendered = renderKnowledgeSearchResult(result, () => 'notes', { citationFor: candidate => knowledge.citationFor(candidate) })
    expect(rendered).toContain('[source unavailable]')
    expect(rendered).not.toContain(`/knowledge/documents/${doc.id}/raw`)
  })
})
