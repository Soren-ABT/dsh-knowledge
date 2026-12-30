import { Context } from '@deepseek-ai/cordis'
import { once } from 'node:events'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { Config } from '../src/knowledge/config.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { KnowledgeService } from '../src/knowledge/index.js'
import type { Store } from '../src/knowledge/store.js'
import { KnowledgeApi } from '../src/ui/client/api.js'
import { loopbackRequest } from './helpers/loopback-http.js'
import { FakeTable } from './helpers/memory-kv-table.js'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it.each([true, false])('pages only the requested directory with complete matching and fresh status (durable=%s)', async durable => {
  const { origin, baseId, doc, store, service } = await mount(durable)
  const folder = { ...doc, id: 'dir/a + b', sourceType: 'directory' as const, title: 'Shelf', syncIntervalMinutes: 20 }
  await store.putDocument(folder)
  const child = { ...doc, id: 'child', parentDirectoryId: folder.id, title: '目录 & 示例', fileName: 'info.TXT' }
  await store.putDocument(child)
  for (let i = 0; i < 108; i++) {
    await store.putDocument({ ...doc, id: 'item-' + i, title: 'Report ' + i, fileName: 'M-' + i + '.Pdf',
      url: 'https://example.invalid/guide/' + i, rawText: 'private content' })
  }
  const full = service.listDocuments(baseId).filter(item => !item.parentDirectoryId)
  const coverage = vi.spyOn(store, 'docChunkStatus')
  const all = vi.spyOn(store.catalog, 'summaries')
  vi.stubGlobal('fetch', (path: string) => loopbackRequest(origin + path))
  const api = new KnowledgeApi()
  const page = async (query = '', page = 0, parent?: string) => {
    const value = await api.documentPage(baseId, { query, page, size: 100, parent }, new AbortController().signal)
    expect(value).toBeDefined()
    return value!
  }
  const first = await page()
  expect(first.documents).toEqual(full.slice(0, 100))
  expect(first.documents[0].embedded).toBe(true)
  expect(first).toMatchObject({ page: 0, count: 110, total: 110, scheduled: true })
  expect(JSON.stringify(first)).not.toContain('private content')
  const last = await page('  .pDF  ', 999)
  expect(last).toMatchObject({ page: 1, count: 108, total: 110 })
  expect(last.documents.map(d => d.id)).toEqual(full.slice(102).map(d => d.id))
  expect(last.context.map(d => d.id)).toEqual([folder.id])
  expect((await page('GUIDE/106')).documents.map(d => d.id)).toEqual(['item-106'])
  expect((await page('106m-106')).count).toBe(0)
  expect((await page('目录 & 示例')).count).toBe(0)
  const nested = await page('目录 & 示例', 0, folder.id)
  expect(nested.documents.map(d => d.id)).toEqual(['child'])
  expect(nested.context.map(d => d.id)).toEqual([folder.id])
  expect((await page('manual')).count).toBe(1)
  await store.putDocument({ ...doc, title: 'Renamed' })
  expect((await page('manual')).count).toBe(0)
  expect((await page('renamed')).documents[0].id).toBe(doc.id)
  expect(all).not.toHaveBeenCalled()
  for (const [, ids] of coverage.mock.calls) expect(ids!.length).toBeLessThanOrEqual(105)
  for (const invalid of ['size=0', 'size=101', 'size=-1', 'page=1.5', 'page=-1', 'page=Infinity']) {
    expect((await loopbackRequest(origin + '/knowledge/bases/' + baseId + '/document-page?' + invalid)).status).toBe(400)
  }
})

it('propagates off-page jobs to ancestor directories and reads only current chunk coverage', async () => {
  const { store, service, baseId, doc, path } = await mount()
  await store.putDocument({ ...doc, id: 'folder', sourceType: 'directory' })
  await store.putDocument({ ...doc, id: 'leaf', parentDirectoryId: 'folder' })
  const jobs = service as unknown as { indexing: Map<string, unknown>; directoryScans: Map<string, unknown> }
  jobs.indexing.set('leaf', { baseId, phase: 'parsing', progress: 8 })
  jobs.directoryScans.set('folder', { runId: 'scan', items: [] })
  const page = () => service.documentPage(baseId, { page: 0, size: 2, query: '' })
  try {
    expect(page()).toMatchObject({ importing: ['folder'], active: ['leaf'], scans: [{ runId: 'scan' }] })
    expect(page().documents[0].embedded).toBe(true)
    const writer = new DatabaseSync(path)
    try { writer.exec('UPDATE chunk SET embedding = NULL') } finally { writer.close() }
    expect(page().documents[0].embedded).toBe(false)
  } finally {
    jobs.indexing.clear()
    jobs.directoryScans.clear()
  }
})

