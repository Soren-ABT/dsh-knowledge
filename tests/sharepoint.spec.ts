/**
 * SharePoint / OneDrive ingestion over Microsoft Graph.
 *
 * A local HTTP fixture implements the token, site/drive resolution, delta
 * paging, content download and per-item permission endpoints. The real service,
 * GraphClient and delta loop run against it, so parsing/chunking and the ACL
 * postfilter are exercised end to end without a live tenant.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createServer, type Server, type ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { baseConfigSchema } from '../src/knowledge/domain.js'
import { sharePointAllows } from '../src/knowledge/acl.js'
import type { Config } from '../src/knowledge/config.js'
import type { SessionUser } from '../src/knowledge/auth/session.js'
import {
  aclEntriesFromPermissions,
  GraphClient,
  SHAREPOINT_MAX_FILE_BYTES,
  syncSharePoint,
  oneDriveUpn,
  type GraphPermission,
  type SharePointSyncHost,
} from '../src/knowledge/sharepoint.js'
import type { KnowledgeBase, KnowledgeDocument, SharePointSource } from '../src/knowledge/types.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

const FILES = {
  item1: { name: 'policy.md', text: '# Policy\n\nTravel is reimbursed within 14 days.' },
  item2: { name: 'handbook.md', text: '# Handbook\n\nEngineering owns the deploy pipeline.' },
  item3: { name: 'secret.md', text: '# Secret\n\nBoard-only material.' },
} as const

/** Local stand-in for the subset of Microsoft Graph this feature uses. */
function startFakeGraph(deltaOverride?: (url: URL, response: ServerResponse) => boolean, empty = new Set<string>(), currentNames = new Map<string, string>(), blank = new Set<string>()): {
  server: Server
  seen: { deltaTokens: Array<string | null>; downloads: string[]; permissions: string[]; tokenRequests: number }
} {
  const seen = { deltaTokens: [] as Array<string | null>, downloads: [] as string[], permissions: [] as string[], tokenRequests: 0 }
  const server = createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://local')
    const pathname = decodeURIComponent(url.pathname)
    const json = (body: unknown): void => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const origin = `http://${req.headers.host}`
    if (pathname === '/token') {
      seen.tokenRequests += 1
      return json({ access_token: 'fixture-token', expires_in: 3600 })
    }
    if (pathname === '/v1.0/sites/contoso-my.sharepoint.com:/personal/alice_j_research_contoso_com:/') {
      json({ id: 'personal-site' }); return
    }
    if (pathname === '/v1.0/sites/personal-site/drive') { json({ id: 'personal-drive', driveType: 'business' }); return }
    if (pathname === '/v1.0/sites/contoso.sharepoint.com:/sites/HR:/') {
      return json({ id: 'site-hr' })
    }
    if (pathname === '/v1.0/sites/site-hr/drive') {
      return json({ id: 'drive-hr' })
    }
    if (pathname === '/v1.0/sites/contoso.sharepoint.com:/') {
      return json({ id: 'site-root' })
    }
    if (pathname === '/v1.0/sites/site-root/drive') {
      return json({ id: 'drive-root' })
    }
    if (pathname === '/v1.0/users/alice@contoso.com/drive') {
      return json({ id: 'drive-alice', driveType: 'business', sharePointIds: { siteId: 'site-alice' } })
    }
    if (pathname === '/v1.0/drives/b!drive') {
      return json({ id: 'b!drive', driveType: 'documentLibrary', sharePointIds: { siteId: 'site-drive' } })
    }
    if (pathname === '/v1.0/drives/drive-hr/root/delta') {
      const token = url.searchParams.get('token')
      seen.deltaTokens.push(token)
      if (deltaOverride?.(url, res)) return
      if (token === 'delta-1') {
        return json({ value: [], deltaLink: `${origin}/v1.0/drives/drive-hr/root/delta?token=delta-2` })
      }
      if (token === 'delta-2') {
        return json({
          value: [{ id: 'item2', deleted: { state: 'deleted' } }],
          deltaLink: `${origin}/v1.0/drives/drive-hr/root/delta?token=delta-3`,
        })
      }
      if (token === 'delta-3') {
        return json({ value: [], deltaLink: `${origin}/v1.0/drives/drive-hr/root/delta?token=delta-4` })
      }
      if (url.searchParams.get('page') === '2') {
        return json({
          value: [{ id: 'item3', name: FILES.item3.name, file: { mimeType: 'text/markdown' }, parentReference: { path: '/drives/drive-hr/root:/Board' } }],
          deltaLink: `${origin}/v1.0/drives/drive-hr/root/delta?token=delta-1`,
        })
      }
      return json({
        value: [
          { id: 'item1', name: FILES.item1.name, file: { mimeType: 'text/markdown' }, parentReference: { path: '/drives/drive-hr/root:/Policies' } },
          { id: 'item2', name: FILES.item2.name, file: { mimeType: 'text/markdown' }, parentReference: { path: '/drives/drive-hr/root:/Engineering' } },
        ],
        nextLink: `${origin}/v1.0/drives/drive-hr/root/delta?page=2`,
      })
    }
    const metadata = /^\/v1\.0\/drives\/drive-hr\/items\/(item\d)$/.exec(pathname)
    if (metadata) {
      const id = metadata[1] as keyof typeof FILES
      return json({ id, name: currentNames.get(id) ?? FILES[id].name, ...(empty.has(id) ? { size: 0 } : blank.has(id) ? { size: 1 } : {}), eTag: 'version-1', file: { mimeType: 'text/markdown' },
        parentReference: { path: '/drives/drive-hr/root:/' + ({ item1: 'Policies', item2: 'Engineering', item3: 'Board' })[id] } })
    }
    const content = /^\/v1\.0\/drives\/drive-hr\/items\/(item\d)\/content$/.exec(pathname)
    if (content !== null) {
      const file = FILES[content[1] as keyof typeof FILES]
      if (file === undefined) {
        res.writeHead(404)
        return res.end('not found')
      }
      seen.downloads.push(content[1]!)
      if (currentNames.get(content[1]!)?.endsWith('.pdf')) {
        res.writeHead(200, { 'content-type': 'application/pdf' })
        return res.end(readFileSync(new URL('./fixtures/citation-page.pdf', import.meta.url)))
      }
      res.writeHead(200, { 'content-type': 'text/markdown' })
      return res.end(blank.has(content[1]!) ? '\n' : file.text)
    }
    const permissions = /^\/v1\.0\/drives\/drive-hr\/items\/(item\d)\/permissions$/.exec(pathname)
    if (permissions !== null) {
      seen.permissions.push(permissions[1]!)
      const value = permissions[1] === 'item1'
        ? [{ roles: ['read'], grantedToV2: { user: { id: 'u-alice' } } }]
        : permissions[1] === 'item2'
          ? [{ roles: ['read'], grantedToIdentitiesV2: [{ group: { id: 'g-eng' } }] }]
          : [{ roles: ['write'], grantedToV2: { user: { id: 'u-bob' } } }]
      return json({ value })
    }
    res.writeHead(404)
    res.end('not found')
  })
  server.on('close', () => server.closeAllConnections())
  return { server, seen }
}

function fakeWebServer() {
  return { host: '127.0.0.1', register() { return () => undefined } }
}

function config(patch: Partial<Config>): Config {
  return {
    embeddingProvider: 'none',
    embeddingModel: '',
    embeddingBaseUrl: '',
    embeddingApiKey: '',
    rerankModel: '',
    chunkStorePath: '',
    topK: 6,
    searchMode: 'auto',
    authMode: 'ad',
    adBackend: 'mock',
    ...patch,
  } as unknown as Config
}

async function mountService(patch: Partial<Config>): Promise<KnowledgeService> {
  const ctx = new Context()
  ctx.provide('webServer', fakeWebServer())
  await ctx.plugin(KnowledgeService, config(patch))
  const service = ctx.get('knowledge') as unknown as KnowledgeService
  await service.whenReady()
  return service
}

async function adUserFile(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'kb-sp-users-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'users.json')
  await writeFile(file, JSON.stringify({
    users: {
      alice: { password: 'pw', groups: [], paths: [] },
      carol: { password: 'pw', groups: ['g-eng'], paths: [] },
      bob: { password: 'pw', groups: [], paths: [] },
    },
  }))
  return file
}

const toUser = (id: string, groups: string[] = []): SessionUser => ({
  id, name: id, kind: 'ad', groups, permissions: ['read'],
})

