/**
 * Delegated OneDrive connector, PKCE OAuth exchange, scope validation, and
 * sovereign cloud endpoint tests.
 */
import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { KnowledgeService } from '../src/knowledge/index.js'
import { hasReadScope } from '../src/knowledge/onedrive.js'
import { oneDriveEndpoints } from '../src/knowledge/onedrive-endpoints.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import type { SessionUser } from '../src/knowledge/auth/session.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const nativeFetch = fetch
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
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

describe('OneDrive scope validation and endpoint pinning', () => {
  it('accepts Files.Read alongside standard OIDC/identity scopes while rejecting write or cross-cloud scopes', () => {
    const scope = 'https://graph.microsoft.com/Files.Read'
    expect(hasReadScope(undefined, scope)).toBe(true)
    expect(hasReadScope('Files.Read', scope)).toBe(true)
    expect(hasReadScope('Files.Read User.Read openid profile email', scope)).toBe(true)
    expect(hasReadScope('https://graph.microsoft.com/Files.Read https://graph.microsoft.com/User.Read openid', scope)).toBe(true)
    expect(hasReadScope('Files.Read Files.ReadWrite', scope)).toBe(false)
    expect(hasReadScope('User.Read openid profile', scope)).toBe(false)
    expect(hasReadScope('https://graph.microsoft.us/Files.Read', scope)).toBe(false)
    expect(hasReadScope('Files.Read Mail.Read', scope)).toBe(false)
  })

  it('pins authorization, token, and download origins to the configured cloud', () => {
    expect(oneDriveEndpoints({})?.server.token_endpoint).toBe('https://login.microsoftonline.com/common/oauth2/v2.0/token')
    expect(oneDriveEndpoints({ sharepointBaseUrl: 'https://graph.microsoft.us/v1.0' })?.server.token_endpoint)
      .toBe('https://login.microsoftonline.us/common/oauth2/v2.0/token')
    expect(oneDriveEndpoints({
      sharepointBaseUrl: 'https://graph.microsoft.us/v1.0',
      sharepointTenantId: 'contoso-gov',
    })?.server.token_endpoint).toBe('https://login.microsoftonline.us/contoso-gov/oauth2/v2.0/token')
    expect(oneDriveEndpoints({
      sharepointBaseUrl: 'https://graph.microsoft.us/v1.0',
      sharepointTokenUrl: 'https://login.microsoftonline.com/common/oauth2/v2.0/token',
    })).toBeUndefined()
    const proxy = oneDriveEndpoints({
      sharepointBaseUrl: 'https://fixture.invalid/gateway/graph/',
      sharepointTokenUrl: 'https://identity.invalid/tenant/oauth2/v2.0/token',
    })
    expect(proxy?.scope).toBe('https://fixture.invalid/Files.Read')
  })
})