async function mount(durable = true) {
  const dir = await mkdtemp(join(tmpdir(), 'knowledge-listing-'))
  const path = join(dir, 'chunks.sqlite')
  vi.stubEnv('DSH_HOME', dir)
  const ctx = new Context()
  ctx.provide('webServer', { register: () => () => {} })
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  if (durable) ctx.provide('storageDomain', { open: async () => ({
    name: 'knowledge', global: { get: () => ({ overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }), set: async () => {} },
    table: (name: keyof typeof tables) => tables[name], close: async () => {},
  }) })
  const fiber = await ctx.plugin(KnowledgeService, { ...Config(), chunkStorePath: path, urlRefreshHours: 0 })
  const service = ctx.get('knowledge') as KnowledgeService
  const store = (service as unknown as { store: Store }).store
  const route = knowledgeRoute(service)
  if (route.kind !== 'prefix') throw new Error('missing route')
  const server = createServer((req, res) => { void route.handler(req, res) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  onTestFinished(async () => {
    const closed = once(server, 'close')
    server.close()
    server.closeAllConnections()
    await closed
    await fiber.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 3 })
  })
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('missing address')
  const origin = 'http://127.0.0.1:' + address.port
  const { id: baseId } = await service.createBase({ name: 'Manuals' })
  const doc = { baseId, id: 'manual', sourceType: 'file' as const, title: 'Manual',
    charCount: 4, chunkCount: 1, createdAt: 1, updatedAt: 1 }
  await store.putDocument(doc)
  const chunk = { baseId, id: 'c', docId: doc.id, index: 0, text: 'test', embedding: [1, 2], embeddingModel: 'm' }
  await store.putChunks([chunk])
  const read = (tag?: string, id = baseId, encoding = 'gzip') => loopbackRequest(origin + '/knowledge/bases/' + id + '/documents',
    { headers: { 'Accept-Encoding': encoding, ...(tag ? { 'If-None-Match': tag } : {}) } })
  return { origin, service, store, path, baseId, doc, read }
}

it('skips projection and body generation for unchanged listings, including across encodings', async () => {
  const { service, store, baseId, doc, read } = await mount()
  await store.putDocument({ ...doc, title: 'x'.repeat(40_000) })
  const projection = vi.spyOn(store.catalog, 'summaries')
  const first = await read()
  expect(first.headers.get('content-encoding')).toBe('gzip')
  expect(await first.json()).toMatchObject({ value: [{ id: doc.id, embedded: true }] })
  const etag = first.headers.get('etag')!
  expect(etag).toMatch(/^W\/"[a-f0-9-]{36}"$/)
  for (const condition of [etag, etag.slice(2), '"other", ' + etag]) {
    const response = await read(condition, baseId, 'identity')
    expect(response.status).toBe(304)
    expect(response.headers.get('etag')).toBe(etag)
    expect(response.headers.get('cache-control')).toBe('private, no-store')
    expect(response.headers.get('vary')).toContain('Accept-Encoding')
    expect(response.headers.has('content-encoding')).toBe(false)
    expect(await response.text()).toBe('')
  }
  expect(projection).toHaveBeenCalledOnce()
  expect((await read('garbage')).status).toBe(200)
  expect((await read('*')).status).toBe(304)
  const other = await service.createBase({ name: 'Other base' })
  await store.putDocument({ ...doc, id: 'other', baseId: other.id })
  const scoped = await read(etag, other.id)
  expect(scoped.status).toBe(200)
  expect(scoped.headers.get('etag')).not.toBe(etag)
  expect(await scoped.json()).toMatchObject({ value: [{ id: 'other', baseId: other.id }] })
  expect((await read(etag, baseId)).status).toBe(304)
  store.catalog.invalidate()
  expect((await read(etag)).headers.get('etag')).not.toBe(etag)
})

