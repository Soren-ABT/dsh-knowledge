/**
 * Issue #85: directory imports used to publish documents without a MIME type,
 * so the raw-file route served every PDF as application/octet-stream and the
 * panel's iframe fell back to a download. MIME must be derived from the file
 * name at import time and again as a route-level fallback for old records.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { Context } from '@deepseek-ai/cordis'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { mimeTypeForFileName } from '../src/knowledge/parse.js'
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
const servers: Server[] = []
const fibers: Array<{ dispose(): Promise<void> }> = []

afterEach(async () => {
  vi.unstubAllEnvs()
  for (const fiber of fibers.splice(0)) await fiber.dispose().catch(() => {})
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {})
  await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
    server.close(() => resolve())
    server.closeAllConnections()
  })))
})

async function mountService(): Promise<KnowledgeService> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-raw-'))
  dirs.push(dir)
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { routes: [], register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, { ...TEST_CONFIG, chunkStorePath: join(dir, 'chunks.sqlite') })
  fibers.push(fiber)
  return ctx.get('knowledge') as KnowledgeService
}

/** Minimal valid single-page PDF; parsers accept it, so the import completes. */
function makeTestPdf(text: string): Buffer {
  const objects: string[] = []
  const add = (body: string): number => { objects.push(body); return objects.length }
  add('<< /Type /Catalog /Pages 2 0 R >>')
  add('<< /Type /Pages /Kids [3 0 R] /Count 1 >>')
  const stream = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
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

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for directory import')
    await new Promise(resolve => setTimeout(resolve, 25))
  }
}

describe('bounded citation text', () => {
  it('scrolls a twelve-million-character publication with a single full source read', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'large manual' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const source = 'Page of evidence. '.repeat(700_000)
    await store.putDocument({ id: 'manual', baseId: base.id, title: 'Manual', sourceType: 'text', rawText: source,
      charCount: source.length, chunkCount: 0, createdAt: 1 })
    const reads = vi.spyOn(store, 'getDocument')
    let window = await service.getCitationText('manual', {})
    let pages = 1
    while (window.end < source.length) {
      window = await service.getCitationText('manual', { after: window.end, revision: window.revision })
      expect(window.text).toBe(source.slice(window.start, window.end))
      pages++
    }
    expect(pages).toBeGreaterThan(180)
    expect(reads).toHaveBeenCalledTimes(1)
  })

  it('focuses the body when the same words occur in the heading', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'heading' })
    const doc = await service.addTextDocument({ baseId: base.id, title: 'Manual', content: '# Total\n\nTotal' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const chunk = store.listChunksByDoc(doc.id)[0]!
    expect(chunk).toMatchObject({ heading: 'Total', text: 'Total' })
    expect((await service.getCitationText(doc.id, { chunkId: chunk.id })).focus).toEqual({ start: 9, end: 14 })
  })

  it('opens the second copy beyond five million characters without reading all sibling embeddings', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'text' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const passage = 'the same paragraph about the grant'
    const source = passage + '\n\n' + 'z'.repeat(5_010_000) + '\n\n' + passage + '\n\n' + 'q'.repeat(100_000) + 'unique phrase at end'
    await store.putDocument({ id: 'long', baseId: base.id, title: 'Manual', sourceType: 'text', rawText: source,
      charCount: source.length, chunkCount: 2, createdAt: 1 })
    await store.putChunks([0, 1].map(index => ({ id: 'copy' + index, baseId: base.id, docId: 'long', index, text: passage })))
    const spy = vi.spyOn(store, 'listChunksByDoc')
    const window = await service.getCitationText('long', { chunkId: 'copy1', quote: 'the grant' })
    expect(spy).not.toHaveBeenCalled()
    expect(window.start).toBeGreaterThan(4_900_000)
    expect(window.text.length).toBeLessThanOrEqual(65_536)
    expect(window.focus?.start).toEqual(source.lastIndexOf('the grant'))
    expect(window.focus?.end).toEqual(source.lastIndexOf('the grant') + 9)
    expect(window.line).toBe(3)
    const quote = 'unique phrase at end'
    const literal = await service.getCitationText('long', { quote })
    expect(literal.focus).toEqual({ start: source.indexOf(quote), end: source.length })
    expect(literal.text.endsWith(quote)).toBe(true)
    expect((await service.getCitationText('long', { quote, chunkId: 'stale' })).focus).toBeUndefined()
    expect((await service.getCitationText('long', { quote: 'the grant' })).focus).toBeUndefined()
    const prior = await service.getCitationText('long', { before: window.start, revision: window.revision })
    const next = await service.getCitationText('long', { after: window.end, revision: window.revision })
    expect(prior.text + window.text + next.text).toBe(source.slice(prior.start, next.end))
    await expect(service.getCitationText('long', { after: window.end })).rejects.toThrow(/source changed/)
    await store.putDocument({ ...store.getDocument('long')!, rawText: 'edited' })
    await expect(service.getCitationText('long', { before: window.start, revision: window.revision })).rejects.toThrow(/source changed/)
  })
})

