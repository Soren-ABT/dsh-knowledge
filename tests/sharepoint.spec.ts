/**
 * SharePoint / OneDrive Microsoft Graph ingestion, ACL mapping, real-world SPO
 * bug fixes (404 deleted principal skip, siteGroup/siteUser/cloud-only Entra
 * group support), and on-demand external original cache tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { sharePointAllows } from '../src/knowledge/acl.js'
import type { SessionUser } from '../src/knowledge/auth/session.js'
import {
  aclEntriesFromPermissions,
  GraphClient,
  oneDriveUpn,
  SHAREPOINT_MAX_FILE_BYTES,
  type GraphPermission,
} from '../src/knowledge/sharepoint.js'
import type { KnowledgeDocument } from '../src/knowledge/types.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

function fakeDomain(): Domain<typeof knowledgeDomainSpec> {
  const tables = { bases: new FakeTable<string, unknown>(), documents: new FakeTable<string, unknown>() }
  let value: unknown = { overrides: {}, groups: [], enabled: true, enabledBaseIds: [] }
  return {
    name: 'knowledge',
    global: { get: () => value, set: async (next: unknown) => { value = next } },
    table: (name: string) => tables[name as keyof typeof tables],
    close: async () => {},
  } as unknown as Domain<typeof knowledgeDomainSpec>
}

function toUser(id: string, groups: string[] = []): SessionUser {
  return { id, name: id, kind: 'ad', groups, permissions: ['read'] }
}

describe('SharePoint GraphClient & ACL mapping', () => {
  it('skips a deleted user (HTTP 404) during SID resolution with a warning instead of aborting sync', async () => {
    const deletedUser = '11111111-1111-1111-1111-111111111111'
    const liveUser = '22222222-2222-2222-2222-222222222222'
    const root = 'https://graph.test/v1.0'
    const warnings: string[] = []
    const client = new GraphClient({
      tenantId: 'test',
      clientId: 'test',
      clientSecret: 'fixture',
      baseUrl: root,
      tokenUrl: 'https://graph.test/oauth2/v2.0/token',
      resolveDirectorySids: true,
      warn: msg => warnings.push(msg),
    }, async input => {
      const url = String(input)
      if (url.includes('/oauth2/')) return Response.json({ access_token: 'fixture', expires_in: 3600 })
      if (url.endsWith('/permissions')) {
        return Response.json({
          value: [
            { roles: ['read'], grantedToV2: { user: { id: deletedUser } } },
            { roles: ['write'], grantedToV2: { user: { id: liveUser } } },
          ],
        })
      }
      if (url.includes(deletedUser)) return new Response(null, { status: 404 })
      if (url.includes(liveUser)) return Response.json({ id: liveUser, onPremisesSecurityIdentifier: 'S-1-5-21-100-200-300-1002' })
      return new Response(null, { status: 404 })
    })

    const acl = await client.permissions('drive', 'item1')
    expect(acl).toEqual([{ kind: 'user', principal: 'sid:S-1-5-21-100-200-300-1002', permission: 'write' }])
    expect(warnings.some(msg => msg.includes(deletedUser) && msg.includes('404'))).toBe(true)
  })

  it('still fails on transient 503 during SID resolution so sync retries later', async () => {
    const id = '11111111-1111-1111-1111-111111111111', root = 'https://graph.test/v1.0'
    let tries = 0
    const client = new GraphClient({
      tenantId: 'test', clientId: 'test', clientSecret: 'fixture', baseUrl: root,
      tokenUrl: 'https://graph.test/oauth2/v2.0/token', resolveDirectorySids: true,
    }, async input => {
      const url = String(input)
      if (url.includes('/oauth2/')) return Response.json({ access_token: 'fixture', expires_in: 3600 })
      if (url.endsWith('/permissions')) return Response.json({ value: [{ roles: ['read'], grantedToV2: { user: { id } } }] })
      return ++tries === 1 ? new Response(null, { status: 503 }) : Response.json({ id, onPremisesSecurityIdentifier: 'S-1-5-21-100-200-300-1002' })
    })
    await expect(client.permissions('drive', 'one')).rejects.toThrow()
    expect((await client.permissions('drive', 'two')).some(entry => entry.principal.includes('S-1-5-21'))).toBe(true)
    expect(tries).toBe(2)
  })

  it('recognizes siteGroup, siteUser, and cloud-only Entra group IDs instead of dropping them to empty ACLs', async () => {
    const cloudGroupId = '33333333-3333-3333-3333-333333333333'
    const permissions: GraphPermission[] = [
      { roles: ['read'], grantedToV2: { siteGroup: { id: '5', loginName: 'Project Members' } } },
      { roles: ['write'], grantedToV2: { siteUser: { id: '12', email: 'dana@contoso.com', loginName: 'i:0#.f|membership|dana@contoso.com' } } },
      { roles: ['read'], grantedToV2: { siteUser: { id: '99', displayName: 'Local Site User' } } },
      { roles: ['read'], grantedToV2: { siteGroup: { id: '7', loginName: `c:0t.c|tenant|${cloudGroupId}` } } },
    ]
    const entries = aclEntriesFromPermissions(permissions)
    expect(entries).toEqual(expect.arrayContaining([
      { kind: 'group', principal: 'sitegroup:5', permission: 'read' },
      { kind: 'user', principal: 'dana@contoso.com', permission: 'write' },
      { kind: 'user', principal: 'siteuser:99', permission: 'read' },
      { kind: 'group', principal: cloudGroupId, permission: 'read' },
    ]))

    // When resolveDirectorySids is true, a cloud-only Entra group (null onPremisesSecurityIdentifier)
    // and siteGroup/siteUser principals are preserved rather than silently dropped to [].
    const root = 'https://graph.test/v1.0'
    const client = new GraphClient({
      tenantId: 'test', clientId: 'test', clientSecret: 'fixture', baseUrl: root,
      tokenUrl: 'https://graph.test/oauth2/v2.0/token', resolveDirectorySids: true,
    }, async input => {
      const url = String(input)
      if (url.includes('/oauth2/')) return Response.json({ access_token: 'fixture', expires_in: 3600 })
      if (url.endsWith('/permissions')) {
        return Response.json({
          value: [
            { roles: ['read'], grantedToV2: { group: { id: cloudGroupId, displayName: 'Cloud Only Team' } } },
            { roles: ['read'], grantedToV2: { siteGroup: { id: '5', loginName: 'Project Members' } } },
          ],
        })
      }
      if (url.includes(`/groups/${cloudGroupId}`)) {
        return Response.json({ id: cloudGroupId, onPremisesSecurityIdentifier: null })
      }
      return new Response(null, { status: 404 })
    })
    const resolved = await client.permissions('drive', 'cloud-item')
    expect(resolved).toEqual(expect.arrayContaining([
      { kind: 'group', principal: `entra:${cloudGroupId}`, permission: 'read' },
      { kind: 'group', principal: 'sitegroup:5', permission: 'read' },
    ]))
  })

  it('preserves AD SID claims extracted from SharePoint siteGroup and siteUser in resolveDirectorySids mode', async () => {
    const groupSid = 'S-1-5-21-100-200-300-513'
    const userSid = 'S-1-5-21-100-200-300-1001'
    const client = new GraphClient({
      tenantId: 'test',
      clientId: 'test',
      clientSecret: 'fixture',
      baseUrl: 'https://graph.test/v1.0',
      tokenUrl: 'https://graph.test/oauth2/v2.0/token',
      resolveDirectorySids: true,
    }, async input => {
      const url = String(input)
      if (url.includes('/oauth2/')) return Response.json({ access_token: 'fixture', expires_in: 3600 })
      if (url.endsWith('/permissions')) {
        return Response.json({
          value: [
            { roles: ['read'], grantedToV2: { siteGroup: { id: '8', loginName: `c:0+.w|${groupSid.toLowerCase()}` } } },
            { roles: ['write'], grantedToV2: { siteUser: { id: '9', loginName: `i:0#.w|${userSid.toLowerCase()}` } } },
          ],
        })
      }
      return new Response(null, { status: 404 })
    })
    const acl = await client.permissions('drive', 'sid-claim-item')
    expect(acl).toEqual([
      { kind: 'group', principal: `sid:${groupSid}`, permission: 'read' },
      { kind: 'user', principal: `sid:${userSid}`, permission: 'write' },
    ])
  })

  it('joins paged user and nested group grants by stable SID across different UPN suffixes', async () => {
    const user = '11111111-1111-1111-1111-111111111111'
    const group = '22222222-2222-2222-2222-222222222222'
    const root = 'https://graph.test/v1.0'
    const userSid = 'S-1-5-21-100-200-300-1001'
    const groupSid = 'S-1-5-21-100-200-300-1003'
    let lookups = 0
    const client = new GraphClient({
      tenantId: 'test', clientId: 'test', clientSecret: 'test', baseUrl: root,
      tokenUrl: 'https://graph.test/oauth2/v2.0/token', resolveDirectorySids: true,
    }, async input => {
      const url = String(input)
      if (url.includes('/oauth2/')) return Response.json({ access_token: 'test', expires_in: 3600 })
      if (url.endsWith('permissions')) {
        return Response.json({
          value: [{ roles: ['read'], grantedToV2: { user: { id: user, userPrincipalName: 'a@cloud.example' } } }],
          '@odata.nextLink': root + '/next',
        })
      }
      if (url.endsWith('/next')) {
        return Response.json({ value: [{ roles: ['write'], grantedToV2: { group: { id: group, displayName: 'Readers' } } }] })
      }
      lookups++
      if (url.includes('/users/')) return Response.json({ id: user, onPremisesSecurityIdentifier: userSid })
      return Response.json({ id: group, onPremisesSecurityIdentifier: groupSid })
    })
    const acl = await client.permissions('drive', 'first')
    expect(await client.permissions('drive', 'second')).toEqual(acl)
    expect(lookups).toBe(2)
    const doc: KnowledgeDocument = { id: 'doc', baseId: 'b', sourceType: 'file', title: 't', chunkCount: 1, charCount: 1, createdAt: 1, acl }
    const account = { ...toUser('a@lab.invalid'), directory: { userSid, groupSids: [] } }
    const member = { ...toUser('b@lab.invalid'), directory: { userSid: 'other', groupSids: [groupSid] } }
    expect(sharePointAllows(account, doc)).toBe(true)
    expect(sharePointAllows(member, doc)).toBe(true)
    expect(sharePointAllows({ ...toUser('a@cloud.example', ['Readers']), directory: { userSid: 'other', groupSids: [] } }, doc)).toBe(false)
  })

  it('rejects downloads exceeding the 50 MB limit and cross-cloud token URLs', async () => {
    const client = new GraphClient(
      { tenantId: 't', clientId: 'c', clientSecret: 's', baseUrl: 'https://graph.microsoft.us/v1.0', tokenUrl: 'https://login.microsoftonline.com/t/oauth2/v2.0/token' },
      async () => Response.json({ access_token: 'x', expires_in: 3600 }),
    )
    await expect(client.token()).rejects.toThrow(/different Microsoft Graph cloud/)
    expect(oneDriveUpn('alice@contoso.com')).toBe('alice@contoso.com')
    expect(oneDriveUpn('https://contoso-my.sharepoint.com/personal/alice')).toBeUndefined()

    const bigClient = new GraphClient(
      { tenantId: 't', clientId: 'c', clientSecret: 's', baseUrl: 'https://graph.test/v1.0', tokenUrl: 'https://graph.test/oauth2/v2.0/token' },
      async input => {
        if (String(input).includes('/oauth2/')) return Response.json({ access_token: 'x', expires_in: 3600 })
        return new Response(null, { status: 200, headers: { 'content-length': String(SHAREPOINT_MAX_FILE_BYTES + 1) } })
      },
    )
    await expect(bigClient.downloadItem('drive', 'item')).rejects.toThrow(/exceeds the 50 MB limit/)
  })
})

describe('SharePoint end-to-end sync & external originals', () => {
  it('resolves a site, syncs delta pages, persists ACLs, and serves external originals through OriginalCache', async () => {
    let downloadHits = 0
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://local')
      const pathname = decodeURIComponent(url.pathname)
      const origin = `http://${req.headers.host}`
      const json = (body: unknown) => {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (pathname === '/token') return json({ access_token: 'tok', expires_in: 3600 })
      if (pathname.startsWith('/sites/contoso.sharepoint.com:/sites/HR:')) return json({ id: 'site-hr' })
      if (pathname === '/sites/site-hr/drive') return json({ id: 'drive-hr', driveType: 'documentLibrary' })
      if (pathname === '/drives/drive-hr/root/delta') {
        if (url.searchParams.get('token') === 'v1') {
          return json({ value: [], '@odata.deltaLink': `${origin}/drives/drive-hr/root/delta?token=v1` })
        }
        return json({
          value: [
            { id: 'item1', name: 'policy.md', eTag: '"e1"', size: 42, file: { mimeType: 'text/markdown' }, parentReference: { path: '/drive/root:/HR' } },
          ],
          '@odata.deltaLink': `${origin}/drives/drive-hr/root/delta?token=v1`,
        })
      }
      if (pathname === '/drives/drive-hr/items/item1') {
        return json({ id: 'item1', name: 'policy.md', eTag: '"e1"', size: 42, file: { mimeType: 'text/markdown' }, parentReference: { path: '/drive/root:/HR' } })
      }
      if (pathname === '/drives/drive-hr/items/item1/content') {
        downloadHits++
        res.writeHead(200, { 'content-type': 'text/markdown' })
        res.end('# Policy\n\nTravel is reimbursed in 14 days.')
        return
      }
      if (pathname === '/drives/drive-hr/items/item1/permissions') {
        return json({ value: [{ roles: ['read'], grantedToV2: { user: { id: 'alice', userPrincipalName: 'alice@contoso.com' } } }] })
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing server address')
    const graphOrigin = `http://127.0.0.1:${addr.port}`
    cleanups.push(() => new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() }))

    const root = await mkdtemp(join(tmpdir(), 'kb-spo-e2e-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    const ctx = new Context()
    ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => fakeDomain() })
    const fiber = await ctx.plugin(KnowledgeService, {
      ...Config({} as Config),
      embeddingProvider: 'none',
      embeddingModel: '',
      chunkStorePath: join(root, 'chunks.sqlite'),
      sharepointTenantId: 'tenant-1',
      sharepointClientId: 'client-1',
      sharepointClientSecret: 'secret-1',
      sharepointBaseUrl: graphOrigin,
      sharepointTokenUrl: `${graphOrigin}/token`,
      externalOriginals: true,
    })
    cleanups.push(() => fiber.dispose())
    const service = ctx.get('knowledge') as KnowledgeService
    await service.whenReady()

    const base = await service.createBase({ name: 'HR SharePoint', sharepoint: { target: 'https://contoso.sharepoint.com/sites/HR' } })
    expect(base.config?.sharepoint?.driveId).toBe('drive-hr')
    const first = await service.syncSharePointBase(base.id)
    expect(first.created).toBe(1)
    expect(first.deltaCommitted).toBe(true)

    const docs = service.listDocuments(base.id)
    expect(docs).toHaveLength(1)
    // On-demand external original is fetched once and served from OriginalCache on the second read,
    // including over HTTP GET /documents/:id/raw in default authMode='none'!
    const beforeCache = downloadHits
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('Expected prefix route')
    const httpServer = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => httpServer.listen(0, '127.0.0.1', resolve))
    const httpAddr = httpServer.address()
    if (!httpAddr || typeof httpAddr === 'string') throw new Error('Missing HTTP server address')
    cleanups.push(() => new Promise<void>(resolve => { httpServer.close(() => resolve()); httpServer.closeAllConnections() }))
    const httpRaw1 = await fetch(`http://127.0.0.1:${httpAddr.port}/knowledge/documents/${docs[0]!.id}/raw`)
    expect(httpRaw1.status).toBe(200)
    expect(await httpRaw1.text()).toContain('Travel is reimbursed')
    const httpRaw2 = await fetch(`http://127.0.0.1:${httpAddr.port}/knowledge/documents/${docs[0]!.id}/raw`)
    expect(httpRaw2.status).toBe(200)
    expect(await httpRaw2.text()).toContain('Travel is reimbursed')
    expect(downloadHits).toBe(beforeCache + 1)

    // Incremental delta sync sees no changes.
    const second = await service.syncSharePointBase(base.id)
    expect(second.status).toBe('unchanged')

    // Audit #8A-1 & #8A-2: restoreBase preserves SharePoint ACL/externalOriginal metadata while stripping
    // transient reconciliation/continuation cursors, supports retryable externalOriginal parse failures
    // without rawFilePath, and sourceTextOf re-parses externalOriginal bytes on reindex without writing store.raw.
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const currentBase = store.getBase(base.id)!
    await store.putBase({
      ...currentBase,
      config: {
        ...currentBase.config,
        sharepoint: {
          ...currentBase.config!.sharepoint!,
          reconciliation: 'epoch-transient',
          continuation: { path: '', offset: 1, cycle: { anchor: 'a', distance: 0, span: 1 }, retry: false, directorySids: false },
        },
      },
    })
    const syncedDoc = store.getDocument(docs[0]!.id)!
    const retryableId = crypto.randomUUID()
    await store.putDocument({
      id: retryableId,
      baseId: base.id,
      title: 'retryable.md',
      sourceType: 'file',
      fileName: 'retryable.md',
      mimeType: 'text/markdown',
      externalOriginal: true,
      sourceHash: syncedDoc.sourceHash,
      fileSize: syncedDoc.fileSize,
      acl: syncedDoc.acl,
      sharePointDriveId: 'drive-hr',
      sharePointItemId: 'item1',
      sharePointPath: '/HR/retryable.md',
      sharePointETag: '"e1"',
      sharePointWithheld: true,
      charCount: 0,
      chunkCount: 0,
      createdAt: Date.now(),
      incomplete: false,
      errorCode: 'parse_failed',
      embeddingError: 'transient parser failure',
    })

    // Audit #9A-1: restoring a non-empty SharePoint base while reconciliation is active is rejected with ConflictError.
    await expect(service.restoreBase(base.id, 'Should Fail Reconciling')).rejects.toThrow(/reconciliation is still in progress/i)

    // Clear reconciliation while keeping continuation so restoreBase can succeed and strip transient cursors.
    await store.putBase({
      ...store.getBase(base.id)!,
      config: {
        ...store.getBase(base.id)!.config,
        sharepoint: {
          ...store.getBase(base.id)!.config!.sharepoint!,
          reconciliation: undefined,
        },
      },
    })

    const restoredBase = await service.restoreBase(base.id, 'HR SharePoint Restored', { searchMode: 'lexical' })
    expect(restoredBase.config?.sharepoint?.driveId).toBe('drive-hr')
    expect(restoredBase.config?.sharepoint?.reconciliation).toBeUndefined()
    expect(restoredBase.config?.sharepoint?.continuation).toBeUndefined()

    const restoredDocs = store.listDocuments(restoredBase.id)
    expect(restoredDocs).toHaveLength(2)
    const restoredPolicy = restoredDocs.find(d => d.title === syncedDoc.title)!
    expect(restoredPolicy).toBeDefined()
    expect(restoredPolicy.externalOriginal).toBe(true)
    expect(restoredPolicy.rawFilePath).toBeUndefined()
    expect(restoredPolicy.acl).toEqual(syncedDoc.acl)
    expect(restoredPolicy.sharePointDriveId).toBe('drive-hr')
    expect(restoredPolicy.sharePointItemId).toBe('item1')
    expect(restoredPolicy.sharePointETag).toBe('"e1"')
    expect(restoredPolicy.sourceHash).toBe(syncedDoc.sourceHash)
    expect(restoredPolicy.fileSize).toBe(syncedDoc.fileSize)

    const restoredRetryable = restoredDocs.find(d => d.title === 'retryable.md')!
    expect(restoredRetryable.externalOriginal).toBe(true)
    expect(restoredRetryable.rawFilePath).toBeUndefined()
    expect(restoredRetryable.acl).toEqual(syncedDoc.acl)
    expect(restoredRetryable.sharePointItemId).toBe('item1')
    expect(restoredRetryable.sharePointWithheld).toBe(true)
    expect(restoredRetryable.errorCode).toBe('parse_failed')

    // Reindexing the retryable externalOriginal doc reloads hash-verified bytes from Graph/OriginalCache without writing to store.raw.
    const reindexed = await service.reindexDocument(restoredRetryable.id)
    expect(reindexed.rawFilePath).toBeUndefined()
    expect(reindexed.externalOriginal).toBe(true)
    expect(reindexed.errorCode).toBeUndefined()
    expect(reindexed.rawText).toContain('Travel is reimbursed in 14 days.')
    expect(reindexed.chunkCount).toBeGreaterThan(0)

    // Audit #9A-1: multi-pass reconciliation purges stale docs once deltaCommitted becomes true; if deleteDocument fails,
    // stale doc is withheld and reconciliation epoch is preserved instead of cleared.
    const staleId = crypto.randomUUID()
    await store.putDocument({
      id: staleId,
      baseId: base.id,
      title: 'deleted-remotely.md',
      sourceType: 'file',
      fileName: 'deleted-remotely.md',
      externalOriginal: true,
      sharePointDriveId: 'drive-hr',
      sharePointItemId: 'item-stale',
      sharePointReconciliation: 'old-epoch',
      charCount: 10,
      chunkCount: 0,
      createdAt: Date.now(),
    })
    await store.putBase({
      ...store.getBase(base.id)!,
      config: {
        ...store.getBase(base.id)!.config,
        sharepoint: {
          ...store.getBase(base.id)!.config!.sharepoint!,
          deltaToken: undefined,
          deltaLink: undefined,
          reconciliation: 'epoch-multipass',
          continuation: undefined,
        },
      },
    })
    const deleteSpy = vi.spyOn(service, 'deleteDocument').mockRejectedValue(new Error('disk locked'))
    await expect(service.syncSharePointBase(base.id)).rejects.toThrow('disk locked')
    expect(store.getDocument(staleId)?.sharePointWithheld).toBe(true)
    expect(store.getBase(base.id)?.config?.sharepoint?.reconciliation).toBe('epoch-multipass')
    deleteSpy.mockRestore()

    // Second pass succeeds, purges staleId, and clears reconciliation.
    const reconciled = await service.syncSharePointBase(base.id)
    expect(reconciled.deltaCommitted).toBe(true)
    expect(store.getDocument(staleId)).toBeUndefined()
    expect(store.getBase(base.id)?.config?.sharepoint?.reconciliation).toBeUndefined()

    // Audit #9A-2: recoverInterruptedImports preserves incomplete externalOriginal docs without rawText/rawFilePath,
    // and checkEmbeddingModelChange allows enabling embeddings when docs have externalOriginal: true or sourcePath.
    const incExtId = crypto.randomUUID()
    await store.putDocument({
      id: incExtId,
      baseId: restoredBase.id,
      title: 'interrupted-ext.md',
      sourceType: 'file',
      fileName: 'interrupted-ext.md',
      externalOriginal: true,
      sharePointDriveId: 'drive-hr',
      sharePointItemId: 'item1',
      charCount: 0,
      chunkCount: 0,
      createdAt: Date.now() - 10_000,
      incomplete: true,
    })
    const rec = await store.recoverInterruptedImports(Date.now())
    expect(rec.resume).toContain(incExtId)
    expect(store.getDocument(incExtId)).toBeDefined()
    await store.deleteDocument(incExtId)
    const extOnlyId = crypto.randomUUID()
    await store.putDocument({
      id: extOnlyId,
      baseId: restoredBase.id,
      title: 'ext-only.md',
      sourceType: 'file',
      fileName: 'ext-only.md',
      externalOriginal: true,
      charCount: 10,
      chunkCount: 0,
      createdAt: Date.now(),
    })
    const checkFn = (service as unknown as {
      checkEmbeddingModelChange: (b: import('../src/knowledge/types.js').KnowledgeBase, before: import('../src/knowledge/types.js').KnowledgeConfig, after: import('../src/knowledge/types.js').KnowledgeConfig) => boolean
    }).checkEmbeddingModelChange.bind(service)
    const cfg = service.getConfig()
    expect(checkFn(
      store.getBase(restoredBase.id)!,
      { ...cfg, embeddingProvider: 'none', embeddingModel: '' },
      { ...cfg, embeddingProvider: 'openai', embeddingModel: 'text-embedding-3-small' },
    )).toBe(true)
  })
})