it('binds the returned revision to the same snapshot as a concurrent WAL read', async () => {
  const { store, service, path, baseId } = await mount()
  const writer = new DatabaseSync(path)
  const original = store.catalog.listingRevision.bind(store.catalog)
  vi.spyOn(store.catalog, 'listingRevision').mockImplementationOnce((base, key) => {
    writer.exec('UPDATE chunk SET embedding = NULL')
    return original(base, key)
  })
  try {
    const first = service.documentListing(baseId)
    expect(first.documents?.[0].embedded).toBe(true)
    const next = service.documentListing(baseId, new Set([first.revision!]))
    expect(next.revision).not.toBe(first.revision)
    expect(next.documents?.[0].embedded).toBe(false)
  } finally { writer.close() }
})

it('invalidates for metadata-only edits, external WAL writes, local SQL and deletion', async () => {
  const { path, doc, store, read } = await mount()
  const initial = (await read()).headers.get('etag')!
  await store.putDocument({ ...doc, title: 'Renamed' })
  const renamed = await read(initial)
  expect(await renamed.json()).toMatchObject({ value: [{ title: 'Renamed', embedded: true }] })
  const writer = new DatabaseSync(path)
  try { writer.exec('UPDATE chunk SET embedding = NULL') } finally { writer.close() }
  const edited = await read(renamed.headers.get('etag')!)
  expect(await edited.json()).toMatchObject({ value: [{ embedded: false }] })
  await store.deleteChunks(doc.id, doc.baseId)
  const noChunks = await read(edited.headers.get('etag')!)
  expect(noChunks.status).toBe(200)
  await store.deleteDocument(doc.id)
  const empty = await read(noChunks.headers.get('etag')!)
  expect(await empty.json()).toEqual({ ok: true, value: [] })
  expect(empty.headers.has('etag')).toBe(false)
  await store.putDocument(doc)
  expect((await read(initial)).status).toBe(200)
})

it('does not reuse a revision for live progress, a scan or an uncommitted read', async () => {
  const { service, store, doc, read } = await mount()
  const initial = (await read()).headers.get('etag')!
  const { indexing, directoryScans } = service as unknown as {
    indexing: Map<string, unknown>; directoryScans: Map<string, unknown>
  }
  indexing.set(doc.id, { baseId: doc.baseId, progress: 21, phase: 'parsing' })
  const busy = await read(initial)
  expect(busy.headers.has('etag')).toBe(false)
  expect(await busy.json()).toMatchObject({ value: [{ indexingProgress: 21, status: 'processing' }] })
  indexing.clear()
  directoryScans.set(doc.id, { runId: 'test', items: [{ relativePath: 'notes.txt' }] })
  const scan = await read(initial)
  expect(scan.headers.has('etag')).toBe(false)
  expect(await scan.json()).toMatchObject({ value: [{ directoryScan: { processed: 1 } }] })
  directoryScans.clear()
  const { db } = (store as unknown as { chunkDb: { db: DatabaseSync } }).chunkDb
  db.exec('BEGIN IMMEDIATE; DELETE FROM chunk')
  try {
    const listing = service.documentListing(doc.baseId)
    expect(listing.revision).toBeUndefined()
    expect(listing.documents?.[0].embedded).toBe(false)
  } finally { db.exec('ROLLBACK') }
  expect(service.documentListing(doc.baseId).documents?.[0].embedded).toBe(true)
})

it('accepts only matching 304 responses and keeps the legacy full-list API', async () => {
  const { baseId, origin } = await mount()
  vi.stubGlobal('fetch', (path: string, init?: RequestInit) =>
    loopbackRequest(origin + path, { headers: Object.fromEntries(new Headers(init?.headers).entries()) }))
  const api = new KnowledgeApi()
  const first = await api.listDocumentSnapshot(baseId)
  expect(first.etag).toBeTruthy()
  expect(first.documents).toEqual(await api.listDocuments(baseId))
  expect(await api.listDocumentSnapshot(baseId, undefined, first.etag)).toEqual({ etag: first.etag })
  vi.stubGlobal('fetch', async () => new Response(null, { status: 304, headers: { etag: '"wrong"' } }))
  await expect(api.listDocumentSnapshot(baseId, undefined, first.etag)).rejects.toThrow(/304/)
})

it('continues returning full summaries without validators on the memory backend', async () => {
  const { read } = await mount(false)
  const response = await read('W/"' + crypto.randomUUID() + '"')
  expect(response.status).toBe(200)
  expect(response.headers.has('etag')).toBe(false)
  expect(await response.json()).toMatchObject({ value: [{ id: 'manual' }] })
})
