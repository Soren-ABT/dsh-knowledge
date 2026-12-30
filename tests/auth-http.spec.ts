/**
 * HTTP authentication, secret masking, session revocation on re-login, and
 * per-user ACL integration tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { promptReaderCookie, verifyChatReader } from '../src/knowledge/auth/chat-reader.js'
import { ollamaBase } from '../src/knowledge/ollama.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  while (cleanups.length > 0) await cleanups.pop()!()
})

interface Envelope<T> { ok: boolean; value?: T; error?: { code: string; message: string } }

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

async function startFixture(configPatch: Partial<Config>) {
  const root = await mkdtemp(join(tmpdir(), 'kb-auth-http-'))
  cleanups.push(() => rm(root, { recursive: true, force: true }))
  const ctx = new Context()
  ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, {
    ...Config({} as Config),
    embeddingProvider: 'none',
    embeddingModel: '',
    chunkStorePath: join(root, 'chunks.sqlite'),
    ...configPatch,
  })
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  const route = knowledgeRoute(service)
  if (route.kind !== 'prefix') throw new Error('Expected prefix route')
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing server address')
  const baseUrl = `http://127.0.0.1:${address.port}/knowledge`
  cleanups.push(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    await fiber.dispose()
  })
  const call = async <T = unknown>(
    method: string,
    path: string,
    options: { body?: unknown; cookie?: string; headers?: Record<string, string> } = {},
  ) => {
    const response = await fetch(baseUrl + path, {
      method,
      headers: {
        ...(options.body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(options.cookie ? { cookie: options.cookie } : {}),
        ...options.headers,
      },
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    })
    const text = await response.text()
    let data: Envelope<T> | undefined
    try { data = JSON.parse(text) as Envelope<T> } catch { /* raw download */ }
    return { status: response.status, headers: response.headers, data, text }
  }
  return { root, service, baseUrl, call }
}

function extractCookie(headers: Headers, name = 'dsh_kb_session'): string {
  const match = headers.getSetCookie().find(header => header.startsWith(`${name}=`))
  return match?.split(';')[0] ?? ''
}

