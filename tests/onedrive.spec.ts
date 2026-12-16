import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import type { Domain } from '@deepseek-ai/dsh-storage-domain'
import { afterEach, expect, it, onTestFinished, vi } from 'vitest'
import { KnowledgeService } from '../src/knowledge/index.js'
import { knowledgeRoute } from '../src/knowledge/http.js'
import { Config } from '../src/knowledge/config.js'
import { knowledgeDomainSpec } from '../src/knowledge/domain.js'
import type { SessionUser } from '../src/knowledge/auth/session.js'
import { FakeTable } from './helpers/memory-kv-table.js'

const nativeFetch = fetch
afterEach(() => vi.unstubAllGlobals())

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

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'kb-onedrive-'))
  vi.stubEnv('DSH_HOME', root)
  vi.stubEnv('DSH_KNOWLEDGE_SKIP_STARTUP_DOWNLOADS', '1')
  vi.stubEnv('DSH_KNOWLEDGE_ONEDRIVE_CLIENT_ID', '76c41c00-13ef-4f29-841b-8a522758b41c')
  const ctx = new Context()
  ctx.provide('webServer', { host: '127.0.0.1', register: () => () => {} })
  ctx.provide('storageDomain', { open: async () => fakeDomain() })
  const fiber = await ctx.plugin(KnowledgeService, {
    ...Config({} as Config), authMode: 'local', embeddingProvider: 'none', embeddingModel: '',
    chunkStorePath: join(root, 'chunks.sqlite'), externalOriginals: true,
  })
  const service = ctx.get('knowledge') as KnowledgeService
  await service.whenReady()
  const route = knowledgeRoute(service)
  if (route.kind !== 'prefix') throw new Error('Expected Knowledge prefix route')
  const server = createServer((req, res) => { void route.handler(req, res) })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('Missing fixture address')
  const origin = `http://127.0.0.1:${address.port}`
  vi.stubEnv('DSH_KNOWLEDGE_ONEDRIVE_ORIGIN', origin)
  onTestFinished(async () => {
    await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections() })
    await fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  const owner: SessionUser = { id: 'owner', name: 'Owner', kind: 'local', groups: [], permissions: ['read', 'settings', 'sync'] }
  const ownerToken = service.createSessionFor(owner, 300).token
  const secondToken = service.createSessionFor({ ...owner }, 300).token
  const readerToken = service.createSessionFor({ ...owner, id: 'reader' }, 300).token
  const call = (path: string, body?: Record<string, unknown>, token = ownerToken) => nativeFetch(origin + '/knowledge' + path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { cookie: `dsh_kb_session=${token}`, ...(body === undefined ? {} : {
      origin, 'content-type': 'application/json', 'x-dsh-knowledge-management': '1',
    }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  const value = async (path: string, data?: Record<string, unknown>, token?: string) => {
    const res = await call(path, data, token)
    const envelope = await res.json()
    expect(envelope, `HTTP ${res.status} for ${path}`).toMatchObject({ ok: true })
    return envelope.value
  }
  return { service, origin, owner, ownerToken, secondToken, readerToken, call, value }
}

function microsoft() {
  const graph = 'https://graph.microsoft.com/v1.0'
  const drive = { id: 'drive', driveType: 'business', owner: { user: { displayName: 'Fixture' } } }
  const parent = (id: string) => ({ id, driveId: drive.id })
  const bound = { id: 'folder', name: 'Demo', folder: {}, parentReference: parent('root') }
  const sub = { id: 'nested', name: 'Nested', folder: {}, parentReference: parent(bound.id) }
  const state = {
    name: 'clearance.md', eTag: 'v1', text: 'Aster clearance is May 16, 2026.',
    visible: true, missing: false, expired: false, invalidPage: false, shortDownload: false,
    retryPageOnce: false, accountChanged: false, grantedScope: 'Files.Read', kind: 'business',
    listingGate: undefined as (() => Promise<void>) | undefined,
    downloadGate: undefined as ((signal: AbortSignal) => Promise<void>) | undefined,
  }
  const file = () => ({ id: 'file', name: state.name, size: Buffer.byteLength(state.text), eTag: state.eTag,
    file: { mimeType: 'text/markdown' }, parentReference: parent(sub.id) })
  const requests: string[] = []
  const tokens: URLSearchParams[] = []
  const downloads: string[] = []
  vi.stubGlobal('fetch', async (input: URL | Request | string, init?: RequestInit) => {
    const url = new URL(String(input))
    if (url.origin === 'https://embed.invalid') {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] }
      return Response.json({ data: input.map(() => ({ embedding: [1, 0] })) })
    }
    if (url.origin === 'https://login.microsoftonline.com') {
      tokens.push(new URLSearchParams(String(init?.body)))
      return Response.json({ access_token: 'fixture-token', token_type: 'Bearer', expires_in: 3600, scope: state.grantedScope })
    }
    if (url.origin === 'https://fixture.files.1drv.com') {
      expect(new Headers(init?.headers).has('authorization')).toBe(false)
      downloads.push(url.pathname)
      if (state.downloadGate) await state.downloadGate(init!.signal!)
      return new Response(state.shortDownload ? 'x' : state.text)
    }
    expect(url.origin).toBe('https://graph.microsoft.com')
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer fixture-token')
    expect(init?.method ?? 'GET').toBe('GET')
    requests.push(url.pathname + url.search)
    if (state.expired) return new Response(null, { status: 401 })
    const path = decodeURIComponent(url.pathname.slice('/v1.0'.length))
    if (path === '/me/drive') return Response.json({ ...drive, driveType: state.kind, ...(state.accountChanged && { id: 'other-drive' }) })
    if (path === '/drives/drive/root:/Demo' || path === '/drives/drive/items/folder') {
      return state.missing ? new Response(null, { status: 404 }) : Response.json(bound)
    }
    const children = '/drives/drive/items/folder/children'
    if (path === children) {
      if (url.searchParams.has('$skiptoken')) {
        if (state.retryPageOnce) {
          state.retryPageOnce = false
          return new Response(null, { status: 429, headers: { 'Retry-After': '0' } })
        }
        return state.invalidPage ? new Response(null, { status: 502 }) : Response.json({ value: [sub] })
      }
      return Response.json({ value: [sub, { id: 'shortcut', name: 'Outside', remoteItem: { id: 'outside' } }],
        '@odata.nextLink': `${graph}${children}?$skiptoken=page2` })
    }
    const nested = '/drives/drive/items/folder:/Nested'
    if (path === nested) return Response.json(sub)
    if (path === nested + ':/children') await state.listingGate?.()
    if (path === nested + ':/children') return Response.json({ value: state.visible ? [file()] : [] })
    const item = nested + '/' + state.name
    if (state.visible && path === item) return Response.json(file())
    if (state.visible && path === item + ':/content') {
      return new Response(null, { status: 302, headers: { Location: 'https://fixture.files.1drv.com/download' } })
    }
    return new Response(null, { status: 404 })
  })
  return { state, requests, tokens, downloads }
}