describe('Delegated OneDrive end-to-end flow', () => {
  it('completes PKCE auth with standard extra scopes, indexes one folder, isolates sessions, and disconnects cleanly', async () => {
    const root = await mkdtemp(join(tmpdir(), 'kb-onedrive-'))
    vi.stubEnv('DSH_KNOWLEDGE_ONEDRIVE_CLIENT_ID', '76c41c00-13ef-4f29-841b-8a522758b41c')
    const ctx = new Context()
    ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
    ctx.provide('storageDomain', { open: async () => fakeDomain() })
    const fiber = await ctx.plugin(KnowledgeService, {
      ...Config({} as Config),
      authMode: 'local',
      embeddingProvider: 'none',
      embeddingModel: '',
      chunkStorePath: join(root, 'chunks.sqlite'),
    })
    const service = ctx.get('knowledge') as KnowledgeService
    await service.whenReady()
    const route = knowledgeRoute(service)
    if (route.kind !== 'prefix') throw new Error('Expected prefix route')
    const server = createServer((req, res) => { void route.handler(req, res) })
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing server address')
    const origin = `http://127.0.0.1:${addr.port}`
    vi.stubEnv('DSH_KNOWLEDGE_ONEDRIVE_ORIGIN', origin)

    try {
      const owner: SessionUser = { id: 'owner', name: 'Owner', kind: 'local', groups: [], permissions: ['read', 'settings', 'sync'] }
      const other: SessionUser = { id: 'other', name: 'Other', kind: 'local', groups: [], permissions: ['read'] }
      const ownerToken = service.createSessionFor(owner, 300).token
      const otherToken = service.createSessionFor(other, 300).token
      const fileBytes = Buffer.from('# Aster\n\nPrivate delegated OneDrive note.')
      let challengeSeen = ''

      vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.startsWith(origin)) return nativeFetch(input, init)
        if (url === 'https://login.microsoftonline.com/common/oauth2/v2.0/token') {
          const body = new URLSearchParams(String(init?.body ?? ''))
          const verifier = body.get('code_verifier') ?? ''
          expect(createHash('sha256').update(verifier).digest('base64url')).toBe(challengeSeen)
          return Response.json({
            access_token: 'fixture-token',
            token_type: 'Bearer',
            expires_in: 3600,
            scope: 'Files.Read User.Read openid profile',
          })
        }
        if (url.endsWith('/me/drive?$select=id,driveType,owner')) {
          return Response.json({ id: 'drv-1', driveType: 'business', owner: { user: { displayName: 'Alice' } } })
        }
        if (url.includes('/root:/Demo?$select=')) {
          return Response.json({ id: 'fld-demo', name: 'Demo', folder: {}, parentReference: { driveId: 'drv-1', id: 'root' } })
        }
        if (url.includes('/items/fld-demo?$select=')) {
          return Response.json({ id: 'fld-demo', name: 'Demo', folder: {}, parentReference: { driveId: 'drv-1', id: 'root' } })
        }
        if (url.includes('/items/fld-demo/children?')) {
          return Response.json({
            value: [{
              id: 'item-1', name: 'aster.md', eTag: '"e1"', size: fileBytes.byteLength,
              file: { mimeType: 'text/markdown' }, parentReference: { driveId: 'drv-1', id: 'fld-demo' },
            }],
          })
        }
        if (url.includes('/items/fld-demo:/aster.md?$select=')) {
          return Response.json({
            id: 'item-1', name: 'aster.md', eTag: '"e1"', size: fileBytes.byteLength,
            file: { mimeType: 'text/markdown' }, parentReference: { driveId: 'drv-1', id: 'fld-demo' },
          })
        }
        if (url.includes('/items/fld-demo:/aster.md:/content')) {
          return new Response(fileBytes, { status: 200, headers: { 'content-length': String(fileBytes.byteLength) } })
        }
        return new Response(null, { status: 404 })
      })

      const api = async <T>(method: string, path: string, token: string, body?: unknown) => {
        const res = await nativeFetch(`${origin}/knowledge${path}`, {
          method,
          headers: {
            cookie: `dsh_kb_session=${token}`,
            ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
          },
          body: body !== undefined ? JSON.stringify(body) : undefined,
        })
        return { status: res.status, json: (await res.json()) as { ok: boolean; value?: T } }
      }

      // Callback HTML sets CSP nonce header.
      const cb = await nativeFetch(`${origin}/knowledge/onedrive/callback`)
      expect(cb.status).toBe(200)
      expect(cb.headers.get('content-security-policy')).toContain('script-src')

      const started = await api<{ url: string }>('POST', '/onedrive/start', ownerToken, {})
      expect(started.status).toBe(200)
      const authorize = new URL(started.json.value!.url)
      challengeSeen = authorize.searchParams.get('code_challenge') ?? ''
      const state = authorize.searchParams.get('state') ?? ''
      expect(authorize.searchParams.get('scope')).toBe('https://graph.microsoft.com/Files.Read')

      const completed = await api<{ phase: string; account?: string }>('POST', '/onedrive/complete', ownerToken, {
        callback: `code=auth-code-1&state=${encodeURIComponent(state)}`,
      })
      expect(completed.status).toBe(200)
      expect(completed.json.value?.phase).toBe('connected')
      expect(completed.json.value?.account).toBe('Alice')

      const preview = await api<{ folder?: string }>('POST', '/onedrive/preview', ownerToken, { path: 'Demo' })
      expect(preview.status).toBe(200)
      expect(preview.json.value?.folder).toBe('Demo')

      const bound = await api<{ phase: string; baseId?: string }>('POST', '/onedrive/bind', ownerToken, {})
      expect(bound.status).toBe(200)
      expect(bound.json.value?.phase).toBe('bound')
      const baseId = bound.json.value!.baseId!

      const synced = await api<{ created: number }>('POST', '/onedrive/sync', ownerToken, {})
      expect(synced.status).toBe(200)
      expect(synced.json.value?.created).toBe(1)

      // Owner can search and see the delegated file; other session cannot!
      const ownerSearch = await api<{ hits: Array<{ text: string }> }>('POST', '/search', ownerToken, { query: 'Aster', baseId })
      expect(ownerSearch.json.value?.hits.length).toBeGreaterThan(0)
      const otherSearch = await api<{ hits: Array<{ text: string }> }>('POST', '/search', otherToken, { query: 'Aster', baseId })
      expect(otherSearch.json.value?.hits).toEqual([])

      const disconnected = await api<{ disconnected: boolean }>('POST', '/onedrive/disconnect', ownerToken, {})
      expect(disconnected.status).toBe(200)
      expect(disconnected.json.value?.disconnected).toBe(true)

      // Audit #10A: per-user storageLimitBytes enforces HTTP 413 storage_quota_exceeded on OneDrive bind & sync for non-admin users.
      service.setManagedUser(other.id, { storageLimitBytes: 0 })
      const otherStart1 = await api<{ url: string }>('POST', '/onedrive/start', otherToken, {})
      expect(otherStart1.status).toBe(200)
      const otherAuth1 = new URL(otherStart1.json.value!.url)
      challengeSeen = otherAuth1.searchParams.get('code_challenge') ?? ''
      const otherState1 = otherAuth1.searchParams.get('state') ?? ''
      expect((await api('POST', '/onedrive/complete', otherToken, { callback: `code=c1&state=${encodeURIComponent(otherState1)}` })).status).toBe(200)
      expect((await api('POST', '/onedrive/preview', otherToken, { path: 'Demo' })).status).toBe(200)
      const blockedBind = await api('POST', '/onedrive/bind', otherToken, {})
      expect(blockedBind.status).toBe(413)
      expect((blockedBind.json as { error?: { code?: string } }).error?.code).toBe('storage_quota_exceeded')

      // With a tight limit that fits bind (512B) but not the synced file (~4944B), bind succeeds and sync returns 413 storage_quota_exceeded.
      service.setManagedUser(other.id, { storageLimitBytes: 1024 })
      expect((await api('POST', '/onedrive/bind', otherToken, {})).status).toBe(200)
      const blockedSync = await api('POST', '/onedrive/sync', otherToken, {})
      expect(blockedSync.status).toBe(413)
      expect((blockedSync.json as { error?: { code?: string } }).error?.code).toBe('storage_quota_exceeded')
      expect((await api('POST', '/onedrive/disconnect', otherToken, {})).status).toBe(200)
    } finally {
      await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
      await fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })
})