describe('HTTP authentication, secret masking, and session lifecycle', () => {
  it('leaves authMode=none open by default while still masking sharepointClientSecret and keeping OneDrive disabled', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_ONEDRIVE_CLIENT_ID', '76c41c00-13ef-4f29-841b-8a522758b41c')
    vi.stubEnv('DSH_KNOWLEDGE_ONEDRIVE_ORIGIN', 'http://127.0.0.1:4173')
    const { call } = await startFixture({
      sharepointTenantId: 'tenant-1',
      sharepointClientId: 'client-1',
      sharepointClientSecret: 'top-secret-spo',
    })
    const status = await call<{ mode: string; signedIn: boolean }>('GET', '/auth/status')
    expect(status.status).toBe(200)
    expect(status.data?.value?.mode).toBe('none')
    expect(status.data?.value?.signedIn).toBe(true)

    const cfg = await call<Record<string, unknown>>('GET', '/config')
    expect(cfg.status).toBe(200)
    expect(cfg.data?.value?.sharepointClientSecret).toBe('')
    expect(cfg.data?.value?.hasSharepointClientSecret).toBe(true)
    expect(cfg.text).not.toContain('top-secret-spo')

    const odStatus = await call<{ enabled: boolean; phase: string }>('GET', '/onedrive/status')
    expect(odStatus.status).toBe(200)
    expect(odStatus.data?.value).toEqual({ enabled: false, phase: 'idle' })
    expect((await call('POST', '/onedrive/start', { body: {} })).status).toBe(403)
  })

  it('bootstraps local admin, masks all API keys on GET /config, and preserves saved secrets on PUT', async () => {
    const { service, call } = await startFixture({
      authMode: 'local',
      embeddingApiKey: 'sk-embed-secret',
      rerankApiKey: 'sk-rerank-secret',
      mineruApiKey: 'sk-mineru-secret',
      sharepointClientSecret: 'spo-secret-123',
    })
    expect((await call('GET', '/bases')).status).toBe(401)
    const setupToken = service.auth.bootstrapToken()
    expect(setupToken).toBeTruthy()
    const created = await call('POST', '/auth/password', {
      body: { password: 'correct horse battery staple', setupToken },
    })
    expect(created.status).toBe(200)
    const cookie = extractCookie(created.headers)
    expect(cookie).toContain('dsh_kb_session=')

    // Audit Fix #2: GET /knowledge/config masks all API keys and returns boolean flags.
    const cfg = await call<Record<string, unknown>>('GET', '/config', { cookie })
    expect(cfg.status).toBe(200)
    expect(cfg.data?.value?.embeddingApiKey).toBe('')
    expect(cfg.data?.value?.hasEmbeddingApiKey).toBe(true)
    expect(cfg.data?.value?.rerankApiKey).toBe('')
    expect(cfg.data?.value?.hasRerankApiKey).toBe(true)
    expect(cfg.data?.value?.mineruApiKey).toBe('')
    expect(cfg.data?.value?.hasMineruApiKey).toBe(true)
    expect(cfg.data?.value?.sharepointClientSecret).toBe('')
    expect(cfg.data?.value?.hasSharepointClientSecret).toBe(true)
    expect(cfg.text).not.toContain('sk-embed-secret')
    expect(cfg.text).not.toContain('spo-secret-123')

    // PUT /knowledge/config with omitted secrets or sentinel preserves stored secrets.
    const saved = await call<Record<string, unknown>>('PUT', '/config', {
      cookie,
      body: { topK: 8, embeddingApiKey: '********', sharepointClientSecret: '********' },
    })
    expect(saved.status).toBe(200)
    expect(saved.data?.value?.topK).toBe(8)
    expect(saved.data?.value?.hasEmbeddingApiKey).toBe(true)
    expect(saved.data?.value?.hasSharepointClientSecret).toBe(true)
    expect(service.getConfig().embeddingApiKey).toBe('sk-embed-secret')
    expect(service.getConfig().sharepointClientSecret).toBe('spo-secret-123')

    // Explicit logout invalidates cookie.
    const out = await call('POST', '/auth/logout', { cookie })
    expect(out.status).toBe(200)
    expect((await call('GET', '/bases', { cookie })).status).toBe(401)
  })

  it('revokes the prior session cookie and disposes its Kerberos ticket on re-login / account switch', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-relogin-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        alice: { password: 'alice-password', groups: ['KB-Readers'], paths: ['Engineering/**'] },
        bob: { password: 'bob-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      },
    }))
    await writeFile(policyFile, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Admins'],
      sync: ['KB-Admins'],
      models: ['KB-Admins'],
      policy: ['KB-Admins'],
    }))
    const { service, call } = await startFixture({
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile: usersFile,
      adGroupPolicyFile: policyFile,
    })
    const disposeSpy = vi.spyOn(service.auth.backend!, 'dispose')

    const first = await call('POST', '/auth/login', { body: { username: 'alice', password: 'alice-password' } })
    expect(first.status).toBe(200)
    const aliceCookie = extractCookie(first.headers)
    expect((await call('GET', '/bases', { cookie: aliceCookie })).status).toBe(200)

    // Audit Fix #3a: Re-login as bob while sending alice's existing cookie revokes alice's session.
    const switched = await call('POST', '/auth/login', {
      cookie: aliceCookie,
      body: { username: 'bob', password: 'bob-password' },
    })
    expect(switched.status).toBe(200)
    const bobCookie = extractCookie(switched.headers)
    expect(bobCookie).not.toBe(aliceCookie)
    expect(disposeSpy).toHaveBeenCalledWith('mock:alice')
    expect((await call('GET', '/bases', { cookie: aliceCookie })).status).toBe(401)
    expect((await call('GET', '/bases', { cookie: bobCookie })).status).toBe(200)
  })

  it('enforces per-user AD ACLs on bases, documents, raw downloads, and search without sending denied hits to remote reranker', async () => {
    vi.stubEnv('DSH_KNOWLEDGE_CHAT_READERS', '1')
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-acl-http-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        alice: { password: 'alice-password', groups: ['KB-Readers'], paths: ['Engineering', 'Engineering/allowed.md'] },
        syncer: { password: 'syncer-password', groups: ['KB-Readers', 'KB-Syncers'], paths: ['Engineering', 'Engineering/allowed.md'] },
        bob: { password: 'bob-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      },
    }))
    await writeFile(policyFile, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Admins'],
      sync: ['KB-Admins', 'KB-Syncers'],
      models: ['KB-Admins'],
      policy: ['KB-Admins'],
    }))
    const { service, call } = await startFixture({
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile: usersFile,
      adGroupPolicyFile: policyFile,
    })

    const eng = await service.createBase({
      name: 'Engineering',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } },
    })
    const hr = await service.createBase({
      name: 'HR',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'HR', localRoot: '/srv/hr', verifyFiles: 'open' } },
    })
    const shared = await service.createBase({
      name: 'Shared',
      config: { shared: true, smb: { server: 'dc1.corp', share: 'Data', prefix: 'Shared', localRoot: '/srv/shared' } },
    })

    // Seed documents directly in the store with SMB source paths.
    const allowedDoc = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'quantum flux public policy alpha' })
    const deniedDoc = await service.addTextDocument({ baseId: eng.id, title: 'secret.md', content: 'quantum flux classified budget beta' })
    const sharedDoc = await service.addTextDocument({ baseId: shared.id, title: 'handbook.md', content: 'quantum flux company handbook gamma' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const hash = createHash('sha256').update('x').digest('hex')
    await store.putDocument({ ...store.getDocument(allowedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/allowed.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(deniedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/secret.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(sharedDoc.id)!, sourceType: 'file', sourcePath: '/srv/shared/handbook.md', sourceHash: hash })

    const aliceLogin = await call('POST', '/auth/login', { body: { username: 'alice', password: 'alice-password' } })
    const aliceCookie = extractCookie(aliceLogin.headers)
    const chatCookie = aliceLogin.headers.getSetCookie().find(h => h.startsWith('dsh_kb_chat_reader='))
    expect(chatCookie).toBeTruthy()
    const chatToken = promptReaderCookie(chatCookie?.split(';')[0])
    expect(chatToken).toBeTruthy()
    expect(verifyChatReader(service.auth, chatToken!)?.user.id).toBe('alice')

    // Alice lacks settings and sync permissions (including job cancel/status routes).
    expect((await call('GET', '/config', { cookie: aliceCookie })).status).toBe(403)
    expect((await call('POST', '/bases', { cookie: aliceCookie, body: { name: 'Nope' } })).status).toBe(403)
    expect((await call('POST', '/import-directory/job-1/cancel', { cookie: aliceCookie, body: {} })).status).toBe(403)
    expect((await call('POST', '/reindex/job-1/cancel', { cookie: aliceCookie, body: {} })).status).toBe(403)
    expect((await call('GET', '/indexing-status', { cookie: aliceCookie })).status).toBe(403)

    // Sync user without access to deniedDoc or HR base gets 404 on mutating document/base routes.
    const syncLogin = await call('POST', '/auth/login', { body: { username: 'syncer', password: 'syncer-password' } })
    const syncCookie = extractCookie(syncLogin.headers)
    const patchDenied = await call('PATCH', `/documents/${deniedDoc.id}`, { cookie: syncCookie, body: { title: 'pwned.md' } })
    expect(patchDenied.status).toBe(404)
    expect(patchDenied.text).not.toContain('classified budget')
    expect((await call('DELETE', `/documents/${deniedDoc.id}`, { cookie: syncCookie })).status).toBe(404)
    expect((await call('POST', `/documents/${deniedDoc.id}/reindex`, { cookie: syncCookie, body: {} })).status).toBe(404)
    expect((await call('DELETE', '/documents', { cookie: syncCookie, body: { ids: [allowedDoc.id, deniedDoc.id] } })).status).toBe(404)
    expect((await call('POST', '/documents/reindex', { cookie: syncCookie, body: { ids: [allowedDoc.id, deniedDoc.id] } })).status).toBe(404)
    expect(store.getDocument(deniedDoc.id)?.title).toBe('secret.md')
    expect(store.getDocument(allowedDoc.id)).toBeDefined()
    expect((await call('POST', `/bases/${hr.id}/documents`, { cookie: syncCookie, body: { title: 'x', content: 'y' } })).status).toBe(404)
    expect((await call('POST', `/bases/${hr.id}/reindex`, { cookie: syncCookie, body: {} })).status).toBe(404)

    // Alice sees Engineering & Shared, NOT HR.
    const bases = await call<Array<{ id: string }>>('GET', '/bases', { cookie: aliceCookie })
    expect(bases.status).toBe(200)
    expect(bases.data?.value?.map(b => b.id).sort()).toEqual([eng.id, shared.id].sort())

    // Alice sees allowedDoc, NOT deniedDoc, across listing, document-page, chunks, evidence, and base stats.
    const docs = await call<Array<{ id: string }>>('GET', `/bases/${eng.id}/documents`, { cookie: aliceCookie })
    expect(docs.status).toBe(200)
    expect(docs.data?.value?.map(d => d.id)).toEqual([allowedDoc.id])
    const page = await call<{ documents: Array<{ id: string }> }>('GET', `/bases/${eng.id}/document-page`, { cookie: aliceCookie })
    expect(page.status).toBe(200)
    expect(page.data?.value?.documents.map(d => d.id)).toEqual([allowedDoc.id])
    expect((await call('GET', `/bases/${hr.id}/stats`, { cookie: aliceCookie })).status).toBe(404)
    expect((await call('GET', `/documents/${deniedDoc.id}`, { cookie: aliceCookie })).status).toBe(404)
    expect((await call('GET', `/documents/${deniedDoc.id}/chunks`, { cookie: aliceCookie })).status).toBe(404)
    expect((await call('GET', `/documents/${deniedDoc.id}/evidence`, { cookie: aliceCookie })).status).toBe(404)

    // Search filters out deniedDoc before ranking/reranking and reports ACL diagnostics.
    const search = await call<{ hits: Array<{ docId: string }>; acl?: { mode: string; hidden: number } }>('POST', '/search', {
      cookie: aliceCookie,
      body: { query: 'quantum flux' },
    })
    expect(search.status).toBe(200)
    const hitDocs = search.data?.value?.hits.map(h => h.docId) ?? []
    expect(hitDocs).toContain(allowedDoc.id)
    expect(hitDocs).toContain(sharedDoc.id)
    expect(hitDocs).not.toContain(deniedDoc.id)
    expect(search.data?.value?.acl?.mode).toBe('ad')
    expect(search.data?.value?.acl?.hidden).toBe(1)

    // Admin (bob) can disable alice and inspect auth events; disabling revokes alice's session immediately.
    const bobLogin = await call('POST', '/auth/login', { body: { username: 'bob', password: 'bob-password' } })
    const bobCookie = extractCookie(bobLogin.headers)
    const disabled = await call('PUT', '/admin/users/alice', { cookie: bobCookie, body: { disabled: true } })
    expect(disabled.status).toBe(200)
    expect((await call('GET', '/bases', { cookie: aliceCookie })).status).toBe(401)
    const events = await call<Array<{ userId: string; ok: boolean }>>('GET', '/admin/auth-events?limit=10', { cookie: bobCookie })
    expect(events.status).toBe(200)
    expect(events.data?.value?.some(e => e.userId === 'alice' && e.ok)).toBe(true)
    expect(hr.id).toBeTruthy()
  })

  it('filters /indexing-status, gates import/reindex job routes by base ACL, and redacts SharePoint status for non-admins', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-audit1-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        alice: { password: 'alice-password', groups: ['KB-Readers'], paths: ['Engineering', 'Engineering/allowed.md'] },
        syncer: { password: 'syncer-password', groups: ['KB-Readers', 'KB-Syncers'], paths: ['Engineering', 'Engineering/allowed.md'] },
        bob: { password: 'bob-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      },
    }))
    await writeFile(policyFile, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Admins'],
      sync: ['KB-Admins', 'KB-Syncers'],
      models: ['KB-Admins'],
      policy: ['KB-Admins'],
    }))
    const { service, call } = await startFixture({
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile: usersFile,
      adGroupPolicyFile: policyFile,
    })

    const eng = await service.createBase({
      name: 'Engineering',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } },
    })
    const hr = await service.createBase({
      name: 'HR',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'HR', localRoot: '/srv/hr', verifyFiles: 'open' } },
    })
    const spo = await service.createBase({
      name: 'SharePointDocs',
      config: {
        sharepoint: {
          target: 'https://contoso.sharepoint.com/sites/eng',
          siteId: 'site-1',
          driveId: 'drive-1',
          deltaToken: 'secret-delta-token-xyz',
          deltaLink: 'https://graph.microsoft.com/v1.0/drives/drive-1/root/delta?token=secret-link',
          reconciliation: 'epoch-secret-42',
          continuation: {
            path: '/sites/eng/secret-skip-folder',
            offset: 2,
            cycle: { anchor: 'anchor-1', distance: 1, span: 4 },
            retry: false,
            directorySids: true,
          },
        },
      },
    })

    const allowedDoc = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'allowed content' })
    const deniedDoc = await service.addTextDocument({ baseId: eng.id, title: 'secret.md', content: 'secret content' })
    const hrDoc = await service.addTextDocument({ baseId: hr.id, title: 'hr-plan.md', content: 'hr content' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const hash = createHash('sha256').update('x').digest('hex')
    await store.putDocument({ ...store.getDocument(allowedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/allowed.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(deniedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/secret.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(hrDoc.id)!, sourceType: 'file', sourcePath: '/srv/hr/hr-plan.md', sourceHash: hash })

    // Seed active indexing entries across allowedDoc, deniedDoc, and hrDoc.
    const internals = service as unknown as {
      indexing: Map<string, { baseId: string; title: string; phase: 'parsing' | 'embedding'; progress: number }>
      jobs: Map<string, {
        baseId: string
        kind: 'directory' | 'reindex'
        cancelled: boolean
        imported: number
        skipped: number
        total: number
        current: string
        errors: Array<{ file: string; error: string }>
        done: boolean
      }>
    }
    internals.indexing.set(allowedDoc.id, { baseId: eng.id, title: 'allowed.md', phase: 'embedding', progress: 50 })
    internals.indexing.set(deniedDoc.id, { baseId: eng.id, title: 'secret.md', phase: 'embedding', progress: 60 })
    internals.indexing.set(hrDoc.id, { baseId: hr.id, title: 'hr-plan.md', phase: 'parsing', progress: 25 })

    // Seed directory import and reindex jobs for Engineering (allowed) and HR (denied for syncer).
    internals.jobs.set('dir-eng', {
      baseId: eng.id, kind: 'directory', cancelled: false, imported: 0, skipped: 0, total: 1, current: 'allowed.md', errors: [], done: false,
    })
    internals.jobs.set('dir-hr', {
      baseId: hr.id, kind: 'directory', cancelled: false, imported: 0, skipped: 0, total: 1, current: 'hr-plan.md', errors: [], done: false,
    })
    internals.jobs.set('reindex-eng', {
      baseId: eng.id, kind: 'reindex', cancelled: false, imported: 0, skipped: 0, total: 1, current: 'allowed.md', errors: [], done: false,
    })
    internals.jobs.set('reindex-hr', {
      baseId: hr.id, kind: 'reindex', cancelled: false, imported: 0, skipped: 0, total: 1, current: 'hr-plan.md', errors: [], done: false,
    })

    const aliceCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'alice', password: 'alice-password' } })).headers)
    const syncCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'syncer', password: 'syncer-password' } })).headers)
    const bobCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'bob', password: 'bob-password' } })).headers)

    // 1. GET /indexing-status filters by base & document ACLs for syncer, while admin sees all.
    const syncIndexing = await call<Array<{ docId: string }>>('GET', '/indexing-status', { cookie: syncCookie })
    expect(syncIndexing.status).toBe(200)
    expect(syncIndexing.data?.value?.map(e => e.docId)).toEqual([allowedDoc.id])
    expect(syncIndexing.text).not.toContain('secret.md')
    expect(syncIndexing.text).not.toContain('hr-plan.md')

    const bobIndexing = await call<Array<{ docId: string }>>('GET', '/indexing-status', { cookie: bobCookie })
    expect(bobIndexing.status).toBe(200)
    expect(bobIndexing.data?.value?.map(e => e.docId).sort()).toEqual([allowedDoc.id, deniedDoc.id, hrDoc.id].sort())

    // 2. GET/POST /import-directory/:jobId[/cancel] and /reindex/:jobId[/cancel] enforce base ACL with 404.
    expect((await call('GET', '/import-directory/dir-hr', { cookie: syncCookie })).status).toBe(404)
    expect((await call('POST', '/import-directory/dir-hr/cancel', { cookie: syncCookie, body: {} })).status).toBe(404)
    expect(internals.jobs.get('dir-hr')?.cancelled).toBe(false)
    expect((await call('GET', '/import-directory/missing-job', { cookie: syncCookie })).status).toBe(404)
    expect((await call('POST', '/import-directory/missing-job/cancel', { cookie: syncCookie, body: {} })).status).toBe(404)

    expect((await call('GET', '/reindex/reindex-hr', { cookie: syncCookie })).status).toBe(404)
    expect((await call('POST', '/reindex/reindex-hr/cancel', { cookie: syncCookie, body: {} })).status).toBe(404)
    expect(internals.jobs.get('reindex-hr')?.cancelled).toBe(false)
    expect((await call('GET', '/reindex/missing-job', { cookie: syncCookie })).status).toBe(404)
    expect((await call('POST', '/reindex/missing-job/cancel', { cookie: syncCookie, body: {} })).status).toBe(404)

    // Syncer can inspect and cancel jobs for Engineering (accessible base).
    expect((await call('GET', '/import-directory/dir-eng', { cookie: syncCookie })).status).toBe(200)
    expect((await call('POST', '/import-directory/dir-eng/cancel', { cookie: syncCookie, body: {} })).status).toBe(200)
    expect(internals.jobs.get('dir-eng')?.cancelled).toBe(true)

    expect((await call('GET', '/reindex/reindex-eng', { cookie: syncCookie })).status).toBe(200)
    expect((await call('POST', '/reindex/reindex-eng/cancel', { cookie: syncCookie, body: {} })).status).toBe(200)
    expect(internals.jobs.get('reindex-eng')?.cancelled).toBe(true)

    // Admin can inspect and cancel HR jobs.
    expect((await call('GET', '/import-directory/dir-hr', { cookie: bobCookie })).status).toBe(200)
    expect((await call('POST', '/import-directory/dir-hr/cancel', { cookie: bobCookie, body: {} })).status).toBe(200)
    expect(internals.jobs.get('dir-hr')?.cancelled).toBe(true)
    expect((await call('GET', '/reindex/reindex-hr', { cookie: bobCookie })).status).toBe(200)
    expect((await call('POST', '/reindex/reindex-hr/cancel', { cookie: bobCookie, body: {} })).status).toBe(200)
    expect(internals.jobs.get('reindex-hr')?.cancelled).toBe(true)

    // 3. GET /bases/:baseId/sharepoint/status redacts internal sync tokens for non-admins.
    const aliceSp = await call<{ source?: Record<string, unknown> }>('GET', `/bases/${spo.id}/sharepoint/status`, { cookie: aliceCookie })
    expect(aliceSp.status).toBe(200)
    expect(aliceSp.data?.value?.source?.driveId).toBe('drive-1')
    expect(aliceSp.data?.value?.source?.deltaToken).toBeUndefined()
    expect(aliceSp.data?.value?.source?.deltaLink).toBeUndefined()
    expect(aliceSp.data?.value?.source?.continuation).toBeUndefined()
    expect(aliceSp.data?.value?.source?.reconciliation).toBeUndefined()
    expect(aliceSp.text).not.toContain('secret-delta-token-xyz')
    expect(aliceSp.text).not.toContain('secret-link')
    expect(aliceSp.text).not.toContain('epoch-secret-42')
    expect(aliceSp.text).not.toContain('secret-skip')

    // Admin receives full SharePoint sync metadata.
    const bobSp = await call<{ source?: Record<string, unknown> }>('GET', `/bases/${spo.id}/sharepoint/status`, { cookie: bobCookie })
    expect(bobSp.status).toBe(200)
    expect(bobSp.data?.value?.source?.deltaToken).toBe('secret-delta-token-xyz')
    expect(bobSp.data?.value?.source?.deltaLink).toContain('secret-link')
    expect(bobSp.data?.value?.source?.reconciliation).toBe('epoch-secret-42')
    expect(bobSp.data?.value?.source?.continuation).toBeDefined()
  })

  it('enforces base ACL on PATCH/DELETE/restore, rejects ownerId mutation, blocks partial-ACL restore and delegated OneDrive tampering', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-base-acl-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        alice: { password: 'alice-password', groups: ['KB-Readers'], paths: ['Engineering', 'Engineering/allowed.md'] },
        engadmin: { password: 'engadmin-password', groups: ['KB-Readers', 'KB-Settings'], paths: ['Engineering', 'Engineering/allowed.md'] },
        bob: { password: 'bob-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      },
    }))
    await writeFile(policyFile, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Admins', 'KB-Settings'],
      sync: ['KB-Admins', 'KB-Settings'],
      models: ['KB-Admins'],
      policy: ['KB-Admins'],
    }))
    const { service, call } = await startFixture({
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile: usersFile,
      adGroupPolicyFile: policyFile,
    })

    const eng = await service.createBase({
      name: 'Engineering',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } },
    })
    const hr = await service.createBase({
      name: 'HR',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'HR', localRoot: '/srv/hr', verifyFiles: 'open' } },
    })
    const allowedDoc = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'allowed content' })
    const deniedDoc = await service.addTextDocument({ baseId: eng.id, title: 'secret.md', content: 'classified content' })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const hash = createHash('sha256').update('x').digest('hex')
    await store.putDocument({ ...store.getDocument(allowedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/allowed.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(deniedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/secret.md', sourceHash: hash })

    // Seed a delegated OneDrive base owned by alice.
    const delegatedId = 'od-alice-base'
    await store.putBase({
      id: delegatedId,
      name: 'OneDrive · Alice',
      description: 'Delegated OneDrive folder',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      config: {
        ownerId: 'alice',
        sharepoint: { target: 'Private OneDrive folder', oneDrive: true, driveId: 'onedrive:test-1', delegated: 'fp-alice-1' },
      },
    })

    const engAdminCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'engadmin', password: 'engadmin-password' } })).headers)
    const bobCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'bob', password: 'bob-password' } })).headers)

    // engadmin has 'settings' but cannot access HR: PATCH/DELETE/restore on HR must 404.
    expect((await call('PATCH', `/bases/${hr.id}`, { cookie: engAdminCookie, body: { name: 'Hacked HR' } })).status).toBe(404)
    expect((await call('DELETE', `/bases/${hr.id}`, { cookie: engAdminCookie })).status).toBe(404)
    expect((await call('POST', `/bases/${hr.id}/restore`, { cookie: engAdminCookie, body: { name: 'HR Copy' } })).status).toBe(404)
    expect(store.getBase(hr.id)?.name).toBe('HR')

    // engadmin can see Engineering base, but lacks access to secret.md -> restore must fail with 403 (no partial ACL-stripped clone).
    const partialRestore = await call('POST', `/bases/${eng.id}/restore`, { cookie: engAdminCookie, body: { name: 'Eng Copy' } })
    expect(partialRestore.status).toBe(403)
    expect(store.listBases().some(b => b.name === 'Eng Copy')).toBe(false)

    // PATCH/restore cannot mutate config.ownerId.
    const patchOwner = await call('PATCH', `/bases/${eng.id}`, { cookie: engAdminCookie, body: { config: { ownerId: 'engadmin' } } })
    expect(patchOwner.status).toBe(400)
    expect(store.getBase(eng.id)?.config?.ownerId).toBeUndefined()
    const restoreOwner = await call('POST', `/bases/${eng.id}/restore`, { cookie: bobCookie, body: { name: 'Owned Copy', config: { ownerId: 'bob' } } })
    expect(restoreOwner.status).toBe(400)

    // Even full admin (bob) cannot PATCH, DELETE, or restore another user's delegated OneDrive base.
    expect((await call('PATCH', `/bases/${delegatedId}`, { cookie: bobCookie, body: { name: 'Stolen OD' } })).status).toBe(404)
    expect((await call('DELETE', `/bases/${delegatedId}`, { cookie: bobCookie })).status).toBe(404)
    expect((await call('POST', `/bases/${delegatedId}/restore`, { cookie: bobCookie, body: { name: 'OD Copy' } })).status).toBe(404)
    expect(store.getBase(delegatedId)?.name).toBe('OneDrive · Alice')
    await expect(service.restoreBase(delegatedId, 'Direct OD Copy')).rejects.toThrow(/Delegated OneDrive bases cannot be restored/)

    // Full admin (bob) who can access every document in Engineering CAN restore it.
    const okRestore = await call<{ id: string; name: string }>('POST', `/bases/${eng.id}/restore`, { cookie: bobCookie, body: { name: 'Eng Backup' } })
    expect(okRestore.status).toBe(200)
    expect(okRestore.data?.value?.name).toBe('Eng Backup')
  })

  it('requires models permission on /local-ollama/* and model management GET routes, and hardens ollamaBase URL parsing', async () => {
    // Unit-check ollamaBase SSRF hardening.
    expect(ollamaBase('')).toBe('http://127.0.0.1:11434')
    expect(ollamaBase('  http://localhost:11434///  ')).toBe('http://localhost:11434')
    expect(ollamaBase('https://ollama.internal:8443/prefix/')).toBe('https://ollama.internal:8443/prefix')
    expect(() => ollamaBase('http://169.254.169.254/latest/meta-data/#')).toThrow(/query or fragment/)
    expect(() => ollamaBase('http://169.254.169.254/latest/meta-data/#frag')).toThrow(/query or fragment/)
    expect(() => ollamaBase('http://127.0.0.1:11434/?')).toThrow(/query or fragment/)
    expect(() => ollamaBase('http://127.0.0.1:11434/?foo=bar')).toThrow(/query or fragment/)
    expect(() => ollamaBase('http://user:pass@127.0.0.1:11434')).toThrow(/credentials/)
    expect(() => ollamaBase('file:///etc/passwd')).toThrow(/http or https/)
    expect(() => ollamaBase('ftp://ollama.internal')).toThrow(/http or https/)
    expect(() => ollamaBase('not a url')).toThrow(/Invalid Ollama base URL/)

    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-ollama-perm-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        alice: { password: 'alice-password', groups: ['KB-Readers'], paths: ['**'] },
        bob: { password: 'bob-password', groups: ['KB-Readers', 'KB-Models'], paths: ['**'] },
      },
    }))
    await writeFile(policyFile, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Models'],
      sync: ['KB-Models'],
      models: ['KB-Models'],
      policy: ['KB-Models'],
    }))
    const { call } = await startFixture({
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile: usersFile,
      adGroupPolicyFile: policyFile,
    })

    const aliceCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'alice', password: 'alice-password' } })).headers)
    const bobCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'bob', password: 'bob-password' } })).headers)

    // Reader without 'models' is denied on all model management / Ollama / suggestion routes.
    expect((await call('GET', '/local-ollama/tags?baseUrl=http://169.254.169.254/', { cookie: aliceCookie })).status).toBe(403)
    expect((await call('GET', '/local-ollama/pulls', { cookie: aliceCookie })).status).toBe(403)
    expect((await call('GET', '/local-models', { cookie: aliceCookie })).status).toBe(403)
    expect((await call('GET', '/local-ocr', { cookie: aliceCookie })).status).toBe(403)
    expect((await call('GET', '/model-suggestions', { cookie: aliceCookie })).status).toBe(403)
    expect((await call('POST', '/probe-embedding-dimensions', { cookie: aliceCookie, body: {} })).status).toBe(403)

    // Reader STILL has access to GET /local-model-status.
    expect((await call('GET', '/local-model-status', { cookie: aliceCookie })).status).toBe(200)

    // User with 'models' permission can access GET /local-models, /local-ocr, /model-suggestions, and /local-ollama/pulls.
    expect((await call('GET', '/local-models', { cookie: bobCookie })).status).toBe(200)
    expect((await call('GET', '/local-ocr', { cookie: bobCookie })).status).toBe(200)
    expect((await call('GET', '/model-suggestions', { cookie: bobCookie })).status).toBe(200)
    expect((await call('GET', '/local-ollama/pulls', { cookie: bobCookie })).status).toBe(200)
  })
})