async function authorize(f: Awaited<ReturnType<typeof fixture>>) {
  const { url } = await f.value('/onedrive/start', {})
  const authorizeUrl = new URL(url)
  expect(authorizeUrl.origin).toBe('https://login.microsoftonline.com')
  expect(authorizeUrl.searchParams.get('scope')).toBe('https://graph.microsoft.com/Files.Read')
  expect(authorizeUrl.searchParams.get('response_mode')).toBe('fragment')
  const callback = new URLSearchParams({ state: authorizeUrl.searchParams.get('state')!, code: 'fixture-code' }).toString()
  const page = await f.call('/onedrive/callback', undefined, 'no-session')
  expect(page.status).toBe(200)
  expect(page.headers.get('referrer-policy')).toBe('no-referrer')
  expect(await page.text()).toContain('location.hash.slice(1)')
  expect((await f.call('/onedrive/complete', { callback }, f.secondToken)).status).toBe(400)
  return { callback, challenge: authorizeUrl.searchParams.get('code_challenge') }
}

async function connect(f: Awaited<ReturnType<typeof fixture>>) {
  const { callback, challenge } = await authorize(f)
  await f.value('/onedrive/complete', { callback })
  expect((await f.call('/onedrive/preview', { path: '/' })).status).toBe(400)
  expect((await f.call('/onedrive/bind', {})).status).toBe(409)
  await f.value('/onedrive/preview', { path: 'Demo' })
  const { baseId } = await f.value('/onedrive/bind', {})
  return { baseId: baseId as string, challenge }
}

