/**
 * HTTP authentication, secret masking, session revocation on re-login, and
 * per-user ACL integration tests.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer, request as httpRequest } from 'node:http'
import { connect as tcpConnect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute, loginPeerAddress, maskConfigForHttp, requestIsSecure } from '../src/knowledge/http.js'
import { KnowledgeApi } from '../src/ui/client/api.js'
import type { IncomingMessage } from 'node:http'
import { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import { promptReaderCookie, verifyChatReader } from '../src/knowledge/auth/chat-reader.js'
import { ollamaBase } from '../src/knowledge/ollama.js'
import { buildAutoRetrieveMessage } from '../src/tool-knowledge/auto-retrieve.js'
import { localSearchPlan } from '../src/tool-knowledge/auto-retrieve-local.js'
import { MUTATING_KNOWLEDGE_TOOLS, requireServiceMutationAllowed } from '../src/tool-knowledge/tool-access.js'
import * as ToolKnowledge from '../src/tool-knowledge/index.js'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { mountNativeTools } from './helpers/native-tools.js'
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

  it('enforces sessionless tool visibility, blocks API key exfiltration and model SSRF, hardens proxy/body parsing, and filters pagination/stats/sourcePath', async () => {
    // 1. Proxy header right-to-left walk & requestIsSecure checks.
    vi.stubEnv('DSH_KNOWLEDGE_TRUSTED_PROXIES', '10.0.0.1, 10.0.0.2')
    const mkReq = (remoteAddress: string, headers: Record<string, string> = {}) =>
      ({ socket: { remoteAddress }, headers }) as unknown as IncomingMessage
    expect(loginPeerAddress(mkReq('10.0.0.1', { 'x-forwarded-for': '198.51.100.9, 203.0.113.5, 10.0.0.2' }))).toBe('203.0.113.5')
    expect(loginPeerAddress(mkReq('192.0.2.7', { 'x-forwarded-for': '203.0.113.5' }))).toBe('192.0.2.7')
    expect(requestIsSecure(mkReq('10.0.0.1', { 'x-forwarded-proto': 'http, https' }))).toBe(true)
    expect(requestIsSecure(mkReq('192.0.2.7', { 'x-forwarded-proto': 'https' }))).toBe(false)
    vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', 'https://kb.example.com')
    expect(requestIsSecure(mkReq('192.0.2.7'))).toBe(true)
    vi.unstubAllEnvs()

    // 2. Setup AD fixture with reader, models-only user, partial-access settings admin, and full admin.
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-audit3a-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        alice: { password: 'alice-password', groups: ['KB-Readers'], paths: ['Engineering', 'Engineering/allowed.md'] },
        modeler: { password: 'modeler-password', groups: ['KB-Readers', 'KB-Models'], paths: ['Engineering', 'Engineering/allowed.md'] },
        engadmin: { password: 'engadmin-password', groups: ['KB-Readers', 'KB-Settings'], paths: ['Engineering', 'Engineering/allowed.md'] },
        bob: { password: 'bob-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      },
    }))
    await writeFile(policyFile, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Admins', 'KB-Settings'],
      sync: ['KB-Admins', 'KB-Settings'],
      models: ['KB-Admins', 'KB-Models'],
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
      name: 'SharedSP',
      config: { shared: true, sharepoint: { target: 'https://contoso.sharepoint.com/sites/pub', driveId: 'drive-pub' } },
    })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    await store.putBase({
      id: 'private-owner-base',
      name: 'PrivateOwner',
      description: 'Private',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      config: { ownerId: 'alice' },
    })
    await store.putBase({
      id: 'delegated-od-base',
      name: 'DelegatedOD',
      description: 'OneDrive',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      config: {
        ownerId: 'alice',
        sharepoint: { target: 'Private OneDrive folder', oneDrive: true, driveId: 'onedrive:x', delegated: 'fp-x' },
      },
    })

    // Seed denied docs BEFORE allowed doc so page=0&size=1 tests pre-ACL pagination.
    const denied1 = await service.addTextDocument({ baseId: eng.id, title: 'denied-1.md', content: 'top secret alpha' })
    const denied2 = await service.addTextDocument({ baseId: eng.id, title: 'denied-2.md', content: 'top secret beta' })
    const allowedDoc = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'public engineering note' })
    const hrDoc = await service.addTextDocument({ baseId: hr.id, title: 'hr.md', content: 'hr confidential' })
    const pendingSpDoc = await service.addTextDocument({ baseId: shared.id, title: 'pending-sp.md', content: 'unpublished graph item' })
    const publishedSpDoc = await service.addTextDocument({ baseId: shared.id, title: 'published-sp.md', content: 'published graph item' })
    const hash = createHash('sha256').update('x').digest('hex')
    await store.putDocument({ ...store.getDocument(denied1.id)!, sourceType: 'file', sourcePath: '/srv/kb/denied-1.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(denied2.id)!, sourceType: 'file', sourcePath: '/srv/kb/denied-2.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(allowedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/allowed.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(hrDoc.id)!, sourceType: 'file', sourcePath: '/srv/hr/hr.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(pendingSpDoc.id)!, sharePointWithheld: true })

    // 3. Sessionless tool visibility checks (Fix 1).
    expect(service.baseVisibleToService(eng.id)).toBe(false)
    expect(service.baseVisibleToService(hr.id)).toBe(false)
    expect(service.baseVisibleToService('private-owner-base')).toBe(false)
    expect(service.baseVisibleToService('delegated-od-base')).toBe(false)
    expect(service.baseVisibleToService(shared.id)).toBe(true)
    expect(service.documentVisibleToService(pendingSpDoc.id)).toBe(false)
    expect(service.documentVisibleToService(publishedSpDoc.id)).toBe(true)
    expect(service.documentVisibleToService(allowedDoc.id)).toBe(false)
    expect(service.baseEligibleForReaderTools(eng.id)).toBe(true)
    expect(service.resolveInvocationScope(undefined, true).baseIds).toEqual([shared.id])

    // 4. Stored embeddingApiKey exfiltration guard (Fix 2).
    await service.setConfig({
      embeddingProvider: 'openai',
      embeddingBaseUrl: 'http://127.0.0.1:19999/v1',
      embeddingApiKey: 'sk-super-secret-embed-key',
      embeddingModel: 'text-embedding-3-small',
    })
    let seenAuthHeader: string | undefined
    const probeServer = createServer((req, res) => {
      seenAuthHeader = req.headers.authorization
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ index: 0, embedding: [1, 0, 0] }] }))
    })
    await new Promise<void>(resolve => probeServer.listen(0, '127.0.0.1', resolve))
    cleanups.push(() => new Promise<void>(resolve => { probeServer.close(() => resolve()); probeServer.closeAllConnections() }))
    const probePort = (probeServer.address() as { port: number }).port
    // Different baseUrl must NOT receive stored embeddingApiKey.
    const dims = await service.probeEmbeddingDimensions({
      provider: 'openai',
      baseUrl: `http://127.0.0.1:${probePort}/v1`,
      model: 'text-embedding-3-small',
    })
    expect(dims).toBe(3)
    expect(seenAuthHeader).toBeUndefined()

    const aliceCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'alice', password: 'alice-password' } })).headers)
    const modelerCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'modeler', password: 'modeler-password' } })).headers)
    const engAdminCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'engadmin', password: 'engadmin-password' } })).headers)
    const bobCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'bob', password: 'bob-password' } })).headers)

    // Modeler without 'settings' cannot target loopback/private endpoints or manage cache-directory/migrate.
    expect((await call('GET', `/local-ollama/tags?baseUrl=${encodeURIComponent(`http://127.0.0.1:${probePort}`)}`, { cookie: modelerCookie })).status).toBe(403)
    expect((await call('POST', '/probe-embedding-dimensions', { cookie: modelerCookie, body: { provider: 'openai', baseUrl: 'http://169.254.169.254/latest' } })).status).toBe(403)
    expect((await call('POST', '/local-models/cache-directory', { cookie: modelerCookie, body: { path: '/tmp/x' } })).status).toBe(403)
    expect((await call('POST', '/local-models/migrate', { cookie: modelerCookie, body: { to: '/tmp/x' } })).status).toBe(403)

    // 5. Base PATCH/DELETE/POST ACL tampering & config validation (Fix 3).
    expect((await call('POST', '/bases', { cookie: bobCookie, body: { name: 'BadArr', config: [] } })).status).toBe(400)
    expect((await call('POST', '/bases', { cookie: bobCookie, body: { name: 'BadOwner', config: { ownerId: 'bob' } } })).status).toBe(400)
    expect((await call('POST', '/bases', { cookie: bobCookie, body: { name: 'BadOD', config: { sharepoint: { target: 'x', driveId: 'd', delegated: 'fp' } } } })).status).toBe(400)
    expect((await call('PATCH', `/bases/${eng.id}`, { cookie: engAdminCookie, body: { config: [] } })).status).toBe(400)
    // Partial-access admin cannot flip shared=true, clear smb coordinates, or delete base with denied docs!
    expect((await call('PATCH', `/bases/${eng.id}`, { cookie: engAdminCookie, body: { config: { shared: true } } })).status).toBe(403)
    expect((await call('PATCH', `/bases/${eng.id}`, { cookie: engAdminCookie, body: { config: { smb: null } } })).status).toBe(403)
    expect((await call('DELETE', `/bases/${eng.id}`, { cookie: engAdminCookie })).status).toBe(403)
    expect(store.getBase(eng.id)?.config?.shared).not.toBe(true)
    expect(store.getBase(eng.id)?.config?.smb?.prefix).toBe('Engineering')

    // 6. readJson plain-object + bodyLimitFor enforcement (Fix 4).
    expect((await call('POST', '/search', { cookie: aliceCookie, body: [] })).status).toBe(400)
    expect((await call('POST', '/search', { cookie: aliceCookie, body: 'not-an-object' })).status).toBe(400)
    expect((await call('POST', '/search', { cookie: aliceCookie, body: { query: 'a'.repeat(300_000) } })).status).toBe(400)

    // 7. Pre-ACL pagination, ACL-filtered stats/listBases, and sourcePath redaction (Fix 5).
    const page0 = await call<{ page: number; count: number; total: number; documents: Array<{ id: string; sourcePath?: string }> }>(
      'GET', `/bases/${eng.id}/document-page?page=0&size=1`, { cookie: aliceCookie },
    )
    expect(page0.status).toBe(200)
    expect(page0.data?.value?.count).toBe(1)
    expect(page0.data?.value?.total).toBe(1)
    expect(page0.data?.value?.documents.map(d => d.id)).toEqual([allowedDoc.id])
    expect(page0.data?.value?.documents[0]?.sourcePath).toBeUndefined()
    expect(page0.text).not.toContain('/srv/kb/')

    const aliceDocs = await call<Array<{ id: string; sourcePath?: string }>>('GET', `/bases/${eng.id}/documents`, { cookie: aliceCookie })
    expect(aliceDocs.status).toBe(200)
    expect(aliceDocs.data?.value?.[0]?.sourcePath).toBeUndefined()
    expect(aliceDocs.text).not.toContain('/srv/kb/')

    const aliceDocDetail = await call<{ id: string; sourcePath?: string }>('GET', `/documents/${allowedDoc.id}`, { cookie: aliceCookie })
    expect(aliceDocDetail.status).toBe(200)
    expect(aliceDocDetail.data?.value?.sourcePath).toBeUndefined()

    const aliceBases = await call<Array<{ id: string; documentCount: number; sourceInfo?: Array<{ sourcePath?: string; text: string }> }>>('GET', '/bases', { cookie: aliceCookie })
    expect(aliceBases.status).toBe(200)
    const aliceEng = aliceBases.data?.value?.find(b => b.id === eng.id)
    expect(aliceEng?.documentCount).toBe(1)
    expect(aliceEng?.sourceInfo?.every(s => s.sourcePath === undefined)).toBe(true)
    expect(aliceBases.text).not.toContain('/srv/kb/')

    const aliceBaseStats = await call<{ documentCount: number }>('GET', `/bases/${eng.id}/stats`, { cookie: aliceCookie })
    expect(aliceBaseStats.status).toBe(200)
    expect(aliceBaseStats.data?.value?.documentCount).toBe(1)

    const aliceGlobalStats = await call<{ documentCount: number }>('GET', '/stats', { cookie: aliceCookie })
    expect(aliceGlobalStats.status).toBe(200)
    // Alice sees only allowed.md (1) + published-sp.md (1) = 2 (NOT denied1, denied2, hrDoc, pendingSpDoc).
    expect(aliceGlobalStats.data?.value?.documentCount).toBe(2)

    const bobBaseStats = await call<{ documentCount: number }>('GET', `/bases/${eng.id}/stats`, { cookie: bobCookie })
    expect(bobBaseStats.status).toBe(200)
    expect(bobBaseStats.data?.value?.documentCount).toBe(3)
  })

  it('filters directory childCount in listDocumentsFor, enforces forTools scope in localSearchPlan, and blocks sharePointWithheld docs in auto-retrieve verifier path', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-delta-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        alice: { password: 'alice-password', groups: ['KB-Readers'], paths: ['Engineering', 'Engineering/docs', 'Engineering/docs/allowed.md'] },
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

    const eng = await service.createBase({
      name: 'Engineering',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } },
    })
    const folder = await service.createDirectory(eng.id, 'docs')
    const allowedChild = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'public child', parentDirectoryId: folder.id })
    const deniedChild1 = await service.addTextDocument({ baseId: eng.id, title: 'secret1.md', content: 'secret child 1', parentDirectoryId: folder.id })
    const deniedChild2 = await service.addTextDocument({ baseId: eng.id, title: 'secret2.md', content: 'secret child 2', parentDirectoryId: folder.id })

    const shared = await service.createBase({
      name: 'SharedSP',
      config: { shared: true, sharepoint: { target: 'https://contoso.sharepoint.com/sites/pub', driveId: 'drive-pub' } },
    })
    const publishedDoc = await service.addTextDocument({ baseId: shared.id, title: 'published.md', content: 'quantum turbine specification 420MW' })
    const withheldDoc = await service.addTextDocument({ baseId: shared.id, title: 'withheld.md', content: 'quantum turbine secret override 999MW' })

    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const hash = createHash('sha256').update('x').digest('hex')
    await store.putDocument({ ...store.getDocument(folder.id)!, sourcePath: '/srv/kb/docs' })
    await store.putDocument({ ...store.getDocument(allowedChild.id)!, sourceType: 'file', sourcePath: '/srv/kb/docs/allowed.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(deniedChild1.id)!, sourceType: 'file', sourcePath: '/srv/kb/docs/secret1.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(deniedChild2.id)!, sourceType: 'file', sourcePath: '/srv/kb/docs/secret2.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(withheldDoc.id)!, sharePointWithheld: true })

    const aliceCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'alice', password: 'alice-password' } })).headers)
    const bobCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'bob', password: 'bob-password' } })).headers)

    // 1. Directory childCount in GET /bases/:id/documents reflects only ACL-allowed children.
    const aliceDocs = await call<Array<{ id: string; childCount?: number }>>('GET', `/bases/${eng.id}/documents`, { cookie: aliceCookie })
    expect(aliceDocs.status).toBe(200)
    expect(aliceDocs.data?.value?.find(d => d.id === folder.id)?.childCount).toBe(1)
    const bobDocs = await call<Array<{ id: string; childCount?: number }>>('GET', `/bases/${eng.id}/documents`, { cookie: bobCookie })
    expect(bobDocs.status).toBe(200)
    expect(bobDocs.data?.value?.find(d => d.id === folder.id)?.childCount).toBe(3)

    // 2. evidenceVerifierFor probe search passes allowedDocIds & skips sharePointWithheld docs;
    //    auto-retrieve verifier path refuses any withheld passage returned by verifier.
    const pubChunk = store.listChunksByDoc(publishedDoc.id, undefined, undefined, false)[0]!
    const withheldChunk = store.listChunksByDoc(withheldDoc.id, undefined, undefined, false)[0]!
    const fakeHit = (docId: string, chunkId: string, text: string, documentTitle: string) => ({
      baseId: shared.id, docId, chunkId, documentTitle, score: 1, index: 0, text,
    })

    // 2a. evidenceVerifierFor rejects withheld initial candidates and passes allowedDocIds in probe search.
    const searchSpy = vi.spyOn(KnowledgeService.prototype, 'search')
    let probedCandidates: string[] = []
    ;(service as unknown as { verifier: unknown }).verifier = {
      includes: () => true,
      review: async (_q: string, hits: Array<{ docId: string; chunkId: string; text: string }>, _cur: () => boolean, _sig: AbortSignal, probe?: (qs: string[], s: AbortSignal) => Promise<void>) => {
        await probe?.(['quantum turbine secret override'], new AbortController().signal)
        probedCandidates = hits.map(h => h.docId)
        return []
      },
    }
    const review = service.evidenceVerifierFor([shared.id])!
    // Initial candidate from withheld doc is rejected outright.
    expect(await review('quantum turbine', [fakeHit(withheldDoc.id, withheldChunk.id, withheldChunk.text, withheldDoc.title)], () => true)).toBeUndefined()
    // Probe with published anchor runs lexical search with allowedDocIds excluding withheldDoc.
    await review('quantum turbine', [fakeHit(publishedDoc.id, pubChunk.id, pubChunk.text, publishedDoc.title)], () => true)
    expect(probedCandidates).toContain(publishedDoc.id)
    expect(probedCandidates).not.toContain(withheldDoc.id)
    const probeCall = searchSpy.mock.calls.find(c => c[0]?.query === 'quantum turbine secret override')
    expect(probeCall?.[1]?.allowedDocIds?.has(publishedDoc.id)).toBe(true)
    expect(probeCall?.[1]?.allowedDocIds?.has(withheldDoc.id)).toBe(false)

    // 2b. auto-retrieve's `if (verify)` path refuses a passage referencing a sharePointWithheld doc.
    vi.spyOn(service, 'evidenceVerifierFor').mockReturnValue(async () => [{
      hit: fakeHit(withheldDoc.id, withheldChunk.id, withheldChunk.text, withheldDoc.title),
      ranges: [[0, withheldChunk.text.length]] as Array<[number, number]>,
    }])
    const agent = { id: 'delta-agent', inject: () => {} }
    const blocked = await buildAutoRetrieveMessage(service, agent, 'What is the quantum turbine specification?')
    expect(blocked).toBeUndefined()

    // 3. localSearchPlan.current() uses resolveInvocationScope(undefined, true) and rejects non-service-visible bases.
    const hybridCfg = { ...service.getConfig(), searchMode: 'hybrid' as const, embeddingProvider: 'local' as const, embeddingModel: 'mock-local' }
    vi.spyOn(service, 'getConfig').mockReturnValue(hybridCfg)
    vi.spyOn(service, 'getConfigFor').mockReturnValue(hybridCfg)
    const planEng = localSearchPlan(service, [eng.id])
    expect(planEng?.current()).toBe(false)
    const planShared = localSearchPlan(service, [shared.id])
    expect(planShared?.current()).toBe(true)
  })

  it('enforces settings for server-path routes, preserves bound flag, redacts job/tool paths, blocks mutating tools under auth, excludes withheld stats/bases, and rechecks post-rerank visibility', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-ad-audit4a-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        syncer: { password: 'syncer-password', groups: ['KB-Readers', 'KB-Syncers'], paths: ['Engineering', 'Engineering/docs', 'Engineering/docs/allowed.md'] },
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
    const folder = await service.createDirectory(eng.id, 'docs')
    const allowedDoc = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'public child', parentDirectoryId: folder.id })

    const shared = await service.createBase({
      name: 'SharedSP',
      config: { shared: true, sharepoint: { target: 'https://contoso.sharepoint.com/sites/pub', driveId: 'drive-pub' } },
    })
    const pubDoc = await service.addTextDocument({ baseId: shared.id, title: 'pub.md', content: 'phoenix reactor pressure 500bar normal' })
    const pubDoc2 = await service.addTextDocument({ baseId: shared.id, title: 'pub2.md', content: 'phoenix reactor pressure 510bar nominal' })
    const withheldDoc = await service.addTextDocument({ baseId: shared.id, title: 'withheld.md', content: 'phoenix reactor secret withheld' })

    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const hash = createHash('sha256').update('x').digest('hex')
    await store.putDocument({ ...store.getDocument(folder.id)!, sourcePath: '/srv/kb/docs' })
    await store.putDocument({ ...store.getDocument(allowedDoc.id)!, sourceType: 'file', sourcePath: '/srv/kb/docs/allowed.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(pubDoc.id)!, sourceType: 'file', sourcePath: '/srv/shared/pub.md', sourceHash: hash })
    await store.putDocument({ ...store.getDocument(withheldDoc.id)!, sharePointWithheld: true })

    // Seed background import/reindex jobs with host paths.
    const internals = service as unknown as {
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
    internals.jobs.set('dir-job-1', {
      baseId: eng.id,
      kind: 'directory',
      cancelled: false,
      imported: 0,
      skipped: 0,
      total: 1,
      current: '/srv/kb/docs/allowed.md',
      errors: [{ file: '/srv/kb/docs/broken.pdf', error: 'ENOENT: open /srv/kb/docs/broken.pdf failed' }],
      done: false,
    })

    const syncCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'syncer', password: 'syncer-password' } })).headers)
    const bobCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'bob', password: 'bob-password' } })).headers)

    // 1. Server-path import/bind routes require 'settings' (403 for sync-only user).
    expect((await call('POST', `/bases/${eng.id}/import-directory`, { cookie: syncCookie, body: { path: '/srv/kb' } })).status).toBe(403)
    expect((await call('POST', `/bases/${eng.id}/import-directory-tree`, { cookie: syncCookie, body: { path: '/srv/kb' } })).status).toBe(403)
    expect((await call('POST', `/bases/${eng.id}/import-path`, { cookie: syncCookie, body: { path: '/srv/kb/a.md' } })).status).toBe(403)
    expect((await call('POST', `/bases/${eng.id}/source-path`, { cookie: syncCookie, body: { sourceId: folder.id, path: '/srv/kb' } })).status).toBe(403)

    // 1b & 2. bound: true is preserved when sourcePath is redacted across bases, documents, document-page, and listDocuments(..., true).
    const syncBases = await call<Array<{ id: string; sourceInfo?: Array<{ sourcePath?: string; bound?: boolean; text: string }> }>>('GET', '/bases', { cookie: syncCookie })
    const syncEngSource = syncBases.data?.value?.find(b => b.id === eng.id)?.sourceInfo?.[0]
    expect(syncEngSource?.sourcePath).toBeUndefined()
    expect(syncEngSource?.bound).toBe(true)
    expect(syncEngSource?.text).toBe('docs')
    expect(syncBases.text).not.toContain('/srv/kb')

    const syncDocs = await call<Array<{ id: string; sourcePath?: string; bound?: boolean }>>('GET', `/bases/${eng.id}/documents`, { cookie: syncCookie })
    const syncFolder = syncDocs.data?.value?.find(d => d.id === folder.id)
    expect(syncFolder?.sourcePath).toBeUndefined()
    expect(syncFolder?.bound).toBe(true)

    const toolDocs = service.listDocuments(shared.id, true)
    expect(toolDocs.find(d => d.id === pubDoc.id)?.sourcePath).toBeUndefined()
    expect(toolDocs.find(d => d.id === pubDoc.id)?.bound).toBe(true)
    expect(toolDocs.some(d => d.id === withheldDoc.id)).toBe(false)

    // 2b. BackgroundJob status redacts host paths for non-settings users, keeps them for admins.
    const syncJob = await call<{ current: string; errors: Array<{ file: string; error: string }> }>('GET', '/import-directory/dir-job-1', { cookie: syncCookie })
    expect(syncJob.status).toBe(200)
    expect(syncJob.data?.value?.current).toBe('allowed.md')
    expect(syncJob.data?.value?.errors[0]?.file).toBe('broken.pdf')
    expect(syncJob.text).not.toContain('/srv/kb')
    const bobJob = await call<{ current: string }>('GET', '/import-directory/dir-job-1', { cookie: bobCookie })
    expect(bobJob.status).toBe(200)
    expect(bobJob.data?.value?.current).toBe('/srv/kb/docs/allowed.md')

    // 3. Sessionless mutating knowledge_* model tools are blocked when authMode !== 'none'.
    expect(() => requireServiceMutationAllowed(service)).toThrow(/cannot modify knowledge bases/)
    const toolCtx = new Context()
    toolCtx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
    toolCtx.provide('storageDomain', { open: async () => fakeDomain() })
    await mountNativeTools(toolCtx)
    const toolFiber = await toolCtx.plugin(KnowledgeService, {
      ...Config({} as Config),
      authMode: 'local',
      embeddingProvider: 'none',
      embeddingModel: '',
      chunkStorePath: join(dir, 'tool-chunks.sqlite'),
    })
    await toolCtx.plugin(ToolKnowledge)
    cleanups.push(() => toolFiber.dispose())
    for (const toolName of MUTATING_KNOWLEDGE_TOOLS) {
      const batch = await toolCtx.tools.execute({
        signal: new AbortController().signal,
        calls: [{
          type: 'tool-call',
          id: ToolCallId(crypto.randomUUID()),
          name: toolName,
          arguments: JSON.stringify({
            name: 'Nope', baseId: 'b1', documentId: 'd1', title: 't', content: 'c', url: 'https://example.com',
          }),
        }],
      })
      expect(batch.results[0]!.result.isError).toBe(true)
      const msg = batch.results[0]!.result.content.map(b => b.type === 'text' ? b.text : '').join(' ')
      expect(msg).toContain('cannot modify knowledge bases')
    }

    // 5. listBases(..., true) and stats(..., true) exclude withheld docs.
    const toolBases = service.listBases(undefined, true)
    const sharedToolBase = toolBases.find(b => b.id === shared.id)
    expect(sharedToolBase?.documentCount).toBe(2)
    expect(service.stats(shared.id, true).documentCount).toBe(2)
    expect(service.stats(undefined, true).documentCount).toBe(2)
    expect(pubDoc2.id).toBeTruthy()

    // 4. Post-rerank documentVisibleToService recheck in auto-retrieve blocks mid-flight withheld docs.
    await service.setConfig({ rerankModel: 'remote-reranker', rerankBaseUrl: 'https://rerank.invalid/v1', rerankApiKey: 'k' })
    vi.stubGlobal('fetch', vi.fn(async () => {
      // Mid-flight during remote rerank, mark both published docs as sharePointWithheld!
      await store.putDocument({ ...store.getDocument(pubDoc.id)!, sharePointWithheld: true })
      await store.putDocument({ ...store.getDocument(pubDoc2.id)!, sharePointWithheld: true })
      return Response.json({ results: [{ index: 0, relevance_score: 0.99 }, { index: 1, relevance_score: 0.95 }] })
    }))
    const agent = { id: 'audit4a-agent', inject: () => {} }
    const postRerank = await buildAutoRetrieveMessage(service, agent, 'What is the phoenix reactor pressure?')
    expect(postRerank).toBeUndefined()
  })

  it('enforces Audit #5A upload conflict/parent ACLs, mutation redaction, subtree/rescan ACLs, settings/models split, and masked probe key fallback', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'dsh-kb-audit5a-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        syncer: { password: 'syncer-password', groups: ['KB-Readers', 'KB-Sync'], paths: ['Engineering', 'Engineering/team', 'Engineering/team/allowed.md'] },
        setter: { password: 'setter-password', groups: ['KB-Readers', 'KB-Settings'], paths: ['Engineering'] },
        bob: { password: 'bob-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
      },
    }))
    await writeFile(policyFile, JSON.stringify({
      read: ['KB-Readers'],
      settings: ['KB-Admins', 'KB-Settings'],
      sync: ['KB-Admins', 'KB-Sync'],
      models: ['KB-Admins'],
      policy: ['KB-Admins'],
    }))

    const { service, call } = await startFixture({
      authMode: 'ad',
      adBackend: 'mock',
      adMockFile: usersFile,
      adGroupPolicyFile: policyFile,
    })
    const store = (service as unknown as { store: import('../src/knowledge/store.js').Store }).store
    const hash = 'a'.repeat(64)
    const eng = await service.createBase({
      name: 'Engineering',
      config: { smb: { server: 'dc1.corp', share: 'Data', prefix: 'Engineering', localRoot: '/srv/kb', verifyFiles: 'open' } },
    })
    const spo = await service.createBase({
      name: 'SharePoint Team',
      config: { sharepoint: { target: 'https://contoso.sharepoint.com/sites/eng', driveId: 'drive-sp' } },
    })

    const teamDir = await service.createDirectory(eng.id, 'team')
    const secretDir = await service.createDirectory(eng.id, 'secret-dir')
    await store.putDocument({
      ...store.getDocument(teamDir.id)!,
      sourcePath: '/srv/kb/team',
      pendingSourceChildren: { x: '/srv/kb/team/x.md' },
      relocationRoots: ['/srv/old'],
      lastDirectorySync: {
        runId: 'run-1',
        startedAt: 1,
        finishedAt: 2,
        status: 'partial',
        created: 0,
        updated: 0,
        unchanged: 0,
        deleted: 0,
        failed: 1,
        error: 'EACCES reading /srv/kb/team/secret.md',
      },
    })
    await store.putDocument({ ...store.getDocument(secretDir.id)!, sourcePath: '/srv/kb/secret-dir' })

    const allowedFile = await service.addTextDocument({ baseId: eng.id, title: 'allowed.md', content: 'public team note', parentDirectoryId: teamDir.id })
    const deniedFile = await service.addTextDocument({ baseId: eng.id, title: 'secret.md', content: 'secret payroll data', parentDirectoryId: teamDir.id })
    await store.putDocument({
      ...store.getDocument(allowedFile.id)!,
      sourceType: 'file',
      fileName: 'allowed.md',
      sourcePath: '/srv/kb/team/allowed.md',
      sourceHash: hash,
      acl: [{ kind: 'user', principal: 'syncer', permission: 'read' }],
    })
    await store.putDocument({
      ...store.getDocument(deniedFile.id)!,
      sourceType: 'file',
      fileName: 'secret.md',
      sourcePath: '/srv/kb/team/secret.md',
      sourceHash: hash,
    })

    const spFile = await service.addTextDocument({ baseId: spo.id, title: 'policy.md', content: 'sharepoint policy' })
    await store.putDocument({
      ...store.getDocument(spFile.id)!,
      sourceType: 'file',
      fileName: 'policy.md',
      sharePointDriveId: 'drive-sp',
      sharePointItemId: 'item-1',
      sharePointPath: '/policy.md',
      acl: [{ kind: 'user', principal: 'syncer', permission: 'read' }],
    })

    const internals = service as unknown as {
      directoryScans: Map<string, { runId: string; items: Array<{ relativePath: string }>; result: Promise<unknown> }>
      jobs: Map<string, { baseId: string; kind: 'directory' | 'reindex'; cancelled: boolean; imported: number; skipped: number; total: number; current: string; errors: Array<{ file: string; error: string }>; done: boolean }>
    }
    internals.directoryScans.set(teamDir.id, {
      runId: 'scan-active',
      items: [{ relativePath: 'secret.md' }],
      result: Promise.resolve(),
    })
    internals.jobs.set('reindex-eng', {
      baseId: eng.id,
      kind: 'reindex',
      cancelled: false,
      imported: 0,
      skipped: 0,
      total: 2,
      current: 'secret.md',
      errors: [{ file: 'secret.md', error: 'failed secret.md' }],
      done: false,
    })
    internals.jobs.set('dir-eng', {
      baseId: eng.id,
      kind: 'directory',
      cancelled: false,
      imported: 0,
      skipped: 0,
      total: 1,
      current: '/srv/kb/team/allowed.md',
      errors: [],
      done: false,
    })

    const syncCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'syncer', password: 'syncer-password' } })).headers)
    const setterCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'setter', password: 'setter-password' } })).headers)
    const bobCookie = extractCookie((await call('POST', '/auth/login', { body: { username: 'bob', password: 'bob-password' } })).headers)
    const b64 = Buffer.from('replacement body', 'utf8').toString('base64')

    // 1. parentDirectoryId ACL checks return 404 on denied parent across documents, files-batch, and directories.
    expect((await call('POST', `/bases/${eng.id}/documents`, { cookie: syncCookie, body: { title: 'n', content: 'x', parentDirectoryId: secretDir.id } })).status).toBe(404)
    expect((await call('POST', `/bases/${eng.id}/files-batch`, { cookie: syncCookie, body: { files: [{ fileName: 'x.md', contentBase64: b64 }], parentDirectoryId: secretDir.id } })).status).toBe(404)
    expect((await call('POST', `/bases/${eng.id}/directories`, { cookie: syncCookie, body: { title: 'sub', parentDirectoryId: secretDir.id } })).status).toBe(404)

    // 1b. Same-name upload conflict against inaccessible secret.md is rejected with 403 for keep/replace/detect (no id/metadata leak), while rename skips past it.
    for (const conflict of ['keep', 'replace', 'detect'] as const) {
      const res = await call('POST', `/bases/${eng.id}/documents`, {
        cookie: syncCookie,
        body: { fileName: 'secret.md', contentBase64: b64, parentDirectoryId: teamDir.id, conflict },
      })
      expect(res.status).toBe(403)
      expect(res.text).not.toContain(deniedFile.id)
    }
    const batchDetect = await call('POST', `/bases/${eng.id}/files-batch`, {
      cookie: syncCookie,
      body: { files: [{ fileName: 'secret.md' }], parentDirectoryId: teamDir.id, conflict: 'detect' },
    })
    expect(batchDetect.status).toBe(403)
    const renamed = await call<{ id: string; fileName?: string; rawText?: string }>('POST', `/bases/${eng.id}/documents`, {
      cookie: syncCookie,
      body: { fileName: 'secret.md', contentBase64: b64, parentDirectoryId: teamDir.id, conflict: 'rename' },
    })
    expect(renamed.status).toBe(200)
    expect(renamed.data?.value?.fileName).toBe('secret_1.md')
    expect(store.getDocument(deniedFile.id)?.rawText).toContain('secret payroll data')
    await vi.waitFor(() => expect((service as unknown as { indexing: Map<string, unknown> }).indexing.size).toBe(0))

    // 1c. Non-settings caller cannot replace SMB/path-bound file or SharePoint-managed item via manual upload.
    expect((await call('POST', `/bases/${eng.id}/documents`, {
      cookie: syncCookie,
      body: { fileName: 'allowed.md', contentBase64: b64, parentDirectoryId: teamDir.id, conflict: 'replace' },
    })).status).toBe(403)
    expect((await call('POST', `/bases/${spo.id}/documents`, {
      cookie: syncCookie,
      body: { fileName: 'policy.md', contentBase64: b64, conflict: 'replace' },
    })).status).toBe(403)

    // 2. Mutation endpoints redact internal fields (acl, pendingSourceChildren, relocationRoots, sharePoint*, rawText) and sourcePath for non-settings users.
    const patchedAllowed = await call<Record<string, unknown>>('PATCH', `/documents/${allowedFile.id}`, {
      cookie: syncCookie,
      body: { title: 'allowed-renamed.md' },
    })
    expect(patchedAllowed.status).toBe(200)
    expect(patchedAllowed.data?.value?.acl).toBeUndefined()
    expect(patchedAllowed.data?.value?.rawText).toBeUndefined()
    expect(patchedAllowed.data?.value?.sourcePath).toBeUndefined()
    expect(patchedAllowed.data?.value?.bound).toBe(true)

    // PATCH on a bound directory redacts lastDirectorySync.error, pendingSourceChildren, relocationRoots, and sourcePath for non-settings/partial callers.
    const patchedTeamSync = await call<{
      lastDirectorySync?: { error?: string; failed: number }
      pendingSourceChildren?: unknown
      relocationRoots?: unknown
      sourcePath?: string
      bound?: boolean
    }>('PATCH', `/documents/${teamDir.id}`, {
      cookie: syncCookie,
      body: { title: 'team-renamed' },
    })
    expect(patchedTeamSync.status).toBe(200)
    expect(patchedTeamSync.data?.value?.lastDirectorySync?.error).toBeUndefined()
    expect(patchedTeamSync.data?.value?.lastDirectorySync?.failed).toBe(1)
    expect(patchedTeamSync.data?.value?.pendingSourceChildren).toBeUndefined()
    expect(patchedTeamSync.data?.value?.relocationRoots).toBeUndefined()
    expect(patchedTeamSync.data?.value?.sourcePath).toBeUndefined()
    expect(patchedTeamSync.data?.value?.bound).toBe(true)
    expect(patchedTeamSync.text).not.toContain('secret.md')

    // Admin with full subtree access still sees lastDirectorySync.error on PATCH.
    const patchedTeamBob = await call<{ lastDirectorySync?: { error?: string } }>('PATCH', `/documents/${teamDir.id}`, {
      cookie: bobCookie,
      body: { title: 'team' },
    })
    expect(patchedTeamBob.status).toBe(200)
    expect(patchedTeamBob.data?.value?.lastDirectorySync?.error).toContain('EACCES')

    const patchedSp = await call<Record<string, unknown>>('PATCH', `/documents/${spFile.id}`, {
      cookie: syncCookie,
      body: { title: 'policy-renamed.md' },
    })
    expect(patchedSp.status).toBe(200)
    expect(patchedSp.data?.value?.acl).toBeUndefined()
    expect(patchedSp.data?.value?.sharePointItemId).toBeUndefined()
    expect(patchedSp.data?.value?.sharePointPath).toBeUndefined()
    expect(patchedSp.data?.value?.rawText).toBeUndefined()

    const createdText = await call<Record<string, unknown>>('POST', `/bases/${eng.id}/documents`, {
      cookie: syncCookie,
      body: { title: 'plain-note', content: 'body should not echo as rawText' },
    })
    expect(createdText.status).toBe(200)
    expect(createdText.data?.value?.rawText).toBeUndefined()

    // 3. Subtree ACL enforcement on delete, reindex, delete-impact; settings required for rescan/bound-path reindex; redaction on rescan/document-page/reindex-job.
    expect((await call('DELETE', `/documents/${teamDir.id}?recursive=true`, { cookie: syncCookie })).status).toBe(403)
    expect((await call('DELETE', '/documents', { cookie: syncCookie, body: { ids: [teamDir.id], recursive: true } })).status).toBe(403)
    expect((await call('POST', `/documents/${teamDir.id}/reindex`, { cookie: syncCookie, body: {} })).status).toBe(403)
    expect((await call('POST', '/documents/reindex', { cookie: syncCookie, body: { ids: [teamDir.id] } })).status).toBe(403)
    expect((await call('GET', `/documents/${teamDir.id}/delete-impact`, { cookie: syncCookie })).status).toBe(403)

    // Host rescan & bound-path reindex require 'settings' even when leaf itself is accessible.
    expect((await call('POST', `/documents/${teamDir.id}/rescan`, { cookie: syncCookie, body: { runId: 'r1' } })).status).toBe(403)
    expect((await call('POST', `/documents/${allowedFile.id}/reindex`, { cookie: syncCookie, body: {} })).status).toBe(403)
    expect((await call('POST', '/documents/reindex', { cookie: syncCookie, body: { ids: [allowedFile.id] } })).status).toBe(403)

    // GET /documents/:id/rescan and document-page scans redact lastPath and last.error for partial/non-settings callers.
    const syncRescan = await call<{ active?: { lastPath?: string }; last?: { error?: string } }>('GET', `/documents/${teamDir.id}/rescan`, { cookie: syncCookie })
    expect(syncRescan.status).toBe(200)
    expect(syncRescan.data?.value?.active?.lastPath).toBeUndefined()
    expect(syncRescan.data?.value?.last?.error).toBeUndefined()
    expect(syncRescan.text).not.toContain('secret.md')

    const syncPage = await call<{ scans: Array<{ lastPath?: string }> }>('GET', `/bases/${eng.id}/document-page?page=0&size=20`, { cookie: syncCookie })
    expect(syncPage.status).toBe(200)
    expect(syncPage.data?.value?.scans[0]?.lastPath).toBeUndefined()
    expect(syncPage.text).not.toContain('secret.md')

    // Admin with full subtree access still sees active.lastPath and last.error.
    const bobRescan = await call<{ active?: { lastPath?: string }; last?: { error?: string } }>('GET', `/documents/${teamDir.id}/rescan`, { cookie: bobCookie })
    expect(bobRescan.status).toBe(200)
    expect(bobRescan.data?.value?.active?.lastPath).toBe('secret.md')
    expect(bobRescan.data?.value?.last?.error).toContain('EACCES')

    // POST /bases/:id/reindex requires full base access AND 'settings' when any document has a host sourcePath.
    expect((await call('POST', `/bases/${eng.id}/reindex`, { cookie: syncCookie, body: {} })).status).toBe(403)
    const boundShared = await service.createBase({ name: 'BoundShared', config: { shared: true } })
    const boundSharedDoc = await service.addTextDocument({ baseId: boundShared.id, title: 'bound.md', content: 'bound host doc' })
    await store.putDocument({ ...store.getDocument(boundSharedDoc.id)!, sourceType: 'file', fileName: 'bound.md', sourcePath: '/srv/shared/bound.md' })
    // Even though syncer has full base access on boundShared, host-disk reindex still requires 'settings' (403).
    expect((await call('POST', `/bases/${boundShared.id}/reindex`, { cookie: syncCookie, body: {} })).status).toBe(403)
    const bobBaseReindex = await call<{ jobId: string }>('POST', `/bases/${boundShared.id}/reindex`, { cookie: bobCookie, body: {} })
    expect(bobBaseReindex.status).toBe(200)
    if (bobBaseReindex.data?.value?.jobId) {
      service.cancelReindexJob(bobBaseReindex.data.value.jobId)
      await vi.waitFor(() => expect(service.reindexJobStatus(bobBaseReindex.data!.value!.jobId)?.done).toBe(true))
    }
    await vi.waitFor(() => expect((service as unknown as { indexing: Map<string, unknown> }).indexing.size).toBe(0))

    // Audit #6A-1: GET /bases, GET /bases/:id/documents, GET /documents/:id, listDocuments(baseId, true), and getDocumentFor
    // strip lastDirectorySync.error and directoryScan.lastPath while preserving bound: true.
    const syncBasesList = await call<Array<{ id: string; sourceInfo?: Array<{ sourceId: string; lastDirectorySync?: { error?: string }; sourcePath?: string; bound?: boolean }> }>>('GET', '/bases', { cookie: syncCookie })
    expect(syncBasesList.status).toBe(200)
    expect(syncBasesList.text).not.toContain('EACCES')
    expect(syncBasesList.text).not.toContain('secret.md')
    const syncEngSources = syncBasesList.data?.value?.find(b => b.id === eng.id)?.sourceInfo
    expect(syncEngSources?.[0]?.lastDirectorySync?.error).toBeUndefined()
    expect(syncEngSources?.[0]?.sourcePath).toBeUndefined()
    expect(syncEngSources?.[0]?.bound).toBe(true)
    // Audit #9A-3: listBasesFor preserves { kind: 'sharepoint' } in sourceInfo even when ACL filtering narrows visible docs.
    const spoHiddenDoc = await service.addTextDocument({ baseId: spo.id, title: 'hidden-sp.md', content: 'hidden sharepoint doc' })
    await store.putDocument({
      ...store.getDocument(spoHiddenDoc.id)!,
      sharePointDriveId: 'drive-sp',
      sharePointItemId: 'item-hidden',
      acl: [{ kind: 'user', principal: 'bob', permission: 'read' }],
    })
    const syncBasesAfterSp = await call<Array<{ id: string; sourceInfo?: Array<{ kind: string; sourceId: string; text: string }> }>>('GET', '/bases', { cookie: syncCookie })
    const syncSpoSources = syncBasesAfterSp.data?.value?.find(b => b.id === spo.id)?.sourceInfo
    expect(syncSpoSources?.[0]?.kind).toBe('sharepoint')
    expect(syncSpoSources?.[0]?.sourceId).toBe('drive-sp')

    const syncDocsList = await call<Array<{ id: string; directoryScan?: { lastPath?: string }; lastDirectorySync?: { error?: string }; sourcePath?: string; bound?: boolean }>>('GET', `/bases/${eng.id}/documents`, { cookie: syncCookie })
    expect(syncDocsList.status).toBe(200)
    const syncTeamRow = syncDocsList.data?.value?.find(d => d.id === teamDir.id)
    expect(syncTeamRow?.directoryScan?.lastPath).toBeUndefined()
    expect(syncTeamRow?.lastDirectorySync?.error).toBeUndefined()
    expect(syncTeamRow?.sourcePath).toBeUndefined()
    expect(syncTeamRow?.bound).toBe(true)

    const syncTeamDetail = await call<{ lastDirectorySync?: { error?: string }; sourcePath?: string; bound?: boolean }>('GET', `/documents/${teamDir.id}`, { cookie: syncCookie })
    expect(syncTeamDetail.status).toBe(200)
    expect(syncTeamDetail.data?.value?.lastDirectorySync?.error).toBeUndefined()
    expect(syncTeamDetail.data?.value?.sourcePath).toBeUndefined()
    expect(syncTeamDetail.data?.value?.bound).toBe(true)

    const boundSharedDir = await service.createDirectory(boundShared.id, 'shared-dir')
    await store.putDocument({
      ...store.getDocument(boundSharedDir.id)!,
      sourcePath: '/srv/shared/dir',
      lastDirectorySync: { runId: 'r-sh', startedAt: 1, finishedAt: 2, status: 'failed', created: 0, updated: 0, unchanged: 0, deleted: 0, failed: 1, error: 'ENOENT /srv/shared/dir/priv.pdf' },
    })
    internals.directoryScans.set(boundSharedDir.id, { runId: 'scan-sh', items: [{ relativePath: 'priv.pdf' }], result: Promise.resolve() })
    const toolSharedDocs = service.listDocuments(boundShared.id, true)
    const toolSharedDir = toolSharedDocs.find(d => d.id === boundSharedDir.id)
    expect(toolSharedDir?.sourcePath).toBeUndefined()
    expect(toolSharedDir?.bound).toBe(true)
    expect(toolSharedDir?.lastDirectorySync?.error).toBeUndefined()
    expect(toolSharedDir?.directoryScan?.lastPath).toBeUndefined()
    const toolSharedBase = service.listBases([boundShared.id], true)[0]
    expect(toolSharedBase?.sourceInfo?.every(s => s.lastDirectorySync?.error === undefined)).toBe(true)

    // Audit #6A-2: bulkReindex / base reindex with mode: 'reparse' succeeds for 'sync'-only users on bound dirs/bases without host rescan.
    const boundChild = await service.addTextDocument({ baseId: boundShared.id, title: 'child.md', content: 'reparseable child text', parentDirectoryId: boundSharedDir.id })
    await store.putDocument({ ...store.getDocument(boundChild.id)!, sourceType: 'file', fileName: 'child.md', sourcePath: '/srv/shared/dir/child.md' })
    const syncBulkReparse = await call<{ reindexed: number; failed: number }>('POST', '/documents/reindex', {
      cookie: syncCookie,
      body: { ids: [boundSharedDir.id], mode: 'reparse' },
    })
    expect(syncBulkReparse.status).toBe(200)
    expect(syncBulkReparse.data?.value?.reindexed).toBe(1)
    expect(syncBulkReparse.data?.value?.failed).toBe(0)

    const syncBaseReparse = await call<{ jobId: string }>('POST', `/bases/${boundShared.id}/reindex`, {
      cookie: syncCookie,
      body: { mode: 'reparse' },
    })
    expect(syncBaseReparse.status).toBe(200)
    if (syncBaseReparse.data?.value?.jobId) {
      service.cancelReindexJob(syncBaseReparse.data.value.jobId)
      await vi.waitFor(() => expect(service.reindexJobStatus(syncBaseReparse.data!.value!.jobId)?.done).toBe(true))
    }
    await vi.waitFor(() => expect((service as unknown as { indexing: Map<string, unknown> }).indexing.size).toBe(0))

    // Audit #8A-1: restoreBase preserves SMB sourcePath/sourceHash/fileSize on directories & files (stripping transient sync state)
    // so restored SMB bases continue enforcing per-user AD ACLs instead of exposing denied documents.
    await store.putDocument({
      ...store.getDocument(teamDir.id)!,
      syncIntervalMinutes: 15,
      relocatingSource: true,
    })
    const restoredEng = await call<{ id: string }>('POST', `/bases/${eng.id}/restore`, {
      cookie: bobCookie,
      body: { name: 'Engineering Restored', config: { searchMode: 'lexical' } },
    })
    expect(restoredEng.status).toBe(200)
    const restoredEngId = restoredEng.data!.value!.id
    const restoredEngDocs = store.listDocuments(restoredEngId)
    const restoredTeamDir = restoredEngDocs.find(d => d.sourceType === 'directory' && d.title === 'team')!
    expect(restoredTeamDir.sourcePath).toBe('/srv/kb/team')
    expect(restoredTeamDir.syncIntervalMinutes).toBeUndefined()
    expect(restoredTeamDir.lastDirectorySync).toBeUndefined()
    expect(restoredTeamDir.pendingSourceChildren).toBeUndefined()
    expect(restoredTeamDir.relocatingSource).toBeUndefined()
    const restoredSecret = restoredEngDocs.find(d => d.fileName === 'secret.md')!
    expect(restoredSecret.sourcePath).toBe('/srv/kb/team/secret.md')
    expect(restoredSecret.sourceHash).toBe(hash)
    // Syncer is still denied restoredSecret in the restored SMB base!
    const syncRestoredDocs = await call<Array<{ id: string; fileName?: string }>>('GET', `/bases/${restoredEngId}/documents`, { cookie: syncCookie })
    expect(syncRestoredDocs.status).toBe(200)
    expect(syncRestoredDocs.data?.value?.some(d => d.id === restoredSecret.id)).toBe(false)
    expect(syncRestoredDocs.data?.value?.some(d => d.fileName === 'allowed.md')).toBe(true)

    // Audit #10A: per-user storageLimitBytes (PUT /admin/users/:userId) enforces HTTP 413 storage_quota_exceeded
    // for non-admin users on text writes, file uploads, batch uploads, and directory creation while exempting admins ('settings').
    expect((await call('PUT', '/admin/users/syncer', { cookie: bobCookie, body: { storageLimitBytes: 0 } })).status).toBe(200)
    const quotaText = await call('POST', `/bases/${boundShared.id}/documents`, {
      cookie: syncCookie,
      body: { title: 'over-quota-note', content: 'blocked by quota' },
    })
    expect(quotaText.status).toBe(413)
    expect(quotaText.data?.error?.code).toBe('storage_quota_exceeded')

    const quotaFile = await call('POST', `/bases/${boundShared.id}/documents`, {
      cookie: syncCookie,
      body: { fileName: 'over-quota.md', contentBase64: b64 },
    })
    expect(quotaFile.status).toBe(413)
    expect(quotaFile.data?.error?.code).toBe('storage_quota_exceeded')

    const quotaBatch = await call('POST', `/bases/${boundShared.id}/files-batch`, {
      cookie: syncCookie,
      body: { files: [{ fileName: 'batch-quota.md', contentBase64: b64 }] },
    })
    expect(quotaBatch.status).toBe(413)
    expect(quotaBatch.data?.error?.code).toBe('storage_quota_exceeded')

    const quotaDir = await call('POST', `/bases/${boundShared.id}/directories`, {
      cookie: syncCookie,
      body: { title: 'over-quota-dir' },
    })
    expect(quotaDir.status).toBe(413)
    expect(quotaDir.data?.error?.code).toBe('storage_quota_exceeded')

    // Admin ('settings') is exempt even if storageLimitBytes: 0 is set on the admin account.
    expect((await call('PUT', '/admin/users/bob', { cookie: bobCookie, body: { storageLimitBytes: 0 } })).status).toBe(200)
    expect((await call('POST', `/bases/${boundShared.id}/documents`, {
      cookie: bobCookie,
      body: { title: 'admin-bypass-note', content: 'admin exempt from user quota' },
    })).status).toBe(200)
    // Clearing quota restores syncer writes.
    expect((await call('PUT', '/admin/users/syncer', { cookie: bobCookie, body: { storageLimitBytes: null } })).status).toBe(200)
    expect((await call('POST', `/bases/${boundShared.id}/documents`, {
      cookie: syncCookie,
      body: { title: 'post-quota-note', content: 'allowed after clearing quota' },
    })).status).toBe(200)

    // Audit #11A-1: concurrent/queued uploads honor placeholder quotaReservedBytes and per-user serialization.
    // Compute syncer's current usage and set a limit with headroom for exactly ONE file upload (~5 KiB), not two.
    const currentUsage = (service as unknown as { userStorageUsageBytes: (id: string) => number }).userStorageUsageBytes('syncer')
    const oneFileBodyA = Buffer.from('concurrent upload payload alpha', 'utf8').toString('base64')
    const oneFileBodyB = Buffer.from('concurrent upload payload beta', 'utf8').toString('base64')
    expect((await call('PUT', '/admin/users/syncer', { cookie: bobCookie, body: { storageLimitBytes: currentUsage + 6000 } })).status).toBe(200)
    const [concA, concB] = await Promise.all([
      call<{ id: string }>('POST', `/bases/${boundShared.id}/documents`, { cookie: syncCookie, body: { fileName: 'conc-a.md', contentBase64: oneFileBodyA } }),
      call<{ id: string }>('POST', `/bases/${boundShared.id}/documents`, { cookie: syncCookie, body: { fileName: 'conc-b.md', contentBase64: oneFileBodyB } }),
    ])
    const statuses = [concA.status, concB.status].sort((a, b) => a - b)
    expect(statuses).toEqual([200, 413])
    const rejected = concA.status === 413 ? concA : concB
    expect(rejected.data?.error?.code).toBe('storage_quota_exceeded')
    const accepted = concA.status === 200 ? concA : concB
    await vi.waitFor(() => expect((service as unknown as { indexing: Map<string, unknown> }).indexing.size).toBe(0))
    const settledDoc = store.getDocument(accepted.data!.value!.id)!
    expect(settledDoc.quotaReservedBytes).toBeUndefined()
    expect(settledDoc.importedBy).toBe('syncer')
    expect((await call('PUT', '/admin/users/syncer', { cookie: bobCookie, body: { storageLimitBytes: null } })).status).toBe(200)

    // Audit #11A-2: PUT /admin/users/:userId rejects empty patch (400), service principal (409), built-in local-admin/public disable (409), and self-disable (409).
    expect((await call('PUT', '/admin/users/syncer', { cookie: bobCookie, body: {} })).status).toBe(400)
    expect((await call('PUT', '/admin/users/service', { cookie: bobCookie, body: { storageLimitBytes: 100 } })).status).toBe(409)
    expect((await call('PUT', '/admin/users/local-admin', { cookie: bobCookie, body: { disabled: true } })).status).toBe(409)
    expect((await call('PUT', '/admin/users/public', { cookie: bobCookie, body: { disabled: true } })).status).toBe(409)
    expect((await call('PUT', '/admin/users/bob', { cookie: bobCookie, body: { disabled: true } })).status).toBe(409)

    // Audit #12A-1: POST /documents/:id/refresh and background attributed URL refresh enforce storageLimitBytes (413)
    // before writing raw bytes or committing, while admins ('settings') remain exempt.
    const urlDocId = crypto.randomUUID()
    await store.putDocument({
      id: urlDocId,
      baseId: boundShared.id,
      title: 'External Page',
      sourceType: 'url',
      url: 'https://refresh-quota.example/doc',
      importedBy: 'syncer',
      rawText: 'short initial text',
      charCount: 18,
      chunkCount: 1,
      createdAt: Date.now(),
    })
    const origFetch = globalThis.fetch
    const bigBody = '<h1>External Page</h1><p>' + 'expanded payload '.repeat(800) + '</p>'
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (String(input).startsWith('https://refresh-quota.example/')) {
        return new Response(bigBody, { status: 200, headers: { 'content-type': 'text/html' } })
      }
      return origFetch(input, init)
    }))
    const usageBeforeRefresh = (service as unknown as { userStorageUsageBytes: (id: string) => number }).userStorageUsageBytes('syncer')
    // Set limit slightly above current usage (enough for current doc, too tight for the expanded refresh delta).
    expect((await call('PUT', '/admin/users/syncer', { cookie: bobCookie, body: { storageLimitBytes: usageBeforeRefresh + 100 } })).status).toBe(200)
    const blockedRefresh = await call('POST', `/documents/${urlDocId}/refresh`, { cookie: syncCookie, body: {} })
    expect(blockedRefresh.status).toBe(413)
    expect(blockedRefresh.data?.error?.code).toBe('storage_quota_exceeded')
    expect(store.getDocument(urlDocId)?.rawText).toBe('short initial text')
    // Background/attributed refresh (no explicit actor) also enforces the attributed owner's quota.
    await expect(service.refreshUrlDocument(urlDocId)).rejects.toMatchObject({ status: 413, code: 'storage_quota_exceeded' })
    // Admin ('settings') refresh succeeds despite syncer's quota and reattributes importedBy to bob (Audit #13A).
    const adminRefresh = await call<{ changed: boolean }>('POST', `/documents/${urlDocId}/refresh`, { cookie: bobCookie, body: {} })
    expect(adminRefresh.status).toBe(200)
    expect(adminRefresh.data?.value?.changed).toBe(true)
    expect(store.getDocument(urlDocId)?.importedBy).toBe('bob')
    const usageAfterAdminRefresh = (service as unknown as { userStorageUsageBytes: (id: string) => number }).userStorageUsageBytes('syncer')
    expect(usageAfterAdminRefresh).toBeLessThan(usageBeforeRefresh)
    expect((await call('PUT', '/admin/users/syncer', { cookie: bobCookie, body: { storageLimitBytes: null } })).status).toBe(200)
    vi.unstubAllGlobals()

    const syncReindexJob = await call<{ current: string; errors: unknown[] }>('GET', '/reindex/reindex-eng', { cookie: syncCookie })
    expect(syncReindexJob.status).toBe(200)
    expect(syncReindexJob.data?.value?.current).toBe('')
    expect(syncReindexJob.data?.value?.errors).toEqual([])
    const bobReindexJob = await call<{ current: string; errors: unknown[] }>('GET', '/reindex/reindex-eng', { cookie: bobCookie })
    expect(bobReindexJob.status).toBe(200)
    expect(bobReindexJob.data?.value?.current).toBe('secret.md')
    expect(bobReindexJob.data?.value?.errors).toHaveLength(1)

    // 4 & 6. 'settings'-only user can call read-only model discovery + dimension probe + import-directory status, but not model mutations.
    expect((await call('GET', '/model-suggestions', { cookie: setterCookie })).status).toBe(200)
    expect((await call('GET', '/local-models', { cookie: setterCookie })).status).toBe(200)
    expect((await call('POST', '/local-models/download?model=x', { cookie: setterCookie, body: {} })).status).toBe(403)
    expect((await call('POST', '/local-ollama/pull', { cookie: setterCookie, body: { model: 'nomic-embed-text' } })).status).toBe(403)
    expect((await call('GET', '/import-directory/dir-eng', { cookie: setterCookie })).status).toBe(200)

    // 5. Masked embeddingApiKey: "" falls back to saved config.embeddingApiKey when probing same saved endpoint, never on different endpoint.
    const seenAuthHeaders: string[] = []
    const probeServer = createServer((req, res) => {
      seenAuthHeaders.push(String(req.headers.authorization ?? ''))
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3, 0.4] }] }))
    })
    await new Promise<void>(resolve => probeServer.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => probeServer.close(() => resolve())))
    const addr = probeServer.address()
    const probePort = typeof addr === 'object' && addr !== null ? addr.port : 0
    const probeUrl = `http://127.0.0.1:${probePort}/v1`
    await service.setConfig({
      embeddingProvider: 'openai',
      embeddingBaseUrl: probeUrl,
      embeddingModel: 'text-embedding-3-small',
      embeddingApiKey: 'saved-secret-key',
    })
    const sameProbe = await call<number>('POST', '/probe-embedding-dimensions', {
      cookie: setterCookie,
      body: { provider: 'openai', baseUrl: probeUrl, model: 'text-embedding-3-large', apiKey: '' },
    })
    expect(sameProbe.status).toBe(200)
    expect(sameProbe.data?.value).toBe(4)
    expect(seenAuthHeaders.at(-1)).toBe('Bearer saved-secret-key')

    const diffProbe = await call<number>('POST', '/probe-embedding-dimensions', {
      cookie: setterCookie,
      body: { provider: 'openai', baseUrl: `${probeUrl}/other`, model: 'text-embedding-3-large', apiKey: '' },
    })
    expect(diffProbe.status).toBe(200)
    expect(seenAuthHeaders.at(-1)).not.toContain('saved-secret-key')
  })
})

describe('Audit #16A: DNS rebinding Host/proxy guards and Sec-Fetch-Site/Origin CSRF enforcement', () => {
  const sendRaw = (port: number, method: string, path: string, headers: Record<string, string> = {}, body?: string) =>
    new Promise<{ status: number; body: string }>((resolve, reject) => {
      const req = httpRequest({ hostname: '127.0.0.1', port, method, path, headers }, (res) => {
        let data = ''
        res.on('data', chunk => { data += String(chunk) })
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }))
      })
      req.on('error', reject)
      if (body !== undefined) req.write(body)
      req.end()
    })

  it('rejects DNS rebinding Host, proxy forwarding headers, and cross-site/null-Origin CSRF in authMode=none while allowing legitimate local requests', async () => {
    const { baseUrl, call, service } = await startFixture({ authMode: 'none' })
    const port = Number(new URL(baseUrl).port)

    // DNS rebinding Host rejected on both /knowledge/bases and /knowledge/auth/status.
    expect((await sendRaw(port, 'GET', '/knowledge/bases', { host: 'evil.rebind.example' })).status).toBe(403)
    expect((await sendRaw(port, 'GET', '/knowledge/auth/status', { host: 'evil.rebind.example:8780' })).status).toBe(403)

    // Explicitly trusted host alias via DSH_KNOWLEDGE_TRUSTED_HOSTS is accepted.
    vi.stubEnv('DSH_KNOWLEDGE_TRUSTED_HOSTS', 'kb.local.test:8780')
    expect((await sendRaw(port, 'GET', '/knowledge/bases', { host: 'kb.local.test:8780' })).status).toBe(200)
    vi.unstubAllEnvs()

    // Proxy forwarding headers rejected in authMode=none.
    expect((await call('GET', '/bases', { headers: { 'x-forwarded-for': '203.0.113.5' } })).status).toBe(403)
    expect((await call('GET', '/bases', { headers: { forwarded: 'for=203.0.113.5' } })).status).toBe(403)
    expect((await call('GET', '/bases', { headers: { 'x-real-ip': '203.0.113.5' } })).status).toBe(403)

    // Cross-site / same-site Sec-Fetch-Site and null / mismatched Origin rejected on GET and POST in authMode=none.
    expect((await call('GET', '/bases', { headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    expect((await call('GET', '/bases', { headers: { 'sec-fetch-site': 'same-site' } })).status).toBe(403)
    expect((await call('GET', '/bases', { headers: { origin: 'null' } })).status).toBe(403)
    expect((await call('GET', '/bases', { headers: { origin: 'https://evil.example' } })).status).toBe(403)
    expect((await call('POST', '/bases', {
      body: { name: 'csrf' },
      headers: { origin: 'null' },
    })).status).toBe(403)
    expect((await call('POST', '/bases', {
      body: { name: 'csrf' },
      headers: { 'sec-fetch-site': 'same-site', origin: `http://127.0.0.1:${port}` },
    })).status).toBe(403)

    // Legitimate same-origin browser request and programmatic fetch without Origin/Sec-Fetch-Site pass through.
    expect((await call('GET', '/bases', {
      headers: { 'sec-fetch-site': 'same-origin', origin: `http://127.0.0.1:${port}` },
    })).status).toBe(200)
    expect((await call('GET', '/bases')).status).toBe(200)
    expect((await call('POST', '/bases', {
      body: { name: 'legit-local' },
      headers: { 'sec-fetch-site': 'same-origin', origin: `http://127.0.0.1:${port}` },
    })).status).toBe(200)

    // Non-loopback remote socket rejected, while synthetic test requests (req.socket === undefined) pass through.
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('Expected prefix route')
    const invokeSynthetic = async (reqOverrides: Partial<IncomingMessage>) => {
      let status = 0
      const done = new Promise<void>(resolve => {
        const res = {
          destroyed: false,
          writableEnded: false,
          headersSent: false,
          setHeader: () => {},
          writeHead: (code: number) => { status = code; res.headersSent = true; return res },
          end: () => { res.writableEnded = true; resolve(); return res },
          once: () => res,
          destroy: () => { res.destroyed = true; resolve() },
        }
        void route.handler({
          method: 'GET',
          url: '/knowledge/auth/status',
          headers: {},
          ...reqOverrides,
        } as unknown as IncomingMessage, res as unknown as import('node:http').ServerResponse)
      })
      await done
      return status
    }
    expect(await invokeSynthetic({ socket: { remoteAddress: '192.0.2.50' } as IncomingMessage['socket'] })).toBe(403)
    expect(await invokeSynthetic({ socket: undefined })).toBe(200)
  })

  it('rejects cross-site, same-site, and null/mismatched Origin CSRF on non-GET/HEAD requests in authMode=local', async () => {
    const { service, baseUrl, call } = await startFixture({ authMode: 'local' })
    const port = Number(new URL(baseUrl).port)
    const setupToken = service.auth.bootstrapToken()
    const created = await call('POST', '/auth/password', {
      body: { password: 'correct horse battery staple', setupToken },
    })
    expect(created.status).toBe(200)
    const cookie = extractCookie(created.headers)

    // Cross-site/same-site/Origin:null rejected BEFORE /knowledge/auth and route dispatch.
    expect((await call('POST', '/auth/logout', { cookie, headers: { 'sec-fetch-site': 'cross-site' } })).status).toBe(403)
    expect((await call('POST', '/auth/logout', { cookie, headers: { 'sec-fetch-site': 'same-site' } })).status).toBe(403)
    expect((await call('POST', '/auth/logout', { cookie, headers: { origin: 'null' } })).status).toBe(403)
    expect((await call('PUT', '/config', { cookie, body: { topK: 5 }, headers: { origin: 'https://evil.example' } })).status).toBe(403)

    // Same-origin mutation passes, and DSH_KNOWLEDGE_PUBLIC_ORIGIN is accepted as a matching Origin.
    expect((await call('PUT', '/config', {
      cookie,
      body: { topK: 7 },
      headers: { 'sec-fetch-site': 'same-origin', origin: `http://127.0.0.1:${port}` },
    })).status).toBe(200)

    vi.stubEnv('DSH_KNOWLEDGE_PUBLIC_ORIGIN', 'https://kb.corp.example')
    expect((await call('PUT', '/config', {
      cookie,
      body: { topK: 9 },
      headers: { 'sec-fetch-site': 'same-origin', origin: 'https://kb.corp.example' },
    })).status).toBe(200)
    expect((await call('PUT', '/config', {
      cookie,
      body: { topK: 9 },
      headers: { 'sec-fetch-site': 'same-origin', origin: 'https://other.corp.example' },
    })).status).toBe(403)
  })

  it('sends x-dsh-knowledge-management header on non-GET requests in KnowledgeApi', async () => {
    const seen: Array<{ method: string; headers: Record<string, string> }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      seen.push({
        method: String(init?.method ?? 'GET'),
        headers: (init?.headers ?? {}) as Record<string, string>,
      })
      return new Response(JSON.stringify({ ok: true, value: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))
    const api = new KnowledgeApi()
    await api.listBases()
    await api.createGroup('engineering')
    expect(seen[0]?.method).toBe('GET')
    expect(seen[0]?.headers['x-dsh-knowledge-management']).toBeUndefined()
    expect(seen[1]?.method).toBe('POST')
    expect(seen[1]?.headers['x-dsh-knowledge-management']).toBe('1')
  })

  it('Audit #17A: fails closed on HTTP/1.0 missing Host and TCP-RST lost remoteAddress while capturing peerAddress synchronously', async () => {
    const { baseUrl, service } = await startFixture({ authMode: 'none' })
    const port = Number(new URL(baseUrl).port)

    // Raw HTTP/1.0 request without a Host header must be rejected with 403.
    const rawResponse = await new Promise<string>((resolve, reject) => {
      const socket = tcpConnect(port, '127.0.0.1', () => {
        socket.write('GET /knowledge/bases HTTP/1.0\r\n\r\n')
      })
      let data = ''
      socket.on('data', chunk => { data += chunk.toString('utf8') })
      socket.on('end', () => resolve(data))
      socket.on('error', reject)
    })
    expect(rawResponse).toMatch(/^HTTP\/1\.1 403 /)

    // Real socket object whose remoteAddress is already undefined (TCP RST before handler) fails closed with 403.
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('Expected prefix route')
    const invokeWithSocket = async (
      socketObj: { remoteAddress?: string } | undefined,
      headers: Record<string, string> = {},
      onBeforeReady?: () => void,
    ) => {
      let releaseReady!: () => void
      const origWhenReady = service.whenReady.bind(service)
      if (onBeforeReady) {
        vi.spyOn(service, 'whenReady').mockImplementationOnce(async () => {
          onBeforeReady()
          await new Promise<void>(resolve => { releaseReady = resolve })
          return origWhenReady()
        })
      }
      let status = 0
      const done = new Promise<void>(resolve => {
        const res = {
          destroyed: false,
          writableEnded: false,
          headersSent: false,
          setHeader: () => {},
          writeHead: (code: number) => { status = code; res.headersSent = true; return res },
          end: () => { res.writableEnded = true; resolve(); return res },
          once: () => res,
          destroy: () => { res.destroyed = true; resolve() },
        }
        void route.handler({
          method: 'GET',
          url: '/knowledge/auth/status',
          headers,
          socket: socketObj,
        } as unknown as IncomingMessage, res as unknown as import('node:http').ServerResponse)
      })
      if (onBeforeReady) releaseReady()
      await done
      return status
    }

    expect(await invokeWithSocket({ remoteAddress: undefined }, { host: '127.0.0.1:8780' })).toBe(403)
    expect(await invokeWithSocket({ remoteAddress: '127.0.0.1' }, {})).toBe(403)

    // Synchronous peerAddress capture: remoteAddress flipped from non-loopback to loopback during whenReady() is still rejected (403).
    const flippingRemote = { remoteAddress: '198.51.100.7' as string | undefined }
    expect(await invokeWithSocket(flippingRemote, { host: '127.0.0.1:8780' }, () => {
      flippingRemote.remoteAddress = '127.0.0.1'
    })).toBe(403)

    // Synchronous peerAddress capture: loopback peer whose socket clears during whenReady() still passes.
    const clearingLoopback = { remoteAddress: '127.0.0.1' as string | undefined }
    expect(await invokeWithSocket(clearingLoopback, { host: '127.0.0.1:8780' }, () => {
      clearingLoopback.remoteAddress = undefined
    })).toBe(200)
  })

  it('Audit #17A: redacts base secrets, host paths, delegated SharePoint metadata, and URL credentials for non-admins and masks verifier/webhook secrets on GET /config', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'kb-redact-17a-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const usersFile = join(dir, 'users.json')
    const policyFile = join(dir, 'policy.json')
    await writeFile(usersFile, JSON.stringify({
      users: {
        reader: { password: 'reader-password', groups: ['KB-Readers'], paths: ['**'] },
        admin: { password: 'admin-password', groups: ['KB-Readers', 'KB-Admins'], paths: ['**'] },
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
      evidenceVerifierApiKey: 'sk-verifier-secret',
    })
    await service.setConfig({ notificationWebhookUrl: 'https://hooks.corp.example/secret-token' } as unknown as Partial<Config>)
    const base = await service.createBase({
      name: 'Sensitive Config Base',
      config: {
        shared: true,
        embeddingBaseUrl: 'https://user:embed-pass@embed.corp.example/v1?api_key=leak#frag',
        rerankBaseUrl: 'https://user:rerank-pass@rerank.corp.example/v1?token=leak',
        mineruApiHost: 'https://user:mineru-pass@mineru.corp.example/api?k=1',
        mineruLocalUrl: 'http://admin:local-pass@127.0.0.1:8000/parse?secret=1',
        imageCaptionBaseUrl: 'https://user:cap-pass@caption.corp.example/v1?key=1',
        smb: { server: 'files.corp', share: 'Docs', prefix: 'Team', localRoot: '/srv/private/host-mount', verifyFiles: 'open' },
        sharepoint: {
          target: 'https://tenant.sharepoint.com/sites/eng',
          driveId: 'drive-1',
          deltaToken: 'tok-secret',
          deltaLink: 'https://graph.microsoft.com/delta?token=1',
          continuation: { pageUrl: 'https://graph.microsoft.com/next' },
          reconciliation: { startedAt: 1, seen: [] },
        },
        notificationWebhookUrl: 'https://hooks.corp.example/base-webhook-secret',
        ovModelDir: '/opt/openvino/private-models',
        ovPython: '/opt/openvino/venv/bin/python',
      } as unknown as Record<string, unknown>,
    })
    // Simulate persisted delegated OneDrive binding + uncompacted base-config secrets/paths in the store.
    const internalStore = (service as unknown as {
      store: { getBase: (id: string) => Record<string, unknown> | undefined; putBase: (b: Record<string, unknown>) => Promise<void> }
    }).store
    const storedBase = internalStore.getBase(base.id)!
    const storedConfig = { ...(storedBase.config as Record<string, unknown>) }
    storedConfig.notificationWebhookUrl = 'https://hooks.corp.example/base-webhook-secret'
    storedConfig.ovModelDir = '/opt/openvino/private-models'
    storedConfig.ovPython = '/opt/openvino/venv/bin/python'
    storedConfig.sharepoint = {
      ...(storedConfig.sharepoint as Record<string, unknown>),
      delegated: { userId: 'mock:reader', homeAccountId: 'acct-1' },
      lastSync: {
        startedAt: 100,
        finishedAt: 200,
        status: 'failed',
        created: 0,
        updated: 0,
        unchanged: 0,
        deleted: 0,
        failed: 1,
        error: 'Graph 403 internal tenant trace /srv/secret-sp-error',
      },
    }
    await internalStore.putBase({ ...storedBase, config: storedConfig })
    vi.spyOn((service as unknown as { oneDrive: { allowsBase: () => boolean } }).oneDrive, 'allowsBase').mockReturnValue(true)

    const readerLogin = await call('POST', '/auth/login', { body: { username: 'reader', password: 'reader-password' } })
    const readerCookie = extractCookie(readerLogin.headers)
    const adminLogin = await call('POST', '/auth/login', { body: { username: 'admin', password: 'admin-password' } })
    const adminCookie = extractCookie(adminLogin.headers)

    // Non-admin GET /knowledge/bases must strip secrets, host paths, delegated metadata, and URL credentials/queries.
    const readerBases = await call<Array<{ id: string; config?: Record<string, unknown> }>>('GET', '/bases', { cookie: readerCookie })
    expect(readerBases.status).toBe(200)
    const readerBase = readerBases.data?.value?.find(b => b.id === base.id)
    expect(readerBase?.config?.notificationWebhookUrl).toBeUndefined()
    expect(readerBase?.config?.ovModelDir).toBeUndefined()
    expect(readerBase?.config?.ovPython).toBeUndefined()
    expect((readerBase?.config?.smb as Record<string, unknown> | undefined)?.localRoot).toBeUndefined()
    expect((readerBase?.config?.smb as Record<string, unknown> | undefined)?.server).toBe('files.corp')
    const sp = readerBase?.config?.sharepoint as Record<string, unknown> | undefined
    expect(sp?.delegated).toBeUndefined()
    expect(sp?.deltaToken).toBeUndefined()
    expect(sp?.deltaLink).toBeUndefined()
    expect(sp?.continuation).toBeUndefined()
    expect(sp?.reconciliation).toBeUndefined()
    expect((sp?.lastSync as Record<string, unknown> | undefined)?.status).toBe('failed')
    expect((sp?.lastSync as Record<string, unknown> | undefined)?.error).toBeUndefined()
    expect(readerBase?.config?.embeddingBaseUrl).toBe('https://embed.corp.example/v1')
    expect(readerBase?.config?.rerankBaseUrl).toBe('https://rerank.corp.example/v1')
    expect(readerBase?.config?.mineruApiHost).toBe('https://mineru.corp.example/api')
    expect(readerBase?.config?.mineruLocalUrl).toBe('http://127.0.0.1:8000/parse')
    expect(readerBase?.config?.imageCaptionBaseUrl).toBe('https://caption.corp.example/v1')
    expect(readerBases.text).not.toContain('embed-pass')
    expect(readerBases.text).not.toContain('base-webhook-secret')
    expect(readerBases.text).not.toContain('/srv/private/host-mount')
    expect(readerBases.text).not.toContain('/opt/openvino/private-models')
    expect(readerBases.text).not.toContain('/srv/secret-sp-error')

    // Audit #18A: non-admin GET /knowledge/bases/:id/sharepoint/status strips delegated and lastSync.error (both nested and top-level), while admin retains error.
    const readerSpStatus = await call<{
      source?: Record<string, unknown>
      lastSync?: Record<string, unknown>
    }>('GET', `/bases/${base.id}/sharepoint/status`, { cookie: readerCookie })
    expect(readerSpStatus.status).toBe(200)
    expect(readerSpStatus.data?.value?.source?.delegated).toBeUndefined()
    expect(readerSpStatus.data?.value?.source?.deltaToken).toBeUndefined()
    expect((readerSpStatus.data?.value?.source?.lastSync as Record<string, unknown> | undefined)?.status).toBe('failed')
    expect((readerSpStatus.data?.value?.source?.lastSync as Record<string, unknown> | undefined)?.error).toBeUndefined()
    expect(readerSpStatus.data?.value?.lastSync?.status).toBe('failed')
    expect(readerSpStatus.data?.value?.lastSync?.error).toBeUndefined()
    expect(readerSpStatus.text).not.toContain('/srv/secret-sp-error')

    const adminSpStatus = await call<{
      source?: Record<string, unknown>
      lastSync?: Record<string, unknown>
    }>('GET', `/bases/${base.id}/sharepoint/status`, { cookie: adminCookie })
    expect(adminSpStatus.status).toBe(200)
    expect(adminSpStatus.data?.value?.lastSync?.error).toBe('Graph 403 internal tenant trace /srv/secret-sp-error')

    // Admin GET /knowledge/bases remains unredacted.
    const adminBases = await call<Array<{ id: string; config?: Record<string, unknown> }>>('GET', '/bases', { cookie: adminCookie })
    expect(adminBases.status).toBe(200)
    const adminBase = adminBases.data?.value?.find(b => b.id === base.id)
    expect((adminBase?.config?.smb as Record<string, unknown> | undefined)?.localRoot).toBe('/srv/private/host-mount')

    // Admin GET /knowledge/config never leaks verifier or webhook secrets, and maskConfigForHttp masks both with boolean flags.
    const cfg = await call<Record<string, unknown>>('GET', '/config', { cookie: adminCookie })
    expect(cfg.status).toBe(200)
    expect(cfg.text).not.toContain('sk-verifier-secret')
    expect(cfg.text).not.toContain('hooks.corp.example/secret-token')
    const masked = maskConfigForHttp({
      ...service.getConfig(),
      evidenceVerifierApiKey: 'sk-verifier-secret',
      notificationWebhookUrl: 'https://hooks.corp.example/secret-token',
    } as unknown as import('../src/knowledge/types.js').KnowledgeConfig, 'local')
    expect(masked.evidenceVerifierApiKey).toBe('')
    expect(masked.hasEvidenceVerifierApiKey).toBe(true)
    expect(masked.notificationWebhookUrl).toBe('')
    expect(masked.hasNotificationWebhookUrl).toBe(true)
  })
})