describe('raw file MIME (issue #85)', () => {
  it('keeps short GBK text and genuine UTF-8 replacement characters intact', async () => {
    const { parseDocumentBuffer } = await import('../src/knowledge/parse.js')
    const { originalContentType } = await import('../src/knowledge/text-encoding.js')
    const gbk = Buffer.from([0xb1, 0xb1, 0xbe, 0xa9])
    expect(await parseDocumentBuffer(gbk, 'city.txt')).toBe('北京')
    const literal = '北京 ' + '�'.repeat(10)
    expect(await parseDocumentBuffer(Buffer.from(literal), 'city.txt')).toBe(literal)
    expect(originalContentType('text/plain; charset=utf-8', gbk)).toBe('text/plain')
    expect(originalContentType('text/csv; charset=gb18030', gbk)).toBe('text/csv; charset=gb18030')
    const utf16 = Buffer.from('\ufeff北京', 'utf16le')
    expect(originalContentType('text/plain; charset=utf-8', utf16)).toBe('text/plain; charset=utf-16le')
    expect(originalContentType('text/plain', Buffer.from(literal))).toBe('text/plain; charset=utf-8')
  })

  it('maps supported file extensions to their content types', () => {
    expect(mimeTypeForFileName('scan.PDF')).toBe('application/pdf')
    expect(mimeTypeForFileName('notes.md')).toBe('text/markdown')
    expect(mimeTypeForFileName('report.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    expect(mimeTypeForFileName('archive.unknown')).toBeUndefined()
    expect(mimeTypeForFileName('scan.pdf', 'Application/Octet-Stream; charset=binary')).toBe('application/pdf')
    expect(mimeTypeForFileName('scan.pdf', 'text/plain')).toBe('text/plain')
    expect(mimeTypeForFileName('archive.unknown', 'application/octet-stream')).toBe('application/octet-stream')
  })

  it('publishes a MIME type for directory-imported files', async () => {
    const scanDir = await mkdtemp(join(tmpdir(), 'kb-raw-scan-'))
    dirs.push(scanDir)
    await writeFile(join(scanDir, 'scan.pdf'), makeTestPdf('PDF preview fixture'))

    const service = await mountService()
    const base = await service.createBase({ name: 'pdf' })
    const { jobId } = await service.importDirectory({ baseId: base.id, path: scanDir })
    await waitFor(() => service.directoryImportStatus(jobId)?.done === true)

    const doc = service.listDocuments(base.id).find(item => item.fileName === 'scan.pdf')
    expect(doc).toBeDefined()
    // The public summary intentionally omits storage-only fields; inspect the
    // durable record for the MIME that the raw route will serve.
    const stored = (service as unknown as {
      store: { getDocument(id: string): { mimeType?: string } | undefined }
    }).store.getDocument(doc!.id)
    expect(stored?.mimeType).toBe('application/pdf')
    const raw = await service.getRawFile(doc!.id)
    expect(raw?.mimeType).toBe('application/pdf')
    expect(Buffer.from(raw!.bytes).subarray(0, 4).toString()).toBe('%PDF')
  })

  it('inspects only the signature of a large non-PDF before opening the scrolling viewer', async () => {
    const service = await mountService(), base = await service.createBase({ name: 'large source' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const path = await store.raw!.write(base.id, 'plain', '.pdf', Buffer.alloc(3 * 1024 * 1024, 65))
    await store.putDocument({ id: 'plain', baseId: base.id, title: 'plain.pdf', fileName: 'plain.pdf', sourceType: 'file', rawFilePath: path,
      charCount: 1, chunkCount: 0, createdAt: Date.now() })
    const read = vi.spyOn(store.raw!, 'read')
    const probe = await store.raw!.prefix(path)
    expect(probe?.bytes.length).toBe(1024)
    expect(await service.getCitationView('plain')).toMatchObject({ kind: 'unsupported', boxes: [] })
    expect(read).not.toHaveBeenCalled()
  })

  it('bounds simultaneous downloads and verifies each large block before transmitting', async () => {
    const service = await mountService(), base = await service.createBase({ name: 'large originals' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const bytes = Buffer.alloc(3 * 1024 * 1024, 65), id = 'large'
    const rawFilePath = await store.raw!.write(base.id, id, '.txt', bytes)
    await store.putDocument({ id, baseId: base.id, title: 'large.txt', sourceType: 'file', rawFilePath, charCount: bytes.length,
      sourceHash: createHash('sha256').update(bytes).digest('hex'), chunkCount: 0, createdAt: 1 })
    const held = await Promise.all(Array.from({ length: 4 }, () => service.openRawDownload(id)))
    try {
      const waiting = new AbortController(), pending = service.openRawDownload(id, waiting.signal)
      waiting.abort()
      await expect(pending).rejects.toThrow()
      const opened = held[0]!
      if (!('stream' in opened)) throw new Error('Expected bounded streaming')
      expect(opened.contentType).toBe('text/plain; charset=utf-8')
      const stream = opened.stream[Symbol.asyncIterator]()
      expect((await stream.next()).value).toEqual(bytes.subarray(0, 256 * 1024))
      bytes.fill(66, 256 * 1024)
      await store.raw!.writeRel(base.id, id + '.txt', bytes)
      await expect(stream.next()).rejects.toThrow(/changed/)
    } finally { await Promise.all(held.map(handle => handle?.release())) }
    expect(await service.openRawDownload(id)).toBeUndefined()
  })

  it.each(['md', 'mdx', 'log'])('downloads and reparses a missing .%s original when its bytes match', async extension => {
    const service = await mountService()
    const base = await service.createBase({ name: 'text originals' })
    const { id } = await service.addFileDocument({
      baseId: base.id,
      fileName: 'notes.' + extension,
      mimeType: extension === 'log' ? 'text/plain' : 'text/markdown',
      contentBase64: Buffer.from('# Notes\n\nRestored text.').toString('base64'),
    })
    await service.waitForIdle()
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const path = store.getDocument(id)!.rawFilePath!
    await store.raw!.delete(path)
    const raw = await service.getRawFile(id)
    if (extension === 'md') expect(raw?.mimeType).toBe('text/markdown; charset=utf-8')
    expect(Buffer.from(raw!.bytes).toString()).toBe('# Notes\n\nRestored text.')
    await service.reindexDocument(id, { mode: 'reparse' })
    const restored = store.getDocument(id)!.rawFilePath!
    expect(restored).not.toBe(path)
    expect(Buffer.from((await store.raw!.read(restored))!)).toEqual(Buffer.from(raw!.bytes))
  })

  it('withholds changed original bytes and leaves no restored base after a digest mismatch', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'stored original' })
    const { id } = await service.addFileDocument({ baseId: base.id, fileName: 'note.txt', contentBase64: Buffer.from('Published source').toString('base64') })
    await service.waitForIdle()
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const path = store.getDocument(id)!.rawFilePath!
    await store.raw!.writeRel(base.id, path.slice(base.id.length + 1), Buffer.from('Different source'))
    expect(await service.getRawFile(id)).toBeUndefined()
    await expect(service.restoreBase(base.id, 'unpublished copy')).rejects.toThrow(/digest/)
    expect(store.listBases().map(row => row.id)).toEqual([base.id])
  })

  it('offers HTML originals with the publication of the indexed copy', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'HTML archive' })
    const data = Buffer.from('<h1>Index</h1><p>Notice</p>')
    const { id } = await service.addFileDocument({ baseId: base.id, fileName: 'notice.html', contentBase64: data.toString('base64') })
    await service.waitForIdle()
    const text = await service.getCitationText(id, {})
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected a prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing address')
    const root = `http://127.0.0.1:${address.port}/knowledge/documents/${id}`
    const response = await fetch(root + '/citation-view?original=1')
    expect(await response.json()).toMatchObject({ ok: true, value: { kind: 'original', original: { kind: 'html-file' }, publication: text.publication } })
    expect(text.text).toContain('# Index')
    const original = await fetch(root + '/raw?inline=1&publication=' + text.publication)
    expect(original.headers.get('content-type')).toContain('text/html')
    expect(original.headers.get('content-security-policy')).toContain('sandbox')
    expect(Buffer.from(await original.arrayBuffer())).toEqual(data)
  })

  it('never serves extracted markup or a different text encoding as an original', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'original bytes' })
    const html = '<!doctype html><html><body><p>Verified content.</p></body></html>'
    const input = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Verified encoding.', 'utf16le')])
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    for (const [fileName, data] of [['page.html', Buffer.from(html)], ['note.txt', input]] as const) {
      const { id } = await service.addFileDocument({ baseId: base.id, fileName, contentBase64: data.toString('base64') })
      await service.waitForIdle()
      await store.raw!.delete(store.getDocument(id)!.rawFilePath!)
      expect(await service.getRawFile(id)).toBeUndefined()
      await expect(service.reindexDocument(id, { mode: 'reparse' })).rejects.toThrow()
      expect((await service.getCitationText(id, {})).text).toContain(fileName.endsWith('.html') ? 'Verified content.' : 'Verified encoding.')
      expect(await service.getRawFile(id)).toBeUndefined()
    }
  })

  it('recognizes PDFs uploaded with the generic MIME used by the panel', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'uploaded PDFs' })
    const { id } = await service.addFileDocument({ baseId: base.id, fileName: 'handbook.PDF',
      mimeType: 'application/octet-stream', contentBase64: makeTestPdf('user guide').toString('base64') })
    await service.waitForIdle()
    expect((await service.getRawFile(id))?.mimeType).toBe('application/pdf')
  })

  it('serves citation page geometry and a rendered page image', async () => {
    const service = await mountService()
    const base = await service.createBase({ name: 'citation pages' })
    const { id } = await service.addFileDocument({
      baseId: base.id,
      fileName: 'citation.pdf',
      contentBase64: makeTestPdf('Black holes and event horizons').toString('base64'),
    })
    await service.waitForIdle()
    const chunks = await service.listChunks(id, 10, 0)
    expect(chunks.length).toBeGreaterThan(0)
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected a prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing address')
    const view = await fetch(`http://127.0.0.1:${address.port}/knowledge/documents/${id}/citation-view?chunkId=${chunks[0]!.id}&page=0`)
    expect(view.status).toBe(200)
    const payload = await view.json() as { value: { kind: string; boxes: unknown[]; imageUrl?: string } }
    expect(payload.value.kind).toBe('pdf')
    const citation = `http://127.0.0.1:${address.port}/knowledge/documents/${id}/citation-view?chunkId=${chunks[0]!.id}`
    for (const invalid of ['100001', '-1', 'bad']) {
      expect((await fetch(citation + '&hint=' + invalid)).status).toBe(200)
      expect((await fetch(citation + '&page=' + invalid)).status).toBe(400)
    }
    expect(payload.value.boxes.length).toBeGreaterThan(0)
    expect(payload.value.imageUrl).toMatch(/page-image\?page=0&revision=[0-9a-f]{64}$/)
    const image = await fetch(`http://127.0.0.1:${address.port}${payload.value.imageUrl}`)
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toContain('image/png')
    expect((await image.arrayBuffer()).byteLength).toBeGreaterThan(1000)
    const rawRead = vi.spyOn(service, 'getRawFile')
    const again = await fetch(`http://127.0.0.1:${address.port}${payload.value.imageUrl}`)
    expect(again.status).toBe(200)
    expect(rawRead).not.toHaveBeenCalled()
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const old = store.getDocument(id)!
    await store.putDocument({ ...old, sourceHash: 'updated-source-hash' })
    const stale = await fetch(`http://127.0.0.1:${address.port}${payload.value.imageUrl}`)
    expect(stale.status).toBe(409)
    expect(stale.headers.get('content-type')).not.toContain('image/png')
    expect(rawRead).not.toHaveBeenCalled()
    rawRead.mockRestore()
  }, 30_000)

  it.each([undefined, '', 'application/octet-stream'])('derives the preview MIME for legacy metadata %s', async mimeType => {
    const service = {
      whenReady: async () => {},
      openRawDownload: async () => ({ bytes: new Uint8Array([1, 2, 3]), fileName: 'scan.pdf', mimeType }),
    } as unknown as KnowledgeService
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected a prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    servers.push(server)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing address')
    const response = await fetch(`http://127.0.0.1:${address.port}/knowledge/documents/doc/raw?inline=1`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/pdf')
    expect(response.headers.get('content-disposition')).toContain('inline')
  })
})