it('indexes one confirmed folder, reconciles revisions, and withholds content from other sessions', async () => {
  const f = await fixture()
  const m = microsoft()
  m.state.retryPageOnce = true
  const { baseId, challenge } = await connect(f)
  expect((await f.value('/bases')).find((b: {id:string}) => b.id === baseId)).toMatchObject({managedByOneDrive:true})
  expect(m.tokens).toHaveLength(1)
  expect(createHash('sha256').update(m.tokens[0]!.get('code_verifier')!).digest('base64url')).toBe(challenge)
  expect(m.tokens[0]!.get('code')).toBe('fixture-code')
  expect(await f.value('/onedrive/sync', {})).toMatchObject({ created: 1, skipped: 1, failed: 0 })
  expect(await f.value('/onedrive/sync', {})).toMatchObject({ unchanged: 1, failed: 0 })
  expect(m.downloads).toHaveLength(1)
  expect(m.requests.every(path => !path.includes('/root/children') && !path.includes('/root/delta') && !path.includes('Outside'))).toBe(true)
  const [doc] = await f.value(`/bases/${baseId}/documents`)
  expect(doc.fileName).toBe('clearance.md')
  const search = { baseId, query: 'Aster clearance', mode: 'lexical' }
  expect((await f.value('/search', search)).hits[0]?.text).toContain('May 16')
  expect((await f.service.search(search as Parameters<KnowledgeService['search']>[0])).hits).toHaveLength(0)
  expect(await f.value('/bases', undefined, f.readerToken)).toEqual([])
  expect(await f.value('/bases', undefined, f.secondToken)).toEqual([])
  const original = `/documents/${doc.id}/raw?publication=${doc.publication}`
  expect(await (await f.call(original)).text()).toContain('May 16')
  expect((await f.call(original, undefined, f.readerToken)).status).toBe(404)

  m.state.invalidPage = true
  expect((await f.call('/onedrive/sync', {})).status).toBe(503)
  expect(f.service.listDocuments(baseId)).toHaveLength(1)
  m.state.invalidPage = false
  m.state.name = 'handover.md'; m.state.text = 'Aster clearance is May 20, 2026.'; m.state.eTag = 'v2'
  expect((await f.call(original)).status).toBe(404)
  expect((await f.value('/search', search)).hits).toEqual([])
  expect(await f.value('/onedrive/sync', {})).toMatchObject({ updated: 1, failed: 0 })
  expect((await f.value('/search', search)).hits[0]?.text).toContain('May 20')
  expect((await f.value(`/bases/${baseId}/documents`))[0]).toMatchObject({ id: doc.id, fileName: 'handover.md' })
  expect((await f.call(original)).status).toBe(409)
  expect((await f.call(`/bases/${baseId}/sharepoint/sync`, {})).status).toBe(404)

  m.state.visible = false
  expect((await f.value('/search', search)).hits).toEqual([])
  expect(await f.value('/onedrive/sync', {})).toMatchObject({ removed: 1, failed: 0 })
  expect(await f.value(`/bases/${baseId}/documents`)).toEqual([])
})

it('rejects broader scope and cancels in-flight import before reconnecting to the same base', async () => {
  const f = await fixture()
  const m = microsoft()
  m.state.grantedScope = 'Files.Read Files.ReadWrite'
  const auth = await authorize(f)
  expect((await f.call('/onedrive/complete', { callback: auth.callback })).status).toBe(403)
  m.state.grantedScope = 'Files.Read'
  m.state.kind = 'personal'
  const { baseId } = await connect(f)
  let began!: () => void
  const downloading = new Promise<void>(resolve => { began = resolve })
  m.state.downloadGate = signal => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    began()
  })
  const sync = f.call('/onedrive/sync', {})
  await downloading
  expect(await f.value('/onedrive/disconnect', {})).toEqual({ disconnected: true })
  expect((await sync).status).toBe(409)
  expect(f.service.listDocuments(baseId)).toHaveLength(0)
  expect(await f.value('/bases')).toEqual([])
  m.state.downloadGate = undefined
  m.state.shortDownload = true
  expect((await connect(f)).baseId).toBe(baseId)
  expect(await f.value('/onedrive/sync', {})).toMatchObject({ created: 0, failed: 1 })
  m.state.shortDownload = false
  expect(await f.value('/onedrive/sync', {})).toMatchObject({ created: 1, failed: 0 })
  const [doc] = await f.value(`/bases/${baseId}/documents`)
  m.state.expired = true
  expect((await f.call(`/documents/${doc.id}/raw`)).status).toBe(404)
  expect(await f.value('/bases')).toEqual([])
  expect(await f.value('/onedrive/status')).toMatchObject({ phase: 'idle' })
})