describe('SharePoint Graph ingestion', () => {
  it('checks drive changes via Graph deltas and reconciles removals without downloading unchanged originals', async () => {
    const { server, seen } = startFakeGraph()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = 'http://127.0.0.1:' + address.port
    const service = await mountService({ integrityScanMinutes: 30, externalOriginals: true,
      adMockFile: await adUserFile(), sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { integrity } = service as unknown as { integrity: import('../src/knowledge/integrity-worker.js').IntegrityWorker }
    const { id } = await service.createBase({ name: 'Checked drive', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    await integrity.run()
    expect(service.integrityStatus()).toMatchObject({ drivesCompleted: 1, drivesPending: 0 })
    expect(service.listDocuments(id)).toHaveLength(3)
    await integrity.run()
    expect(seen.deltaTokens.at(-1)).toBe('delta-1')
    expect(service.integrityStatus()).toMatchObject({ driveTracked: 3, verified: 0 })
    expect(seen.downloads).toHaveLength(3)
    await integrity.run()
    expect(seen.deltaTokens.at(-1)).toBe('delta-2')
    expect(service.listDocuments(id)).toHaveLength(2)
    expect(seen.downloads).toHaveLength(3)
    const damaged = service.listDocuments(id)[0]!.id
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    await store.deleteChunks(damaged, id)
    await integrity.run()
    expect(service.integrityStatus()).toMatchObject({ driveRepair: 1, drivesCompleted: 1 })
    expect(store.listChunksByDoc(damaged).length).toBeGreaterThan(0)
  })

  it('fetches an external original by drive and item and rejects changed or unavailable bytes', async () => {
    const service = await mountService({ adMockFile: await adUserFile(), externalOriginals: true,
      sharepointTenantId: 'tenant', sharepointClientId: 'client', sharepointClientSecret: 'fixture' })
    const { id: baseId } = await service.createBase({ name: 'source' })
    await service.renameBase(baseId, { config: { sharepoint: { target: 'drive', driveId: 'drive' } } })
    const host = (service as unknown as { sharePointHost(baseId: string, drive: string): SharePointSyncHost }).sharePointHost(baseId, 'drive')
    const bytes = Buffer.from('Original drive item.')
    const { documentId } = await host.ingest({
      reconciliation: 'scan', eTag: 'one', baseId, driveId: 'drive', itemId: 'item',
      name: 'notice.txt', relPath: 'notice.txt', bytes, acl: [{ kind: 'user', principal: 'alice', permission: 'read' }],
    })
    const doc = service.getDocumentHeader(documentId)
    expect(doc.externalOriginal).toBe(true)
    expect(doc.rawFilePath).toBeUndefined()
    const fetch = vi.spyOn(GraphClient.prototype, 'downloadItem')
    try {
      fetch.mockResolvedValueOnce(bytes)
      expect((await service.getRawFile(documentId))?.bytes).toEqual(bytes)
      expect(fetch.mock.calls[0]?.slice(0, 2)).toEqual(['drive', 'item'])
      fetch.mockResolvedValueOnce(bytes)
      await service.reindexDocument(documentId, { mode: 'reparse' })
      expect(fetch).toHaveBeenCalledTimes(2)
      fetch.mockResolvedValueOnce(bytes)
      await service.reindexDocument(documentId)
      expect(fetch).toHaveBeenCalledTimes(3)
      expect(service.getDocumentHeader(documentId).processing?.warnings.map(w => w.code)).not.toContain('source_unavailable')
      fetch.mockRejectedValueOnce(new Error('offline'))
      await service.reindexDocument(documentId)
      expect(service.getDocumentHeader(documentId).processing?.warnings.map(w => w.code)).toContain('source_unavailable')
      expect(service.getDocumentHeader(documentId).externalOriginal).toBe(true)
      expect(service.getDocumentHeader(documentId).rawFilePath).toBeUndefined()
      fetch.mockResolvedValueOnce(Buffer.from('Modified drive item.'))
      await expect(service.getRawFile(documentId)).rejects.toThrow(/changed/)
      fetch.mockRejectedValueOnce(new Error('offline'))
      await expect(service.getRawFile(documentId)).rejects.toThrow(/unavailable/)
    } finally { fetch.mockRestore() }
  })

  it('revalidates the original of a local path while keeping uploads managed', async () => {
    const service = await mountService({ authMode: 'none', externalOriginals: true })
    const { id: baseId } = await service.createBase({ name: 'mounted files' })
    const dir = await mkdtemp(join(tmpdir(), 'kb-mounted-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const file = join(dir, 'notice.txt')
    await writeFile(file, 'Keep this reference at source.')
    await service.importFileFromPath(baseId, file)
    await service.waitForIdle()
    const doc = service.listDocuments(baseId)[0]!
    const header = service.getDocumentHeader(doc.id)
    expect(header.externalOriginal).toBe(true)
    expect(service.getDocument(doc.id).externalOriginal).toBe(true)
    expect(header.rawFilePath).toBeUndefined()
    const raw = await service.openRawDownload(doc.id)
    try { expect(raw?.fileName).toBe('notice.txt') } finally { await raw?.release() }
    // Exercise admission for a large original without allocating 150 MiB.
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const savedDoc = store.getDocument(doc.id)!
    const size = 150 * 1024 * 1024
    await store.putDocument({ ...savedDoc, fileSize: size })
    const read = vi.spyOn(service, 'getRawFile').mockResolvedValueOnce(undefined)
    try {
      expect(await service.openRawDownload(doc.id)).toBeUndefined()
      expect(read).toHaveBeenCalledWith(doc.id, undefined, size)
    } finally {
      read.mockRestore()
      await store.putDocument(savedDoc)
    }
    await writeFile(file, 'Keep this reference in error.')
    await expect(service.openRawDownload(doc.id)).rejects.toThrow(/changed/)
    await rm(file)
    await expect(service.getRawFile(doc.id)).rejects.toThrow(/unavailable/)
    const saved = await service.addFileDocument({ baseId, fileName: 'copy.txt', contentBase64: Buffer.from('Manual copy.').toString('base64') })
    expect(service.getDocumentHeader(saved.id).externalOriginal).toBeFalsy()
  })
  it('does not attach a drive over a local file or an empty directory', async () => {
    const service = await mountService({})
    const config = { sharepoint: { target: 'drive', driveId: 'drive' } }
    const fileBase = await service.createBase({ name: 'File' })
    await service.addTextDocument({ baseId: fileBase.id, title: 'note', content: 'kept' })
    const treeBase = await service.createBase({ name: 'Folder' })
    await service.createDirectory(treeBase.id, 'local')
    for (const base of [fileBase, treeBase]) {
      const groups = service.listGroups()
      await expect(service.renameBase(base.id, { config, group: 'Quarterly' })).rejects.toThrow(/empty base/)
      expect(service.listGroups()).toEqual(groups)
      expect(service.listDocuments(base.id)).toHaveLength(1)
    }
  })

  it('retains the date of changed Graph bytes through a rebuild and rename', async () => {
    const service = await mountService({ adMockFile: await adUserFile() })
    const { id } = await service.createBase({ name: 'reports' })
    await service.renameBase(id, { config: { sharepoint: { target: 'drive', driveId: 'drive' } } })
    const host = (service as unknown as { sharePointHost(baseId: string, drive: string): SharePointSyncHost }).sharePointHost(id, 'drive')
    const { documentId } = await host.ingest({
      baseId: id, driveId: 'drive', itemId: 'A', name: 'report.md', relPath: 'report.md', bytes: Buffer.from('quarterly revenue'),
      acl: [{ kind: 'user', principal: 'alice', permission: 'read' }],
    })
    const actor = toUser('alice')
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const at = store.getDocument(documentId)!.sharePointContentUpdatedAt!
    expect(at).toBeGreaterThan(0)
    const copy = await service.restoreBase(id, 'Rebuilt', undefined, actor)
    const file = service.listDocuments(copy.id)[0]!
    await service.renameDocument(file.id, 'Annual report')
    const search = (filter: { updatedAfter?: number; updatedBefore?: number }) =>
      service.searchAuthorized(actor, { baseId: copy.id, query: 'revenue', mode: 'lexical', filter })
    expect((await search({ updatedAfter: at + 1 })).hits).toEqual([])
    expect((await search({ updatedBefore: at - 1 })).hits).toEqual([])
    expect((await search({ updatedAfter: at, updatedBefore: at })).hits.map(hit => hit.docId)).toEqual([file.id])
  })

  it('keeps identical drive items separate and republishes renamed context with its new grant', async () => {
    const service = await mountService({ adMockFile: await adUserFile() })
    const { id: baseId } = await service.createBase({ name: 'items' })
    await service.renameBase(baseId, { config: { sharepoint: { target: 'drive', driveId: 'drive' } } })
    const host = (service as unknown as { sharePointHost(baseId: string, drive: string): SharePointSyncHost }).sharePointHost(baseId, 'drive')
    const ingest = (itemId: string, name: string, principal: string, eTag = 'v1') => host.ingest({
      reconciliation: 'scan', eTag,
      baseId, driveId: 'drive', itemId, name, relPath: name, bytes: Buffer.from('identical'),
      acl: [{ kind: 'user', principal, permission: 'read' }],
    })
    // Simulate a stopped first publication from an older version. The
    // original placeholder had a title, but no filename or content hash.
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await store.putDocument({ id: 'placeholder', baseId, sourceType: 'file', title: 'before.md', charCount: 0,
      chunkCount: 0, createdAt: 1, sharePointDriveId: 'drive', sharePointItemId: 'C', sharePointWithheld: true, acl: [] })
    const retry = (service as unknown as { sharePointHost(baseId: string, drive: string): SharePointSyncHost }).sharePointHost(baseId, 'drive')
    const resumed = await retry.ingest({ baseId, driveId: 'drive', itemId: 'C', name: 'after.md', relPath: 'after.md',
      bytes: Buffer.from('changed'), acl: [{ kind: 'user', principal: 'alice', permission: 'read' }] })
    expect(resumed.documentId).toBe('placeholder')
    expect(service.getDocument('placeholder')).toMatchObject({ title: 'after.md', fileName: 'after.md' })
    expect(service.listChunks('placeholder')[0].context).toBe('after.md')
    const a = await ingest('A', 'private.md', 'alice')
    const b = await ingest('B', 'separate.md', 'bob')
    expect(a.documentId).not.toBe(b.documentId)
    expect(host.reconciledFiles!('scan')).toContainEqual(expect.objectContaining({ id: 'A', eTag: 'v1' }))
    const created = store.getDocument(a.documentId)!
    await host.restrict!('drive', 'A')
    expect(await ingest('A', 'private.md', 'alice')).toMatchObject({ action: 'unchanged', reason: expect.stringContaining('without reindexing') })
    const refreshed = store.getDocument(a.documentId)!
    expect(refreshed.updatedAt).toBeGreaterThan(created.updatedAt!)
    expect(refreshed.sharePointContentUpdatedAt).toBe(created.updatedAt)
    const search = (filter: { updatedAfter?: number; updatedBefore?: number }) =>
      service.searchAuthorized(toUser('alice'), { baseId, query: 'identical', mode: 'lexical', filter })
    expect((await search({ updatedAfter: created.updatedAt! + 1 })).hits).toEqual([])
    expect((await search({ updatedBefore: created.updatedAt })).hits.map(hit => hit.docId)).toEqual([a.documentId])
    await ingest('A', 'private.md', 'alice', 'v2')
    expect(retry.reconciledFiles!('scan')).toContainEqual(expect.objectContaining({ id: 'A', eTag: 'v2' }))
    expect((await ingest('A', 'renamed.txt', 'bob')).action).toBe('updated')
    const current = service.getDocument(a.documentId)
    expect(current).toMatchObject({ title: 'renamed.txt', fileName: 'renamed.txt', acl: [{ principal: 'bob' }] })
    expect(service.listChunks(a.documentId)[0].context).toBe('renamed.txt')
    expect(service.getDocument(b.documentId).fileName).toBe('separate.md')
  })

  it('publishes new permissions, raw content and passages together for a changed Graph item', async () => {
    const service = await mountService({ adMockFile: await adUserFile() })
    const base = await service.createBase({ name: 'Changes' })
    await service.renameBase(base.id, { config: { sharepoint: { target: 'drive', driveId: 'drive' } } })
    const impl = service as unknown as {
      sharePointHost(baseId: string, driveId: string): SharePointSyncHost
      store: { getDocument(id: string): KnowledgeDocument; commitDocumentGeneration(doc: KnowledgeDocument, chunks: unknown[], options?: unknown): Promise<void> }
    }
    const host = impl.sharePointHost(base.id, 'drive')
    const ingest = (principal: string, text: string) => host.ingest({
      baseId: base.id, driveId: 'drive', itemId: 'A', name: 'test.md', relPath: 'test.md',
      bytes: Buffer.from(text), acl: [{ kind: 'user', principal, permission: 'read' }],
    })
    const { documentId: id } = await ingest('alice', 'Confidential old revision')
    const live = () => impl.store.getDocument(id)
    const commit = impl.store.commitDocumentGeneration.bind(impl.store)
    const spy = vi.spyOn(impl.store, 'commitDocumentGeneration').mockImplementationOnce(async (...args) => {
      expect(live().acl).toEqual([])
      expect(sharePointAllows(toUser('bob'), live())).toBe(false)
      expect(live().rawText).toContain('Confidential old revision')
      expect(service.listChunks(id)[0]?.text).toContain('Confidential old revision')
      await commit(...args)
    })
    expect(await ingest('bob', 'Public replacement')).toEqual({ documentId: id, action: 'updated' })
    expect(spy).toHaveBeenCalledTimes(1)
    expect(sharePointAllows(toUser('bob'), live())).toBe(true)
    expect(sharePointAllows(toUser('alice'), live())).toBe(false)
    expect(live().sharePointContentUpdatedAt).toBe(live().updatedAt)
    expect(live().rawText).toContain('Public replacement')
    expect(service.listChunks(id)[0]?.text).toContain('Public replacement')
    spy.mockRejectedValueOnce(new Error('disk unavailable'))
    await expect(ingest('alice', 'Private retry')).rejects.toThrow('disk unavailable')
    expect(live().acl).toEqual([])
    await service.renameBase(base.id, { config: { shared: true } })
    expect(await service.canAccessDocument(toUser('alice'), id)).toBe(false)
    expect(service.documentVisibleToService(id)).toBe(false)
    expect((await service.search({ baseId: base.id, query: 'Public replacement' })).hits).toEqual([])
    expect(service.modelInventory(base.id, 0, 100, false).totalItems).toBe(0)
    expect(service.stats(base.id, true).documentCount).toBe(0)
    expect(live().rawText).toContain('Public replacement')
    expect(service.listChunks(id)[0]?.text).toContain('Public replacement')
    expect(await ingest('alice', 'Private retry')).toMatchObject({ documentId: id, action: 'updated' })
    expect(sharePointAllows(toUser('alice'), live())).toBe(true)
    expect(service.documentVisibleToService(id)).toBe(true)
    expect(service.listChunks(id)[0]?.text).toContain('Private retry')
    await host.restrict!('drive', 'A')
    expect(await service.canAccessDocument(toUser('alice'), id)).toBe(false)
    expect(await ingest('alice', 'Private retry')).toMatchObject({ action: 'unchanged' })
    expect(service.documentVisibleToService(id)).toBe(true)
  })

  it('renews a Graph grant after pausing the final version check and holds the cursor until resume', async () => {
    const service = await mountService({ adMockFile: await adUserFile() })
    const base = await service.createBase({ name: 'Pause' })
    await service.renameBase(base.id, { config: { sharepoint: { target: 'drive', driveId: 'drive' } } })
    const impl = service as unknown as { sharePointHost(id: string, drive: string): SharePointSyncHost
      store: { getBase(id: string): KnowledgeBase; getDocument(id: string): KnowledgeDocument }
      recordSharePointSync(id: string, drive: string, last: object, token?: string, continuation?: undefined, link?: string): Promise<void> }
    const host = impl.sharePointHost(base.id, 'drive')
    let release!: () => void, reached!: () => void
    const waiting = new Promise<void>(done => { reached = done })
    const refresh = vi.fn(async () => {
      if (refresh.mock.calls.length === 1) { reached(); await new Promise<void>(done => { release = done }) }
      return [{ kind: 'user' as const, permission: 'read' as const, principal: refresh.mock.calls.length === 1 ? 'old' : 'new' }]
    })
    const syncing = host.ingest({ baseId: base.id, driveId: 'drive', itemId: 'item', relPath: 'a.md', name: 'a.md',
      acl: [], bytes: Buffer.from('evidence'), refreshGrant: refresh })
    await waiting
    await service.pauseAllProcessing()
    release()
    const cursor = impl.recordSharePointSync(base.id, 'drive', { status: 'synced' }, 'next', undefined, 'https://fixture.test/delta?token=next')
    try {
      await new Promise(done => setTimeout(done, 15))
      expect(impl.store.getDocument(service.listDocuments(base.id)[0]!.id).sharePointWithheld).toBe(true)
      expect(impl.store.getBase(base.id).config?.sharepoint?.deltaToken).toBeUndefined()
    } finally { await service.resumeAllProcessing() }
    const [{ documentId }] = await Promise.all([syncing, cursor])
    expect(service.getDocument(documentId).acl?.[0]?.principal).toBe('new')
    expect(impl.store.getBase(base.id).config?.sharepoint?.deltaToken).toBe('next')
  })

  it('honors the remaining delta budget on a forced fresh enumeration', async () => {
    const get = vi.fn(async () => ({ value: [{ id: 'folder', name: 'folder', folder: {} }] }))
    const options = { baseId: 'base', client: { get } as unknown as GraphClient, host: {} as never,
      maxItems: 1, enumeration: { pages: 0, items: 0 } }
    const source = { target: 'drive', driveId: 'drive', deltaToken: 'old' } satisfies SharePointSource
    await expect(syncSharePoint({ ...options, source })).rejects.toThrow(/folder changed/)
    const fresh = await syncSharePoint({ ...options, source: { ...source, deltaToken: undefined, reconciliation: 'new' } })
    expect(get).toHaveBeenCalledTimes(1)
    expect(fresh).toMatchObject({ status: 'partial', truncated: true, continuation: { offset: 0, path: '/drives/drive/root/delta' } })
  })

  it('reports committed Graph work even when the second page fails', async () => {
    const { server } = startFakeGraph((url, res) => {
      if (url.searchParams.has('page')) { res.writeHead(503); res.end(); return true }
      res.end(JSON.stringify({ value: [{ id: 'item1', name: 'policy.md', file: {} }],
        nextLink: `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?page=2` }))
      return true
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ adMockFile: await adUserFile(), sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'First listing', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    await expect(service.syncSharePointBase(id)).rejects.toThrow('503')
    expect(service.listDocuments(id)).toHaveLength(1)
    expect(service.sharePointStatus(id).lastSync).toMatchObject({ status: 'failed', created: 1 })
  })

  it('retires an item missing on retry of a failed first listing before committing the first cursor', async () => {
    let retry = false
    const { server } = startFakeGraph((_url, res) => {
      const first = { id: 'item1', name: 'policy.md', file: {} }
      const broken = { id: 'absent', name: 'broken.md', file: {} }
      res.end(JSON.stringify({ value: retry ? [] : [first, broken],
        deltaLink: `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=authoritative` }))
      return true
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ adMockFile: await adUserFile(), sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'First listing', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    expect(await service.syncSharePointBase(id)).toMatchObject({ failed: 1, created: 1, deltaCommitted: false })
    const old = service.listDocuments(id)[0]!
    expect(await service.canAccessDocument(toUser('u-alice'), old.id)).toBe(false)
    retry = true
    expect(await service.syncSharePointBase(id)).toMatchObject({ deleted: 1, deltaCommitted: true })
    expect(service.listDocuments(id)).toEqual([])
  })

  it('starts a new reconciliation when a processed item disappears from a split page', async () => {
    let retry = false
    const { server } = startFakeGraph((_url, res) => {
      const first = { id: 'item1', name: 'policy.md', file: {} }
      const second = { id: 'item2', name: 'handbook.md', file: {} }
      const folders = Array.from({ length: 1999 }, (_, i) => ({ id: 'dir-' + i, folder: {} }))
      res.end(JSON.stringify({ value: retry ? [second] : [first, ...folders, second],
        deltaLink: `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=authoritative` }))
      return true
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ adMockFile: await adUserFile(), sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'First listing', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    expect(await service.syncSharePointBase(id)).toMatchObject({ failed: 0, created: 1, deltaCommitted: false, truncated: true })
    const old = service.listDocuments(id)[0]!
    expect(await service.canAccessDocument(toUser('u-alice'), old.id)).toBe(false)
    retry = true
    expect(await service.syncSharePointBase(id)).toMatchObject({ deleted: 1, deltaCommitted: true })
    expect(service.listDocuments(id).map(doc => doc.fileName)).toEqual(['handbook.md'])
    expect(await service.canAccessDocument(toUser('u-alice'), old.id)).toBe(false)
  })

  it.each(['zero bytes', 'whitespace'])('publishes valid neighbors and withdraws a replacement with %s', async kind => {
    const empty = new Set(['item2'])
    const { server, seen } = startFakeGraph((_url, res) => {
      res.end(JSON.stringify({ value: [{ id: 'item1', name: 'policy.md', file: {} }, { id: 'item2', name: 'handbook.md', file: {} }],
        deltaLink: `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=after` }))
      return true
    }, kind === 'zero bytes' ? empty : undefined, undefined, kind === 'whitespace' ? empty : undefined)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ adMockFile: await adUserFile(), sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'First listing', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    expect(await service.syncSharePointBase(id)).toMatchObject({ created: 1, failed: 0, deltaCommitted: true })
    const original = service.listDocuments(id)[0]!
    expect(await service.canAccessDocument(toUser('u-alice'), original.id)).toBe(true)
    empty.add('item1')
    expect(await service.syncSharePointBase(id)).toMatchObject({ deleted: 1, failed: 0, deltaCommitted: true })
    expect(service.listDocuments(id)).toEqual([])
    expect(seen.downloads).toEqual(kind === 'zero bytes' ? ['item1'] : ['item1', 'item2', 'item1', 'item2'])
  })

  it.each(['touch', 'ack'])('retires a committed item on a later deletion after a %s fault', async failure => {
    const { server } = startFakeGraph((_url, res) => {
      res.end(JSON.stringify({ value: [{ id: 'item1', name: 'policy.md', file: {} }, { id: 'item1', deleted: {} }],
        deltaLink: `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=after` }))
      return true
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ adMockFile: await adUserFile(), sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'First listing', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    const internal = service as unknown as { touchBase(id: string): Promise<void>; store: import('../src/knowledge/store.js').Store }
    const commit = internal.store.commitDocumentGeneration.bind(internal.store)
    const { DocumentGenerationCommitError } = await import('../src/knowledge/store.js')
    const fault = failure === 'touch'
      ? vi.spyOn(internal, 'touchBase').mockRejectedValueOnce(new Error('touch failed'))
      : vi.spyOn(internal.store, 'commitDocumentGeneration').mockImplementationOnce(async (...args) => {
        await commit(...args)
        throw new DocumentGenerationCommitError()
      })
    expect(await service.syncSharePointBase(id)).toMatchObject({ deleted: 1, failed: 0, deltaCommitted: true })
    expect(fault).toHaveBeenCalled()
    expect(service.listDocuments(id)).toEqual([])
  })

  it.each(['incremental', 'full'])('keeps the mirror withheld after %s retry overflow until a fresh listing completes', async mode => {
    const queries: Array<string | null> = []
    const { server } = startFakeGraph((url, res) => {
      queries.push(url.searchParams.get('token'))
      const link = `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=`
      res.end(JSON.stringify({ value: [], deltaLink: link + 'after' }))
      return true
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'Overflow', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    const { store } = service as unknown as { store: import('../src/knowledge/store.js').Store }
    const cursor = origin + '/v1.0/drives/drive-hr/root/delta?token='
    // The previous slice exceeded 2,048 pending IDs. It retained a retry flag
    // but no list, so even a final page of deletions cannot reconcile them.
    await store.patchBase(id, base => ({ ...base, config: { ...base.config, sharepoint: {
      ...base.config!.sharepoint!, ...(mode === 'full' ? { reconciliation: 'prior' } : { deltaLink: cursor + 'before' }),
      continuation: { path: cursor + 'tail', offset: 0, retry: true, directorySids: false },
    } } }))
    await store.putDocument({ id: 'stale', baseId: id, sourceType: 'file', title: 'removed.md', charCount: 0, chunkCount: 0,
      createdAt: 1, sharePointDriveId: 'drive-hr', sharePointItemId: 'removed', acl: [{ kind: 'user', principal: 'alice', permission: 'read' }] })
    expect(await service.syncSharePointBase(id)).toMatchObject({ pendingRetriesLowerBound: true, deltaCommitted: false })
    expect(store.getBase(id)?.config?.sharepoint?.reconciliation).toBeTruthy()
    expect(await service.canAccessDocument(toUser('alice'), 'stale')).toBe(false)
    expect(await service.syncSharePointBase(id)).toMatchObject({ deltaCommitted: true, deleted: 1 })
    expect(store.getDocument('stale')).toBeUndefined()
    expect(store.getBase(id)?.config?.sharepoint?.reconciliation).toBeUndefined()
    expect(queries).toEqual(['tail', null])
    expect(store.getBase(id)?.config?.sharepoint?.deltaLink).toBe(cursor + 'after')
  })

  it('discards uncheckpointed marks when a resumed full scan cannot save its cursor', async () => {
    let disappeared = false
    const { server } = startFakeGraph((url, res) => {
      const next = `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=`
      const file = { id: 'item1', name: 'policy.md', file: {} }
      const folders = Array.from({ length: 2000 }, (_, i) => ({ id: 'dir-' + i, folder: {} }))
      res.end(JSON.stringify(disappeared ? { value: [], deltaLink: next + 'after' }
        : url.searchParams.has('token') ? { value: [file], deltaLink: next + 'complete' }
        : { value: folders, '@odata.nextLink': next + 'next' }))
      return true
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ adMockFile: await adUserFile(), sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'First listing', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    expect(await service.syncSharePointBase(id)).toMatchObject({ truncated: true, deltaCommitted: false })
    const internal = service as unknown as { recordSharePointSync(): Promise<void> }
    vi.spyOn(internal, 'recordSharePointSync').mockRejectedValueOnce(new Error('checkpoint failed'))
    await expect(service.syncSharePointBase(id)).rejects.toThrow('checkpoint failed')
    const old = service.listDocuments(id)[0]!
    expect(await service.canAccessDocument(toUser('u-alice'), old.id)).toBe(false)
    disappeared = true
    expect(await service.syncSharePointBase(id)).toMatchObject({ deleted: 1, deltaCommitted: true,
      items: [expect.objectContaining({ action: 'deleted', documentId: old.id })] })
    expect(service.listDocuments(id)).toEqual([])
  })

  it('withholds stale grants after an expired cursor, reconciles missing items and preserves opaque delta URLs', async () => {
    let stage = 0
    const currentNames = new Map<string, string>()
    let reached!: (send: () => void) => void
    const rebuilding = new Promise<() => void>(resolve => { reached = resolve })
    const { server } = startFakeGraph((url, res) => {
      if (!stage) return false
      if (url.searchParams.get('token') === 'delta-1') { res.writeHead(410); res.end(); return true }
      const link = `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?opaque=next`
      if (stage === 1) {
        reached(() => { res.end(JSON.stringify({ value: [{ id: 'item1', name: 'policy.md', file: {} }], '@odata.deltaLink': link })) })
        return true
      }
      expect(url.searchParams.get('opaque')).toBe('next')
      res.end(JSON.stringify({ value: [{ id: 'item1', name: 'renamed.bin', file: {} },
        ...(stage === 2 ? [{ id: 'item1', name: 'policy.md', file: {} }] : [])], '@odata.deltaLink': link }))
      return true
    }, new Set(), currentNames)
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ adMockFile: await adUserFile(), sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'Expired', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    await service.syncSharePointBase(id)
    const original = service.listDocuments(id).find(doc => doc.title === 'policy.md')!
    expect(await service.canAccessDocument(toUser('u-alice'), original.id)).toBe(true)
    stage = 1
    const syncing = service.syncSharePointBase(id)
    const resume = await rebuilding
    try {
      expect(await service.canAccessDocument(toUser('u-alice'), original.id)).toBe(false)
      expect(service.sharePointStatus(id).source).not.toHaveProperty('deltaLink')
    } finally { resume() }
    expect(await syncing).toMatchObject({ deleted: 2, deltaCommitted: true })
    expect(service.listDocuments(id).map(doc => doc.id)).toEqual([original.id])
    expect(await service.canAccessDocument(toUser('u-alice'), original.id)).toBe(true)
    await service.renameDocument(original.id, 'Custom policy title')
    stage = 2
    const receipt = await service.syncSharePointBase(id)
    expect(receipt).toMatchObject({ deleted: 0, deltaCommitted: true })
    expect(receipt.items.map(item => item.path)).toEqual(['Policies/policy.md', 'Policies/policy.md'])
    expect(service.getDocument(original.id).title).toBe('Custom policy title')
    currentNames.set('item1', 'renamed.bin')
    stage = 3
    expect(await service.syncSharePointBase(id)).toMatchObject({ deleted: 1, deltaCommitted: true })
    expect(service.listDocuments(id)).toEqual([])
  })

  it('restarts Graph enumeration in either direction when the directory identity policy changes', async () => {
    const { server, seen } = startFakeGraph((_url, res) => {
      res.end(JSON.stringify({ value: [], deltaLink: `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=current` }))
      return true
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'HR', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    const { authService } = service as unknown as { authService: { readonly usesDirectorySids: boolean } }
    const policy = vi.spyOn(authService, 'usesDirectorySids', 'get')
    for (const enabled of [false, false, true, true, false, false]) {
      policy.mockReturnValue(enabled)
      expect(await service.syncSharePointBase(id)).toMatchObject({ deltaCommitted: true })
    }
    expect(seen.deltaTokens).toEqual([null, 'current', null, 'current', null, 'current'])
  })

  it('reconciles unchanged drive items after single and bulk manual removals', async () => {
    const { server, seen } = startFakeGraph()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'HR', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    await service.syncSharePointBase(id)
    const active = service.syncSharePointBase(id)
    await expect(service.deleteDocument(service.listDocuments(id)[0]!.id)).rejects.toThrow(/drive sync/)
    await active
    for (const count of [1, 2]) {
      const ids = service.listDocuments(id).slice(0, count).map(doc => doc.id)
      if (count === 1) await service.deleteDocument(ids[0]!)
      else await service.deleteDocuments(ids)
      expect(service.listDocuments(id)).toHaveLength(3 - count)
      seen.deltaTokens.length = 0
      expect(await service.syncSharePointBase(id)).toMatchObject({ created: count, failed: 0, deltaCommitted: true })
      expect(seen.deltaTokens[0]).toBeNull()
      expect(service.listDocuments(id)).toHaveLength(3)
    }
  })

  it('resolves a site, syncs delta pages, persists ACLs and removes deleted items', async () => {
    const { server, seen } = startFakeGraph()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const users = await adUserFile()

    const service = await mountService({
      adBackend: 'mock',
      adMockFile: users,
      sharepointTenantId: 'tenant',
      sharepointClientId: 'client',
      sharepointClientSecret: 'secret',
      sharepointBaseUrl: `${origin}/v1.0`,
      sharepointTokenUrl: `${origin}/token`,
    })

    const base = await service.createBase({
      name: 'HR',
      sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' },
    })
    expect(base.config?.sharepoint).toMatchObject({
      target: 'https://contoso.sharepoint.com/sites/HR',
      siteId: 'site-hr',
      driveId: 'drive-hr',
    })

    const first = await service.syncSharePointBase(base.id)
    expect(first.failed).toBe(0)
    expect(first.created).toBe(3)
    expect(first.deltaCommitted).toBe(true)
    expect(seen.permissions.sort()).toEqual(['item1', 'item1', 'item2', 'item2', 'item3', 'item3'])

    const documents = service.listDocuments(base.id)
    expect(documents.map(doc => doc.title).sort()).toEqual(['handbook.md', 'policy.md', 'secret.md'])
    await expect(service.importFileFromPath(base.id, '/not-a-source.md')).rejects.toThrow(/Graph sync/)
    await expect(service.importDirectory({ baseId: base.id, path: '/not-a-source' })).rejects.toThrow(/Graph sync/)
    await expect(service.createDirectory(base.id, 'folder')).rejects.toThrow(/Graph sync/)
    await expect(service.addTextDocument({ baseId: base.id, title: 'manual', content: 'entry' })).rejects.toThrow(/Graph sync/)
    await expect(service.addUrlDocument({ baseId: base.id, url: 'https://example.invalid' })).rejects.toThrow(/Graph sync/)
    const upload = { fileName: 'policy.md', contentBase64: Buffer.from('Local replacement').toString('base64') }
    await expect(service.addFileDocument({ baseId: base.id, ...upload, conflict: 'replace' })).rejects.toThrow(/Graph sync/)
    await expect(service.addFiles({ baseId: base.id, files: [upload], conflict: 'replace' })).rejects.toThrow(/Graph sync/)
    expect(service.listDocuments(base.id)).toEqual(documents)
    const store = (service as unknown as { store: { getDocument(id: string): KnowledgeDocument | undefined } }).store
    for (const doc of documents) {
      expect(doc.chunkCount).toBeGreaterThan(0)
      const detail = service.getDocument(doc.id)
      expect(detail.rawText?.length ?? 0).toBeGreaterThan(0)
      expect(store.getDocument(doc.id)?.acl?.length ?? 0).toBe(1)
    }
    const status = service.sharePointStatus(base.id)
    expect(status.configured).toBe(true)
    expect(status.lastSync).toMatchObject({ status: 'synced', created: 3, failed: 0 })
    // The opaque delta cursor is persisted but never projected to readers.
    expect(status.source?.deltaToken).toBeUndefined()

    const policy = documents.find(doc => doc.title === 'policy.md')!
    const handbook = documents.find(doc => doc.title === 'handbook.md')!
    const secret = documents.find(doc => doc.title === 'secret.md')!

    expect(await service.canAccessDocument(toUser('u-alice'), policy.id)).toBe(true)
    expect(await service.canAccessDocument(toUser('u-alice'), handbook.id)).toBe(false)
    expect(await service.canAccessDocument(toUser('u-carol', ['g-eng']), handbook.id)).toBe(true)
    expect(await service.canAccessDocument(toUser('u-carol', ['g-eng']), secret.id)).toBe(false)
    expect(await service.canAccessDocument(toUser('u-bob'), secret.id)).toBe(true)
    expect(await service.canAccessDocument(undefined, policy.id)).toBe(false)

    const settings = { ...toUser('u-alice'), permissions: ['read', 'settings'] as const }
    await expect(service.restoreBase(base.id, 'unauthorized', { shared: true }, settings)).rejects.toMatchObject({ status: 403 })
    expect(service.listBases().some(candidate => candidate.name === 'unauthorized')).toBe(false)
    const readerBase = (await service.listBasesFor(toUser('u-alice'))).find(row => row.id === base.id)
    expect(readerBase).toBeDefined()
    expect(readerBase?.sourceInfo).toBeUndefined()
    expect(readerBase?.config?.sharepoint).toBeUndefined()
    const aliceHits = await service.searchAuthorized(toUser('u-alice'), { query: 'Travel', baseId: base.id, mode: 'lexical' })
    expect(aliceHits.hits.map(hit => hit.docId)).toEqual([policy.id])
    const carolHits = await service.searchAuthorized(toUser('u-carol', ['g-eng']), { query: 'deploy', baseId: base.id, mode: 'lexical' })
    expect(carolHits.hits.map(hit => hit.docId)).toEqual([handbook.id])
    const queryEngine = (service as unknown as { searchEngine: import('../src/knowledge/search.js').KnowledgeSearch }).searchEngine
    const originalSearch = queryEngine.search.bind(queryEngine)
    const refresh = (service as unknown as { sharePointHost(base: string, drive: string): SharePointSyncHost })
      .sharePointHost(base.id, 'drive-hr')
    const replace = (principal: string, text: string) => refresh.ingest({
      baseId: base.id, driveId: 'drive-hr', itemId: 'item1', name: 'policy.md', relPath: 'Policies/policy.md',
      bytes: Buffer.from(text), acl: [{ kind: 'user', principal, permission: 'read' }],
    })
    const race = vi.spyOn(queryEngine, 'search').mockImplementationOnce(async (request, execution) => {
      await replace('u-bob', 'Travel classified for Bob')
      expect(execution?.accepts?.(policy.id)).toBe(false)
      const ranked = await originalSearch(request, execution)
      expect(ranked.hits).toEqual([])
      return ranked
    })
    expect((await service.searchAuthorized(toUser('u-alice'), { query: 'Travel', baseId: base.id, mode: 'lexical' })).hits).toEqual([])
    race.mockRestore()
    await replace('u-alice', FILES.item1.text)
    const bobHits = await service.searchAuthorized(toUser('u-bob'), { query: 'Board', baseId: base.id, mode: 'lexical' })
    expect(bobHits.hits.map(hit => hit.docId)).toEqual([secret.id])

    // HTTP surface: document detail, raw download, list and search all obey
    // the per-item Graph snapshot for a signed-in reader.
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('expected prefix route')
    const httpServer = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    const httpAddress = httpServer.address()
    if (httpAddress === null || typeof httpAddress === 'string') throw new Error('missing HTTP address')
    cleanups.push(async () => {
      await new Promise<void>(resolve => { httpServer.close(() => resolve()); httpServer.closeAllConnections() })
    })
    const root = `http://127.0.0.1:${httpAddress.port}/knowledge`
    const cookie = `dsh_kb_session=${encodeURIComponent(service.createSessionFor(toUser('u-alice'), 3600).token)}`
    const call = async (method: string, path: string, body?: unknown, cookieOverride?: string): Promise<{ status: number; body: { ok: boolean; value?: unknown; error?: { code: string; message: string } } }> => {
      const response = await fetch(`${root}${path}`, {
        method,
        headers: { 'x-dsh-knowledge-management': '1', cookie: cookieOverride ?? cookie, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      })
      return { status: response.status, body: await response.json() as { ok: boolean; value?: unknown; error?: { code: string; message: string } } }
    }
    expect((await call('GET', `/documents/${secret.id}`)).status).toBe(404)
    expect((await call('GET', `/documents/${secret.id}/raw`)).status).toBe(404)
    const listed = await call('GET', `/bases/${base.id}/documents`)
    expect((listed.body.value as Array<{ id: string }>).map(row => row.id)).toEqual([policy.id])
    const detail = await call('GET', `/documents/${policy.id}`)
    expect(detail.status).toBe(200)
    expect(detail.body.value).not.toHaveProperty('acl')
    expect(detail.body.value).not.toHaveProperty('rawFilePath')
    const searched = await call('POST', '/search', { query: 'Board', baseId: base.id, mode: 'lexical' })
    // The forbidden document never appears; a zero-score fallback may still
    // return an allowed document (existing retrieval behaviour).
    expect((searched.body.value as { hits: Array<{ docId: string }> }).hits.map(hit => hit.docId)).not.toContain(secret.id)
    const statusHttp = await call('GET', `/bases/${base.id}/sharepoint/status`)
    expect(statusHttp.status).toBe(200)
    // A reader sees only the document their per-item ACL allows; the denied
    // document is counted out of the status payload.
    expect(statusHttp.body.value).toEqual({ configured: true, documentCount: 1 })
    const listedBases = await call('GET', '/bases')
    expect(JSON.stringify(listedBases.body.value)).not.toMatch(/drive-hr|delta-1|lastSync|site-hr/)

    // A reader with the sync permission but no settings permission and no
    // ownership cannot start a delta pass (status GET above remains readable).
    const syncUser: SessionUser = { ...toUser('u-sync'), permissions: ['read', 'sync'] }
    const syncCookie = `dsh_kb_session=${encodeURIComponent(service.createSessionFor(syncUser, 3600).token)}`
    const deniedSync = await call('POST', `/bases/${base.id}/sharepoint/sync`, undefined, syncCookie)
    expect(deniedSync.status).toBe(403)
    expect(deniedSync.body.error?.code).toBe('forbidden')

    // The owner of a private base may start a sync without the settings
    // permission. Spy the sync so this route test does not consume the delta
    // window the assertions below expect.
    const owner: SessionUser = { ...toUser('u-owner'), permissions: ['read', 'sync'] }
    const ownerCookie = `dsh_kb_session=${encodeURIComponent(service.createSessionFor(owner, 3600).token)}`
    const baseStore = (service as unknown as {
      store: { getBase(id: string): unknown; putBase(base: unknown): Promise<void> }
    }).store
    const baseBeforeOwnerTest = baseStore.getBase(base.id)
    await baseStore.putBase({ ...base, config: { ...base.config, ownerId: owner.id } })
    const syncSpy = vi.spyOn(service, 'syncSharePointBase').mockResolvedValue({ items: [{ path: 'not-visible.md' }], failed: 1 } as never)
    try {
      const allowedSync = await call('POST', `/bases/${base.id}/sharepoint/sync`, undefined, ownerCookie)
      expect(allowedSync.status).toBe(200)
      expect(allowedSync.body.value).toEqual({ completed: true })
      expect(syncSpy).toHaveBeenCalledWith(base.id)
    } finally {
      syncSpy.mockRestore()
      if (baseBeforeOwnerTest !== undefined) await baseStore.putBase(baseBeforeOwnerTest)
    }

    for (const proposed of [null, { target: 'new', driveId: 'other-drive' }]) {
      await expect(service.renameBase(base.id, { config: { sharepoint: proposed } as never })).rejects.toThrow(/previous drive/)
    }
    const originalBinding = baseStore.getBase(base.id) as typeof base
    for (const sharepoint of [null, undefined, { target: 'other', driveId: 'other' }]) {
      // Simulate a store created by an older release, including explicit sharing.
      await baseStore.putBase({ ...originalBinding, config: { ...originalBinding.config, sharepoint, shared: true } })
      expect(service.sharePointStatus(base.id).source?.driveId).toBe(sharepoint?.driveId)
      expect(await service.canAccessDocument(toUser('u-nobody'), secret.id)).toBe(false)
      expect(service.documentVisibleToService(secret.id)).toBe(false)
      const internal = service as unknown as { recordSharePointSync(id: string, drive: string, report: object): Promise<void> }
      await expect(internal.recordSharePointSync(base.id, originalBinding.config!.sharepoint!.driveId, {})).rejects.toThrow(/changed/)

      expect(JSON.stringify(service.modelInventory(base.id, 0, 100, false))).not.toContain(secret.id)
      expect(service.stats(base.id, true).documentCount).toBe(0)
      expect(service.listBases([base.id], true)[0]?.documentCount).toBe(0)
    }
    await baseStore.putBase(originalBinding)

    // A shared base bypasses the per-item ACL entirely.
    await service.renameBase(base.id, { config: { shared: true } })
    expect(await service.canAccessDocument(toUser('u-nobody'), secret.id)).toBe(true)
    await service.renameBase(base.id, { config: { shared: false } })
    expect(await service.canAccessDocument(toUser('u-nobody'), secret.id)).toBe(false)

    // Second sync consumes the stored cursor and re-downloads nothing.
    seen.downloads.length = 0
    const second = await service.syncSharePointBase(base.id)
    expect(seen.deltaTokens).toContain('delta-1')
    expect(second.deltaCommitted).toBe(true)
    expect(second.created).toBe(0)
    expect(second.unchanged).toBe(0)
    expect(seen.downloads).toEqual([])

    const third = await service.syncSharePointBase(base.id)
    expect(third.deleted).toBe(1)
    expect(third.failed).toBe(0)
    expect(service.listDocuments(base.id).map(doc => doc.title).sort()).toEqual(['policy.md', 'secret.md'])
    expect(await service.canAccessDocument(toUser('u-carol', ['g-eng']), handbook.id)).toBe(false)
  })
})

describe('SharePoint Graph vocabulary', () => {
  const links = new GraphClient({ tenantId: 'fixture', clientId: 'fixture', clientSecret: 'fixture', baseUrl: 'https://graph.test/v1.0' })
  const validateCursor = links.validateCursor.bind(links)

  it('preserves a usable cursor and reconciliation epoch through the durable schema', () => {
    const sharepoint = { target: 'drive', driveId: 'd', deltaLink: 'https://graph.test/v1.0/delta?opaque=next', reconciliation: 'pass' }
    expect(baseConfigSchema.parse({ sharepoint }).sharepoint).toEqual(sharepoint)
  })

  it('checks a terminal delta link before reporting a completed enumeration', async () => {
    for (const deltaLink of ['https://other.test/delta', 'https://user@graph.test/delta', 'https://graph.test/page#fragment']) {
      const client = { validateCursor, get: async () => ({ value: [], deltaLink }) } as unknown as GraphClient
      await expect(syncSharePoint({ baseId: 'b', source: { target: 'drive', driveId: 'd', reconciliation: 'scan' },
        client, host: {} as SharePointSyncHost })).rejects.toThrow(/pagination link/)
    }
  })

  it('advances past permanently oversized files only after withdrawing the old publication', async () => {
    const large = { id: 'large', name: 'big.md', file: {}, size: 1000, eTag: 'v1' }
    const page = { value: [large], deltaLink: 'https://graph.test/v1.0/next' }
    const source = { target: 'drive', driveId: 'd', reconciliation: 'current-scan' }
    const client = { validateCursor, get: vi.fn(async (url: string) => url.includes('/items/') ? large : page), downloadItem: vi.fn() } as unknown as GraphClient
    const remove = vi.fn().mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('Busy'))
    const host = { findDocument: vi.fn(async () => ({ id: 'old' })), remove, restrict: vi.fn() } as unknown as SharePointSyncHost
    const sync = () => syncSharePoint({ baseId: 'b', source, client, host, maxFileBytes: 100 })
    expect(await sync()).toMatchObject({ deleted: 1, failed: 0, deltaCommitted: true })
    expect(await sync()).toMatchObject({ deleted: 0, failed: 1, deltaCommitted: false })
    expect(host.restrict).toHaveBeenCalledWith('d', 'large')
    expect(client.downloadItem).not.toHaveBeenCalled()
  })

  it('bounds simultaneous Graph downloads and releases source bytes before embedding finishes', async () => {
    const { Capacity } = await import('../src/knowledge/shared-work.js')
    const budget = new Capacity(2)
    const live = { id: 'item', name: 'notes.md', size: 2, file: {}, eTag: 'v1' }
    const downloadItem = vi.fn(async () => new Uint8Array([65, 66]))
    const client = { validateCursor, downloadItem, permissions: async () => [],
      get: async (url: string) => url.includes('/items/') ? live : { value: [live], deltaLink: 'https://graph.test/v1.0/delta?token=end' } } as unknown as GraphClient
    let release!: () => void, finish!: () => void, started!: () => void
    const parsing = new Promise<void>(r => { started = r })
    const embedding = new Promise<void>(r => { finish = r })
    const host: SharePointSyncHost = { findDocument: async () => undefined, remove: async () => {}, ingest: async input => {
      if (!release) {
        expect(input.bytes.byteLength).toBe(2); release = input.releaseBytes!; started()
        await embedding; expect(() => input.bytes).toThrow(/released/)
      }
      return { action: 'created', documentId: 'ok' }
    } }
    const run = (baseId: string) => syncSharePoint({ baseId, source: { target: 'drive', driveId: baseId },
      sourceBudget: budget, client, host })
    const first = run('one')
    await parsing
    const second = run('two')
    try {
      await new Promise<void>(r => setImmediate(r))
      expect(downloadItem).toHaveBeenCalledTimes(1)
      release()
      expect((await second).created).toBe(1)
      expect(downloadItem).toHaveBeenCalledTimes(2)
    } finally { finish() }
    expect((await first).created).toBe(1)
  })

  it.each([false, true])('reuses a completed Graph PDF after embedding fails (replacement=%s)', async replacement => {
    const service = await mountService({ documentProcessorProvider: 'mineru-local', imageCaptionProvider: 'off' })
    const { id } = await service.createBase({ name: 'PDF publication' })
    await service.renameBase(id, { config: { sharepoint: { target: 'drive', driveId: 'drive' } } })
    const internal = service as unknown as {
      sharePointHost(baseId: string, drive: string): SharePointSyncHost
      buildChunks(...args: unknown[]): Promise<unknown>
    }
    const { parsedTextDocument } = await import('../src/knowledge/parsed-document.js')
    const remote = vi.spyOn(await import('../src/knowledge/mineru-local.js'), 'extractWithMineruLocal')
      .mockImplementation(async bytes => parsedTextDocument('policy ' + Buffer.from(bytes).toString(), bytes, 'mineru-local', 'fixture'))
    const ingest = (content: string) => internal.sharePointHost(id, 'drive').ingest({
      baseId: id, driveId: 'drive', itemId: 'pdf', name: 'policy.pdf', relPath: 'policy.pdf',
      bytes: Buffer.from(content), acl: [{ kind: 'user', principal: 'alice', permission: 'read' }],
    })
    try {
      if (replacement) await ingest('original')
      vi.spyOn(internal, 'buildChunks').mockResolvedValueOnce({ chunks: [], embeddingError: 'offline' })
      await expect(ingest('next')).rejects.toThrow('SharePoint embedding failed')
      const result = await ingest('next')
      expect(result.action).toBe(replacement ? 'updated' : 'created')
      expect(service.getDocument(result.documentId)?.rawText).toBe('policy next')
      expect(remote).toHaveBeenCalledTimes(replacement ? 2 : 1)
    } finally { remote.mockRestore() }
  })

  it('polls a retained MinerU job when a first drive import could not save its result', async () => {
    const service = await mountService({ documentProcessorProvider: 'mineru-local', imageCaptionProvider: 'off' })
    const { id } = await service.createBase({ name: 'PDF storage' })
    await service.renameBase(id, { config: { sharepoint: { target: 'drive', driveId: 'drive' } } })
    const internal = service as unknown as {
      sharePointHost(baseId: string, drive: string): SharePointSyncHost
      artifacts: import('../src/knowledge/artifacts.js').ArtifactRepository
    }
    const { parsedTextDocument } = await import('../src/knowledge/parsed-document.js')
    const attempts: Array<string | undefined> = []
    const remote = vi.spyOn(await import('../src/knowledge/mineru-local.js'), 'extractWithMineruLocal')
      .mockImplementation(async (bytes, _name, _config, options) => {
        attempts.push(options?.resumeJobId)
        if (!options?.resumeJobId) await options?.beforeSubmit?.()
        options?.onProgress?.({ stage: 'parsing', jobId: 'existing-job' })
        return parsedTextDocument('policy', bytes, 'mineru-local', 'fixture')
      })
    try {
      vi.spyOn(internal.artifacts, 'save').mockRejectedValueOnce(new Error('disk full'))
      const ingest = () => internal.sharePointHost(id, 'drive').ingest({
        baseId: id, driveId: 'drive', itemId: 'pdf', name: 'policy.pdf', relPath: 'policy.pdf',
        bytes: Buffer.from('source'), acl: [{ kind: 'user', principal: 'alice', permission: 'read' }],
      })
      await expect(ingest()).rejects.toMatchObject({ code: 'result_not_saved' })
      await expect(ingest()).resolves.toMatchObject({ action: 'created' })
      expect(attempts).toEqual([undefined, 'existing-job'])
    } finally { remote.mockRestore() }
  })

  it('refuses duplicate MinerU submissions for a Graph item replayed after a lost response', async () => {
    const pdf = { id: 'item1', name: 'policy.pdf', file: {} }
    const { server } = startFakeGraph((_url, res) => {
      res.end(JSON.stringify({ value: [pdf, pdf],
        deltaLink: `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=sync` }))
      return true
    }, new Set(), new Map([[pdf.id, pdf.name]]))
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ sharepointTenantId: 'tenant', sharepointClientId: 'client',
      documentProcessorProvider: 'mineru', mineruApiKey: 'fixture', imageCaptionProvider: 'off',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const remote = vi.spyOn(await import('../src/knowledge/mineru.js'), 'extractPdfWithMineru')
      .mockRejectedValue(Object.assign(new Error('lost reply'), { code: 'submission_unknown' }))
    try {
      const { id } = await service.createBase({ name: 'PDF replay', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
      const report = await service.syncSharePointBase(id)
      expect(report).toMatchObject({ failed: 1, deltaCommitted: false })
      expect(report.items).toHaveLength(2)
      expect(remote).toHaveBeenCalledTimes(1)
      // The withheld row is not a visible upload to reparse. The operator
      // can use the built-in processor for a verified, non-billable retry.
      await service.renameBase(id, { config: { documentProcessorProvider: 'builtin' } })
      const repaired = await service.syncSharePointBase(id)
      expect(repaired).toMatchObject({ failed: 0, created: 1, deltaCommitted: true })
      expect(remote).toHaveBeenCalledTimes(1)
    } finally { remote.mockRestore() }
  })

  it('keeps completed item reports when a later folder event restarts a delta', async () => {
    let stage = 0
    const { server } = startFakeGraph((_url, res) => {
      const file = { id: 'item1', name: 'policy.md', file: {} }
      const value = stage === 0 ? [] : stage === 1 ? [file, { id: 'folder', folder: {} }] : [file]
      const link = `http://${res.req.headers.host}/v1.0/drives/drive-hr/root/delta?token=sync-${++stage}`
      res.end(JSON.stringify({ value, '@odata.deltaLink': link }))
      return true
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const address = server.address()
    if (!address || typeof address === 'string') throw new Error('missing fixture address')
    const origin = `http://127.0.0.1:${address.port}`
    const service = await mountService({ sharepointTenantId: 'tenant', sharepointClientId: 'client',
      sharepointClientSecret: 'fixture', sharepointBaseUrl: origin + '/v1.0', sharepointTokenUrl: origin + '/token' })
    const { id } = await service.createBase({ name: 'Restart', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    await service.syncSharePointBase(id)
    const receipt = await service.syncSharePointBase(id)
    expect(receipt).toMatchObject({ created: 1, unchanged: 1, failed: 0, deltaCommitted: true })
    expect(receipt.items.map(row => row.action)).toEqual(['created', 'unchanged'])
    expect(receipt.items[0]?.documentId).toBe(receipt.items[1]?.documentId)
  })

  it.each([undefined, '', '   ', 42])('rejects a delta containing an unidentifiable deletion (%s)', async id => {
    const client = { validateCursor, get: async () => ({
      value: [{ id: 'before', deleted: {} }, { id, deleted: {} }],
      '@odata.deltaLink': 'https://graph.test/v1.0/next',
    }) } as unknown as GraphClient
    const host = { findDocument: vi.fn() } as unknown as SharePointSyncHost
    await expect(syncSharePoint({ baseId: 'b', source: { target: 'drive', driveId: 'd', deltaToken: 'prior' },
      client, host })).rejects.toThrow(/without a drive item ID/)
    expect(host.findDocument).not.toHaveBeenCalled()
  })

  it.each([false, true])('withholds cursor and sweep until a missing item type is resolved (full %s)', async full => {
    const item = { id: 'X', name: 'policy.md', ...(full ? { deleted: null, folder: null } : {}) }
    const source = { target: 'drive', driveId: 'd', ...(full ? { reconciliation: 'full' } : { deltaToken: 'prior' }) }
    const live = { ...item, file: {}, size: 2, eTag: 'current' }
    let classified = false
    const client = {
      validateCursor,
      get: async (path: string) => path.includes('/items/X') ? (classified ? live : item)
        : { value: [item], deltaLink: 'https://graph.test/v1.0/next' },
      permissions: async () => [{ kind: 'user', principal: 'reader', permission: 'read' }],
      downloadItem: async () => Buffer.from('ok'),
    } as unknown as GraphClient
    const host = { findDocument: async () => ({ id: 'old' }), restrict: vi.fn(), remove: vi.fn(),
      ingest: vi.fn(async () => ({ action: 'updated', documentId: 'old' })) } as unknown as SharePointSyncHost
    const run = () => syncSharePoint({ baseId: 'base', source, client, host })
    expect(await run()).toMatchObject({ status: 'partial', failed: 1, deltaCommitted: false })
    expect(host.restrict).toHaveBeenCalledWith('d', 'X')
    expect(host.remove).not.toHaveBeenCalled()
    expect(host.ingest).not.toHaveBeenCalled()
    classified = true
    expect(await run()).toMatchObject({ updated: 1, failed: 0, deltaCommitted: true })
    expect(host.ingest).toHaveBeenCalledOnce()
  })

  it.each(['unchanged', 'edited', 'legacy', 'moved', 'revoked', 'duplicate', 'deleted', 'untyped'])('checks staged descendants after a late folder change (%s)', async kind => {
    const file = { id: 'child', name: 'file.md', file: {}, size: 2, eTag: 'v1', parentReference: { path: '/drive/root:/Old' } }
    const cursor = 'https://graph.test/v1.0/next'
    const acl = ['a', 'b'].map(principal => ({ principal, kind: 'user', permission: 'read' }))
    let changed = false
    const client = {
      validateCursor,
      get: async (path: string) => {
        if (path.includes('/items/child')) {
          if (changed && kind === 'edited') return { ...file, eTag: 'v2' }
          if (changed && kind === 'deleted') throw new Error('child is gone')
          return changed && ['moved', 'untyped'].includes(kind) ? { ...file, parentReference: { path: '/drive/root:/New' } } : file
        }
        if (path !== 'second') return { value: [file], nextLink: 'second' }
        changed = true
        const event = kind === 'untyped' ? { deleted: {} } : { folder: {}, ...(kind === 'deleted' ? { deleted: {} } : {}) }
        return { value: [{ id: 'F', ...event }], deltaLink: cursor }
      },
      permissions: async () => {
        if (!changed) return acl
        if (kind === 'duplicate') return [acl[1], acl[1]]
        if (kind === 'revoked') return [acl[1], { ...acl[0], permission: 'write' }]
        return [...acl].reverse()
      },
      downloadItem: vi.fn(async () => Buffer.from('ok')),
    } as unknown as GraphClient
    const host = { findDocument: async () => undefined,
      ingest: async ({ eTag }: { eTag?: string }) => {
        expect(eTag).toBe(file.eTag)
        return { action: 'created', documentId: 'child' }
      },
      reconciledFiles: () => [{ id: 'child', path: 'Old/file.md', size: 2, eTag: kind === 'legacy' ? undefined : file.eTag, acl }],
    } as unknown as SharePointSyncHost
    const options = { client, host, baseId: 'b', maxItems: 1, maxPages: 1 }
    const source = { target: 'drive' as const, driveId: 'd', reconciliation: 'epoch' }
    const first = await syncSharePoint({ ...options, source })
    const second = await syncSharePoint({ ...options, source: { ...source, continuation: first.continuation } })
    expect(second).toMatchObject({ deltaCommitted: false, continuation: { verifiedThrough: '', folderCheck: 'required' } })
    const last = syncSharePoint({ ...options, source: { ...source, continuation: second.continuation } })
    if (kind === 'unchanged') expect(await last).toMatchObject({ deltaCommitted: true, deltaLink: cursor })
    else await expect(last).rejects.toThrow(/staged file changed|child is gone/)
    expect(client.downloadItem).toHaveBeenCalledOnce()
  })

  it('handles a move identified as a folder only by the current-item lookup', async () => {
    const item = { id: 'F', name: 'Moved' }
    const client = { validateCursor, get: vi.fn(async (path: string) => path.includes('/items/F')
      ? { ...item, folder: {} } : { value: [item], deltaLink: 'https://graph.test/v1.0/next' }) } as unknown as GraphClient
    const host = { ingest: vi.fn() } as unknown as SharePointSyncHost
    const run = (full: boolean) => syncSharePoint({ baseId: 'b', client, host, source: {
      target: 'drive', driveId: 'd', ...(full ? { reconciliation: 'full' } : { deltaToken: 'before' }),
    } })
    await expect(run(false)).rejects.toThrow(/descendants/)
    expect(client.get).toHaveBeenCalledWith(expect.stringContaining('file,folder'), undefined)
    expect(await run(true)).toMatchObject({ failed: 0, deltaCommitted: true })
    expect(host.ingest).not.toHaveBeenCalled()
  })

  it('requests a fresh enumeration after a folder-only incremental event', async () => {
    const client = { validateCursor, get: vi.fn(async () => ({ value: [{ id: 'folder', name: 'Moved', folder: {} }], deltaLink: 'https://graph.test/v1.0/next' })) } as unknown as GraphClient
    await expect(syncSharePoint({ baseId: 'b', source: { target: 'drive', driveId: 'd', deltaToken: 'before' }, client, host: {} as SharePointSyncHost })).rejects.toThrow(/descendants/)
  })

  it.each([1, 2048])('counts failures on this page separately from %i earlier retries', async earlier => {
    const deltaLink = 'https://graph.microsoft.com/v1.0/drives/d/root/delta?token=after'
    const source = { target: 'drive', driveId: 'd', deltaToken: 'before' }
    const unresolved = Array.from({ length: earlier }, (_, i) => ({ id: 'earlier-' + i, file: true }))
    const client = {
      get: async (path: string) => {
        if (path === '/page-two') return {
          value: [{ id: 'later', name: 'later.md', file: {}, size: 1, eTag: 'v1', parentReference: { path: '/drive/root:' } }],
          nextLink: '/page-three',
        }
        if (path === '/page-three') return { value: [], deltaLink }
        throw new Error('Temporary Graph failure')
      },
      validateCursor: (url: string) => url,
      downloadItem: async () => { throw new Error('Temporary Graph failure') },
    } as unknown as GraphClient
    const host = { findDocument: async () => undefined, restrict: vi.fn() } as unknown as SharePointSyncHost
    const options = { baseId: 'base', maxPages: 1, host, client }
    const continuation = { path: '/page-two', offset: 0, retry: true, directorySids: false, unresolved }
    const second = await syncSharePoint({ ...options, source: { ...source, continuation } })
    expect(second).toMatchObject({ failed: 1, pendingRetries: earlier + 1, truncated: true, deltaCommitted: false })
    expect(second.items.filter(row => row.action === 'failed')).toHaveLength(second.failed)
    const final = await syncSharePoint({ ...options, source: { ...source, continuation: second.continuation } })
    expect(final).toMatchObject({ status: 'partial', failed: 0, items: [], deltaCommitted: false, truncated: false })
    if (earlier === 1) expect(final.pendingRetries).toBe(2)
    else expect(final.pendingRetriesLowerBound).toBe(true)
  })

  it.each([1, 4])('settles an obsolete update when a later delta page deletes the file (page limit %s)', async maxPages => {
    const cursor = 'https://graph.microsoft.com/v1.0/drives/d/root/delta?token=after'
    const live = { id: 'kept', name: 'kept.md', file: {}, size: 2, eTag: 'v1', parentReference: { path: '/drive/root:' } }
    const gone = { ...live, id: 'removed', name: 'old.md' }
    const client = {
      get: vi.fn(async (path: string) => {
        if (path.includes('token=before')) return { value: [gone], nextLink: '/page-two' }
        if (path === '/page-two') return { value: [{ id: 'removed', deleted: {} }, live], deltaLink: cursor }
        if (path.includes('/items/removed')) throw new Error('Graph request failed (404)')
        return live
      }),
      validateCursor: (url: string) => url,
      downloadItem: async () => new Uint8Array([65,66]),
      permissions: async () => [{ kind: 'user', principal: 'reader', permission: 'read' }],
    } as unknown as GraphClient
    const host = { findDocument: async () => undefined, restrict: vi.fn(), remove: vi.fn(),
      ingest: vi.fn(async () => ({ action: 'created', documentId: 'indexed' })) } as unknown as SharePointSyncHost
    const source = { target: 'drive', driveId: 'd', deltaToken: 'before' }
    let result = await syncSharePoint({ baseId: 'base', source, host, client, maxPages })
    if (maxPages === 1) {
      expect(result.continuation?.unresolved).toEqual([{ id: 'removed', file: true }])
      result = await syncSharePoint({ baseId: 'base', source: { ...source, continuation: result.continuation }, host, client, maxPages })
    }
    expect(result).toMatchObject({ failed: 0, created: 1, deltaCommitted: true, deltaLink: cursor })
    expect(host.ingest).toHaveBeenCalledTimes(1)
  })

  it('restricts access and replays a delta if the download and grant span versions', async () => {
    const item = { id: 'a', name: 'file.md', file: {}, eTag: 'v1' }
    const client = {
      get: vi.fn().mockResolvedValueOnce({ value: [item], deltaLink: '/next' })
        .mockResolvedValueOnce(item).mockResolvedValueOnce({ ...item, eTag: 'v2' }),
      downloadItem: vi.fn(async () => Buffer.from('old confidential bytes')),
      permissions: vi.fn(async () => [{ principal: 'new reader', kind: 'user', permission: 'read' }]),
    } as unknown as GraphClient
    const host = { ingest: vi.fn(), restrict: vi.fn() } as unknown as SharePointSyncHost
    const outcome = await syncSharePoint({ baseId: 'base', source: { target: 'drive', driveId: 'd' }, client, host })
    expect(outcome).toMatchObject({ failed: 1, deltaCommitted: false })
    expect(host.restrict).toHaveBeenCalledWith('d', 'a')
    expect(host.ingest).not.toHaveBeenCalled()
  })

  it.each([1, 100])('rejects looping Graph continuations with a %i-page budget', async maxPages => {
    const client = { get: async (path: string) => ({
      value: [], '@odata.nextLink': path === '/a' ? '/b' : '/a',
    }) } as unknown as GraphClient
    const host = {} as SharePointSyncHost
    const source = { target: 'drive', driveId: 'drive', deltaToken: 'prior' }
    const run = async () => {
      let result = await syncSharePoint({ baseId: 'base', source, client, host, maxPages })
      for (let i = 0; i < 4 && result.continuation; i++) {
        result = await syncSharePoint({ baseId: 'base', source: { ...source, continuation: result.continuation }, client, host, maxPages })
      }
    }
    await expect(run()).rejects.toThrow('repeated delta page')
  })

  it('resumes within a page and across pages without committing a partial or failed delta', async () => {
    const seen: string[] = []
    const source = { target: 'drive', driveId: 'drive', deltaToken: 'old' }
    let reorder = false
    const item = (id: string) => reorder ? { deleted: {}, transient: 2, id } : { id, deleted: {}, transient: 1 }
    const client = { validateCursor, get: async (path: string) => path === '/next'
      ? { value: [item('4')], deltaLink: 'https://graph.test/end?token=new' }
      : { value: [item('1'), item('2'), item('3')], nextLink: '/next' } } as unknown as GraphClient
    const host = {
      findDocument: async (_base: string, _drive: string, id: string) => { seen.push(id); return { id } },
      remove: vi.fn(async () => {}),
    } as unknown as SharePointSyncHost
    const options = { baseId: 'base', source, client, host, maxItems: 2, maxPages: 1 }
    const run = async () => {
      const first = await syncSharePoint(options)
      expect(first.continuation).toMatchObject({ offset: 2 })
      reorder = !reorder
      expect(first.deltaCommitted).toBe(false)
      const second = await syncSharePoint({ ...options, source: { ...source, continuation: first.continuation } })
      expect(second.continuation).toMatchObject({ path: '/next', offset: 0 })
      expect(second.deltaCommitted).toBe(false)
      return syncSharePoint({ ...options, source: { ...source, continuation: second.continuation } })
    }
    expect(await run()).toMatchObject({ deltaCommitted: true, deltaToken: 'new' })
    expect(seen).toEqual(['1', '2', '3', '4'])
    vi.mocked(host.remove).mockRejectedValueOnce(new Error('write failed'))
    expect(await run()).toMatchObject({ deltaCommitted: false, status: 'partial' })
    expect(seen.slice(4)).toEqual(['1', '2', '3', '4'])
  })

  it('discards link, invitation and expiring grants and keeps upstream secrets out of errors', async () => {
    const grant = { roles: ['read'], grantedToV2: { user: { id: 'reader' } } }
    expect(aclEntriesFromPermissions([{ ...grant, link: {} }, { ...grant, invitation: {} },
      { ...grant, expirationDateTime: '2027-01-01T00:00:00Z' }])).toEqual([])
    const client = new GraphClient({ tenantId: 't', clientId: 'i', clientSecret: 's' }, async input =>
      String(input).includes('/token') ? Response.json({ access_token: 'fixture' }) : new Response('upstream private detail', { status: 403 }))
    await expect(client.get('/drive?token=secret')).rejects.toThrow(/^Graph request failed \(403\)$/)
  })

  it.each(['list', 'download'])('retries a transient Graph throttle once on %s', async mode => {
    let reads = 0
    const before = vi.fn(async () => {})
    const client = new GraphClient({ tenantId: 't', clientId: 'i', clientSecret: 'fixture' }, async url => {
      if (String(url).includes('/oauth2/')) return Response.json({ access_token: 'fixture', expires_in: 3600 })
      if (!reads++) return new Response('', { status: 429, headers: { 'retry-after': '0' } })
      return mode === 'list' ? Response.json({ value: [] }) : new Response('hello')
    }, before)
    if (mode === 'list') expect(await client.get('/drive')).toEqual({ value: [] })
    else expect(new TextDecoder().decode(await client.downloadItem('drive', 'item'))).toBe('hello')
    expect(reads).toBe(2)
    // One sign-in, the initial request and the retry all pass the pause gate.
    expect(before).toHaveBeenCalledTimes(3)
  })

  it('leaves a long Graph throttle for the next sync without retrying early', async () => {
    let reads = 0
    const client = new GraphClient({ tenantId: 't', clientId: 'i', clientSecret: 'fixture' }, async url => {
      if (String(url).includes('/oauth2/')) return Response.json({ access_token: 'fixture', expires_in: 3600 })
      reads++
      return new Response('', { status: 429, headers: { 'retry-after': '300' } })
    })
    await expect(client.get('/drive')).rejects.toThrow(/429/)
    expect(reads).toBe(1)
  })

  it('keeps opaque personal-site paths separate from explicit UPNs', () => {
    expect(oneDriveUpn('alice@contoso.com')).toBe('alice@contoso.com')
    expect(oneDriveUpn('https://contoso-my.sharepoint.com/personal/alice_research_contoso_com')).toBeUndefined()
    expect(oneDriveUpn('https://contoso.sharepoint.com/sites/HR')).toBeUndefined()
  })

  it('bounds decoded Graph bytes independently of the compressed wire length', async () => {
    const client = new GraphClient({ tenantId: 'test', clientId: 'client', clientSecret: 'fixture' }, async url =>
      String(url).includes('/oauth2/') ? Response.json({ access_token: 'fixture', expires_in: 3600 }) :
        new Response('hello', { headers: { 'content-encoding': 'gzip', 'content-length': '25' } }))
    const bytes = await client.downloadItem('drive', 'item', undefined, 5, true)
    expect(new TextDecoder().decode(bytes)).toBe('hello')
    await expect(client.downloadItem('drive', 'item', undefined, 4, true)).rejects.toThrow(/reserved size/)
  })

  it.each([206, 200])('rejects a partial HTTP %i response even without a known drive size', async status => {
    const client = new GraphClient({ tenantId: 'test', clientId: 'client', clientSecret: 'fixture' }, async url =>
      String(url).includes('/oauth2/') ? Response.json({ access_token: 'fixture', expires_in: 3600 }) :
        new Response('prefix', { status, headers: status === 200 ? { 'content-range': 'bytes 0-5/100' } : {} }))
    await expect(client.downloadItem('drive', 'item')).rejects.toThrow(/download failed/)
  })

  it.each([[' ', 2], ['prefix', 2], ['prefix', 3]] as const)('holds a short response %j when size first appears at check %d', async (body, check) => {
    const file = { id: 'item', name: 'manual.md', eTag: 'v1', file: {} }
    let reads = 0
    const client = { validateCursor, get: async (url: string) => url.includes('/items/')
      ? { ...file, ...(++reads >= check ? { size: 100 } : {}) }
      : { value: [file], deltaLink: 'https://graph.test/v1.0/delta?token=new' },
      downloadItem: async () => Buffer.from(body), permissions: async () => [] } as unknown as GraphClient
    const host: SharePointSyncHost = { findDocument: async () => ({ id: 'old' }), remove: vi.fn(), restrict: vi.fn(),
      ingest: vi.fn(async input => {
        input.releaseBytes()
        await input.refreshGrant()
        return { documentId: 'old', action: 'updated' as const }
      }) }
    const result = await syncSharePoint({ baseId: 'b', source: { target: 'drive', driveId: 'd' }, client, host })
    expect(result).toMatchObject({ failed: 1, deltaCommitted: false })
    expect(host.restrict).toHaveBeenCalledWith('d', 'item')
    expect(host.remove).not.toHaveBeenCalled()
    expect(host.ingest).toHaveBeenCalledTimes(check - 2)
    expect(reads).toBe(check)
  })

  it.each([SHAREPOINT_MAX_FILE_BYTES, undefined])('retains the previous copy when a download exceeds the cap with size %s', async size => {
    const file = { id: 'item', name: 'sample.md', eTag: 'same', file: {}, size }
    const client = new GraphClient(
      { tenantId: 'test', clientId: 'client', clientSecret: 'fixture', baseUrl: 'https://graph.test/v1.0' },
      async input => {
        const url = String(input)
        if (url.includes('/oauth2/')) return Response.json({ access_token: 'fixture', expires_in: 3600 })
        if (url.endsWith('/content')) return new Response(null, { headers: { 'content-length': String(SHAREPOINT_MAX_FILE_BYTES + 1) } })
        if (url.includes('/items/')) return Response.json(file)
        return Response.json({ value: [file], deltaLink: 'https://graph.test/v1.0/delta?token=new' })
      },
    )
    const download = vi.spyOn(client, 'downloadItem')
    const host: SharePointSyncHost = { findDocument: async () => ({ id: 'old' }), remove: vi.fn(), restrict: vi.fn(), ingest: vi.fn() }
    const result = await syncSharePoint({ baseId: 'b', source: { target: 'drive', driveId: 'd' }, client, host })
    expect(download).toHaveBeenCalledTimes(1)
    expect(result).toMatchObject({ deleted: 0, failed: 1, deltaCommitted: false })
    expect(host.restrict).toHaveBeenCalledWith('d', 'item')
    expect(host.remove).not.toHaveBeenCalled()
    expect(host.ingest).not.toHaveBeenCalled()
  })

  it('withholds a truncated download and leaves its delta replayable', async () => {
    const file = { id: 'item', name: 'sample.md', eTag: 'same', file: {}, size: 30 }
    const client = { validateCursor, get: async (url: string) => url.includes('/items/') ? file :
      { value: [file], deltaLink: 'https://graph.test/v1.0/delta?token=new' },
      downloadItem: async () => Buffer.from('prefix'), permissions: async () => [] } as unknown as GraphClient
    const host: SharePointSyncHost = { findDocument: async () => ({ id: 'old' }), remove: vi.fn(), restrict: vi.fn(), ingest: vi.fn() }
    const result = await syncSharePoint({ baseId: 'b', source: { target: 'drive', driveId: 'd' }, client, host })
    expect(result).toMatchObject({ failed: 1, deltaCommitted: false })
    expect(host.restrict).toHaveBeenCalledWith('d', 'item')
    expect(host.ingest).not.toHaveBeenCalled()
  })

  it.each(['metadata', 'download'])('renews an expired token after pause before %s', async kind => {
    const clock = vi.spyOn(Date, 'now')
    let grants = 0
    let gates = 0
    const headers: string[] = []
    const client = new GraphClient(
      { tenantId: 'tenant', clientId: 'client', clientSecret: 'fixture' },
      async (url, init) => {
        if (String(url).endsWith('/token')) return Response.json({ access_token: `test-${++grants}`, expires_in: 3600 })
        headers.push(new Headers(init?.headers).get('authorization')!)
        return Response.json({})
      },
      async () => {
        if (++gates === 2) clock.mockReturnValue(Date.now() + 3_601_000)
      },
    )
    try {
      if (kind === 'metadata') await client.get('/drives')
      else await client.downloadItem('drive', 'file')
      expect(headers).toEqual(['Bearer test-2'])
      expect(gates).toBe(4)
    } finally {
      clock.mockRestore()
    }
  })

  it('rejects a download larger than the configured file cap', async () => {
    const client = new GraphClient(
      { tenantId: 'tenant', clientId: 'client', clientSecret: 'secret', baseUrl: 'https://graph.test/v1.0' },
      async (input) => {
        const url = String(input)
        if (url.includes('/oauth2/v2.0/token')) {
          return new Response(JSON.stringify({ access_token: 'token', expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } })
        }
        return new Response(null, { status: 200, headers: { 'content-length': String(60 * 1024 * 1024) } })
      },
    )
    await expect(client.downloadItem('drive', 'item')).rejects.toThrow(/exceeds the 50 MB limit/)
  })

  it('retries a transient directory identity lookup on the next permission snapshot', async () => {
    const id = '11111111-1111-1111-1111-111111111111', root = 'https://graph.test/v1.0'
    let tries = 0
    const client = new GraphClient({ tenantId: 'test', clientId: 'test', clientSecret: 'fixture', baseUrl: root, resolveDirectorySids: true }, async input => {
      const url = String(input)
      if (url.includes('/oauth2/')) return Response.json({ access_token: 'fixture', expires_in: 3600 })
      if (url.endsWith('/permissions')) return Response.json({ value: [{ roles: ['read'], grantedToV2: { user: { id } } }] })
      return ++tries === 1 ? new Response(null, { status: 503 }) : Response.json({ id, onPremisesSecurityIdentifier: 'S-1-5-21-100-200-300-1002' })
    })
    await expect(client.permissions('drive', 'one')).rejects.toThrow()
    expect((await client.permissions('drive', 'two')).some(entry => entry.principal.includes('S-1-5-21'))).toBe(true)
    expect(tries).toBe(2)
  })

  it('joins paged user and nested group grants by stable SID across different UPN suffixes', async () => {
    const user = '11111111-1111-1111-1111-111111111111'
    const group = '22222222-2222-2222-2222-222222222222'
    const root = 'https://graph.test/v1.0'
    const userSid = 'S-1-5-21-100-200-300-1001'
    const groupSid = 'S-1-5-21-100-200-300-1003'
    let lookups = 0
    const checkpoint = vi.fn(async () => {})
    const client = new GraphClient({
      tenantId: 'test', clientId: 'test', clientSecret: 'test', baseUrl: root, resolveDirectorySids: true,
    }, async input => {
      const url = String(input)
      if (url.includes('/oauth2/')) return Response.json({ access_token: 'test', expires_in: 3600 })
      if (url.endsWith('permissions')) return Response.json({
        value: [{ roles: ['read'], grantedToV2: { user: { id: user, userPrincipalName: 'a@cloud.example' } } }],
        '@odata.nextLink': root + '/next',
      })
      if (url.endsWith('/next')) return Response.json({
        value: [{ roles: ['write'], grantedToV2: { group: { id: group, displayName: 'Readers' } } }],
      })
      lookups++
      expect(url).toContain('onPremisesSecurityIdentifier')
      if (url.includes('/users/')) return Response.json({ id: user, onPremisesSecurityIdentifier: userSid })
      return Response.json({ id: group, onPremisesSecurityIdentifier: groupSid })
    }, checkpoint)
    const acl = await client.permissions('drive', 'first')
    // Sign-in, two permission pages, then both SID requests.
    expect(checkpoint).toHaveBeenCalledTimes(5)
    expect(await client.permissions('drive', 'second')).toEqual(acl)
    expect(lookups).toBe(2)
    const doc = { id: 'doc', baseId: 'b', sourceType: 'file' as const, title: 't', chunkCount: 1, charCount: 1, createdAt: 1, acl }
    const account = { ...toUser('a@lab.invalid'), directory: { userSid, groupSids: [] } }
    const member = { ...toUser('b@lab.invalid'), directory: { userSid: 'other', groupSids: [groupSid] } }
    expect(sharePointAllows(account, doc)).toBe(true)
    expect(sharePointAllows(member, doc)).toBe(true)
    expect(sharePointAllows({ ...toUser('a@cloud.example', ['Readers']), directory: { userSid: 'other', groupSids: [] } }, doc)).toBe(false)
    expect(sharePointAllows(account, { ...doc, acl: [{ kind: 'user', principal: account.id, permission: 'read' }] })).toBe(false)
  })

  it('maps Graph roles and identity sets, keeping the strongest role', () => {
    const permissions: GraphPermission[] = [
      { roles: ['read'], grantedToV2: { user: { id: 'u-1' } } },
      { roles: ['write'], grantedToV2: { user: { id: 'u-1' } }, grantedToIdentitiesV2: [{ group: { id: 'g-1' } }] },
      { roles: ['owner'], grantedToIdentitiesV2: [{ group: { id: 'g-1' } }] },
      { roles: ['read'] },
    ]
    expect(aclEntriesFromPermissions(permissions).sort((a, b) => a.principal.localeCompare(b.principal))).toEqual([
      { kind: 'group', principal: 'g-1', permission: 'full' },
      { kind: 'user', principal: 'u-1', permission: 'write' },
    ])
  })

  it('keeps user principal names and discards ambiguous group display names', () => {
    const entries = aclEntriesFromPermissions([
      {
        roles: ['read'],
        grantedToV2: { user: { id: '11111111-1111-1111-1111-111111111111', userPrincipalName: 'alice@corp.example' } },
        grantedToIdentitiesV2: [{ group: { id: '22222222-2222-2222-2222-222222222222', displayName: 'KB-Readers' } }],
      },
    ])
    expect(entries.map(entry => `${entry.kind}:${entry.principal}`).sort()).toEqual([
      'group:22222222-2222-2222-2222-222222222222',
      'user:11111111-1111-1111-1111-111111111111',
      'user:alice@corp.example',
    ])
    const acl = [{ kind: 'user' as const, principal: 'alice@corp.example', permission: 'read' as const }]
    const document = { id: 'd', baseId: 'b', title: 'd', sourceType: 'file' as const, charCount: 1, chunkCount: 1, createdAt: 1, acl }
    expect(sharePointAllows(toUser('alice@corp.example'), document)).toBe(true)
  })

  it('matches graph ACL entries by account id or group id and fails closed', () => {
    const document = (patch: Partial<KnowledgeDocument>): KnowledgeDocument => ({
      id: 'd', baseId: 'b', title: 'd', sourceType: 'file', charCount: 1, chunkCount: 1, createdAt: 1, ...patch,
    })
    expect(sharePointAllows(toUser('u-alice'), document({ acl: [{ kind: 'user', principal: 'u-alice', permission: 'read' }] }))).toBe(true)
    expect(sharePointAllows(toUser('u-alice'), document({ acl: [{ kind: 'group', principal: 'u-alice', permission: 'read' }] }))).toBe(false)
    expect(sharePointAllows(toUser('u-carol', ['g-eng']), document({ acl: [{ kind: 'group', principal: 'g-eng', permission: 'write' }] }))).toBe(true)
    expect(sharePointAllows(toUser('u-carol'), document({ acl: [{ kind: 'group', principal: 'g-eng', permission: 'read' }] }))).toBe(false)
    expect(sharePointAllows(toUser('u-carol'), document({ acl: [] }))).toBe(false)
    expect(sharePointAllows(toUser('u-carol'), document({}))).toBe(false)
    expect(sharePointAllows(undefined, document({ acl: [{ kind: 'user', principal: 'u-carol', permission: 'read' }] }))).toBe(false)
  })

  it.each([{}, { id: ' ' }, { id: 12 }])('rejects an invalid Graph identity before binding a drive (%j)', async invalid => {
    const client = new GraphClient({ tenantId: 'test', clientId: 'client', clientSecret: 'fixture' })
    const get = vi.spyOn(client, 'get').mockResolvedValue(invalid)
    const site = 'https://contoso.sharepoint.com/sites/example'
    await expect(client.resolveDrive(site)).rejects.toThrow('invalid site ID')
    expect(get).toHaveBeenCalledTimes(1)
    get.mockResolvedValueOnce({ id: 'site' })
    for (const target of [site, 'alice@contoso.com', 'drive:b!drive']) {
      await expect(client.resolveDrive(target)).rejects.toThrow('invalid drive ID')
    }
    get.mockResolvedValue({ id: 'drive', sharePointIds: { siteId: ' ' } })
    await expect(client.resolveDrive('alice@contoso.com')).rejects.toThrow('invalid site ID')
  })

  it.each(['drive:b!A', 'b!A'])('requires an exact match for explicit drive %s', async target => {
    const client = new GraphClient({ tenantId: 'test', clientId: 'client', clientSecret: 'fixture' })
    const get = vi.spyOn(client, 'get').mockResolvedValueOnce({ id: 'b!B' }).mockResolvedValue({ id: 'b!A' })
    await expect(client.resolveDrive(target)).rejects.toThrow('different drive ID')
    expect(await client.resolveDrive(target)).toMatchObject({ target, driveId: 'b!A' })
    expect(get).toHaveBeenCalledTimes(2)
  })

  it('resolves site, OneDrive UPN, root-site and drive-id targets', async () => {
    const { server } = startFakeGraph()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing fixture address')
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const client = new GraphClient({
      tenantId: 'tenant', clientId: 'client', clientSecret: 'secret',
      baseUrl: `http://127.0.0.1:${address.port}/v1.0`, tokenUrl: `http://127.0.0.1:${address.port}/token`,
    })
    expect(await client.resolveDrive('https://contoso-my.sharepoint.com/personal/alice_j_research_contoso_com')).toMatchObject({
      siteId: 'personal-site', driveId: 'personal-drive', oneDrive: true,
    })
    expect(await client.resolveDrive('alice@contoso.com')).toMatchObject({ driveId: 'drive-alice', oneDrive: true })
    expect(await client.resolveDrive('https://contoso.sharepoint.com')).toMatchObject({ siteId: 'site-root', driveId: 'drive-root' })
    expect(await client.resolveDrive('b!drive')).toMatchObject({ siteId: 'site-drive', driveId: 'b!drive' })
  })

  it('refuses absolute pagination links outside the configured Graph origin', async () => {
    const { server } = startFakeGraph()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing fixture address')
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const client = new GraphClient({
      tenantId: 'tenant', clientId: 'client', clientSecret: 'secret',
      baseUrl: `http://127.0.0.1:${address.port}/v1.0`, tokenUrl: `http://127.0.0.1:${address.port}/token`,
    })
    // The app-only bearer token must never follow a server-supplied link to
    // another origin (token exfiltration via a spoofed nextLink).
    await expect(client.get('https://evil.example/v1.0/drives/x/root/delta')).rejects.toThrow(/configured origin/)
    await expect(client.get(`http://127.0.0.1:${address.port}@evil.example/v1.0/x`)).rejects.toThrow(/configured origin/)
  })

  it('caches app-only tokens between calls', async () => {
    const { server, seen } = startFakeGraph()
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const address = server.address()
    if (address === null || typeof address === 'string') throw new Error('missing fixture address')
    cleanups.push(async () => { await new Promise<void>(resolve => server.close(() => resolve())) })
    const client = new GraphClient({
      tenantId: 'tenant', clientId: 'client', clientSecret: 'secret',
      baseUrl: 'https://graph.microsoft.com/v1.0', tokenUrl: `http://127.0.0.1:${address.port}/token`,
    })
    await client.token()
    await client.token()
    expect(seen.tokenRequests).toBe(1)
  })
})