it('stops before downloading if the bound folder disappears or a different drive is presented', async () => {
  const f = await fixture()
  const m = microsoft()
  const { baseId } = await connect(f)
  await f.value('/onedrive/sync', {})
  const [doc] = await f.value(`/bases/${baseId}/documents`)
  m.state.missing = true
  expect((await f.call(`/documents/${doc.id}/raw`)).status).toBe(404)
  expect((await f.call('/onedrive/sync', {})).status).toBe(404)
  expect(await f.value('/onedrive/status')).toMatchObject({ phase: 'idle' })
  expect(f.service.listDocuments(baseId)).toHaveLength(1)
  m.state.missing = false
  expect((await connect(f)).baseId).toBe(baseId)
  m.state.accountChanged = true
  const requests = m.requests.length
  expect((await f.call('/onedrive/sync', {})).status).toBe(409)
  expect(m.requests.slice(requests)).toEqual(['/v1.0/me/drive?$select=id,driveType,owner'])
  expect(m.downloads).toHaveLength(1)
  expect(await f.value('/bases')).toEqual([])
})

it('disconnect cancels a removal waiting for processing to resume', async () => {
  const f = await fixture()
  const m = microsoft()
  const { baseId } = await connect(f)
  await f.value('/onedrive/sync', {})
  m.state.visible = false
  m.state.listingGate = async () => { await f.service.pauseAllProcessing() }
  const remove = vi.spyOn(f.service as unknown as {removeSharePointDocument: (...args: unknown[]) => Promise<void>}, 'removeSharePointDocument')
  const sync = f.call('/onedrive/sync', {})
  try {
    await vi.waitFor(() => expect(remove).toHaveBeenCalled())
    expect(await f.value('/onedrive/disconnect', {})).toEqual({ disconnected: true })
    expect((await sync).status).toBe(409)
  } finally { await f.service.resumeAllProcessing() }
  expect(f.service.listDocuments(baseId)).toHaveLength(1)
})

it('repairs a missing delegated original without changing the document ID', async () => {
  const f = await fixture()
  const m = microsoft()
  const { baseId } = await connect(f)
  await f.value('/onedrive/sync', {})
  const { id } = f.service.listDocuments(baseId)[0]!
  const { store } = f.service as unknown as {store: import('../src/knowledge/store.js').Store}
  const raw = store.getDocument(id)!.rawFilePath!
  await store.raw!.delete(raw)
  await f.value('/onedrive/sync', {})
  expect(m.downloads).toHaveLength(2)
  expect(f.service.listDocuments(baseId).map(doc => doc.id)).toEqual([id])
  const restored = store.getDocument(id)!.rawFilePath!
  expect(await store.raw!.digest!(restored)).toBe(createHash('sha256').update(m.state.text).digest('hex'))
  expect(await f.value('/onedrive/sync', {})).toMatchObject({ unchanged: 1 })
  expect(m.downloads).toHaveLength(2)
})


it('backfills delegated vectors only through the authorized folder sync', async () => {
  const f = await fixture()
  const m = microsoft()
  const { baseId } = await connect(f)
  await f.value('/onedrive/sync', {})
  await f.service.waitForIdle()
  const reindex = vi.spyOn(f.service, 'reindexDocument')
  try {
    await f.service.setConfig({ embeddingProvider: 'openai', embeddingBaseUrl: 'https://embed.invalid', embeddingModel: 'mock' })
    await f.service.waitForIdle()
    expect(reindex).not.toHaveBeenCalled()
    expect(m.downloads).toHaveLength(1)
    expect(await f.value('/onedrive/sync', {})).toMatchObject({ failed: 0 })
    const { store } = f.service as unknown as { store: import('../src/knowledge/store.js').Store }
    expect(store.listChunks(baseId)[0]?.embedding).toEqual([1, 0])
    expect(m.downloads).toHaveLength(2)
  } finally { reindex.mockRestore() }
})
